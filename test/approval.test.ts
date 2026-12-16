// Confirmation pauses for write tools (#13): needsApproval, pending approvals, resume.
import { include, path } from '@ghuri/core'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  Agent,
  AgentRouter,
  ApprovalConflict,
  agentTool,
  claimApprovals,
  decisionMessage,
  getConversationModel,
  InvalidApproval,
  loadMessages,
  Message,
  ModelTools,
  ORPHAN_CLAIM_MS,
  pendingApprovals,
  STALE_DECISION_MS,
  saveMessages,
  ToolApproval,
  tool,
  UNKNOWN_OUTCOME,
} from '../src/index'
import { backends, makeUser, useHarness } from './helpers'
import { type ScriptPart, scriptedModel } from './mock'
import { Order } from './models'

/** The last tool output the model received, if its prompt ends with tool results. */
function lastToolOutput(prompt: any[]): any {
  const last = prompt.at(-1)
  if (last?.role !== 'tool') return undefined
  return last.content.filter((p: any) => p.type === 'tool-result').at(-1)?.output
}

/** A model that calls `transfer` with `input` on a user message and reports the tool result otherwise. */
function banker(input: Record<string, unknown>, prompts: any[][] = []) {
  const step = (prompt: any[]): ScriptPart[] => {
    prompts.push(prompt)
    const output = lastToolOutput(prompt)
    if (!output) return [{ type: 'tool-call', toolName: 'transfer', input }]
    return [{ type: 'text', text: `Result: ${JSON.stringify(output)}` }]
  }
  return scriptedModel(Array.from({ length: 6 }, () => step))
}

const transfers: number[] = []

function bank(input: Record<string, unknown>, prompts: any[][] = []) {
  return class Bank extends Agent {
    static override agentName = 'bank'
    override model = banker(input, prompts)
    override permissionClasses = []
    // These tests race requests on purpose to test the approval claims, the second line of defence behind the turn
    // lock (test/turns.test.ts), which would otherwise refuse the second request first.
    override concurrentTurns = true
    @tool({
      description: 'Transfer money',
      input: z.object({ amount: z.number() }),
      needsApproval: (args: { amount: number }) => args.amount > 100,
    })
    async transfer({ amount }: { amount: number }) {
      transfers.push(amount)
      return { transferred: amount }
    }
  }
}

