// Saved history replays byte for byte (#19): message content is stored as JSON text, not jsonb.
import { connections } from '@ghuri/orm'
import { migrate } from '@ghuri/orm/migrations'
import type { ModelMessage } from 'ai'
import { describe, expect, it } from 'vitest'
import { Agent, Conversation, createConversation, loadMessages, Message, saveMessages } from '../src/index'
import { backends, makeUser, useHarness } from './helpers'
import { scriptedModel } from './mock'

// Keys deliberately out of order: jsonb would sort them (shorter keys first).
const toolMessage: ModelMessage = {
  role: 'tool',
  content: [
    {
      type: 'tool-result',
      toolCallId: 'call_1',
      toolName: 'orders_list',
      output: { type: 'json', value: { results: [{ zeta: 1, alpha: 2, id: 3 }], count: 1 } },
    },
  ],
}
const assistantMessage: ModelMessage = {
  role: 'assistant',
  content: [
    {
      type: 'reasoning',
      text: 'Look the orders up.',
      providerOptions: { anthropic: { signature: 'sig-abc' } },
    },
    { type: 'tool-call', toolCallId: 'call_1', toolName: 'orders_list', input: { search: 'A', limit: 5 } },
  ],
}

for (const using of backends) {
  describe(`saved history (${using})`, () => {
    const h = useHarness(() => ({ using }))

    it('loads messages that serialize exactly like the ones saved', async () => {
      const alice = await makeUser('alice')
      const conv = await createConversation('orders', alice)
      const sent: ModelMessage[] = [{ role: 'user', content: 'orders?' }, assistantMessage, toolMessage]
      await saveMessages(conv, sent)
      const loaded = await loadMessages(conv)
      expect(JSON.stringify(loaded)).toBe(JSON.stringify(sent))
      const row: any = await Message.objects.filter({ conversation: String(conv.pk), role: 'tool' }).first()
      expect(row.content).toBe(JSON.stringify(toolMessage.content))
      expect(row.toModelMessage()).toEqual(toolMessage)
    })

    it('a continued run sends the earlier turn to the model unchanged', async () => {
      const alice = await makeUser('alice')
      const prompts: any[] = []
      class Replay extends Agent {
        static override agentName = 'orders'
        override permissionClasses = []
        override model = scriptedModel([
          (prompt) => {
            prompts.push(prompt)
            return [{ type: 'text', text: 'ok' }]
          },
        ])
      }
      const conv = await createConversation('orders', alice)
      await saveMessages(conv, [{ role: 'user', content: 'orders?' }, assistantMessage, toolMessage])
      await new Replay().run('and now?', { user: alice, conversationId: String(conv.pk) })
      const tool = prompts[0].find((m: any) => m.role === 'tool')
      expect(JSON.stringify(tool.content[0].output)).toBe(
        JSON.stringify((toolMessage.content[0] as any).output),
      )
    })

    it('0006_message_text reverses even with rows that are not JSON (review #11)', async () => {
      const conn = await connections.get()
      try {
        const conv: any = await Conversation.objects.create({ agent: 'raw' } as any)
        await Message.objects.create({ conversation: conv, role: 'user', content: 'not json' } as any)
        await Message.objects.create({ conversation: conv, role: 'user', content: '{"a":1}' } as any)
        await migrate({ appLabel: 'agents', target: '0005_cache_cost', connection: conn, skipSignals: true })
        await migrate({ appLabel: 'agents', connection: conn, skipSignals: true })
        expect((await loadMessages(String(conv.pk))).map((m) => m.content)).toEqual(['not json', { a: 1 }])
      } finally {
        await migrate({ appLabel: 'agents', connection: conn, skipSignals: true })
      }
    })

    it('0006_message_text keeps the content of existing rows', async () => {
      const conn = await connections.get()
      await migrate({ appLabel: 'agents', target: '0005_cache_cost', connection: conn, skipSignals: true })
      try {
        const conv: any = await Conversation.objects.create({ agent: 'legacy' } as any)
        const json = '[{"type":"text","text":"Hello"}]'
        const insert = (role: string, content: string) =>
          conn.execute(
            `INSERT INTO agents_message (conversation_id, role, content, created_at) VALUES (${
              h.db.using === 'sqlite' ? '?, ?, ?, ?' : '$1, $2, $3, $4'
            })`,
            [String(conv.pk), role, content, new Date().toISOString()],
          )
        await insert('user', '"Hi there"')
        await insert('assistant', json)
        await migrate({ appLabel: 'agents', connection: conn, skipSignals: true })
        const history = await loadMessages(String(conv.pk))
        expect(history).toEqual([
          { role: 'user', content: 'Hi there' },
          { role: 'assistant', content: [{ type: 'text', text: 'Hello' }] },
        ])
      } finally {
        await migrate({ appLabel: 'agents', connection: conn, skipSignals: true })
      }
    })
  })
}
