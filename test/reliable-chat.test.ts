// Reliable chat: one turn at a time per conversation (ConversationTurn), SSE keep-alive while the model is silent, and
// resumable streams (StreamChunk, GET <name>/chat/<id>/stream).
import { include, path } from '@ghuri/core'
import { describe, expect, it } from 'vitest'
import {
  Agent,
  AgentRouter,
  Conversation,
  ConversationBusy,
  ConversationTurn,
  Message,
  StreamChunk,
  tool,
  withKeepAlive,
} from '../src/index'
import { backends, makeUser, useHarness } from './helpers'
import { scriptedModel } from './mock'

interface Gate {
  promise: Promise<void>
  open: () => void
}
function gate(): Gate {
  let open!: () => void
  const promise = new Promise<void>((r) => {
    open = r
  })
  return { promise, open }
}

/** Gates of the next slow tool call: `entered` opens when it starts, `release` lets it finish. */
let entered = gate()
let release = gate()
function resetGates() {
  entered = gate()
  release = gate()
}

/** Calls a tool that waits for `release`, then answers "done slowly". */
class SlowAgent extends Agent {
  static override agentName = 'slow'
  override permissionClasses = []
  override model = scriptedModel([
    [{ type: 'tool-call', toolName: 'wait', input: {} }],
    [{ type: 'text', text: 'done slowly' }],
  ])
  override tools = {
    wait: tool({
      description: 'Wait',
      execute: async () => {
        entered.open()
        await release.promise
        return 'waited'
      },
    }),
  }
}

class ResumableAgent extends SlowAgent {
  static override agentName = 'resumable'
  override resumableStreams = true
}

const router = new AgentRouter().register('slow', SlowAgent).register('resumable', ResumableAgent)
const urls = () => [path('agents/', include(router.urls))]

function sse(raw: string): any[] {
  return raw
    .split('\n\n')
    .map((block) => block.trim())
    .filter((block) => block.startsWith('data: ') && block !== 'data: [DONE]')
    .map((block) => JSON.parse(block.slice('data: '.length)))
}

const deltas = (chunks: any[]) =>
  chunks
    .filter((c) => c.type === 'text-delta')
    .map((c) => c.delta)
    .join('')

