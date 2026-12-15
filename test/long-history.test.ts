// Long conversations (agent.history / AGENTS.HISTORY): runs send only what the limits keep, cut at whole turns, with
// a summary of the rest; the database keeps every message.
import { ImproperlyConfigured } from '@ghuri/core'
import type { ModelMessage } from 'ai'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  Agent,
  ConversationSummary,
  createConversation,
  cutIndex,
  type HistoryOptions,
  loadMessages,
  Message,
  OMITTED_RESULT_NOTE,
  omitOldToolResults,
  SUMMARY_HEADING,
  saveMessages,
  tool,
  Usage,
} from '../src/index'
import { backends, makeUser, useHarness } from './helpers'
import { scriptedModel } from './mock'

/** An agent whose model records every prompt it gets and answers `reply-<n>`. */
function recordingAgent(history: HistoryOptions | false | undefined, extra: Partial<Agent> = {}) {
  const prompts: any[][] = []
  let n = 0
  const answer = (prompt: any[]) => {
    prompts.push(prompt)
    return [{ type: 'text' as const, text: `reply-${++n}` }]
  }
  class Chat extends Agent {
    static override agentName = 'chat'
    override permissionClasses = []
    override model = scriptedModel(Array.from({ length: 50 }, () => answer))
    override history = history
  }
  return { agent: Object.assign(new Chat(), extra), prompts }
}

/** The user / assistant texts of a prompt, without the system message. */
function texts(prompt: any[]): string[] {
  return prompt
    .filter((m) => m.role !== 'system')
    .map((m) =>
      typeof m.content === 'string'
        ? m.content
        : m.content.map((p: any) => p.text ?? `${p.type}:${p.toolName ?? ''}`).join('|'),
    )
}

function system(prompt: any[]): string {
  return prompt
    .filter((m) => m.role === 'system')
    .map((m) => m.content)
    .join('\n')
}

