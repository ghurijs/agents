import {
  anonymousUser,
  type GhuriContext,
  ImproperlyConfigured,
  type RequestUser,
  tryGetContext,
} from '@ghuri/core'
import { atomic } from '@ghuri/orm'
import type { APIRequest, PermissionClass } from '@ghuri/rest'
import { NotAuthenticated, PermissionDenied } from '@ghuri/rest'
import {
  tool as aiTool,
  generateText,
  type JSONSchema7,
  jsonSchema,
  type LanguageModel,
  type LanguageModelUsage,
  type ModelMessage,
  NoOutputGeneratedError,
  type StreamTextResult,
  type SystemModelMessage,
  stepCountIs,
  streamText,
  type ToolSet,
  type UIMessageChunk,
} from 'ai'
import {
  type ApprovalClaim,
  ApprovalConflict,
  type ApprovalDecision,
  claimApprovals,
  closingMessage,
  decisionMessage,
  denialMessage,
  finishClaims,
  InvalidApproval,
  type PendingApproval,
  pendingApprovals,
  releaseClaims,
  SUPERSEDED_REASON,
  staleDecisions,
} from './approvals'
import { AgentError, ToolInputError } from './errors'
import {
  cutIndex,
  DEFAULT_SUMMARY_INSTRUCTIONS,
  type HistoryOptions,
  loadHistory,
  omitOldToolResults,
  resolveHistoryOptions,
  type StoredHistory,
  SUMMARY_HEADING,
  summaryPrompt,
} from './history'
import {
  ConversationNotFound,
  type ConversationOwner,
  createConversation,
  getConversation,
  insertMessages,
  memoryAvailable,
  titleFrom,
} from './memory'
import { type Conversation, ConversationSummary } from './models'
import { type StepUsage, stepCost, sumUsage, totalCost } from './pricing'
import { resolveModel } from './providers'
import { type EnqueueOptions, enqueueRun } from './queue'
import { agentsSettings, DEFAULT_MAX_STEPS, defaultPermissionClasses } from './settings'
import { recordStream, uiStreamResponse } from './streams'
import { type AgentTaskResult, enqueueAsTask, enqueueMode } from './tasks'
import { inContext, toToolError } from './tools/execute'
import {
  FIND_TOOLS,
  FIND_TOOLS_SCHEMA,
  findToolsDescription,
  loadedToolNames,
  runFindTools,
  type ToolSearchOptions,
  toolSearchOptions,
} from './tools/search'
import { checkToolInput, describeTool } from './tools/shaping'
import { collectDeclaredTools, isToolDecorator, standaloneTool, type ToolDecorator } from './tools/tool'
import { type AgentTool, isAgentTool, isToolkit, type ToolContext, type Toolkit } from './tools/types'
import { modelLabel, recordRun } from './trace'
import { acquireTurn, type TurnLease } from './turns'
import { checkUsage, recordUsage, type UsageSubject } from './usage'

/** What `agent.enqueue()` returns. */
export interface EnqueueResult {
  /** The conversation the run writes to (when memory is available). */
  conversationId?: string
  /** `'tasks'` mode: the `agents.run` task's result (`refresh()` it, read `returnValue`). */
  taskResult?: AgentTaskResult
  /** `'tasks'` mode: the task result id, for `getResult()` later. */
  taskResultId?: string
}

/** What can go in an agent's `tools`: toolkits, standalone `tool({...execute})`s and `AgentTool`s. */
export type ToolEntry = Toolkit | ToolDecorator | AgentTool
export type ToolsInput = ToolEntry[] | Record<string, ToolEntry>

/** Input of a run: a user message, or AI SDK model messages to append. */
export type AgentInput = string | ModelMessage[]

/**
 * System instructions: a string, or AI SDK system messages, which can carry `providerOptions` such as a prompt-cache
 * breakpoint (`{ anthropic: { cacheControl: { type: 'ephemeral' } } }`).
 */
export type AgentInstructions = string | SystemModelMessage | SystemModelMessage[]

export interface RunOptions {
  /** The user the agent acts for; every tool runs with this user's permissions (default: anonymous). */
  user?: RequestUser | null
  /** Continue a stored conversation (must belong to `user` and this agent). */
  conversationId?: string | null
  signal?: AbortSignal
  /** Load / save conversation memory (default: when the `agents` app is installed and `agent.memory`). */
  memory?: boolean
  /** Check the agent's `permissionClasses` for `user` first (HTTP and MCP always do). */
  checkPermissions?: boolean
  /** The REST request when running for an HTTP / MCP call. */
  request?: APIRequest
  /** Free-form values available to `instructions(ctx)` and hooks as `ctx.extra`. */
  context?: Record<string, unknown>
  /** Title for a new conversation (default: from the first message). */
  title?: string
  /**
   * Id written on the messages this run saves (`Message.runId`; default: a new UUID). Background jobs pass the same
   * id on every attempt.
   */
  runId?: string
  /**
   * Who owns the conversation when it is not the auth user: field values of the conversation model
   * (`AGENTS.CONVERSATION_MODEL`), e.g. `{ app: 'shop', externalUser: '42' }`. A new conversation gets them; a
   * `conversationId` must match them. Default: `agent.getConversationOwner(user, request)`; `null` forces the auth
   * user.
   */
  owner?: ConversationOwner | null
  /**
   * Decisions on the conversation's pending approvals (`result.pendingApprovals`), sent instead of a new message:
   * the approved calls run, the denied ones return `execution-denied` to the model, then the run continues. Every
   * pending approval must be decided. `agent.resume(conversationId, approvals)` is the shortcut.
   */
  approvals?: ApprovalDecision[]
  /**
   * How long to wait (ms) for another running turn of the conversation to finish before `ConversationBusy` (default
   * 0: fail at once). Background jobs wait 60 seconds.
   */
  waitForTurn?: number
}

/** Per-run state passed to `instructions(ctx)` and the hooks. */
export interface AgentRunContext {
  agent: Agent
  agentName: string
  /** This run's id, written on the messages it saves (`Message.runId`). */
  runId: string
  user: RequestUser
  input: AgentInput
  conversationId?: string
  conversation?: Conversation
  /** The conversation's owner lookup (`RunOptions.owner` / `getConversationOwner()`), when not the auth user. */
  owner?: ConversationOwner
  /**
   * Full prompt: stored history + the new messages. Hooks may edit it. With `agent.history` limits, the stored part
   * is what the limits keep.
   */
  messages: ModelMessage[]
  /** Summary of the conversation before the stored history sent (`history.summarize`); added to the instructions. */
  summary?: string
  /** The new messages of this run (saved to memory with the response). */
  newMessages: ModelMessage[]
  signal?: AbortSignal
  request?: APIRequest
  extra: Record<string, unknown>
}

/** A tool call made during a run. */
export interface ToolCallRecord {
  toolCallId: string
  toolName: string
  input: unknown
  output?: unknown
  /** Error message returned to the model (permission denied, validation…). */
  error?: string
}

