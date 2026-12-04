import { include, path, taskHandlers } from '@ghuri/core'
import { APICallError, NoOutputGeneratedError } from 'ai'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  Agent,
  AgentRouter,
  Conversation,
  loadMessages,
  Message,
  Run,
  type RunFinishedArgs,
  runFinished,
  tool,
} from '../src/index'
import { backends, makeUser, useHarness } from './helpers'
import { type ScriptStep, scriptedModel } from './mock'

function overloaded(): APICallError {
  return new APICallError({
    message: 'Overloaded',
    url: 'https://api.example.com/v1/messages',
    requestBodyValues: {},
    statusCode: 529,
    isRetryable: false,
  })
}

/** An agent with one write tool; `steps` scripts the model. */
function writer(steps: ScriptStep[], seen: { calls: number; savedBefore?: number[] } = { calls: 0 }) {
  return class Writer extends Agent {
    static override agentName = 'writer'
    override model = scriptedModel(steps)
    override permissionClasses = []
    @tool({ description: 'Write a note', input: z.object({ text: z.string() }) })
    async write({ text }: { text: string }, { conversationId }: { conversationId?: string }) {
      seen.calls++
      if (conversationId) {
        seen.savedBefore ??= []
        seen.savedBefore.push(await Message.objects.filter({ conversation: conversationId }).count())
      }
      return { written: text }
    }
  }
}

const writeThenFail = (failure: ScriptStep): ScriptStep[] => [
  [{ type: 'tool-call', toolName: 'write', input: { text: 'hello' } }],
  failure,
]