for (const using of backends) {
  describe(`long conversations (${using})`, () => {
    const h = useHarness(() => ({ using }))
    afterEach(() => {
      ;(h.ctx.settings as any).AGENTS = {}
      vi.restoreAllMocks()
    })

    async function chat(agent: Agent, user: any, messages: string[]) {
      let conversationId: string | undefined
      for (const m of messages) {
        const r = await agent.run(m, { user, ...(conversationId ? { conversationId } : {}) })
        conversationId = r.conversationId
      }
      return conversationId!
    }

    it('sends every message without limits', async () => {
      const alice = await makeUser('alice')
      const { agent, prompts } = recordingAgent(undefined)
      await chat(agent, alice, ['one', 'two', 'three', 'four'])
      expect(texts(prompts[3])).toEqual(['one', 'reply-1', 'two', 'reply-2', 'three', 'reply-3', 'four'])
    })

    it('cuts the oldest turns down to half of maxMessages, records the cut, and keeps every message stored', async () => {
      const alice = await makeUser('alice')
      const { agent, prompts } = recordingAgent({ maxMessages: 4 })
      const id = await chat(agent, alice, ['one', 'two', 'three', 'four', 'five'])
      // Turn 3 has 4 stored messages: fits. Turn 4 has 6: cut down to 2 (half of 4), at a user message.
      expect(texts(prompts[2])).toEqual(['one', 'reply-1', 'two', 'reply-2', 'three'])
      expect(texts(prompts[3])).toEqual(['three', 'reply-3', 'four'])
      // Turn 5: 4 stored messages after the cut, which fits: the cut does not move (a stable prompt prefix).
      expect(texts(prompts[4])).toEqual(['three', 'reply-3', 'four', 'reply-4', 'five'])
      const cuts: ConversationSummary[] = await ConversationSummary.objects.filter({ conversation: id })
      expect(cuts).toHaveLength(1)
      expect(cuts[0].content).toBe('')
      const all = await loadMessages(id)
      expect(all).toHaveLength(10)
      const reply2 = (await Message.objects.filter({ conversation: id }).orderBy('id'))[3]
      expect(Number(cuts[0].throughMessage)).toBe(Number(reply2.pk))
    })

    it('summarizes what is cut with the summary model and adds the summary to the instructions', async () => {
      const alice = await makeUser('alice')
      const summaryPrompts: string[] = []
      const summarizer = scriptedModel(
        Array.from({ length: 5 }, (_, i) => (prompt: any[]) => {
          summaryPrompts.push(JSON.stringify(prompt))
          return [{ type: 'text' as const, text: `SUMMARY-${i + 1}` }]
        }),
      )
      const { agent, prompts } = recordingAgent({ maxMessages: 4, summarize: { model: summarizer } })
      ;(agent as any).instructions = 'Be brief.'
      const id = await chat(agent, alice, ['one', 'two', 'three', 'four', 'five', 'six'])
      expect(system(prompts[3])).toBe(`Be brief.\n\n${SUMMARY_HEADING}\nSUMMARY-1`)
      expect(summaryPrompts[0]).toContain('User: one')
      expect(summaryPrompts[0]).toContain('Assistant: reply-2')
      expect(summaryPrompts[0]).not.toContain('three')
      // Turn 6: a second cut; the summarizer gets the first summary and only the newly cut messages.
      expect(system(prompts[5])).toContain('SUMMARY-2')
      expect(summaryPrompts[1]).toContain('SUMMARY-1')
      expect(summaryPrompts[1]).toContain('User: three')
      expect(summaryPrompts[1]).not.toContain('User: one')
      const cuts: any[] = await ConversationSummary.objects.filter({ conversation: id }).orderBy('id')
      expect(cuts.map((c) => [c.content, c.model, c.inputTokens, c.outputTokens])).toEqual([
        ['SUMMARY-1', 'mock:mock-model', 10, 5],
        ['SUMMARY-2', 'mock:mock-model', 10, 5],
      ])
    })

    it('counts the summarizer tokens towards the usage limits, not as a run', async () => {
      ;(h.ctx.settings as any).AGENTS = { USAGE_LIMITS: { user: { day: 100_000 } } }
      const alice = await makeUser('alice')
      const { agent } = recordingAgent({ maxMessages: 4, summarize: true })
      await chat(agent, alice, ['one', 'two', 'three', 'four'])
      const day: any = await Usage.objects.get({ scope: 'user', period: 'day' })
      // 4 runs and 1 summary, 15 tokens each (the mock's usage).
      expect([Number(day.runs), Number(day.totalTokens)]).toEqual([4, 5 * 15])
    })

    it('runs on when the summarizer fails: the oldest turns are left out, and no cut is saved', async () => {
      const alice = await makeUser('alice')
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const broken = scriptedModel([[{ type: 'throw', error: new Error('summarizer down') }]])
      const { agent, prompts } = recordingAgent({ maxMessages: 4, summarize: { model: broken } })
      const id = await chat(agent, alice, ['one', 'two', 'three', 'four'])
      expect(texts(prompts[3])).toEqual(['three', 'reply-3', 'four'])
      expect(system(prompts[3])).not.toContain(SUMMARY_HEADING)
      expect(await ConversationSummary.objects.filter({ conversation: id }).count()).toBe(0)
      expect(String(warn.mock.calls[0][0])).toMatch(/summarizing conversation .* failed.*summarizer down/)
    })

    it('never separates a tool call from its result, and keeps the last turn whole', async () => {
      const alice = await makeUser('alice')
      const conv = await createConversation('chat', alice)
      const call = (i: number): ModelMessage[] => [
        { role: 'user', content: `q${i}` },
        {
          role: 'assistant',
          content: [{ type: 'tool-call', toolCallId: `c${i}`, toolName: 'lookup', input: { i } }],
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: `c${i}`,
              toolName: 'lookup',
              output: { type: 'json', value: { i } },
            },
          ],
        },
        { role: 'assistant', content: `a${i}` },
      ]
      await saveMessages(conv, [...call(1), ...call(2), ...call(3)])
      const { agent, prompts } = recordingAgent({ maxMessages: 2 })
      ;(agent as any).tools = { lookup: tool({ description: 'Look up', execute: async () => 'x' }) }
      await agent.run('q4', { user: alice, conversationId: String(conv.pk) })
      // Over the limit even after cutting to the last turn: that turn is sent whole.
      expect(texts(prompts[0])).toEqual(['q3', 'tool-call:lookup', 'tool-result:lookup', 'a3', 'q4'])
    })

    it('limits by estimated tokens with maxTokens', async () => {
      const alice = await makeUser('alice')
      const { agent, prompts } = recordingAgent({ maxTokens: 60 })
      const long = 'x'.repeat(100) // ~ 25 + 4 tokens as stored
      await chat(agent, alice, [long, 'two', 'three'])
      expect(texts(prompts[1])).toEqual([long, 'reply-1', 'two'])
      expect(texts(prompts[2])).toEqual(['two', 'reply-2', 'three'])
    })

    it('replaces large tool results of older turns with a note (keepToolResults), and keeps the stored ones', async () => {
      const alice = await makeUser('alice')
      const big = { rows: Array.from({ length: 40 }, (_, i) => ({ id: i, name: `row ${i}` })) }
      const conv = await createConversation('chat', alice)
      const turn = (i: number): ModelMessage[] => [
        { role: 'user', content: `q${i}` },
        {
          role: 'assistant',
          content: [{ type: 'tool-call', toolCallId: `c${i}`, toolName: 'list', input: {} }],
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: `c${i}`,
              toolName: 'list',
              output: { type: 'json', value: big },
            },
            {
              type: 'tool-result',
              toolCallId: `e${i}`,
              toolName: 'list',
              output: { type: 'error-text', value: 'x'.repeat(300) },
            },
          ],
        },
        { role: 'assistant', content: `a${i}` },
      ]
      await saveMessages(conv, [...turn(1), ...turn(2)])
      const { agent, prompts } = recordingAgent({ keepToolResults: 1 })
      await agent.run('q3', { user: alice, conversationId: String(conv.pk) })
      const outputs = prompts[0]
        .filter((m: any) => m.role === 'tool')
        .flatMap((m: any) => m.content.map((p: any) => [p.output.type, p.output.value]))
      expect(outputs[0]).toEqual(['text', OMITTED_RESULT_NOTE])
      expect(outputs[1][0]).toBe('error-text') // errors stay
      expect(outputs[2]).toEqual(['json', big]) // the last turn keeps its results
      expect(JSON.stringify(await loadMessages(conv))).toContain('row 39') // stored unchanged
    })

    it('uses AGENTS.HISTORY by default, and history = false sends everything', async () => {
      ;(h.ctx.settings as any).AGENTS = { HISTORY: { maxMessages: 2 } }
      const alice = await makeUser('alice')
      const a = recordingAgent(undefined)
      await chat(a.agent, alice, ['one', 'two'])
      expect(texts(a.prompts[1])).toEqual(['one', 'reply-1', 'two'])
      await chat(a.agent, alice, ['x', 'y', 'z'])
      expect(texts(a.prompts[4])).toEqual(['y', 'reply-4', 'z'])
      const b = recordingAgent(false)
      await chat(b.agent, alice, ['one', 'two', 'three'])
      expect(texts(b.prompts[2])).toHaveLength(5)
    })

    it('refuses bad options when a run starts', async () => {
      const alice = await makeUser('alice')
      for (const bad of [
        { maxMessages: 0 },
        { maxTokens: 1.5 },
        { keepToolResults: -1 },
        { summarize: true },
      ]) {
        const { agent } = recordingAgent(bad as HistoryOptions)
        await expect(agent.run('hi', { user: alice })).rejects.toBeInstanceOf(ImproperlyConfigured)
      }
    })
  })
}