export interface AgentRunResult {
  text: string
  /** Messages added by this run: the input and the response (assistant / tool messages). */
  messages: ModelMessage[]
  toolCalls: ToolCallRecord[]
  usage: LanguageModelUsage
  finishReason: string
  steps: number
  /** Usage and cost of every model call (step), in order. */
  stepUsage: StepUsage[]
  /** US dollars at `AGENTS.PRICES` (the sum of the steps); null without a price for the model. */
  cost: number | null
  /**
   * Tool calls waiting for the user's confirmation (`needsApproval`): the run stopped before them. Decide with
   * `agent.resume(conversationId, [{ approvalId, approved }])`.
   */
  pendingApprovals: PendingApproval[]
  conversationId?: string
}

/** Passed to `onToolCall` before a tool runs. Throw (e.g. `ToolError`) to refuse the call. */
export interface ToolCallInfo {
  toolName: string
  toolCallId?: string
  input: unknown
}

interface Prepared {
  ctx: AgentRunContext
  model: LanguageModel
  /** `'<provider>:<model-id>'` of the run's model (prices, traces). */
  modelLabel: string
  instructions?: AgentInstructions
  tools: ToolSet
  ghuri?: GhuriContext
  /** `Date.now()` when the run started (after permissions and model resolution). */
  startedAt: number
  /** With `toolSearch`: tools always sent, and the tools `find_tools` can load. */
  search?: { always: string[]; deferred: string[] }
  /** Who the run's tokens count against (`AGENTS.USAGE_LIMITS`). */
  usage: UsageSubject[]
  /** Saves the run's messages step by step (with memory). */
  recorder?: MessageRecorder
  /** `toolApproval` of the AI SDK call, for tools with `needsApproval`. */
  toolApproval?: Record<string, (input: unknown, opts: { toolCallId: string }) => Promise<string>>
  /** Usage of the steps that finished so far. */
  stepUsage: StepUsage[]
  /** The conversation's turn, held until the run finished or failed. */
  turn?: TurnLease
}

/**
 * Saves a run's messages to its conversation while the run goes: the input together with the first messages of
 * the response, then the messages of every finished step. A run that fails after a tool ran keeps every executed
 * tool call in the history; a run that fails before anything happened saves nothing (a retry starts clean).
 */
export class MessageRecorder {
  private response: ModelMessage[] = []
  private saved = 0
  private inputSaved = false
  private chain: Promise<void> = Promise.resolve()

  constructor(
    readonly conversation: Conversation,
    private input: ModelMessage[],
    readonly runId?: string,
    /** Tool calls this run decided (tool call id → approval id): their results are saved only if the claim allows. */
    private readonly decided: Map<string, string> = new Map(),
  ) {}

  /**
   * Save some of the input now, before the model runs (approval decisions: they must be in the history before the
   * calls they allow run). Throws when saving fails.
   */
  async saveFirst(messages: ModelMessage[]): Promise<void> {
    if (!messages.length) return
    await insertMessages(this.conversation, messages, { runId: this.runId })
    this.input = this.input.filter((m) => !messages.includes(m))
    try {
      await this.conversation.save({ updateFields: ['updatedAt'] })
    } catch (err) {
      console.error("[ghuri.agents] could not update the conversation's updatedAt:", err)
    }
  }

  /** The run's response messages so far (the AI SDK's `responseMessages` in `prepareStep`). */
  update(response: ReadonlyArray<ModelMessage>): Promise<void> {
    if (response.length > this.response.length) this.response = [...response]
    return this.flush()
  }

  /**
   * A step ended with these messages. A step that ended with a provider error keeps only its tool calls and their
   * results (tools may have run); its text is cut off and is not saved.
   */
  addStep(messages: ReadonlyArray<ModelMessage> | undefined, finishReason?: string): Promise<void> {
    const kept = finishReason === 'error' ? withoutPartialText(messages ?? []) : (messages ?? [])
    if (kept.length) this.response = [...this.response, ...kept]
    return this.flush()
  }

  /** The run finished: save what is left (and the input, even without a response). Throws when saving fails. */
  finish(response: ReadonlyArray<ModelMessage>): Promise<void> {
    this.response = [...response]
    return this.flush(true)
  }

  /** The run failed: save what was not saved yet. Never throws. */
  async settle(): Promise<void> {
    try {
      await this.flush()
    } catch (err) {
      console.error('[ghuri.agents] the messages of a failed run could not be saved:', err)
    }
  }

  private flush(force = false): Promise<void> {
    this.chain = this.chain.catch(() => {}).then(() => this.write(force))
    return this.chain
  }

  /**
   * Results of decided calls go through their claim (`claimed` → `done`): a call that another request closed meanwhile
   * ("outcome unknown", its run looked dead) already has a result, so this one is not saved a second time.
   */
  private async withoutClosedResults(messages: ModelMessage[]): Promise<ModelMessage[]> {
    if (!this.decided.size) return messages
    const ids = new Set<string>()
    for (const m of messages) {
      if (m.role !== 'tool' || !Array.isArray(m.content)) continue
      for (const p of m.content as any[]) {
        const approvalId = p?.toolCallId ? this.decided.get(p.toolCallId) : undefined
        if (approvalId && (p.type === 'tool-result' || p.type === 'tool-error')) ids.add(approvalId)
      }
    }
    if (!ids.size) return messages
    const won = await finishClaims([...ids])
    const lostCalls = new Set<string>()
    for (const [toolCallId, approvalId] of this.decided) {
      if (!ids.has(approvalId)) continue
      if (!won.has(approvalId)) lostCalls.add(toolCallId)
      this.decided.delete(toolCallId)
    }
    if (!lostCalls.size) return messages
    const out: ModelMessage[] = []
    for (const m of messages) {
      if (m.role !== 'tool' || !Array.isArray(m.content)) {
        out.push(m)
        continue
      }
      const content = (m.content as any[]).filter((p) => !lostCalls.has(p?.toolCallId))
      if (content.length) out.push({ ...m, content } as ModelMessage)
    }
    return out
  }

  private async write(force: boolean): Promise<void> {
    const fresh = this.response.slice(this.saved)
    if (!fresh.length && (this.inputSaved || !force)) return
    const kept = await this.withoutClosedResults(fresh)
    await insertMessages(this.conversation, this.inputSaved ? kept : [...this.input, ...kept], {
      runId: this.runId,
    })
    // Counted as saved before `updatedAt` is touched: a failure there must not insert them again.
    this.saved += fresh.length
    this.inputSaved = true
    try {
      await this.conversation.save({ updateFields: ['updatedAt'] })
    } catch (err) {
      console.error("[ghuri.agents] could not update the conversation's updatedAt:", err)
    }
  }
}

/**
 * The messages of a step cut off by a provider error: the tool calls that ran and their results, nothing else (no
 * partial text, and no tool call without a result, which would make the history invalid for the next request).
 */