for (const using of backends) {
  describe(`tool approvals (${using})`, () => {
    useHarness(() => ({ using }))

    it('stops before a call that needs approval; resume() runs it once approved', async () => {
      transfers.length = 0
      const alice = await makeUser('alice')
      const Bank = bank({ amount: 500 })
      const r = await new Bank().run('send 500', { user: alice })
      expect(transfers).toEqual([])
      expect(r.finishReason).toBe('tool-calls')
      expect(r.pendingApprovals).toEqual([
        {
          approvalId: expect.any(String),
          toolCallId: expect.any(String),
          toolName: 'transfer',
          input: { amount: 500 },
        },
      ])
      // Saved: the conversation knows what it is waiting for.
      expect(pendingApprovals(await loadMessages(r.conversationId!))).toEqual(r.pendingApprovals)

      const done = await new Bank().resume(
        r.conversationId!,
        [{ approvalId: r.pendingApprovals[0].approvalId, approved: true }],
        { user: alice },
      )
      expect(transfers).toEqual([500])
      expect(done.text).toBe('Result: {"type":"json","value":{"transferred":500}}')
      expect(done.pendingApprovals).toEqual([])
      expect((await loadMessages(r.conversationId!)).map((m) => m.role)).toEqual([
        'user',
        'assistant',
        'tool', // the decision
        'tool', // the result of the approved call
        'assistant',
      ])
    })

    it('calls below the threshold run without asking', async () => {
      transfers.length = 0
      const Bank = bank({ amount: 50 })
      const r = await new Bank().run('send 50', { memory: false })
      expect(transfers).toEqual([50])
      expect(r.pendingApprovals).toEqual([])
    })

    it('a denied call is not run; the model sees the denial and its reason', async () => {
      transfers.length = 0
      const prompts: any[][] = []
      const Bank = bank({ amount: 500 }, prompts)
      const r = await new Bank().run('send 500')
      const done = await new Bank().resume(r.conversationId!, [
        { approvalId: r.pendingApprovals[0].approvalId, approved: false, reason: 'Too much.' },
      ])
      expect(transfers).toEqual([])
      expect(lastToolOutput(prompts.at(-1)!)).toEqual({ type: 'execution-denied', reason: 'Too much.' })
      expect(done.text).toContain('execution-denied')
    })

    it('a new message instead of a decision denies what was pending', async () => {
      transfers.length = 0
      const prompts: any[][] = []
      const Bank = bank({ amount: 500 }, prompts)
      const r = await new Bank().run('send 500')
      class Chat extends Agent {
        static override agentName = 'bank'
        override model = scriptedModel([
          (prompt) => {
            prompts.push(prompt)
            return [{ type: 'text', text: 'Okay, cancelled.' }]
          },
        ])
      }
      const next = await new Chat().run('never mind', { conversationId: r.conversationId })
      expect(next.text).toBe('Okay, cancelled.')
      expect(transfers).toEqual([])
      const denied = prompts
        .at(-1)!
        .flatMap((m: any) => (m.role === 'tool' ? m.content : []))
        .find((p: any) => p.output?.type === 'execution-denied')
      expect(denied.output.reason).toMatch(/new message/)
      expect(pendingApprovals(await loadMessages(r.conversationId!))).toEqual([])
    })

    it('rejects decisions that do not match what is pending', async () => {
      const Bank = bank({ amount: 500 })
      const r = await new Bank().run('send 500')
      const id = r.conversationId!
      const approvalId = r.pendingApprovals[0].approvalId
      await expect(new Bank().resume(id, [{ approvalId: 'nope', approved: true }])).rejects.toThrow(
        /No pending approval 'nope'/,
      )
      await expect(
        new Bank().run('also this', { conversationId: id, approvals: [{ approvalId, approved: true }] }),
      ).rejects.toBeInstanceOf(InvalidApproval)
      await expect(new Bank().run([], { conversationId: id })).rejects.toThrow(/waiting for approval/)
      await expect(new Bank().run([], { approvals: [{ approvalId, approved: true }] })).rejects.toThrow(
        /conversationId/,
      )
      // Still pending and decidable.
      await new Bank().resume(id, [{ approvalId, approved: false }])
      await expect(new Bank().resume(id, [{ approvalId, approved: true }])).rejects.toBeInstanceOf(
        InvalidApproval,
      )
    })

    it("ModelTools needsApproval: 'writes' asks before updates, not reads", async () => {
      const alice = await makeUser('alice')
      const order: any = await Order.objects.create({ number: 'A-1', customer: alice, total: '10.00' } as any)
      class Shop extends Agent {
        override model = scriptedModel([
          [{ type: 'tool-call', toolName: 'orders_list', input: {} }],
          [{ type: 'tool-call', toolName: 'orders_update', input: { id: order.id, status: 'shipped' } }],
        ])
        override permissionClasses = []
        override tools = [
          new ModelTools(Order, {
            actions: ['list', 'update'],
            needsApproval: 'writes',
            filter: (qs, user) => qs.filter({ customer: user.pk }),
          }),
        ]
      }
      const tools = new Shop().getTools()
      expect(tools.find((t) => t.name === 'orders_list')?.needsApproval).toBeUndefined()
      expect(tools.find((t) => t.name === 'orders_update')?.needsApproval).toBe(true)
      const r = await new Shop().run('ship it', { user: alice })
      expect(r.toolCalls.find((c) => c.toolName === 'orders_list')?.output).toBeDefined()
      expect(r.pendingApprovals.map((p) => p.toolName)).toEqual(['orders_update'])
      expect(((await Order.objects.get({ id: order.id })) as any).status).toBe('open')
    })

    /** Tool results saved for one tool call (all tool messages). */
    async function resultsFor(conversationId: string, toolCallId: string): Promise<any[]> {
      return (await loadMessages(conversationId))
        .filter((m) => m.role === 'tool')
        .flatMap((m) => m.content as any[])
        .filter((p) => p.type === 'tool-result' && p.toolCallId === toolCallId)
    }

    class Chat extends Agent {
      static override agentName = 'bank'
      override model = scriptedModel([[{ type: 'text', text: 'Okay.' }]])
      override concurrentTurns = true
    }

    it('two concurrent resumes run an approved call once (review #2)', async () => {
      transfers.length = 0
      const Bank = bank({ amount: 500 })
      const r = await new Bank().run('send 500')
      const [approval] = r.pendingApprovals
      const decide = () =>
        new Bank().resume(r.conversationId!, [{ approvalId: approval.approvalId, approved: true }])
      const outcomes = await Promise.allSettled([decide(), decide()])
      expect(transfers).toEqual([500])
      expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1)
      const failed = outcomes.find((o) => o.status === 'rejected') as PromiseRejectedResult
      expect(failed.reason).toBeInstanceOf(InvalidApproval)
      expect(await resultsFor(r.conversationId!, approval.toolCallId)).toHaveLength(1)
      expect(await ToolApproval.objects.filter({ approvalId: approval.approvalId }).count()).toBe(1)
    })

    it('an approval racing a new message: exactly one of them wins (review #2)', async () => {
      transfers.length = 0
      const Bank = bank({ amount: 500 })
      const r = await new Bank().run('send 500')
      const [approval] = r.pendingApprovals
      const [approve, cancel] = await Promise.allSettled([
        new Bank().resume(r.conversationId!, [{ approvalId: approval.approvalId, approved: true }]),
        new Chat().run('cancel that', { conversationId: r.conversationId }),
      ])
      const results = await resultsFor(r.conversationId!, approval.toolCallId)
      expect(results).toHaveLength(1)
      if (approve.status === 'fulfilled') {
        expect(transfers).toEqual([500])
        expect(cancel.status).toBe('rejected')
        expect((cancel as PromiseRejectedResult).reason).toBeInstanceOf(ApprovalConflict)
      } else {
        expect(transfers).toEqual([])
        expect(cancel.status).toBe('fulfilled')
        expect(results[0].output.type).toBe('execution-denied')
      }
    })

    it('the decision is saved before the approved call runs (review #2)', async () => {
      let decisionsSeen = -1
      class Watched extends bank({ amount: 500 }) {
        override async onToolCall(_call: unknown, ctx: any) {
          const rows: any[] = await Message.objects.filter({ conversation: ctx.conversationId, role: 'tool' })
          decisionsSeen = rows.filter((m) => m.content.includes('tool-approval-response')).length
        }
      }
      const r = await new Watched().run('send 500')
      await new Watched().resume(r.conversationId!, [
        { approvalId: r.pendingApprovals[0].approvalId, approved: true },
      ])
      expect(decisionsSeen).toBe(1)
    })

    it('a confirmed call whose run died: 409 while it may run, then closed as unknown (review #2)', async () => {
      transfers.length = 0
      const Bank = bank({ amount: 500 })
      const r = await new Bank().run('send 500')
      const c: any = await getConversationModel().objects.get({ id: r.conversationId })
      const [p] = r.pendingApprovals
      // The run that took the decision died after saving it, before the call reported a result.
      await claimApprovals(c, [{ ...p, approved: true }])
      await saveMessages(c, [
        decisionMessage(r.pendingApprovals, [{ approvalId: p.approvalId, approved: true }]),
      ])
      await expect(new Chat().run('hello?', { conversationId: r.conversationId })).rejects.toBeInstanceOf(
        ApprovalConflict,
      )
      await ToolApproval.objects
        .filter({ approvalId: p.approvalId })
        .update({ decidedAt: new Date(Date.now() - STALE_DECISION_MS - 1000) })
      const next = await new Chat().run('hello?', { conversationId: r.conversationId })
      expect(next.text).toBe('Okay.')
      const [closed] = await resultsFor(r.conversationId!, p.toolCallId)
      expect(closed.output).toEqual({ type: 'error-text', value: UNKNOWN_OUTCOME })
      expect(transfers).toEqual([])
    })

    it('a claim whose decision could not be saved is released, not stuck (re-review #2)', async () => {
      transfers.length = 0
      const Bank = bank({ amount: 500 })
      const r = await new Bank().run('send 500')
      const [p] = r.pendingApprovals
      const decide = () =>
        new Bank().resume(r.conversationId!, [{ approvalId: p.approvalId, approved: true }])
      const insert = vi.spyOn(Message.objects, 'bulkCreate').mockRejectedValueOnce(new Error('db hiccup'))
      await expect(decide()).rejects.toThrow('db hiccup')
      insert.mockRestore()
      expect(await ToolApproval.objects.filter({ approvalId: p.approvalId }).count()).toBe(0)
      expect(pendingApprovals(await loadMessages(r.conversationId!))).toHaveLength(1)
      await decide()
      expect(transfers).toEqual([500])
    })

    it('an orphaned claim (decision never saved) expires; a fresh one is a conflict (re-review #2)', async () => {
      transfers.length = 0
      const Bank = bank({ amount: 500 })
      const r = await new Bank().run('send 500')
      const [p] = r.pendingApprovals
      const c: any = await getConversationModel().objects.get({ id: r.conversationId })
      // A request claimed it and died before saving its decision (on D1, without a transaction).
      await claimApprovals(c, [{ ...p, approved: true }])
      const decide = () =>
        new Bank().resume(r.conversationId!, [{ approvalId: p.approvalId, approved: true }])
      await expect(decide()).rejects.toBeInstanceOf(ApprovalConflict)
      await ToolApproval.objects
        .filter({ approvalId: p.approvalId })
        .update({ decidedAt: new Date(Date.now() - ORPHAN_CLAIM_MS - 1000) })
      await decide()
      expect(transfers).toEqual([500])
    })

    it('a request stalled past ORPHAN_CLAIM_MS cannot take over a claim whose decision was saved (re-check)', async () => {
      transfers.length = 0
      let release: () => void = () => {}
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      let reached: () => void = () => {}
      const stalled = new Promise<void>((resolve) => {
        reached = resolve
      })
      class Stalling extends bank({ amount: 500 }) {
        static override agentName = 'bank'
        // A slow hook (or tool loading): the run read the history, then waits here before claiming.
        override async beforeRun() {
          reached()
          await gate
        }
      }
      const Bank = bank({ amount: 500 })
      const r = await new Bank().run('send 500')
      const [p] = r.pendingApprovals
      const decision = [{ approvalId: p.approvalId, approved: true }]
      const b = new Stalling().resume(r.conversationId!, decision)
      await stalled
      // Meanwhile A decides and runs the call; its claim is older than ORPHAN_CLAIM_MS when B goes on.
      await new Bank().resume(r.conversationId!, decision)
      await ToolApproval.objects
        .filter({ approvalId: p.approvalId })
        .update({ decidedAt: new Date(Date.now() - 2 * 60_000) })
      release()
      await expect(b).rejects.toBeInstanceOf(ApprovalConflict)
      expect(transfers).toEqual([500])
      expect(await resultsFor(r.conversationId!, p.toolCallId)).toHaveLength(1)
      expect(await ToolApproval.objects.filter({ approvalId: p.approvalId }).count()).toBe(1)
    })

    it('the same, with the request stalled in a slow loadTools() (a remote MCP listing)', async () => {
      transfers.length = 0
      let release: () => void = () => {}
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      let reached: () => void = () => {}
      const stalled = new Promise<void>((resolve) => {
        reached = resolve
      })
      class Stalling extends bank({ amount: 500 }) {
        static override agentName = 'bank'
        override tools = [
          {
            getTools: () => [],
            loadTools: async () => {
              reached()
              await gate
              return []
            },
          } as any,
        ]
      }
      const Bank = bank({ amount: 500 })
      const r = await new Bank().run('send 500')
      const [p] = r.pendingApprovals
      const decision = [{ approvalId: p.approvalId, approved: true }]
      const b = new Stalling().resume(r.conversationId!, decision)
      await stalled
      // Meanwhile A decides and runs the call; its claim is older than ORPHAN_CLAIM_MS when B goes on.
      await new Bank().resume(r.conversationId!, decision)
      await ToolApproval.objects
        .filter({ approvalId: p.approvalId })
        .update({ decidedAt: new Date(Date.now() - 2 * 60_000) })
      release()
      await expect(b).rejects.toBeInstanceOf(ApprovalConflict)
      expect(transfers).toEqual([500])
      expect(await resultsFor(r.conversationId!, p.toolCallId)).toHaveLength(1)
      expect(await ToolApproval.objects.filter({ approvalId: p.approvalId }).count()).toBe(1)
    })

    it('two new messages after a run died close the call once (re-review #3)', async () => {
      transfers.length = 0
      const Bank = bank({ amount: 500 })
      const r = await new Bank().run('send 500')
      const [p] = r.pendingApprovals
      const c: any = await getConversationModel().objects.get({ id: r.conversationId })
      await claimApprovals(c, [{ ...p, approved: true }])
      await saveMessages(c, [
        decisionMessage(r.pendingApprovals, [{ approvalId: p.approvalId, approved: true }]),
      ])
      await ToolApproval.objects
        .filter({ approvalId: p.approvalId })
        .update({ decidedAt: new Date(Date.now() - STALE_DECISION_MS - 1000) })
      const outcomes = await Promise.allSettled([
        new Chat().run('hello?', { conversationId: r.conversationId }),
        new Chat().run('anyone?', { conversationId: r.conversationId }),
      ])
      expect(outcomes.filter((o) => o.status === 'fulfilled').length).toBeGreaterThanOrEqual(1)
      for (const o of outcomes) {
        if (o.status === 'rejected') expect(o.reason).toBeInstanceOf(ApprovalConflict)
      }
      expect(await resultsFor(r.conversationId!, p.toolCallId)).toHaveLength(1)
    })

    it('the real result of a call closed as unknown meanwhile is not saved twice (re-review #3)', async () => {
      let release: () => void = () => {}
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      let started: () => void = () => {}
      const running = new Promise<void>((resolve) => {
        started = resolve
      })
      class Slow extends bank({ amount: 500 }) {
        static override agentName = 'bank'
        override async onToolCall() {
          started()
          await gate // the call outlives STALE_DECISION_MS
        }
      }
      const r = await new Slow().run('send 500')
      const [p] = r.pendingApprovals
      const resumed = new Slow().resume(r.conversationId!, [{ approvalId: p.approvalId, approved: true }])
      await running
      await ToolApproval.objects
        .filter({ approvalId: p.approvalId })
        .update({ decidedAt: new Date(Date.now() - STALE_DECISION_MS - 1000) })
      await new Chat().run('still there?', { conversationId: r.conversationId })
      release()
      await resumed
      const results = await resultsFor(r.conversationId!, p.toolCallId)
      expect(results).toHaveLength(1)
      expect(results[0].output).toEqual({ type: 'error-text', value: UNKNOWN_OUTCOME })
      expect(((await ToolApproval.objects.get({ approvalId: p.approvalId })) as any).state).toBe('closed')
    })

    it('stream(): resumes with approvals too', async () => {
      transfers.length = 0
      const Bank = bank({ amount: 500 })
      const r = await new Bank().run('send 500')
      const stream = await new Bank().stream([], {
        conversationId: r.conversationId,
        approvals: [{ approvalId: r.pendingApprovals[0].approvalId, approved: true }],
      })
      let text = ''
      for await (const delta of stream.textStream) text += delta
      expect(text).toContain('transferred')
      expect(transfers).toEqual([500])
    })

    it('MCP ask_<agent> reports pending approvals and takes decisions', async () => {
      transfers.length = 0
      const Bank = bank({ amount: 500 })
      const ask = agentTool('bank', Bank)
      const user = await makeUser('m')
      const first: any = await ask.execute(ask.parse!({ message: 'send 500' }), { user })
      expect(first.pendingApprovals).toHaveLength(1)
      expect(() => ask.parse!({ approvals: [{ approvalId: 'x', approved: true }] })).toThrow(/conversationId/)
      const second: any = await ask.execute(
        ask.parse!({
          conversationId: first.conversationId,
          approvals: [{ approvalId: first.pendingApprovals[0].approvalId, approved: true }],
        }),
        { user },
      )
      expect(transfers).toEqual([500])
      expect(second.pendingApprovals).toBeUndefined()
    })
  })

  describe(`tool approvals over HTTP (${using})`, () => {
    const router = new AgentRouter().register('bank', bank({ amount: 500 }))
    const h = useHarness(() => ({ using, urls: () => [path('agents/', include(router.urls))] }))

    it('answers pendingApprovals and takes decisions (JSON body or useChat messages)', async () => {
      transfers.length = 0
      const alice = await makeUser('alice')
      h.api.forceAuthenticate(alice)
      const first = await h.api.post('/agents/bank/chat', { message: 'send 500' })
      expect(first.status).toBe(200)
      expect(first.data.pendingApprovals).toHaveLength(1)
      const { conversationId } = first.data
      const approvalId = first.data.pendingApprovals[0].approvalId

      const bad = await h.api.post('/agents/bank/chat', {
        conversationId,
        approvals: [{ approvalId: 'nope', approved: true }],
      })
      expect(bad.status).toBe(400)
      expect(bad.data.approvals[0]).toMatch(/No pending approval/)
      expect(
        (await h.api.post('/agents/bank/chat', { approvals: [{ approvalId, approved: true }] })).status,
      ).toBe(400)

      const ok = await h.api.post('/agents/bank/chat', {
        conversationId,
        messages: [
          { role: 'user', parts: [{ type: 'text', text: 'send 500' }] },
          {
            role: 'assistant',
            parts: [
              {
                type: 'tool-transfer',
                toolCallId: first.data.pendingApprovals[0].toolCallId,
                state: 'approval-responded',
                input: { amount: 500 },
                approval: { id: approvalId, approved: true },
              },
            ],
          },
        ],
      })
      expect(ok.status).toBe(200)
      expect(ok.data.pendingApprovals).toEqual([])
      expect(transfers).toEqual([500])
    })
  })
}