describe('history helpers', () => {
  const stored = (roles: string[], size = 10) => ({
    messages: roles.map((role) => ({ role, content: 'x' }) as ModelMessage),
    ids: roles.map((_, i) => i + 1),
    sizes: roles.map(() => size),
  })

  it('cutIndex cuts only at user messages, to half the limit', () => {
    const h = stored(['user', 'assistant', 'tool', 'assistant', 'user', 'assistant', 'user', 'assistant'])
    expect(cutIndex(h, { maxMessages: 8 })).toBe(0)
    expect(cutIndex(h, { maxMessages: 6 })).toBe(6) // half of 6 = 3: from index 6 (2 messages)
    expect(cutIndex(h, { maxMessages: 7 })).toBe(6)
    expect(cutIndex(stored(['user', 'assistant', 'tool', 'assistant']), { maxMessages: 1 })).toBe(0)
  })

  it('omitOldToolResults copies, and leaves short results alone', () => {
    const msgs: ModelMessage[] = [
      { role: 'user', content: 'a' },
      {
        role: 'tool',
        content: [
          { type: 'tool-result', toolCallId: '1', toolName: 't', output: { type: 'text', value: 'short' } },
        ],
      },
      { role: 'user', content: 'b' },
    ]
    expect(omitOldToolResults(msgs, 1)).toEqual(msgs)
  })
})