export function withoutPartialText(messages: ReadonlyArray<ModelMessage>): ModelMessage[] {
  const answered = new Set<string>()
  for (const m of messages) {
    if (m.role !== 'tool' || !Array.isArray(m.content)) continue
    for (const p of m.content as any[]) {
      if (p?.type === 'tool-result' || p?.type === 'tool-error') answered.add(p.toolCallId)
    }
  }
  const out: ModelMessage[] = []
  for (const m of messages) {
    if (m.role === 'tool') out.push(m)
    else if (m.role === 'assistant' && Array.isArray(m.content)) {
      const calls = m.content.filter((p: any) => p?.type === 'tool-call' && answered.has(p.toolCallId))
      if (calls.length) out.push({ ...m, content: calls } as ModelMessage)
    }
  }
  return out
}

/** The parts of an AI SDK step result agents read. */
interface StepLike {
  stepNumber?: number
  usage?: LanguageModelUsage
  finishReason?: string
  response?: { messages?: ModelMessage[] }
}

/** Add a paragraph to instructions; with system messages, to the last one (before its cache breakpoint). */
export function appendInstructions(
  instructions: AgentInstructions | undefined,
  text: string,
): AgentInstructions {
  if (!instructions) return text
  if (typeof instructions === 'string') return `${instructions}\n\n${text}`
  const messages = Array.isArray(instructions) ? [...instructions] : [instructions]
  if (!messages.length) return text
  const last = messages[messages.length - 1]
  messages[messages.length - 1] = { ...last, content: `${last.content}\n\n${text}` }
  return Array.isArray(instructions) ? messages : messages[0]
}

const TOOL_SEARCH_NOTE =
  'Not every tool is loaded yet. When you need a tool you do not have, call find_tools first, then use the tools it loads.'

function deriveName(cls: Function): string {
  const base = cls.name.replace(/Agent$/, '') || cls.name || 'agent'
  return base
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .toLowerCase()
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  return typeof error === 'string' ? error : JSON.stringify(error)
}

function toolCallsFrom(content: ReadonlyArray<any>): ToolCallRecord[] {
  const calls = new Map<string, ToolCallRecord>()
  for (const part of content) {
    if (part.type === 'tool-call') {
      calls.set(part.toolCallId, { toolCallId: part.toolCallId, toolName: part.toolName, input: part.input })
    } else if (part.type === 'tool-result' || part.type === 'tool-error') {
      const rec: ToolCallRecord = calls.get(part.toolCallId) ?? {
        toolCallId: part.toolCallId,
        toolName: part.toolName,
        input: part.input,
      }
      if (part.type === 'tool-result') rec.output = part.output
      else rec.error = errorText(part.error)
      calls.set(part.toolCallId, rec)
    }
  }
  return [...calls.values()]
}

/**
 * An LLM agent with tools that run as the requesting user.
 *
 * ```ts
 * export class SupportAgent extends Agent {
 *   model = 'workers-ai:@cf/meta/llama-3.3-70b-instruct-fp8-fast'
 *   instructions = 'You help customers with their orders.'
 *   tools = [new ModelTools(Order, { actions: ['list', 'retrieve'], filter: (qs, user) => qs.filter({ customer: user.pk }) })]
 *   permissionClasses = [IsAuthenticated]
 *
 *   @tool({ description: 'Refund an order', input: z.object({ orderId: z.number() }) })
 *   async refund({ orderId }, { user }) { ... }
 * }
 * const { text, conversationId } = await new SupportAgent().run('Where is my order?', { user })
 * ```
 */
export class Agent {
  /** Name used for conversations, URLs and MCP (`ask_<name>`); default: class name minus `Agent`, kebab-case. */
  static agentName?: string
  /** Shown to MCP clients for the `ask_<name>` tool. */
  static description?: string
  /** Tools implemented by methods of the same name, without decorators: `{ refund: tool({...}) }`. */
  static tools?: Record<string, ToolDecorator>

  /** `'provider:model-id'` or an AI SDK `LanguageModel` (default `AGENTS.DEFAULT_MODEL`). */
  model?: string | LanguageModel
  /**
   * System instructions, or a function of the run context. A string, or AI SDK system messages with
   * `providerOptions`, e.g. a prompt-cache breakpoint after the tools and instructions:
   * `{ role: 'system', content: '…', providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } } }`.
   */
  instructions?:
    | AgentInstructions
    | ((ctx: AgentRunContext) => AgentInstructions | undefined | Promise<AgentInstructions | undefined>)
  /** Toolkits and tools (plus `@tool` methods and `static tools`). */
  tools?: ToolsInput
  /** REST permission classes checked for HTTP / MCP access (default `AGENTS.PERMISSION_CLASSES`). */
  permissionClasses?: PermissionClass[]
  /** Maximum model steps (tool round trips) per run (default `AGENTS.MAX_STEPS`, 10). */
  maxSteps?: number
  temperature?: number
  maxOutputTokens?: number
  /** Provider-specific options passed to the AI SDK (`{ anthropic: { thinking: … } }`). */
  providerOptions?: Record<string, any>
  /** Use conversation memory when the `agents` app is installed (default true). */
  memory = true
  /**
   * How much of a stored conversation each run sends: `{ maxMessages: 60 }`, `{ maxTokens: 30_000, summarize: true }`,
   * `{ keepToolResults: 3 }`. Default `AGENTS.HISTORY`, else every message; `false` sends every message even when
   * `AGENTS.HISTORY` is set. The database keeps the whole conversation either way.
   */
  history?: HistoryOptions | false
  /**
   * Let several turns of one conversation run at once. Default false: a run takes the conversation's turn before it
   * reads the history, and a second message sent meanwhile gets `ConversationBusy` (HTTP 409), so two answers never
   * interleave in the history.
   */
  concurrentTurns = false
  /**
   * Record streamed answers so a client that lost the stream can resume it: `GET <name>/chat/<conversationId>/stream`
   * (what `useChat({ resume: true })` requests). Default `AGENTS.RESUMABLE_STREAMS` (false). Writes a few rows per
   * second to the database while a stream runs.
   */
  resumableStreams?: boolean
  /**
   * Check tool arguments against each tool's schema before it runs: unknown arguments, missing required ones,
   * values outside an enum and wrong types come back to the model as one clear error it can correct. Default
   * `AGENTS.STRICT_TOOL_INPUT` (false).
   */
  strictToolInput?: boolean
  /**
   * Send the model only some tools (`alwaysLoaded`) plus `find_tools`, which loads the others it asks for. For agents
   * with many tools: fewer schemas per request, and an easier choice for smaller models. `true` loads nothing up
   * front. Off by default.
   */
  toolSearch?: boolean | ToolSearchOptions
  /** Set by `AgentRouter.register(name, …)`. */
  agentName?: string

  /** Called before the model runs; may edit `ctx.messages`. Throw to abort the run. */
  beforeRun?(ctx: AgentRunContext): void | Promise<void>
  /** Called after a run finished and was saved. */
  afterRun?(result: AgentRunResult, ctx: AgentRunContext): void | Promise<void>
  /** Called before every tool call. Throw (e.g. `ToolError`) to refuse it; the model sees the error. */
  onToolCall?(call: ToolCallInfo, ctx: AgentRunContext): void | Promise<void>