for (const using of backends) {
  describe(`one turn at a time (${using})`, () => {
    useHarness(() => ({ using }))

    async function startSlow(user: any, conversationId?: string) {
      resetGates()
      const run = new SlowAgent().run('one', { user, ...(conversationId ? { conversationId } : {}) })
      await entered.promise
      const conv = conversationId ?? String(((await Conversation.objects.first()) as any).pk)
      return { run, conv }
    }

    it('refuses a second message while a turn runs, then takes the next one', async () => {
      const alice = await makeUser('alice')
      const { run, conv } = await startSlow(alice)
      const second = new SlowAgent().run('two', { user: alice, conversationId: conv })
      await expect(second).rejects.toBeInstanceOf(ConversationBusy)
      release.open()
      await run
      const turn: any = await ConversationTurn.objects.get({ conversation: conv })
      expect(turn.finishedAt).not.toBeNull()
      resetGates()
      release.open()
      await new SlowAgent().run('three', { user: alice, conversationId: conv })
      const roles = (await Message.objects.filter({ conversation: conv }).orderBy('id')).map(
        (m: any) => m.role,
      )
      expect(roles).toEqual([
        'user',
        'assistant',
        'tool',
        'assistant',
        'user',
        'assistant',
        'tool',
        'assistant',
      ])
    })

    it('waits for the running turn with waitForTurn, so the answers never interleave', async () => {
      const alice = await makeUser('alice')
      const { run, conv } = await startSlow(alice)
      const second = new SlowAgent().run('two', { user: alice, conversationId: conv, waitForTurn: 10_000 })
      setTimeout(() => release.open(), 300)
      await Promise.all([run, second])
      const rows = await Message.objects.filter({ conversation: conv }).orderBy('id')
      const texts = rows.map((m: any) => (m.role === 'user' ? m.parts() : m.role))
      expect(texts).toEqual([
        'one',
        'assistant',
        'tool',
        'assistant',
        'two',
        'assistant',
        'tool',
        'assistant',
      ])
    })

    it('takes over the turn of a run that died, and gives a retry with the same run id its own turn back', async () => {
      const alice = await makeUser('alice')
      release.open()
      const r = await new SlowAgent().run('one', { user: alice })
      const conv = r.conversationId!
      const past = new Date(Date.now() - 1000)
      await ConversationTurn.objects
        .filter({ conversation: conv })
        .update({ runId: crypto.randomUUID(), finishedAt: null, expiresAt: past })
      await new SlowAgent().run('two', { user: alice, conversationId: conv })
      const mine = crypto.randomUUID()
      await ConversationTurn.objects
        .filter({ conversation: conv })
        .update({ runId: mine, finishedAt: null, expiresAt: new Date(Date.now() + 60_000) })
      await expect(
        new SlowAgent().run('three', { user: alice, conversationId: conv }),
      ).rejects.toBeInstanceOf(ConversationBusy)
      await new SlowAgent().run('three', { user: alice, conversationId: conv, runId: mine })
    })

    it('gives the turn back when the run fails or never starts', async () => {
      const alice = await makeUser('alice')
      release.open()
      const r = await new SlowAgent().run('one', { user: alice })
      const conv = r.conversationId!
      class Broken extends SlowAgent {
        static override agentName = 'slow' // not inherited: its conversations are the slow agent's
        override model = scriptedModel([[{ type: 'throw', error: new Error('provider down') }]])
      }
      await expect(new Broken().run('two', { user: alice, conversationId: conv })).rejects.toThrow(
        'provider down',
      )
      class Refusing extends SlowAgent {
        static override agentName = 'slow' // not inherited: its conversations are the slow agent's
        override beforeRun(): void {
          throw new Error('not now')
        }
      }
      await expect(new Refusing().run('three', { user: alice, conversationId: conv })).rejects.toThrow(
        'not now',
      )
      expect(((await ConversationTurn.objects.get({ conversation: conv })) as any).finishedAt).not.toBeNull()
      await new SlowAgent().run('four', { user: alice, conversationId: conv })
    })

    it('takes no turn with concurrentTurns', async () => {
      const alice = await makeUser('alice')
      class Free extends SlowAgent {
        override concurrentTurns = true
      }
      release.open()
      await new Free().run('one', { user: alice })
      expect(await ConversationTurn.objects.count()).toBe(0)
    })
  })

  describe(`reliable chat over HTTP (${using})`, () => {
    const h = useHarness(() => ({ using, urls, settings: { AGENTS: { STREAM_KEEPALIVE: 25 } } }))
    const auth = () => ({ 'x-ghuri-rest-force-auth': (h.api as any)._forceId })

    async function startStream(name: string, alice: any) {
      resetGates()
      h.api.forceAuthenticate(alice)
      const res = await h.client.post(`/agents/${name}/chat?stream=1`, {
        json: { message: 'one' },
        headers: auth(),
      })
      return { res, conv: res.headers.get('x-conversation-id')! }
    }

    it('answers 409 with Retry-After while the conversation is busy', async () => {
      const alice = await makeUser('alice')
      const { res, conv } = await startStream('slow', alice)
      await entered.promise
      const busy = await h.api.post('/agents/slow/chat', { message: 'two', conversationId: conv })
      expect(busy.status).toBe(409)
      expect(Number(busy.headers.get('retry-after'))).toBeGreaterThan(0)
      expect((busy.data as any).detail).toMatch(/still answering/)
      release.open()
      await res.text()
    })

    it('sends keep-alive comments while the model is silent; clients ignore them', async () => {
      const alice = await makeUser('alice')
      const { res } = await startStream('slow', alice)
      await entered.promise
      setTimeout(() => release.open(), 150)
      const raw = await res.text()
      expect(raw).toContain(': keep-alive')
      expect(deltas(sse(raw))).toBe('done slowly')
    })

    it('resumes a stream the client lost: the whole answer, then 204 once it is over', async () => {
      const alice = await makeUser('alice')
      const { res, conv } = await startStream('resumable', alice)
      const reader = res.body!.getReader()
      await reader.read() // the start of the answer, then the connection drops
      await reader.cancel()
      await entered.promise
      const resumed = await h.client.get(`/agents/resumable/chat/${conv}/stream`, { headers: auth() })
      expect(resumed.status).toBe(200)
      expect(resumed.headers.get('content-type')).toContain('text/event-stream')
      const text = resumed.text()
      setTimeout(() => release.open(), 100)
      const chunks = sse(await text)
      expect(chunks[0].type).toBe('start')
      expect(chunks[0].messageMetadata).toEqual({ conversationId: conv })
      expect(chunks.map((c) => c.type)).toEqual(
        expect.arrayContaining(['tool-input-available', 'tool-output-available', 'finish']),
      )
      expect(deltas(chunks)).toBe('done slowly')
      // The run went on without its client and saved everything.
      const rows = await Message.objects.filter({ conversation: conv })
      expect(rows.length).toBe(4)
      const again = await h.client.get(`/agents/resumable/chat/${conv}/stream`, { headers: auth() })
      expect(again.status).toBe(204)
      // The next turn deletes the earlier turn's chunks.
      expect(await StreamChunk.objects.filter({ conversation: conv }).count()).toBeGreaterThan(0)
      resetGates()
      release.open()
      await h.api.post('/agents/resumable/chat', { message: 'two', conversationId: conv })
      const runs = new Set(
        (await StreamChunk.objects.filter({ conversation: conv })).map((c: any) => String(c.runId)),
      )
      expect(runs.size).toBeLessThanOrEqual(1)
    })

    it('answers 204 when nothing is recorded, and 404 for someone else’s conversation', async () => {
      const alice = await makeUser('alice')
      const bob = await makeUser('bob')
      const { res, conv } = await startStream('slow', alice)
      await entered.promise
      const none = await h.client.get(`/agents/slow/chat/${conv}/stream`, { headers: auth() })
      expect(none.status).toBe(204)
      h.api.forceAuthenticate(bob)
      const other = await h.client.get(`/agents/slow/chat/${conv}/stream`, { headers: auth() })
      expect(other.status).toBe(404)
      release.open()
      await res.text()
    })
  })
}

describe('withKeepAlive', () => {
  it('adds a comment only while the body is silent, and passes the body through', async () => {
    const enc = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({
      async start(c) {
        c.enqueue(enc.encode('data: 1\n\n'))
        await new Promise((r) => setTimeout(r, 120))
        c.enqueue(enc.encode('data: 2\n\n'))
        c.close()
      },
    })
    const text = await new Response(withKeepAlive(body, 40)).text()
    expect(text.startsWith('data: 1\n\n: keep-alive\n\n')).toBe(true)
    expect(text.endsWith('data: 2\n\n')).toBe(true)
    const plain = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode('x'))
        c.close()
      },
    })
    expect(await new Response(withKeepAlive(plain, false)).text()).toBe('x')
  })
})
