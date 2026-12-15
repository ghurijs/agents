// Long conversations: how much stored history a run sends to the model. The messages stay in the database; a
// `ConversationSummary` row records where the history now starts (and, with `summarize`, what came before).
import { ImproperlyConfigured } from '@ghuri/core'
import type { LanguageModel, ModelMessage } from 'ai'
import type { Conversation } from './models'
import { ConversationSummary, Message } from './models'

/** `summarize` options: which model writes the summary, and how. */
export interface SummarizeOptions {
  /** Model for summaries, `'provider:model-id'` or an AI SDK model (default: the agent's model). */
  model?: string | LanguageModel
  /** Instructions for the summarizer (default: `DEFAULT_SUMMARY_INSTRUCTIONS`). */
  instructions?: string
}

/**
 * How much of a stored conversation a run sends (`agent.history`, `AGENTS.HISTORY`). Without limits every message is
 * sent. When the history goes over a limit, the oldest whole turns (a user message and the answers after it) are cut
 * until it is down to half the limit, so the cut moves rarely and a cached prompt prefix keeps working between cuts.
 */
export interface HistoryOptions {
  /** Send at most this many stored messages. */
  maxMessages?: number
  /** Send about this many tokens of stored history at most (estimated at 4 characters per token). */
  maxTokens?: number
  /**
   * Summarize what is cut instead of dropping it: the summary is added to the instructions. `true` uses the
   * agent's model. Its tokens count towards `AGENTS.USAGE_LIMITS`.
   */
  summarize?: boolean | SummarizeOptions
  /**
   * Keep the full tool results of only the last this many turns; older large results are replaced by a short note.
   * The model still sees which tools were called with which arguments.
   */
  keepToolResults?: number
}

export const DEFAULT_SUMMARY_INSTRUCTIONS =
  'You summarize the earlier part of a conversation between a user and an AI assistant, for the assistant, who will ' +
  'continue it without seeing those messages. Keep what it needs: facts, decisions, names, ids, numbers, dates, what ' +
  'the tools returned that still matters, open questions and tasks, and the user’s preferences. Leave out small talk. ' +
  'Write plain sentences in the language of the conversation, at most 300 words. Answer with the summary only.'

/** What replaces an old, large tool result under `keepToolResults`. */
export const OMITTED_RESULT_NOTE = 'Result omitted to save context (older turn).'

/** The heading of a summary in the instructions. */
export const SUMMARY_HEADING =
  'Summary of the earlier part of this conversation (those messages are not shown):'

/** Checked history options of an agent (`false`: send everything), or undefined. */
export function resolveHistoryOptions(
  own: HistoryOptions | false | undefined,
  fallback: HistoryOptions | undefined,
  where: string,
): HistoryOptions | undefined {
  if (own === false) return undefined
  const opts = own ?? fallback
  if (!opts) return undefined
  for (const key of ['maxMessages', 'maxTokens', 'keepToolResults'] as const) {
    const v = opts[key]
    if (v !== undefined && !(Number.isInteger(v) && v > 0)) {
      throw new ImproperlyConfigured(`${where}.${key} must be a positive integer (got ${String(v)}).`)
    }
  }
  if (opts.summarize && opts.maxMessages === undefined && opts.maxTokens === undefined) {
    throw new ImproperlyConfigured(
      `${where}.summarize needs maxMessages or maxTokens: nothing is ever cut without them.`,
    )
  }
  return opts
}

/** A conversation's stored history as runs see it: the messages after its last cut, and that cut's summary. */
export interface StoredHistory {
  messages: ModelMessage[]
  /** `Message.id` of each message. */
  ids: number[]
  /** Stored length of each message's content (for token estimates). */
  sizes: number[]
  /** The last cut (undefined: none yet). */
  cut?: ConversationSummary
}

/** Load the history a run continues from: the messages after the conversation's last cut, oldest first. */
export async function loadHistory(conversation: Conversation | string): Promise<StoredHistory> {
  const id = typeof conversation === 'string' ? conversation : String(conversation.pk)
  const cut = (await ConversationSummary.objects
    .filter({ conversation: id })
    .orderBy('-throughMessage', '-id')
    .first()) as ConversationSummary | null
  const rows = await Message.objects
    .filter({ conversation: id, ...(cut ? { id__gt: cut.throughMessage } : {}) })
    .orderBy('id')
  return {
    messages: rows.map((r) => r.toModelMessage()),
    ids: rows.map((r) => Number(r.pk)),
    sizes: rows.map((r) => (r.content ?? '').length),
    ...(cut ? { cut } : {}),
  }
}