  /** `new this().run(input, opts)`. */
  static run<T extends Agent>(
    this: new () => T,
    input: AgentInput,
    opts?: RunOptions,
  ): Promise<AgentRunResult> {
    return new this().run(input, opts)
  }

  getName(): string {
    const cls = this.constructor as typeof Agent
    return this.agentName ?? (Object.hasOwn(cls, 'agentName') ? cls.agentName : undefined) ?? deriveName(cls)
  }

  getDescription(): string {
    const cls = this.constructor as typeof Agent
    return cls.description ?? `Ask the ${this.getName()} agent. It answers in natural language.`
  }

  getPermissionClasses(): PermissionClass[] {
    return this.permissionClasses ?? defaultPermissionClasses()
  }

  /** System instructions for a run (override for dynamic instructions). */
  async getInstructions(ctx: AgentRunContext): Promise<AgentInstructions | undefined> {
    const i = this.instructions
    return typeof i === 'function' ? await i.call(this, ctx) : i
  }

  /**
   * Who owns this agent's conversations for `user`, when it is not the auth user: field values of the conversation
   * model (`AGENTS.CONVERSATION_MODEL`), e.g. `{ app: request.header('x-app'), externalUser: user.externalId }`.
   * Used by `run()`, `stream()`, `enqueue()`, the conversation endpoints and MCP when no `owner` option is given.
   * Default: undefined (conversations belong to `user`, `AUTH_USER_MODEL`).
   */
  getConversationOwner(
    _user: RequestUser,
    _request?: APIRequest,
  ): ConversationOwner | null | undefined | Promise<ConversationOwner | null | undefined> {
    return undefined
  }

  /** `opts.owner`, else `getConversationOwner()`; undefined for the auth user. */
  async resolveOwner(
    user: RequestUser,
    opts: { owner?: ConversationOwner | null; request?: APIRequest } = {},
  ): Promise<ConversationOwner | undefined> {
    const owner = opts.owner !== undefined ? opts.owner : await this.getConversationOwner(user, opts.request)
    return owner ?? undefined
  }

  /**
   * All tools of this agent, normalized (toolkits expanded, declared methods bound). A toolkit that loads its tools
   * per run (`McpClientTools`) has none outside a run and throws: use `loadTools(ctx)` for a run's tools.
   */
  getTools(): AgentTool[] {
    return this.collectTools(this.toolEntries().map(([entry, key]) => this.expandEntry(entry, key)))
  }

  /**
   * The tools of a run: like `getTools()`, but toolkits with `loadTools(ctx)` (remote MCP servers…) are awaited, in
   * parallel. The order stays the declaration order, so a cached prompt prefix does not change between runs.
   */
  async loadTools(ctx: AgentRunContext): Promise<AgentTool[]> {
    const entries = this.toolEntries()
    const loaded = entries.map(([entry]) => isToolkit(entry) && typeof entry.loadTools === 'function')
    const groups = await Promise.all(
      entries.map(([entry, key], i) =>
        loaded[i] ? (entry as Toolkit).loadTools!(ctx) : this.expandEntry(entry, key),
      ),
    )
    // Names the agent declares win: a loaded tool (a remote server's) that collides with one, with `find_tools` or
    // with an earlier loaded tool is skipped with a warning instead of failing every run.
    const taken = new Set<string>([
      ...groups.filter((_, i) => !loaded[i]).flatMap((g) => g.map((t) => t.name)),
      ...collectDeclaredTools(this).map((t) => t.name),
      ...(toolSearchOptions(this.toolSearch) ? [FIND_TOOLS] : []),
    ])
    const kept = groups.map((group, i) => {
      if (!loaded[i]) return group
      return group.filter((t) => {
        if (taken.has(t.name)) {
          console.warn(
            `[ghuri.agents] ${this.constructor.name}: skipped loaded tool '${t.name}' (name already used).`,
          )
          return false
        }
        taken.add(t.name)
        return true
      })
    })
    return this.collectTools(kept)
  }

  private toolEntries(): Array<[unknown, string | undefined]> {
    const tools = this.tools
    if (Array.isArray(tools)) return tools.map((t) => [t, undefined])
    if (tools && typeof tools === 'object') return Object.entries(tools).map(([k, t]) => [t, k])
    return []
  }

  private expandEntry(entry: unknown, key?: string): AgentTool[] {
    if (isToolDecorator(entry)) return [standaloneTool(entry, key)]
    if (isAgentTool(entry)) return [key && !entry.name ? { ...entry, name: key } : entry]
    if (isToolkit(entry)) return entry.getTools()
    throw new ImproperlyConfigured(
      `${this.constructor.name}.tools: unsupported entry ${key ? `'${key}'` : String(entry)} (use toolkits, tool({...}) or AgentTool objects).`,
    )
  }

  private collectTools(groups: AgentTool[][]): AgentTool[] {
    const out = [...groups.flat(), ...collectDeclaredTools(this)]
    const seen = new Set<string>()
    for (const t of out) {
      if (seen.has(t.name))
        throw new ImproperlyConfigured(`${this.constructor.name} has two tools named '${t.name}'.`)
      seen.add(t.name)
    }
    return out
  }

  /**
   * Refuse a run of `user` that is over a token budget (`AGENTS.USAGE_LIMITS`): throws `UsageLimitExceeded`. Returns
   * the subjects (user or anonymous client, tenant) the run counts against. Called by `run()`, `stream()` and
   * `enqueue()`; nothing is checked or counted without the setting.
   */
  async checkUsage(user: RequestUser, request?: APIRequest): Promise<UsageSubject[]> {
    return checkUsage(this, user, request ? { request } : {})
  }

  /** Check `permissionClasses` for `user` (`NotAuthenticated` / `PermissionDenied` from `@ghuri/rest`). */
  async checkPermissions(user: RequestUser, request?: APIRequest): Promise<void> {
    const req: any = request ?? { user, auth: null, method: 'POST', successfulAuthenticator: null }
    for (const P of this.getPermissionClasses()) {
      const p = new P()
      if (!(await p.hasPermission(req, this))) {
        if (!user.isAuthenticated) throw new NotAuthenticated()
        throw new PermissionDenied((p.message as any) ?? null, p.code ?? null)
      }
    }
  }

  /** What a tool of this run gets as its context. */
  protected toolContext(ctx: AgentRunContext, toolCallId?: string, signal?: AbortSignal): ToolContext {
    return {
      user: ctx.user,
      agent: this,
      conversationId: ctx.conversationId,
      toolCallId,
      signal: signal ?? ctx.signal,
      request: ctx.request,
    }
  }

