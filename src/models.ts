import {
  BigIntegerField,
  BooleanField,
  CASCADE,
  CharField,
  DateField,
  DateTimeField,
  DecimalField,
  ForeignKey,
  getSwappableModel,
  JSONField,
  type Manager,
  Model,
  type ModelClass,
  PositiveBigIntegerField,
  PositiveIntegerField,
  SET_NULL,
  TextField,
  UUIDField,
} from '@ghuri/orm'
import type { ModelMessage } from 'ai'

/** The (swappable) user model: `AUTH_USER_MODEL`, default `auth.User`. Resolved lazily. */
function userModel(): ModelClass {
  return getSwappableModel('AUTH_USER_MODEL', 'auth.User')
}

/** Default of `AGENTS.CONVERSATION_MODEL`. */
export const DEFAULT_CONVERSATION_MODEL = 'agents.Conversation'

/**
 * The active conversation model (`AGENTS.CONVERSATION_MODEL`, default `agents.Conversation`). Use it instead of
 * importing `Conversation` in code that should follow a swapped model.
 */
export function getConversationModel(): ConversationModelClass {
  return getSwappableModel('AGENTS.CONVERSATION_MODEL', DEFAULT_CONVERSATION_MODEL) as ConversationModelClass
}

function newConversationId(): string {
  return crypto.randomUUID()
}

function emptyMetadata(): Record<string, unknown> {
  return {}
}

function newRunId(): string {
  return crypto.randomUUID()
}

function emptyList(): unknown[] {
  return []
}

/**
 * The fields of a conversation, for a project's own conversation model (`AGENTS.CONVERSATION_MODEL`):
 *
 * ```ts
 * export class Conversation extends StoreModel({ ...conversationFields }) {
 *   static Meta = { ordering: ['-updatedAt'] }
 * }
 * ```
 */
export const conversationFields = {
  id: new UUIDField({ primaryKey: true, default: newConversationId, editable: false }),
  user: new ForeignKey(userModel, {
    null: true,
    blank: true,
    onDelete: CASCADE,
    relatedName: 'agentConversations',
  }),
  agent: new CharField({ maxLength: 100, dbIndex: true }),
  title: new CharField({ maxLength: 200, blank: true, default: '' }),
  metadata: new JSONField({ default: emptyMetadata, blank: true }),
  createdAt: new DateTimeField({ autoNowAdd: true }),
  updatedAt: new DateTimeField({ autoNow: true }),
}

/** Abstract base with `conversationFields` (Django's abstract models): `class Conversation extends AbstractConversation`. */
export class AbstractConversation extends Model(conversationFields) {
  static Meta = { abstract: true, ordering: ['-updatedAt'], verboseName: 'conversation' }

  toString(): string {
    return this.title || String(this.id)
  }
}

/** What agents need from a conversation model: `conversationFields` and a manager. */
export type ConversationModelClass = ModelClass<AbstractConversation> & {
  objects: Manager<AbstractConversation>
}

/**
 * A chat thread between a user and one agent (table `agents_conversation`). Swappable: set
 * `AGENTS.CONVERSATION_MODEL` to use your own model (e.g. a tenant-scoped one) instead.
 */
export class Conversation extends Model(conversationFields) {
  declare static objects: Manager<Conversation>
  static Meta = {
    appLabel: 'agents',
    ordering: ['-updatedAt'],
    verboseName: 'conversation',
    swappable: 'AGENTS.CONVERSATION_MODEL',
  }

  toString(): string {
    return this.title || String(this.id)
  }
}

/** Relation target of `Message` / `Run`: the active conversation model, typed as the default one. */
const conversationModel = getConversationModel as unknown as () => typeof Conversation

/** Roles stored in `Message.role` (AI SDK model message roles). */
export const MESSAGE_ROLES = ['system', 'user', 'assistant', 'tool'] as const
export type MessageRole = (typeof MESSAGE_ROLES)[number]