for (const using of backends) {
  describe(`messages saved step by step (${using})`, () => {
    const h = useHarness(() => ({ using }))
    const finished: RunFinishedArgs[] = []
    const receiver = async (args: RunFinishedArgs) => void finished.push(args)
    afterEach(() => {
      runFinished.disconnect(receiver)
      finished.length = 0
      ;(h.ctx.settings as any).AGENTS = undefined
    })

    it('run(): a model failure after a tool ran keeps the executed tool call in the history', async () => {
      const alice = await makeUser('alice')
      const seen = { calls: 0 }
      const Writer = writer(writeThenFail([{ type: 'throw', error: overloaded() }]), seen)
      const agent = new Writer()
      let conversationId: string | undefined
      runFinished.connect(receiver)
      await expect(
        agent.run('note hello', { user: alice }).catch((err) => {
          conversationId = finished[0]?.context.conversationId
          throw err
        }),
      ).rejects.toThrow('Overloaded')
      expect(seen.calls).toBe(1)
      const history = await loadMessages(conversationId!)
      expect(history.map((m) => m.role)).toEqual(['user', 'assistant', 'tool'])
      expect((history[2].content as any)[0]).toMatchObject({
        type: 'tool-result',
        toolName: 'write',
        output: { type: 'json', value: { written: 'hello' } },
      })
      expect(finished[0].error).toBeInstanceOf(APICallError)

      // The conversation continues from there; the write is not repeated.
      const Next = writer([[{ type: 'text', text: 'Noted.' }]], seen)
      const r = await new Next().run('thanks', { user: alice, conversationId })
      expect(r.text).toBe('Noted.')
      expect(seen.calls).toBe(1)
      expect((await loadMessages(conversationId!)).map((m) => m.role)).toEqual([
        'user',
        'assistant',
        'tool',
        'user',
        'assistant',
      ])
    })

    it('a failure before any step saves nothing (a retry starts clean)', async () => {
      const alice = await makeUser('alice')
      const Writer = writer([[{ type: 'throw', error: overloaded() }]])
      runFinished.connect(receiver)
      await expect(new Writer().run('note hello', { user: alice })).rejects.toThrow('Overloaded')
      expect(await Message.objects.count()).toBe(0)
    })

    it('each step is saved before the next one starts', async () => {
      const alice = await makeUser('alice')
      const seen: { calls: number; savedBefore?: number[] } = { calls: 0 }
      const Writer = writer(
        [
          [{ type: 'tool-call', toolName: 'write', input: { text: 'one' } }],
          [{ type: 'tool-call', toolName: 'write', input: { text: 'two' } }],
          [{ type: 'text', text: 'Both written.' }],
        ],
        seen,
      )
      const r = await new Writer().run('two notes', { user: alice })
      // Step 1's tool runs before anything is saved; step 2's sees the input and step 1 (assistant + tool).
      expect(seen.savedBefore).toEqual([0, 3])
      const rows: any[] = await Message.objects.filter({ conversation: r.conversationId }).orderBy('id')
      expect(rows.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant', 'tool', 'assistant'])
      expect(r.messages).toHaveLength(6)
    })

    it('a retried background job continues after what its failed attempt saved', async () => {
      const alice = await makeUser('alice')
      const sent: any[] = []
      h.env.AGENTS_QUEUE = { send: async (body: unknown) => void sent.push(body) }
      const seen = { calls: 0 }
      const prompts: any[][] = []
      let attempt = 0
      class Job extends writer([], seen) {
        override model = scriptedModel(
          ++attempt === 1
            ? writeThenFail([{ type: 'throw', error: overloaded() }])
            : [
                (prompt) => {
                  prompts.push(prompt)
                  return [{ type: 'text', text: 'Written.' }]
                },
              ],
        )
      }
      const router = new AgentRouter().register('job', Job)
      try {
        const { conversationId } = await router.create('job').enqueue('note hello', { user: alice })
        expect(sent[0]).toMatchObject({ conversationId, runId: expect.any(String) })
        attempt = 0 // the enqueueing instance does not count
        router.consumeQueue('jobs')
        const [handler] = taskHandlers.queuesFor('jobs')
        const deliver = async () => {
          const msg = { id: '1', timestamp: new Date(), body: sent[0], ack: vi.fn(), retry: vi.fn() }
          vi.spyOn(console, 'error').mockImplementation(() => {})
          await handler({ queue: 'jobs', messages: [msg], ackAll: vi.fn(), retryAll: vi.fn() }, h.ctx)
          vi.mocked(console.error).mockRestore()
          return msg
        }
        expect((await deliver()).retry).toHaveBeenCalled()
        expect((await deliver()).ack).toHaveBeenCalled()
        expect(seen.calls).toBe(1)
        // The retry sent the saved history (one user message, the executed tool call), not the input again.
        expect(prompts[0].filter((m) => m.role === 'user')).toHaveLength(1)
        expect(prompts[0].at(-1).role).toBe('tool')
        const roles = async () => (await loadMessages(conversationId!)).map((m) => m.role)
        expect(await roles()).toEqual(['user', 'assistant', 'tool', 'assistant'])
        // A duplicate delivery after success runs nothing.
        expect((await deliver()).ack).toHaveBeenCalled()
        expect(attempt).toBe(3)
        expect(prompts).toHaveLength(1)
        expect(await roles()).toEqual(['user', 'assistant', 'tool', 'assistant'])
      } finally {
        taskHandlers.clear()
        delete h.env.AGENTS_QUEUE
      }
    })

    it('two jobs on one conversation each run their own input (review #4)', async () => {
      const alice = await makeUser('alice')
      const sent: any[] = []
      h.env.AGENTS_QUEUE = { send: async (body: unknown) => void sent.push(body) }
      const prompts: string[] = []
      class Echo extends Agent {
        override permissionClasses = []
        override model = scriptedModel([
          (prompt) => {
            const last = prompt.filter((m: any) => m.role === 'user').at(-1)
            const text = last.content.map((p: any) => p.text).join('')
            prompts.push(text)
            return [{ type: 'text', text: `echo ${text}` }]
          },
        ])
      }
      const router = new AgentRouter().register('echo', Echo)
      try {
        const first = await router.create('echo').enqueue('one', { user: alice })
        await router.create('echo').enqueue('two', { user: alice, conversationId: first.conversationId })
        expect(sent[0].runId).not.toBe(sent[1].runId)
        router.consumeQueue('jobs')
        const [handler] = taskHandlers.queuesFor('jobs')
        for (const body of sent) {
          const msg = { id: '1', timestamp: new Date(), body, ack: vi.fn(), retry: vi.fn() }
          await handler({ queue: 'jobs', messages: [msg], ackAll: vi.fn(), retryAll: vi.fn() }, h.ctx)
          expect(msg.ack).toHaveBeenCalled()
        }
        expect(prompts).toEqual(['one', 'two'])
        expect((await loadMessages(first.conversationId!)).map((m) => m.content)).toEqual([
          'one',
          [{ type: 'text', text: 'echo one' }],
          'two',
          [{ type: 'text', text: 'echo two' }],
        ])
      } finally {
        taskHandlers.clear()
        delete h.env.AGENTS_QUEUE
      }
    })

    it('a job retry does not continue after someone else went on in the conversation (review #4)', async () => {
      const alice = await makeUser('alice')
      const sent: any[] = []
      h.env.AGENTS_QUEUE = { send: async (body: unknown) => void sent.push(body) }
      const seen = { calls: 0 }
      let attempt = 0
      class Job extends writer([], seen) {
        override model = scriptedModel(
          ++attempt === 1
            ? writeThenFail([{ type: 'throw', error: overloaded() }])
            : [[{ type: 'text', text: 'ok' }]],
        )
      }
      const router = new AgentRouter().register('job', Job)
      try {
        const { conversationId } = await router.create('job').enqueue('note hello', { user: alice })
        attempt = 0
        router.consumeQueue('jobs')
        const [handler] = taskHandlers.queuesFor('jobs')
        const deliver = async () => {
          const msg = { id: '1', timestamp: new Date(), body: sent[0], ack: vi.fn(), retry: vi.fn() }
          vi.spyOn(console, 'error').mockImplementation(() => {})
          vi.spyOn(console, 'warn').mockImplementation(() => {})
          await handler({ queue: 'jobs', messages: [msg], ackAll: vi.fn(), retryAll: vi.fn() }, h.ctx)
          vi.restoreAllMocks()
          return msg
        }
        expect((await deliver()).retry).toHaveBeenCalled()
        await new Job().run('meanwhile', { user: alice, conversationId }) // the user goes on
        const before = (await loadMessages(conversationId!)).length
        expect((await deliver()).ack).toHaveBeenCalled()
        expect((await loadMessages(conversationId!)).length).toBe(before)
        expect(seen.calls).toBe(1)
      } finally {
        taskHandlers.clear()
        delete h.env.AGENTS_QUEUE
      }
    })

    it('a step cut off by an error chunk keeps its tool calls but not its partial text (review #5)', async () => {
      const alice = await makeUser('alice')
      const seen = { calls: 0 }
      const Writer = writer(
        [
          [{ type: 'tool-call', toolName: 'write', input: { text: 'hello' } }],
          [
            { type: 'text', text: 'Half an ans' },
            { type: 'error', error: new Error('overloaded') },
          ],
        ],
        seen,
      )
      const stream = await new Writer().stream('note', { user: alice })
      for await (const _ of stream.textStream) {
        // drain
      }
      await expect(stream.done).rejects.toThrow('overloaded')
      const history = await loadMessages(stream.conversationId!)
      expect(history.map((m) => m.role)).toEqual(['user', 'assistant', 'tool'])
      expect(JSON.stringify(history)).not.toContain('Half an ans')

      const Cut = writer([
        [
          { type: 'text', text: 'Half' },
          { type: 'error', error: new Error('overloaded') },
        ],
      ])
      const s2 = await new Cut().stream('hi', { user: alice })
      for await (const _ of s2.textStream) {
        // drain
      }
      await expect(s2.done).rejects.toThrow('overloaded')
      expect(await loadMessages(s2.conversationId!)).toEqual([]) // nothing happened: nothing saved
    })

    it('a cut-off step does not save a tool call that never ran (re-review #1)', async () => {
      const alice = await makeUser('alice')
      const seen = { calls: 0 }
      const cutOff = [
        { type: 'tool-call' as const, toolName: 'write', input: { text: 'x' }, toolCallId: 'call_cut' },
        { type: 'error' as const, error: new Error('overloaded') },
      ]
      // Streaming: a tool-call chunk, then an error chunk.
      const Streamed = writer([cutOff], seen)
      const s = await new Streamed().stream('note', { user: alice })
      for await (const _ of s.textStream) {
        // drain
      }
      await expect(s.done).rejects.toThrow('overloaded')
      // run(): the model call returns the tool call with finish reason 'error'; the run fails too.
      const Generated = writer([cutOff], seen)
      await expect(
        new Generated().run('note', { user: alice, conversationId: s.conversationId }),
      ).rejects.toThrow(/finish reason "error"/)
      expect(seen.calls).toBe(0)
      expect(await loadMessages(s.conversationId!)).toEqual([])
      // The conversation stays usable.
      const Next = writer([[{ type: 'text', text: 'Fine.' }]], seen)
      expect((await new Next().run('again', { user: alice, conversationId: s.conversationId })).text).toBe(
        'Fine.',
      )
    })

    it('an error a stream retry recovered from does not fail the run (review #6)', async () => {
      const alice = await makeUser('alice')
      let after = 0
      class Hooked extends writer([
        [{ type: 'error', error: new Error('overloaded') }],
        [{ type: 'text', text: 'recovered' }],
      ]) {
        protected override callSettings(p: any) {
          return { ...super.callSettings(p), streamRetries: 1 }
        }
        override async afterRun() {
          after++
        }
      }
      const stream = await new Hooked().stream('hi', { user: alice })
      let text = ''
      for await (const d of stream.textStream) text += d
      expect(text).toBe('recovered')
      const r = await stream.done
      expect(r.text).toBe('recovered')
      expect(after).toBe(1)
    })

    it('messages are not inserted twice when touching the conversation fails (review #9)', async () => {
      const alice = await makeUser('alice')
      const save = Conversation.prototype.save
      let failed = false
      vi.spyOn(Conversation.prototype, 'save').mockImplementation(function (this: any, ...args: any[]) {
        if (!failed && args[0]?.updateFields?.includes('updatedAt')) {
          failed = true
          return Promise.reject(new Error('db hiccup'))
        }
        return (save as any).apply(this, args)
      })
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const Writer = writer([
        [{ type: 'tool-call', toolName: 'write', input: { text: 'a' } }],
        [{ type: 'text', text: 'Done.' }],
      ])
      const r = await new Writer().run('note', { user: alice })
      vi.restoreAllMocks()
      expect(failed).toBe(true)
      expect((await loadMessages(r.conversationId!)).map((m) => m.role)).toEqual([
        'user',
        'assistant',
        'tool',
        'assistant',
      ])
    })

    it('stream(): done rejects with the provider error, not NoOutputGeneratedError', async () => {
      ;(h.ctx.settings as any).AGENTS = { TRACE_RUNS: true }
      const alice = await makeUser('alice')
      const seen = { calls: 0 }
      const Writer = writer(writeThenFail([{ type: 'throw', error: overloaded() }]), seen)
      runFinished.connect(receiver)
      const stream = await new Writer().stream('note hello', { user: alice })
      for await (const _ of stream.textStream) {
        // drain
      }
      const err = await stream.done.catch((e) => e)
      expect(err).toBeInstanceOf(APICallError)
      expect(NoOutputGeneratedError.isInstance(err)).toBe(false)
      expect(err.message).toBe('Overloaded')
      expect(finished[0].error).toBe(err)
      const run: any = await Run.objects.get({})
      expect(run).toMatchObject({ status: 'error', error: 'Overloaded' })
      expect(seen.calls).toBe(1)
      expect((await loadMessages(stream.conversationId!)).map((m) => m.role)).toEqual([
        'user',
        'assistant',
        'tool',
      ])
    })

    it('stream(): an error chunk fails the run with that error', async () => {
      const alice = await makeUser('alice')
      const Writer = writer([[{ type: 'error', error: new Error('rate limited') }]])
      runFinished.connect(receiver)
      const stream = await new Writer().stream('hi', { user: alice })
      for await (const _ of stream.textStream) {
        // drain
      }
      await expect(stream.done).rejects.toThrow('rate limited')
      expect(finished[0].error).toBeInstanceOf(Error)
      expect((finished[0].error as Error).message).toBe('rate limited')
    })

    it('UI message stream: one error chunk for a stream error', async () => {
      const alice = await makeUser('alice')
      const Writer = writer([[{ type: 'throw', error: overloaded() }]])
      const stream = await new Writer().stream('hi', { user: alice })
      const chunks: any[] = []
      for await (const c of stream.toUIMessageStream() as any) chunks.push(c)
      expect(chunks.filter((c) => c.type === 'error')).toEqual([{ type: 'error', errorText: 'Overloaded' }])
    })
  })

  describe(`conversation reads after a step (${using})`, () => {
    const Writer = writer([
      [{ type: 'tool-call', toolName: 'write', input: { text: 'one' } }],
      [{ type: 'text', text: 'Done.' }],
    ])
    const router = new AgentRouter().register('writer', Writer)
    const web = useHarness(() => ({ using, urls: () => [path('', include(router.urls))] }))

    it('GET conversations/<id>/?after=<message id> returns the messages saved since', async () => {
      const alice = await makeUser('alice')
      const r = await new Writer().run('note', { user: alice })
      const ids: number[] = (
        await Message.objects.filter({ conversation: r.conversationId }).orderBy('id')
      ).map((m: any) => m.pk)
      web.api.forceAuthenticate(alice)
      const all = await web.api.get(`/writer/conversations/${r.conversationId}/`)
      expect(all.status).toBe(200)
      expect(all.data.messages).toHaveLength(4)
      const since = await web.api.get(`/writer/conversations/${r.conversationId}/?after=${ids[1]}`)
      expect(since.data.messages.map((m: any) => m.id)).toEqual(ids.slice(2))
      const bad = await web.api.get(`/writer/conversations/${r.conversationId}/?after=x`)
      expect(bad.status).toBe(400)
    })
  })
}