  /**
   * The AI SDK `toolApproval` of a run: `'user-approval'` for calls of tools whose `needsApproval` says so. Undefined
   * when no tool needs approval.
   */
  buildToolApproval(ctx: AgentRunContext, tools: AgentTool[]): Prepared['toolApproval'] {
    const ghuri = tryGetContext()
    const config: NonNullable<Prepared['toolApproval']> = {}
    for (const t of tools) {
      const needs = t.needsApproval
      if (!needs) continue
      config[t.name] = async (input, opts) => {
        const ask =
          needs === true ||
          (typeof needs === 'function' &&
            (await inContext(ghuri, () => needs(input, this.toolContext(ctx, opts?.toolCallId)))))
        return ask ? 'user-approval' : 'not-applicable'
      }
    }
    return Object.keys(config).length ? config : undefined
  }

  /** AI SDK tool set for a run: validation, `onToolCall`, context and error normalization included. */
  buildToolSet(ctx: AgentRunContext, tools: AgentTool[] = this.getTools()): ToolSet {
    const ghuri = tryGetContext()
    const strict = this.strictToolInput ?? agentsSettings().STRICT_TOOL_INPUT ?? false
    const invalidInput = new WeakMap<object, string[]>()
    const set: ToolSet = {}
    for (const t of tools) {
      set[t.name] = aiTool({
        description: describeTool(t),
        inputSchema: jsonSchema(t.inputSchema as JSONSchema7, {
          validate: (value: unknown) => {
            try {
              if (strict) {
                const problems = checkToolInput(t.inputSchema, value)
                // Reported from `execute`, so the model reads the plain message instead of the AI SDK's
                // validation error wrapped around it. The raw arguments stay what the history records.
                if (problems.length && value && typeof value === 'object') {
                  invalidInput.set(value, problems)
                  return { success: true, value }
                }
                if (problems.length) {
                  throw new ToolInputError(
                    `Invalid arguments for ${t.name}: ${problems.join('; ')}.`,
                    problems,
                  )
                }
              }
              return { success: true, value: t.parse ? t.parse(value) : value }
            } catch (error) {
              return { success: false, error: toToolError(error, t.name) }
            }
          },
        }),
        execute: (input: unknown, opts: { toolCallId: string; abortSignal?: AbortSignal }) =>
          inContext(ghuri, async () => {
            const toolCtx = this.toolContext(ctx, opts.toolCallId, opts.abortSignal)
            try {
              const problems = input && typeof input === 'object' ? invalidInput.get(input) : undefined
              if (problems) {
                throw new ToolInputError(`Invalid arguments for ${t.name}: ${problems.join('; ')}.`, problems)
              }
              await this.onToolCall?.({ toolName: t.name, toolCallId: opts.toolCallId, input }, ctx)
              return await t.execute(input, toolCtx)
            } catch (err) {
              throw toToolError(err, t.name)
            }
          }),
      } as any)
    }
    return set
  }

  protected async prepare(input: AgentInput, opts: RunOptions): Promise<Prepared> {
    const lease: { turn?: TurnLease } = {}
    try {
      return await this.prepareRun(input, opts, lease)
    } catch (err) {
      // Nothing ran: give the conversation's turn back at once.
      await lease.turn?.release().catch(() => {})
      throw err
    }
  }

  /**
   * Take the conversation's turn for this run (`concurrentTurns` off): another running turn makes it wait up to
   * `opts.waitForTurn` ms, then `ConversationBusy`.
   */
  protected async takeTurn(
    conversation: Conversation,
    runId: string,
    opts: RunOptions,
  ): Promise<TurnLease | undefined> {
    if (this.concurrentTurns) return undefined
    return acquireTurn(conversation, runId, { waitMs: opts.waitForTurn ?? 0 })
  }

  private async prepareRun(
    input: AgentInput,
    opts: RunOptions,
    lease: { turn?: TurnLease },
  ): Promise<Prepared> {
    const user = opts.user ?? anonymousUser
    const runId = opts.runId ?? crypto.randomUUID()
    if (opts.checkPermissions) await this.checkPermissions(user, opts.request)
    // Before the model and the conversation: a refused run leaves nothing behind.
    const usage = await this.checkUsage(user, opts.request)
    const agentName = this.getName()
    this.getHistoryOptions() // bad `history` options fail every run, not only continued ones
    // Resolve the model first: a missing provider / key / binding must not leave an empty conversation behind.
    const model = await resolveModel(this.model, undefined, { agent: agentName, user })
    const useMemory = opts.memory ?? (this.memory !== false && memoryAvailable())
    const owner = await this.resolveOwner(user, opts)
    let conversation: Conversation | undefined
    let history: ModelMessage[] = []
    let summary: string | undefined
    if (opts.conversationId) {
      if (!memoryAvailable()) {
        throw new ImproperlyConfigured(
          'conversationId requires the agents app: add AgentsConfig to INSTALLED_APPS.',
        )
      }
      conversation = await getConversation(agentName, opts.conversationId, user, { owner })
      // Before reading the history: a turn still running would save its answer after what we read.
      lease.turn = await this.takeTurn(conversation, runId, opts)
      ;({ messages: history, summary } = await this.shapeHistory(conversation, {
        user,
        usage,
        model,
        signal: opts.signal,
      }))
    } else if (useMemory) {
      conversation = await createConversation(agentName, user, {
        title: opts.title ?? titleFrom(input),
        owner,
      })
      lease.turn = await this.takeTurn(conversation, runId, opts)
    }
    let newMessages: ModelMessage[] =
      typeof input === 'string' ? [{ role: 'user', content: input }] : [...input]
    const pending = history.length ? pendingApprovals(history) : []
    // Decisions to claim (single use) and tool messages to save before anything runs.
    let claims: ApprovalClaim[] = []
    const first: ModelMessage[] = []
    if (opts.approvals) {
      if (!conversation || !opts.conversationId) {
        throw new InvalidApproval('Approvals need the conversationId of the run that asked for them.')
      }
      if (newMessages.length) {
        throw new InvalidApproval('Send approval decisions on their own, without a new message.')
      }
      const decision = decisionMessage(pending, opts.approvals)
      newMessages = [decision]
      first.push(decision)
      claims = opts.approvals.map((d) => {
        const p = pending.find((x) => x.approvalId === d.approvalId)!
        return { ...d, toolCallId: p.toolCallId, toolName: p.toolName }
      })
    } else if (pending.length) {
      if (!newMessages.length) {
        throw new InvalidApproval('This conversation is waiting for approval decisions.', {
          pending: pending.map((p) => p.approvalId),
        })
      }
      // The user moved on: deny what was waiting, so every tool call keeps a result.
      const denial = denialMessage(pending)
      newMessages = [denial, ...newMessages]
      first.push(denial)
      // Saved with their `execution-denied` results: done at once.
      claims = pending.map((p) => ({
        ...p,
        approved: false,
        reason: SUPERSEDED_REASON,
        state: 'done' as const,
      }))
    }
    if (conversation && history.length) {
      // A confirmed call without a result: still running (refused), or its run died (closed as unknown).
      const stale = await staleDecisions(history)
      if (stale.length) {
        const closing = closingMessage(stale)
        newMessages = [closing, ...newMessages]
        first.unshift(closing)
      }
    }
    const ctx: AgentRunContext = {
      agent: this,
      agentName,
      runId,
      user,
      input,
      conversation,
      conversationId: conversation ? String(conversation.pk) : undefined,
      ...(owner ? { owner } : {}),
      messages: [...history, ...newMessages],
      ...(summary ? { summary } : {}),
      newMessages,
      signal: opts.signal,
      request: opts.request,
      extra: opts.context ?? {},
    }
    await this.beforeRun?.(ctx)
    let instructions = await this.getInstructions(ctx)
    const tools = await this.loadTools(ctx)
    const set = this.buildToolSet(ctx, tools)
    const toolApproval = this.buildToolApproval(ctx, tools)
    const searchOpts = toolSearchOptions(this.toolSearch)
    let search: Prepared['search']
    if (searchOpts) {
      search = this.addToolSearch(set, tools, searchOpts)
      instructions = appendInstructions(instructions, TOOL_SEARCH_NOTE)
    }
    if (ctx.summary) instructions = appendInstructions(instructions, `${SUMMARY_HEADING}\n${ctx.summary}`)
    const recorder = conversation
      ? new MessageRecorder(
          conversation,
          newMessages,
          ctx.runId,
          // The decided calls this run executes (or denies): their results need the claim (`finishClaims()`).
          new Map(claims.filter((c) => c.state !== 'done').map((c) => [c.toolCallId, c.approvalId])),
        )
      : undefined
    if (conversation && recorder && (claims.length || first.length)) {
      // Claim the decisions (a second claimant gets ApprovalConflict) and save them before any call runs, in one
      // transaction; without transactions (D1) the claims are released when saving fails.
      try {
        await atomic(async () => {
          await claimApprovals(conversation, claims, ctx.runId)
          await recorder.saveFirst(first)
        })
      } catch (err) {
        if (!(err instanceof ApprovalConflict)) await releaseClaims(claims, ctx.runId)
        throw err
      }
    }
    return {
      ctx,
      model,
      modelLabel: modelLabel(this.model ?? model),
      instructions,
      tools: set,
      ghuri: tryGetContext(),
      startedAt: Date.now(),
      usage,
      ...(search ? { search } : {}),
      ...(recorder ? { recorder } : {}),
      ...(toolApproval ? { toolApproval } : {}),
      ...(lease.turn ? { turn: lease.turn } : {}),
      stepUsage: [],
    }
  }