/** `JSON.parse` of a stored message content; text that is not JSON is returned as it is. */
export function parseContent(text: unknown): unknown {
  if (typeof text !== 'string') return text ?? null
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

/**
 * One AI SDK model message of a conversation (table `agents_message`). `content` is the message content serialized
 * as JSON text (a string, or parts: text, reasoning, tool calls with their inputs, tool results / errors). Text, not
 * `jsonb`: a replayed message must serialize byte for byte as it was sent (provider signatures on thinking blocks and
 * prompt-cache hits depend on it), and `jsonb` reorders object keys. `message.parts()` / `toModelMessage()` parse it.
 */
export class Message extends Model({
  conversation: new ForeignKey(conversationModel, { onDelete: CASCADE, relatedName: 'messages' }),
  role: new CharField({ maxLength: 20, choices: MESSAGE_ROLES.map((r) => [r, r] as [string, string]) }),
  content: new TextField({ null: true, blank: true }),
  /**
   * The run that saved the message (`AgentRunContext.runId`). A background job keeps one id across its attempts,
   * so a retry finds what its own failed attempt saved.
   */
  runId: new UUIDField({ null: true, blank: true, dbIndex: true, editable: false }),
  createdAt: new DateTimeField({ autoNowAdd: true }),
}) {
  declare static objects: Manager<Message>
  declare conversationId: string
  static Meta = { appLabel: 'agents', ordering: ['id'], verboseName: 'message' }

  /** The parsed content: a string, or the message parts. */
  parts(): unknown {
    return parseContent(this.content)
  }

  /** The AI SDK model message (`{ role, content }`). */
  toModelMessage(): ModelMessage {
    return { role: this.role, content: this.parts() } as ModelMessage
  }
}

/** `ToolApproval.state` values. */
export const TOOL_APPROVAL_STATES = ['claimed', 'done', 'closed'] as const
export type ToolApprovalState = (typeof TOOL_APPROVAL_STATES)[number]

/**
 * A decision on a tool call that needed approval (table `agents_toolapproval`): who decided, when, and how. The unique
 * `approvalId` makes a decision single-use: two concurrent resumes, or a resume racing a new message, cannot both
 * claim the same approval.
 */
export class ToolApproval extends Model({
  conversation: new ForeignKey(conversationModel, { onDelete: CASCADE, relatedName: 'toolApprovals' }),
  approvalId: new CharField({ maxLength: 200, unique: true }),
  toolCallId: new CharField({ maxLength: 200 }),
  toolName: new CharField({ maxLength: 200, blank: true, default: '' }),
  approved: new BooleanField({ default: false }),
  reason: new TextField({ blank: true, default: '' }),
  /**
   * `claimed`: decided, the call's result not saved yet; `done`: the result is (being) saved by the run that decided;
   * `closed`: given an "outcome unknown" (or denied) result because that run died. Moved by conditional updates, so
   * exactly one result is saved per call.
   */
  state: new CharField({
    maxLength: 10,
    choices: TOOL_APPROVAL_STATES.map((s) => [s, s] as [string, string]),
    default: 'claimed',
  }),
  /** When `state` left `claimed`. */
  resolvedAt: new DateTimeField({ null: true, blank: true }),
  /** The run that took the decision (`Message.runId` of its messages). */
  runId: new UUIDField({ null: true, blank: true, editable: false }),
  decidedAt: new DateTimeField({ autoNowAdd: true }),
}) {
  declare static objects: Manager<ToolApproval>
  declare conversationId: string
  static Meta = { appLabel: 'agents', ordering: ['-decidedAt'], verboseName: 'tool approval' }

  toString(): string {
    return `${this.toolName} ${this.approved ? 'approved' : 'denied'} (${this.approvalId})`
  }
}

/** `Run.status` values. */
export const RUN_STATUSES = ['ok', 'error'] as const
export type RunStatus = (typeof RUN_STATUSES)[number]

/**
 * One agent run (table `agents_run`): the model, token usage, tool calls, outcome and timing. Written only when
 * `AGENTS.TRACE_RUNS` is on; the base for usage reports, evals and comparing models.
 */
export class Run extends Model({
  id: new UUIDField({ primaryKey: true, default: newRunId, editable: false }),
  agent: new CharField({ maxLength: 100, dbIndex: true }),
  /** `'<provider>:<model-id>'` as the agent named it. */
  model: new CharField({ maxLength: 200, blank: true, default: '' }),
  conversation: new ForeignKey(conversationModel, {
    null: true,
    blank: true,
    onDelete: SET_NULL,
    relatedName: 'runs',
  }),
  user: new ForeignKey(userModel, { null: true, blank: true, onDelete: SET_NULL, relatedName: 'agentRuns' }),
  status: new CharField({ maxLength: 10, choices: RUN_STATUSES.map((r) => [r, r] as [string, string]) }),
  finishReason: new CharField({ maxLength: 30, blank: true, default: '' }),
  steps: new PositiveIntegerField({ default: 0 }),
  inputTokens: new PositiveIntegerField({ null: true, blank: true }),
  outputTokens: new PositiveIntegerField({ null: true, blank: true }),
  cachedInputTokens: new PositiveIntegerField({ null: true, blank: true }),
  /** Input tokens written to the prompt cache. */
  cacheWriteTokens: new PositiveIntegerField({ null: true, blank: true }),
  /** US dollars at `AGENTS.PRICES` (null without a price for the model). */
  cost: new DecimalField({ maxDigits: 16, decimalPlaces: 8, null: true, blank: true }),
  /** Usage and cost of every model call: `[{ step, model, usage, finishReason, cost }]`. */
  stepUsage: new JSONField({ default: emptyList, blank: true }),
  /** The AI SDK usage object as reported by the provider. */
  usage: new JSONField({ null: true, blank: true }),
  /** `[{ toolName, input, error? }]` (outputs are left out; they can be large). */
  toolCalls: new JSONField({ default: emptyList, blank: true }),
  /** The run's messages (input and response), with `AGENTS.TRACE_RUNS: { messages: true }` only. */
  messages: new JSONField({ null: true, blank: true }),
  /** Carried request context (`{ tenant: '42' }`). */
  context: new JSONField({ default: emptyMetadata, blank: true }),
  error: new TextField({ blank: true, default: '' }),
  durationMs: new PositiveIntegerField({ null: true, blank: true }),
  createdAt: new DateTimeField({ autoNowAdd: true, dbIndex: true }),
}) {
  declare static objects: Manager<Run>
  static Meta = { appLabel: 'agents', ordering: ['-createdAt'], verboseName: 'run' }

  toString(): string {
    return `${this.agent} ${this.status} (${String(this.id)})`
  }
}

/**
 * Where a long conversation's history starts for the model (table `agents_conversationsummary`): runs send only the
 * messages after `throughMessage`, with `content` (a summary of everything up to it, possibly empty) added to the
 * instructions. Written when a run's history goes over the agent's `history` limits; the messages themselves stay.
 */
export class ConversationSummary extends Model({
  conversation: new ForeignKey(conversationModel, { onDelete: CASCADE, relatedName: 'summaries' }),
  /** Id of the last message the cut covers: runs load the messages after it. */
  throughMessage: new BigIntegerField(),
  /** Summary of the conversation up to `throughMessage` ('' when the agent does not summarize). */
  content: new TextField({ blank: true, default: '' }),
  /** `'<provider>:<model-id>'` that wrote the summary ('' without one). */
  model: new CharField({ maxLength: 200, blank: true, default: '' }),
  inputTokens: new PositiveIntegerField({ null: true, blank: true }),
  outputTokens: new PositiveIntegerField({ null: true, blank: true }),
  createdAt: new DateTimeField({ autoNowAdd: true }),
}) {
  declare static objects: Manager<ConversationSummary>
  declare conversationId: string
  static Meta = { appLabel: 'agents', ordering: ['-id'], verboseName: 'conversation summary' }

  toString(): string {
    return `${String(this.conversationId)} through message ${this.throughMessage}`
  }
}

/**
 * The turn a conversation is answering (table `agents_conversationturn`, one row per conversation): which run holds
 * it and until when. A run takes the turn before it reads the history and renews it while it lives; a second turn
 * started meanwhile gets `ConversationBusy`. A run that died frees it when `expiresAt` passes.
 */
export class ConversationTurn extends Model({
  conversation: new ForeignKey(conversationModel, { onDelete: CASCADE, relatedName: 'turns', unique: true }),
  runId: new UUIDField(),
  startedAt: new DateTimeField(),
  /** The lease: renewed while the run lives. */
  expiresAt: new DateTimeField(),
  /** When the run finished (null while it runs). */
  finishedAt: new DateTimeField({ null: true, blank: true }),
  /** The run's UI stream is being recorded in `StreamChunk` (a client can resume it). */
  resumable: new BooleanField({ default: false }),
}) {
  declare static objects: Manager<ConversationTurn>
  declare conversationId: string
  static Meta = { appLabel: 'agents', verboseName: 'conversation turn' }

  toString(): string {
    return `${String(this.conversationId)} (${String(this.runId)})`
  }
}

/**
 * Recorded UI message stream chunks of a run (table `agents_streamchunk`), so a client that lost its stream can resume
 * it (`GET <name>/chat/<conversationId>/stream`). `data` is a JSON array of chunks; the row with `last` ends the run's
 * stream. A conversation's rows are deleted when its next turn starts.
 */
export class StreamChunk extends Model({
  conversation: new ForeignKey(conversationModel, { onDelete: CASCADE, relatedName: 'streamChunks' }),
  runId: new UUIDField({ dbIndex: true }),
  seq: new PositiveIntegerField(),
  data: new TextField(),
  last: new BooleanField({ default: false }),
  createdAt: new DateTimeField({ autoNowAdd: true }),
}) {
  declare static objects: Manager<StreamChunk>
  declare conversationId: string
  static Meta = {
    appLabel: 'agents',
    ordering: ['runId', 'seq'],
    verboseName: 'stream chunk',
    uniqueTogether: [['runId', 'seq']],
  }
}

/** `Usage.scope` values: who a run counts against. */
export const USAGE_SCOPES = ['user', 'tenant', 'anon'] as const
export type UsageScope = (typeof USAGE_SCOPES)[number]

/** `Usage.period` values: the windows tokens are counted in (UTC). */
export const USAGE_PERIODS = ['day', 'month'] as const
export type UsagePeriod = (typeof USAGE_PERIODS)[number]

/**
 * Token usage of one subject (a user, a tenant or an anonymous client) in one window (a UTC day or month), table
 * `agents_usage`. Written after every run while `AGENTS.USAGE_LIMITS` is set and read before every run to enforce
 * the limits; `getUsage()` reports it.
 */
export class Usage extends Model({
  scope: new CharField({ maxLength: 10, choices: USAGE_SCOPES.map((s) => [s, s] as [string, string]) }),
  /** The user pk, the tenant pk or the anonymous client's address (`'*'`: anonymous runs without a request). */
  key: new CharField({ maxLength: 100 }),
  period: new CharField({ maxLength: 10, choices: USAGE_PERIODS.map((p) => [p, p] as [string, string]) }),
  /** First day of the window (UTC): the day itself, or the first of the month. */
  start: new DateField(),
  inputTokens: new PositiveBigIntegerField({ default: 0 }),
  outputTokens: new PositiveBigIntegerField({ default: 0 }),
  cachedInputTokens: new PositiveBigIntegerField({ default: 0 }),
  /** Input tokens written to the prompt cache. */
  cacheWriteTokens: new PositiveBigIntegerField({ default: 0 }),
  /** What limits are compared to: the runs' total tokens (input + output). */
  totalTokens: new PositiveBigIntegerField({ default: 0 }),
  runs: new PositiveIntegerField({ default: 0 }),
  updatedAt: new DateTimeField({ autoNow: true }),
}) {
  declare static objects: Manager<Usage>
  static Meta = {
    appLabel: 'agents',
    ordering: ['-start', 'scope', 'key'],
    verboseName: 'usage',
    verboseNamePlural: 'usage',
    uniqueTogether: [['scope', 'key', 'period', 'start']],
  }

  toString(): string {
    return `${this.scope} ${this.key} ${this.period} ${this.start}`
  }
}