/** Estimated tokens of a stored message: 4 characters per token, plus a few for the role and framing. */
export function estimateTokens(size: number): number {
  return Math.ceil(size / 4) + 4
}

/**
 * Where to cut `history` so it fits `opts` (an index into it; 0: nothing to cut). Only at the start of a user turn,
 * so every tool call keeps its result, and never inside the last turn. A history over a limit is cut down to half of
 * it, so the next cut comes later.
 */
export function cutIndex(history: StoredHistory, opts: HistoryOptions): number {
  const n = history.messages.length
  const tokensFrom = (i: number) => {
    let t = 0
    for (let k = i; k < n; k++) t += estimateTokens(history.sizes[k])
    return t
  }
  const fits = (i: number, share: number) =>
    (opts.maxMessages === undefined || n - i <= Math.max(1, Math.floor(opts.maxMessages * share))) &&
    (opts.maxTokens === undefined || tokensFrom(i) <= Math.max(1, Math.floor(opts.maxTokens * share)))
  if (fits(0, 1)) return 0
  const starts: number[] = []
  for (let i = 1; i < n; i++) if (history.messages[i].role === 'user') starts.push(i)
  if (!starts.length) return 0
  return starts.find((i) => fits(i, 0.5)) ?? starts[starts.length - 1]
}

/** Indexes of the messages that start a user turn. */
function turnStarts(messages: ReadonlyArray<ModelMessage>): number[] {
  const out: number[] = []
  messages.forEach((m, i) => {
    if (m.role === 'user') out.push(i)
  })
  return out
}

const KEPT_OUTPUTS = new Set(['execution-denied', 'error-text', 'error-json'])

/**
 * `messages` with the large tool results of all but the last `keep` user turns replaced by `OMITTED_RESULT_NOTE`
 * (copies; the stored messages are unchanged). Errors, denials and short results stay.
 */
export function omitOldToolResults(messages: ModelMessage[], keep: number): ModelMessage[] {
  const starts = turnStarts(messages)
  if (starts.length <= keep) return messages
  const before = starts[starts.length - keep]
  return messages.map((m, i) => {
    if (i >= before || m.role !== 'tool' || !Array.isArray(m.content)) return m
    let changed = false
    const content = m.content.map((part: any) => {
      if (part.type !== 'tool-result' || !part.output || KEPT_OUTPUTS.has(part.output.type)) return part
      if (JSON.stringify(part.output).length <= 200) return part
      changed = true
      return { ...part, output: { type: 'text', value: OMITTED_RESULT_NOTE } }
    })
    return changed ? ({ ...m, content } as ModelMessage) : m
  })
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function partText(part: any): string {
  switch (part?.type) {
    case 'text':
      return part.text ?? ''
    case 'reasoning':
      return ''
    case 'tool-call':
      return `[called ${part.toolName} with ${clip(JSON.stringify(part.input ?? null), 500)}]`
    case 'tool-result': {
      const out = part.output
      const value = out && 'value' in out ? out.value : out
      return `[${part.toolName} returned ${clip(typeof value === 'string' ? value : JSON.stringify(value ?? null), 1000)}]`
    }
    case 'tool-approval-request':
      return '[asked the user to approve a tool call]'
    case 'tool-approval-response':
      return `[the user ${part.approved ? 'approved' : 'denied'} a tool call]`
    case 'file':
    case 'image':
      return `[${part.type}${part.mediaType ? ` ${part.mediaType}` : ''}]`
    default:
      return ''
  }
}

const SPEAKERS: Record<string, string> = {
  user: 'User',
  assistant: 'Assistant',
  tool: 'Tool',
  system: 'System',
}

/** A plain-text transcript of `messages` for the summarizer (tool inputs and results clipped). */
export function transcript(messages: ReadonlyArray<ModelMessage>): string {
  const lines: string[] = []
  for (const m of messages) {
    const content = m.content as unknown
    const text =
      typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content.map(partText).filter(Boolean).join(' ')
          : ''
    if (text.trim()) lines.push(`${SPEAKERS[m.role] ?? m.role}: ${text.trim()}`)
  }
  return lines.join('\n\n')
}

/** The summarizer's prompt: the previous summary (if any) and the messages it now has to cover. */
export function summaryPrompt(previous: string, messages: ReadonlyArray<ModelMessage>): string {
  const parts: string[] = []
  if (previous.trim()) parts.push(`Summary so far:\n${previous.trim()}`)
  parts.push(`${previous.trim() ? 'Messages after that' : 'Conversation'}:\n${transcript(messages)}`)
  parts.push(previous.trim() ? 'Write the updated summary.' : 'Write the summary.')
  return parts.join('\n\n')
}