  /** The agent's checked `history` options (or `AGENTS.HISTORY`); undefined: send every message. */
  getHistoryOptions(): HistoryOptions | undefined {
    return resolveHistoryOptions(this.history, agentsSettings().HISTORY, `${this.constructor.name}.history`)
  }

  /**
   * The stored history a run sends, and the summary of what came before it. Loads the messages after the
   * conversation's last cut; when they go over the `history` limits, cuts the oldest turns (saving a
   * `ConversationSummary`, with a summary under `summarize`), and shortens old tool results under `keepToolResults`.
   */
  protected async shapeHistory(
    conversation: Conversation,
    run: { user: RequestUser; usage: UsageSubject[]; model: LanguageModel; signal?: AbortSignal },
  ): Promise<{ messages: ModelMessage[]; summary?: string }> {
    const opts = this.getHistoryOptions()
    const stored = await loadHistory(conversation)
    let summary = stored.cut?.content || undefined
    let messages = stored.messages
    if (!opts) return { messages, summary }
    const at = cutIndex(stored, opts)
    if (at > 0) {
      messages = stored.messages.slice(at)
      summary = await this.saveCut(conversation, stored, at, summary, opts, run)
    }
    if (opts.keepToolResults) messages = omitOldToolResults(messages, opts.keepToolResults)
    return { messages, summary }
  }

  /**
   * Record that runs now start after message `stored.ids[at - 1]`, with the summary of everything before (written
   * by the summarizer under `summarize`, else the previous one). A summarizer that fails leaves no cut: this run
   * just leaves the oldest turns out, and the next one tries again. Returns the summary.
   */
  protected async saveCut(
    conversation: Conversation,
    stored: StoredHistory,
    at: number,
    previous: string | undefined,
    opts: HistoryOptions,
    run: { user: RequestUser; usage: UsageSubject[]; model: LanguageModel; signal?: AbortSignal },
  ): Promise<string | undefined> {
    let content = previous ?? ''
    let label = ''
    let usage: LanguageModelUsage | undefined
    if (opts.summarize) {
      const so = typeof opts.summarize === 'object' ? opts.summarize : {}
      try {
        const model = so.model
          ? await resolveModel(so.model, undefined, { agent: this.getName(), user: run.user })
          : run.model
        label = modelLabel(so.model ?? this.model ?? model)
        const r = await generateText({
          model,
          instructions: so.instructions ?? DEFAULT_SUMMARY_INSTRUCTIONS,
          prompt: summaryPrompt(previous ?? '', stored.messages.slice(0, at)),
          ...(run.signal ? { abortSignal: run.signal } : {}),
        })
        content = r.text.trim()
        usage = r.usage
        await recordUsage(this, run.user, run.usage, r.usage, stepCost(label, r.usage), { runs: 0 })
      } catch (err) {
        if (run.signal?.aborted) throw err
        console.warn(
          `[ghuri] ${this.constructor.name}: summarizing conversation ${String(conversation.pk)} failed, its oldest messages are left out of this run: ${errorText(err)}`,
        )
        return previous
      }
    }
    await ConversationSummary.objects.create({
      conversation,
      throughMessage: stored.ids[at - 1],
      content,
      model: label,
      inputTokens: usage?.inputTokens ?? null,
      outputTokens: usage?.outputTokens ?? null,
    } as any)
    return content || undefined
  }

  /** Add `find_tools` to a tool set; returns which tools are always sent and which are loaded on demand. */
  protected addToolSearch(
    set: ToolSet,
    tools: AgentTool[],
    opts: ToolSearchOptions,
  ): { always: string[]; deferred: string[] } {
    if (set[FIND_TOOLS]) {
      throw new ImproperlyConfigured(
        `${this.constructor.name} has a tool named '${FIND_TOOLS}', which toolSearch needs for itself.`,
      )
    }
    const always = opts.alwaysLoaded ?? []
    const names = new Set(tools.map((t) => t.name))
    for (const n of always) {
      if (!names.has(n)) {
        throw new ImproperlyConfigured(
          `${this.constructor.name}.toolSearch.alwaysLoaded names unknown tool '${n}' (tools: ${[...names].join(', ')}).`,
        )
      }
    }
    const deferred = tools.filter((t) => !always.includes(t.name))
    set[FIND_TOOLS] = aiTool({
      description: findToolsDescription(deferred),
      inputSchema: jsonSchema(FIND_TOOLS_SCHEMA as unknown as JSONSchema7),
      execute: async (input: any) => runFindTools(deferred, input ?? {}, opts.maxResults ?? 5),
    } as any)
    return { always, deferred: deferred.map((t) => t.name) }
  }

