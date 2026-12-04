// Confirmation pauses for write tools (#13): needsApproval, pending approvals, resume.
import { include, path } from '@ghuri/core'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  Agent,
  AgentRouter,
  agentTool,
  InvalidApproval,
  loadMessages,
  ModelTools,
  pendingApprovals,
  tool,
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