  /** Tools sent for a step: the always-loaded ones, `find_tools`, and whatever earlier searches loaded. */
  protected activeToolsFor(search: NonNullable<Prepared['search']>, messages: ModelMessage[]): string[] {
    const deferred = new Set(search.deferred)
    const loaded = [...loadedToolNames(messages)].filter((n) => deferred.has(n))
    return [...new Set([...search.always, FIND_TOOLS, ...loaded])]
  }

  protected callSettings(p: Prepared): Record<string, unknown> {
    const recorder = p.recorder
    return {
      model: p.model,
      ...(p.instructions ? { instructions: p.instructions } : {}),
      messages: p.ctx.messages,
      tools: p.tools,
      ...(p.toolApproval ? { toolApproval: p.toolApproval } : {}),
      stopWhen: stepCountIs(this.maxSteps ?? agentsSettings().MAX_STEPS ?? DEFAULT_MAX_STEPS),
      ...(this.temperature !== undefined ? { temperature: this.temperature } : {}),
      ...(this.maxOutputTokens !== undefined ? { maxOutputTokens: this.maxOutputTokens } : {}),
      ...(this.providerOptions ? { providerOptions: this.providerOptions } : {}),
      ...(p.ctx.signal ? { abortSignal: p.ctx.signal } : {}),
      ...(p.search ? { activeTools: this.activeToolsFor(p.search, p.ctx.messages) } : {}),
      ...(p.search || recorder
        ? {
            prepareStep: async ({
              messages,
              responseMessages,
            }: {
              messages: ModelMessage[]
              responseMessages?: ModelMessage[]
            }) => {
              // Tool calls approved in an earlier run execute before the first step: save their results now.
              if (recorder && responseMessages)
                await inContext(p.ghuri, () => recorder.update(responseMessages))
              return p.search ? { activeTools: this.activeToolsFor(p.search, messages) } : undefined
            },
          }
        : {}),
      onStepEnd: (step: StepLike) => {
        p.stepUsage.push(this.stepUsageOf(p, step, p.stepUsage.length))
        return recorder
          ? inContext(p.ghuri, () => recorder.addStep(step.response?.messages, step.finishReason))
          : undefined
      },
    }
  }

  /** Usage and cost of one model call (`AGENTS.PRICES`). */
  protected stepUsageOf(p: Prepared, step: StepLike, index: number): StepUsage {
    const usage = step.usage ?? sumUsage([])
    return {
      step: typeof step.stepNumber === 'number' ? step.stepNumber : index,
      model: p.modelLabel,
      usage,
      finishReason: step.finishReason ?? '',
      cost: stepCost(p.modelLabel, usage),
    }
  }

  protected async finish(
    p: Prepared,
    r: {
      text: string
      responseMessages: ModelMessage[]
      content: ReadonlyArray<any>
      usage: LanguageModelUsage
      finishReason: string
      steps: ReadonlyArray<StepLike>
    },
  ): Promise<AgentRunResult> {
    // Priced in `onStepEnd` already (a price function runs once per model call).
    const stepUsage =
      p.stepUsage.length === r.steps.length
        ? [...p.stepUsage]
        : r.steps.map((s, i) => this.stepUsageOf(p, s, i))
    const cost = totalCost(stepUsage)
    // Count the tokens first: they were spent even if saving or `afterRun` fails. Never throws.
    await recordUsage(this, p.ctx.user, p.usage, r.usage, cost)
    const messages = [...p.ctx.newMessages, ...r.responseMessages]
    try {
      if (p.recorder) await p.recorder.finish(r.responseMessages)
    } finally {
      await p.turn?.release()
    }
    const result: AgentRunResult = {
      text: r.text,
      messages,
      toolCalls: toolCallsFrom(r.content),
      usage: r.usage,
      finishReason: r.finishReason,
      steps: r.steps.length,
      stepUsage,
      cost,
      pendingApprovals: pendingApprovals(messages),
      conversationId: p.ctx.conversationId,
    }
    await this.afterRun?.(result, p.ctx)
    await this.recordRun(p, result)
    return result
  }

  /**
   * A run failed: save the messages of the steps that finished (executed tool calls stay in the history), trace
   * it and send `runFinished` with the error. Returns the error to throw.
   */
  protected async fail(p: Prepared, error: unknown): Promise<unknown> {
    // The finished steps' tokens were spent (and billed) even though the run failed.
    if (p.stepUsage.length) {
      await recordUsage(this, p.ctx.user, p.usage, sumUsage(p.stepUsage), totalCost(p.stepUsage))
    }
    try {
      await p.recorder?.settle()
    } finally {
      await p.turn?.release().catch(() => {})
    }
    await this.recordRun(p, undefined, error)
    return error
  }

  /** Trace a finished run (`AGENTS.TRACE_RUNS`) and send `runFinished`. Never throws. */
  protected async recordRun(p: Prepared, result?: AgentRunResult, error?: unknown): Promise<void> {
    const stepUsage = result?.stepUsage ?? [...p.stepUsage]
    await recordRun({
      agent: this,
      context: p.ctx,
      model: p.modelLabel,
      stepUsage,
      usage: result?.usage ?? sumUsage(stepUsage),
      cost: result ? result.cost : totalCost(stepUsage),
      ...(result ? { result } : {}),
      ...(error !== undefined ? { error } : {}),
      durationMs: Date.now() - p.startedAt,
    })
  }

  /**
   * Run the agent to completion (tool loop included). Tool failures (permission denied, validation, not
   * found) are returned to the model as tool errors; the run itself only throws for model / config errors.
   */
  async run(input: AgentInput, opts: RunOptions = {}): Promise<AgentRunResult> {
    const p = await this.prepare(input, opts)
    let res: Awaited<ReturnType<typeof generateText>>
    try {
      res = await generateText(this.callSettings(p) as any)
    } catch (err) {
      throw await this.fail(p, err)
    }
    // A provider error the model call reported as its finish reason: the run failed, like a stream ending in error.
    if (res.finishReason === 'error') {
      throw await this.fail(p, new AgentError('The model call ended with an error (finish reason "error").'))
    }
    return this.finish(p, {
      text: res.text,
      responseMessages: res.responseMessages as ModelMessage[],
      content: res.content,
      usage: res.usage,
      finishReason: res.finishReason,
      steps: res.steps as ReadonlyArray<StepLike>,
    })
  }

  /**
   * Continue a conversation that stopped for approvals (`result.pendingApprovals`) with the user's decisions: approved
   * calls run, denied ones are reported to the model, and the run goes on. Every pending approval must be decided
   * (`InvalidApproval` otherwise). For a stream: `agent.stream([], { conversationId, approvals })`.
   */
  async resume(
    conversationId: string,
    approvals: ApprovalDecision[],
    opts: Omit<RunOptions, 'conversationId' | 'approvals'> = {},
  ): Promise<AgentRunResult> {
    return this.run([], { ...opts, conversationId, approvals })
  }

  /**
   * Run in the background. With `@ghuri/tasks` this enqueues the `agents.run` task (retried up to 3 times) and
   * returns its `taskResult`; otherwise (or with `AGENTS.QUEUE_BINDING` / `AGENTS.ENQUEUE: 'queue'`) it sends a job to
   * a Cloudflare Queue that `AgentRouter.consumeQueue()` runs. The conversation is created up front; poll it.
   * A user or tenant over its token budget gets `UsageLimitExceeded` and nothing is enqueued.
   */
  async enqueue(input: AgentInput, opts: EnqueueOptions = {}): Promise<EnqueueResult> {
    const mode = enqueueMode(opts)
    // Refuse over-budget runs up front; the queued run is checked (and counted) again when it runs.
    await this.checkUsage(opts.user ?? anonymousUser)
    if (mode === 'tasks') return enqueueAsTask(this, input, opts)
    return enqueueRun(this, input, opts)
  }

  /**
   * Stream a run. Use `toUIMessageStreamResponse()` for AI SDK UI (`useChat`) / SSE clients, or `textStream`.
   * The conversation is saved when the stream finishes; `await stream.done` for the final result.
   */
  async stream(input: AgentInput, opts: RunOptions = {}): Promise<AgentStream> {
    const p = await this.prepare(input, opts)
    const settings = this.callSettings(p)
    // `streamText` reports provider errors only to `onError`; its promises then reject with a generic
    // `NoOutputGeneratedError`, or resolve (a later step failed, or `finishReason: 'error'`). Keep the real error for
    // `done`. An error followed by a successful step (a stream retry recovered) does not fail the run.
    const failure: { error?: unknown } = {}
    const onError = settings.onError as ((event: { error: unknown }) => unknown) | undefined
    const onStepEnd = settings.onStepEnd as ((step: StepLike) => unknown) | undefined
    const result = streamText({
      ...settings,
      onError: (event: { error: unknown }) => {
        failure.error = event.error
        return onError?.(event)
      },
      onStepEnd: (step: StepLike) => {
        if (step.finishReason !== 'error') delete failure.error
        return onStepEnd?.(step)
      },
    } as any) as StreamTextResult<ToolSet, any, any>
    const done = (async () => {
      let parts: [string, unknown, ReadonlyArray<any>, LanguageModelUsage, string, ReadonlyArray<StepLike>]
      try {
        parts = (await Promise.all([
          result.text,
          result.responseMessages,
          result.content,
          result.usage,
          result.finishReason,
          result.steps,
        ])) as typeof parts
      } catch (err) {
        const real = NoOutputGeneratedError.isInstance(err) && 'error' in failure ? failure.error : err
        throw await inContext(p.ghuri, () => this.fail(p, real))
      }
      if ('error' in failure || parts[4] === 'error') {
        const error =
          'error' in failure ? failure.error : new AgentError('The model stream ended with an error.')
        failure.error = error
        throw await inContext(p.ghuri, () => this.fail(p, error))
      }
      const [text, responseMessages, content, usage, finishReason, steps] = parts
      return inContext(p.ghuri, () =>
        this.finish(p, {
          text,
          responseMessages: responseMessages as ModelMessage[],
          content,
          usage,
          finishReason,
          steps: steps as ReadonlyArray<StepLike>,
        }),
      )
    })()
    done.catch(() => {})
    p.ghuri?.executionCtx?.waitUntil(done.catch(() => {}))
    const resumable = (this.resumableStreams ?? agentsSettings().RESUMABLE_STREAMS ?? false) && !!p.turn
    return new AgentStream(result, done, p.ctx.conversationId, failure, {
      runId: p.ctx.runId,
      ...(resumable && p.turn ? { recordTo: p.turn } : {}),
      ...(p.ghuri ? { ghuri: p.ghuri } : {}),
    })
  }
}

/** A streaming run (`agent.stream()`). */
export class AgentStream {
  constructor(
    /** The AI SDK `streamText` result (fullStream, textStream, …). */
    readonly result: StreamTextResult<ToolSet, any, any>,
    /**
     * Resolves after the stream finished and the conversation was saved. Rejects with the provider's error (rate
     * limit, overload, bad request…) when the stream failed.
     */
    readonly done: Promise<AgentRunResult>,
    readonly conversationId?: string,
    /** The stream's error, once `onError` reported one (already sent to UI clients as an `error` chunk). */
    private readonly failure: { error?: unknown } = {},
    private readonly options: { runId?: string; recordTo?: TurnLease; ghuri?: GhuriContext } = {},
  ) {}

  private recorded = false

  /** Plain text deltas. */
  get textStream(): AsyncIterable<string> & ReadableStream<string> {
    return this.result.textStream
  }

  /**
   * AI SDK UI message stream chunks (`start`, `text-delta`, `tool-input-available`, `tool-output-available`,
   * `finish`…). The `start` chunk carries `messageMetadata: { conversationId }`. The stream closes only after
   * the conversation was saved.
   */
  toUIMessageStream(): ReadableStream<UIMessageChunk> {
    const conversationId = this.conversationId
    const done = this.done
    const failure = this.failure
    const stream = this.result.toUIMessageStream({
      messageMetadata: ({ part }: { part: { type: string } }) =>
        part.type === 'start' && conversationId ? { conversationId } : undefined,
      onError: (error: unknown) => errorText(error),
    } as any) as unknown as ReadableStream<UIMessageChunk>
    const out = stream.pipeThrough(
      new TransformStream<UIMessageChunk, UIMessageChunk>({
        async flush(controller) {
          try {
            await done
          } catch (err) {
            // A stream error was already sent as an `error` chunk; only report what came after (saving…).
            if ('error' in failure && err === failure.error) return
            controller.enqueue({ type: 'error', errorText: errorText(err) } as UIMessageChunk)
          }
        },
      }),
    )
    const { recordTo, runId, ghuri } = this.options
    if (!recordTo || !runId || !conversationId || this.recorded) return out
    // Resumable: one branch for the client, one recorded in the database; a client that leaves cancels only its own.
    this.recorded = true
    const [client, record] = out.tee()
    const recording = recordStream(record, { conversationId, runId, turn: recordTo, ghuri })
    ghuri?.executionCtx?.waitUntil(recording)
    return client
  }

  /**
   * An SSE `Response` in the AI SDK UI message stream protocol (header `x-conversation-id`), with a `: keep-alive`
   * comment after `AGENTS.STREAM_KEEPALIVE` ms (default 15 000) without output.
   */
  toUIMessageStreamResponse(
    init: { status?: number; headers?: Record<string, string>; keepAlive?: number | false } = {},
  ): Response {
    return uiStreamResponse(this.toUIMessageStream(), {
      ...init,
      headers: {
        ...(this.conversationId ? { 'x-conversation-id': this.conversationId } : {}),
        ...(init.headers ?? {}),
      },
    })
  }
}

export { ConversationNotFound }
