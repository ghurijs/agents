import {
  ImproperlyConfigured,
  path,
  registerExceptionHandler,
  tryGetContext,
  type UrlPatterns,
} from '@ghuri/core'
import {
  APIException,
  type APIRequest,
  APIResponse,
  APIView,
  type AuthenticationClass,
  type BaseAuthentication,
  type BasePermission,
  JSONRenderer,
  NotAuthenticated,
  NotFound,
  ValidationError as RestValidationError,
  Throttled,
} from '@ghuri/rest'
import { APICallError } from 'ai'
import type { Agent, AgentInput } from './agent'
import { ApprovalConflict, type ApprovalDecision, InvalidApproval } from './approvals'
import { ModelResolutionError, UsageLimitExceeded } from './errors'
import { McpServer, type McpServerOptions } from './mcp'
import {
  ConversationNotFound,
  type ConversationOwner,
  conversationOwnerFields,
  getConversation,
  InvalidConversationOwner,
  memoryAvailable,
  ownerLookup,
  unownedFilter,
} from './memory'
import { getConversationModel, Message } from './models'
import { consumeAgentQueue } from './queue'
import { agentsSettings, defaultPermissionClasses } from './settings'
import { followStream, uiStreamResponse } from './streams'
import { registerAgent } from './tasks'
import { ConversationBusy, runningTurn } from './turns'
import { getUsage, usageWindowJSON } from './usage'

export type AgentClass = new () => Agent

/**
 * 503: the agent's model can't be used (missing provider package, API key or Workers AI binding). The reason
 * is shown with `DEBUG`; production answers stay generic.
 */
export class ModelUnavailable extends APIException {
  static override statusCode = 503
  static override defaultDetail = "The agent's language model is not available."
  static override defaultCode = 'model_unavailable'
}

/** 409: approvals already decided by another request, or a confirmed tool call still running. */
export class ApprovalConflictError extends APIException {
  static override statusCode = 409
  static override defaultDetail = 'These approvals were already decided.'
  static override defaultCode = 'approval_conflict'
}

/** 409 + `Retry-After`: another turn of this conversation is still running (`agent.concurrentTurns` off). */
export class ConversationBusyError extends APIException {
  static override statusCode = 409
  static override defaultDetail =
    'This conversation is still answering an earlier message. Try again when it has finished.'
  static override defaultCode = 'conversation_busy'
  constructor(retryAfter: number, detail?: string) {
    super(detail ?? null)
    this.wait = retryAfter
  }
}

/** HTTP status and headers of a failed model call (AI SDK `APICallError`, also inside a `RetryError`). */
function providerFailure(err: unknown): { status: number; headers: Record<string, string> } | undefined {
  let e: any = err
  for (let i = 0; e && i < 4; i++) {
    // Only provider call errors: API exceptions (PermissionDenied, NotAuthenticated…) carry a statusCode too.
    if (APICallError.isInstance(e) && typeof e.statusCode === 'number') {
      return { status: e.statusCode, headers: e.responseHeaders ?? {} }
    }
    e = e.lastError ?? e.cause
  }
  return undefined
}

function retryAfterSeconds(headers: Record<string, string>): number | null {
  const raw = headers['retry-after'] ?? headers['Retry-After']
  if (!raw) return null
  const n = Number(raw)
  if (Number.isFinite(n)) return Math.max(0, n)
  const at = Date.parse(raw)
  return Number.isNaN(at) ? null : Math.max(0, (at - Date.now()) / 1000)
}

/**
 * Map a provider / gateway failure to an API error: 429 (rate limit or spending cap) becomes `Throttled` with
 * `Retry-After`, and 401 / 402 / 403 (bad key, billing) become `ModelUnavailable`, because they are the
 * deployment's problem, not the caller's. Anything else is returned unchanged.
 */
export function modelCallError(err: unknown): unknown {
  if (err instanceof UsageLimitExceeded) return usageThrottled(err)
  const f = providerFailure(err)
  if (!f) return err
  const debug = tryGetContext()?.settings.DEBUG
  if (f.status === 429) {
    return new Throttled(retryAfterSeconds(f.headers), 'The language model is busy or over its usage limit.')
  }
  if (f.status === 401 || f.status === 402 || f.status === 403) {
    return new ModelUnavailable(debug && err instanceof Error ? err.message : undefined)
  }
  return err
}

/**
 * `Throttled` (429, `Retry-After` until the window resets, code `usage_limit_exceeded`) for a run refused by
 * `AGENTS.USAGE_LIMITS`.
 */
export function usageThrottled(err: UsageLimitExceeded): Throttled {
  return new Throttled(err.wait, `Token usage limit reached for this ${err.period}.`, 'usage_limit_exceeded')
}

// A project's own view that runs or enqueues an agent answers the same 429 as the chat view instead of a 500. An
// `EXCEPTION_HANDLER` or a handler the project registers itself comes first.
const HANDLER_KEY = Symbol.for('ghuri.agents.exceptionHandler')
if (!(globalThis as Record<symbol, unknown>)[HANDLER_KEY]) {
  ;(globalThis as Record<symbol, unknown>)[HANDLER_KEY] = true
  registerExceptionHandler(UsageLimitExceeded, (err: UsageLimitExceeded) => {
    const throttled = usageThrottled(err)
    return Response.json(
      { detail: String(throttled.detail) },
      {
        status: throttled.statusCode,
        headers: throttled.wait === null ? {} : { 'Retry-After': String(throttled.wait) },
      },
    )
  })
}

/** `AGENTS.AUTHENTICATION_CLASSES`, else `REST_FRAMEWORK.DEFAULT_AUTHENTICATION_CLASSES`. */
export function agentAuthenticationClasses(): AuthenticationClass[] | undefined {
  return agentsSettings().AUTHENTICATION_CLASSES
}

/** Shared base: agent auth settings, permissions from the agent, JSON only (SSE returned as raw responses). */
abstract class AgentBaseView extends APIView {
  declare agentRouter: AgentRouter
  declare agentName: string
  _agent?: Agent

  override rendererClasses = [JSONRenderer]

  /** The agent instance serving this request. */
  get agent(): Agent {
    this._agent ??= this.agentRouter.create(this.agentName)
    return this._agent
  }

  override getAuthenticators(): BaseAuthentication[] {
    const classes = this.authenticationClasses ?? agentAuthenticationClasses()
    return classes ? classes.map((A) => new A()) : super.getAuthenticators()
  }

  override getPermissions(): BasePermission[] {
    if (this.permissionClasses) return super.getPermissions()
    return this.agent.getPermissionClasses().map((P) => new P())
  }

  // Never 406: SSE clients send `Accept: text/event-stream`; errors are rendered as JSON.
  override performContentNegotiation(request: APIRequest, _force = false): [any, string] {
    return super.performContentNegotiation(request, true)
  }

  /**
   * The request's conversation owner (`agent.getConversationOwner()`), or undefined for the auth user. With a
   * conversation model that declares `ownerFields`, a request that is neither authenticated nor has an owner is
   * refused (`NotAuthenticated`), and so is an incomplete owner.
   */
  protected async requestOwner(request: APIRequest): Promise<ConversationOwner | undefined> {
    let owner: ConversationOwner | undefined
    try {
      owner = await this.agent.resolveOwner(request.user, { request })
      if (owner) ownerLookup(owner)
    } catch (err) {
      if (err instanceof InvalidConversationOwner) throw new NotAuthenticated(err.message)
      throw err
    }
    if (!owner && !request.user.isAuthenticated && memoryAvailable() && conversationOwnerFields()) {
      throw new NotAuthenticated()
    }
    return owner
  }

  protected requireMemory(): void {
    if (!memoryAvailable()) throw new NotFound('Conversation memory is not enabled (install AgentsConfig).')
  }

  /** The requesting user's (or owner's) conversation `id` with this agent, or `NotFound`. */
  protected async ownedConversation(request: APIRequest, id: string): Promise<any> {
    this.requireMemory()
    const owner = await this.requestOwner(request)
    if (!owner && !request.user.isAuthenticated) throw new NotAuthenticated()
    try {
      return await getConversation(this.agentName, id, request.user, { owner })
    } catch (err) {
      if (err instanceof ConversationNotFound) throw new NotFound(err.message)
      throw err
    }
  }
}

function wantsStream(request: APIRequest): boolean {
  const q = request.queryParams.get('stream')
  if (q !== null) return ['1', 'true', 'yes'].includes(q.toLowerCase())
  return (request.header('accept') ?? '').includes('text/event-stream')
}

/** Text of the last user message of AI SDK UI messages (`useChat` request bodies). */
function lastUserText(messages: unknown): string | undefined {
  if (!Array.isArray(messages)) return undefined
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m?.role !== 'user') continue
    if (typeof m.content === 'string') return m.content
    if (Array.isArray(m.parts))
      return m.parts
        .filter((p: any) => p?.type === 'text')
        .map((p: any) => p.text)
        .join('')
  }
  return undefined
}

/** Decisions in a request body: `approvals: [{ approvalId, approved, reason? }]`. */
function bodyApprovals(value: unknown): ApprovalDecision[] | undefined {
  if (value === undefined || value === null) return undefined
  const ok =
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (d) =>
        d &&
        typeof d === 'object' &&
        typeof d.approvalId === 'string' &&
        typeof d.approved === 'boolean' &&
        (d.reason === undefined || typeof d.reason === 'string'),
    )
  if (!ok) {
    throw new RestValidationError({
      approvals: ['A list of { approvalId, approved, reason? } decisions.'],
    })
  }
  return (value as ApprovalDecision[]).map((d) => ({
    approvalId: d.approvalId,
    approved: d.approved,
    ...(d.reason ? { reason: d.reason } : {}),
  }))
}

/**
 * Decisions in an AI SDK `useChat` body: the last message is the assistant's, with tool parts the user answered
 * (`addToolApprovalResponse()`, state `approval-responded`).
 */
function uiApprovals(messages: unknown): ApprovalDecision[] | undefined {
  if (!Array.isArray(messages)) return undefined
  const last = messages[messages.length - 1]
  if (last?.role !== 'assistant' || !Array.isArray(last.parts)) return undefined
  const decisions = last.parts
    .filter((p: any) => p?.state === 'approval-responded' && p.approval && typeof p.approval.id === 'string')
    .map((p: any) => ({
      approvalId: p.approval.id,
      approved: p.approval.approved === true,
      ...(typeof p.approval.reason === 'string' && p.approval.reason ? { reason: p.approval.reason } : {}),
    }))
  return decisions.length ? decisions : undefined
}

/**
 * `POST <name>/chat` — `{ message, conversationId? }` (or an AI SDK `useChat` body with `messages`). A run that
 * stops for approvals (`needsApproval`) answers with `pendingApprovals`; send the decisions as
 * `{ conversationId, approvals: [{ approvalId, approved, reason? }] }` (or from `useChat` with
 * `addToolApprovalResponse()`), without a message. Streams the
 * AI SDK UI message stream as SSE when `Accept: text/event-stream` or `?stream=1`, otherwise answers JSON
 * `{ conversationId, text, toolCalls, usage, finishReason }`.
 */
export class AgentChatView extends AgentBaseView {
  async post(request: APIRequest): Promise<Response | APIResponse> {
    const body = (request.data ?? {}) as Record<string, any>
    const approvals = bodyApprovals(body.approvals) ?? uiApprovals(body.messages)
    const message = approvals
      ? undefined
      : typeof body.message === 'string'
        ? body.message
        : lastUserText(body.messages)
    if (!approvals && (typeof message !== 'string' || !message.trim()))
      throw new RestValidationError({ message: ['This field is required.'] })
    const conversationId = body.conversationId ?? null
    if (conversationId !== null && typeof conversationId !== 'string')
      throw new RestValidationError({ conversationId: ['Must be a string.'] })
    if (approvals && !conversationId)
      throw new RestValidationError({ conversationId: ['Required with approvals.'] })
    const input: AgentInput = approvals ? [] : (message as string)
    // Resolve (and check) the owner here, so an anonymous caller without one is refused like on the other views.
    const owner = await this.requestOwner(request)
    const opts = {
      user: request.user,
      conversationId,
      request,
      owner: owner ?? null,
      ...(approvals ? { approvals } : {}),
    }
    try {
      if (wantsStream(request)) {
        const stream = await this.agent.stream(input, opts)
        return stream.toUIMessageStreamResponse()
      }
      const r = await this.agent.run(input, opts)
      return new APIResponse({
        conversationId: r.conversationId ?? null,
        text: r.text,
        toolCalls: r.toolCalls,
        usage: r.usage,
        finishReason: r.finishReason,
        pendingApprovals: r.pendingApprovals,
      })
    } catch (err) {
      if (err instanceof ConversationNotFound) throw new NotFound(err.message)
      if (err instanceof ApprovalConflict) throw new ApprovalConflictError(err.message)
      if (err instanceof ConversationBusy) throw new ConversationBusyError(err.retryAfter)
      if (err instanceof InvalidApproval) {
        throw new RestValidationError({ approvals: [err.message] })
      }
      if (err instanceof ModelResolutionError)
        throw new ModelUnavailable(tryGetContext()?.settings.DEBUG ? err.message : undefined)
      throw modelCallError(err)
    }
  }
}

function conversationJSON(c: any): Record<string, unknown> {
  return {
    id: String(c.pk),
    agent: c.agent,
    title: c.title,
    metadata: c.metadata ?? {},
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  }
}

/**
 * `GET <name>/conversations/` — the requesting user's conversations with the agent (newest first); with
 * `agent.getConversationOwner()`, the owner's.
 */
export class ConversationListView extends AgentBaseView {
  async get(request: APIRequest): Promise<APIResponse> {
    this.requireMemory()
    const owner = await this.requestOwner(request)
    if (!owner && !request.user.isAuthenticated) throw new NotAuthenticated()
    const limit = Math.min(Math.max(Number(request.query.limit) || 50, 1), 200)
    const offset = Math.max(Number(request.query.offset) || 0, 0)
    let qs = getConversationModel().objects.filter({
      ...(owner ? ownerLookup(owner) : { user: request.user.pk }),
      agent: this.agentName,
    })
    const unowned = owner ? undefined : unownedFilter()
    if (unowned) qs = qs.filter(unowned)
    const [count, rows] = await Promise.all([
      qs.count(),
      qs.orderBy('-updatedAt').slice(offset, offset + limit),
    ])
    return new APIResponse({ count, results: rows.map(conversationJSON) })
  }
}

/**
 * `GET / DELETE <name>/conversations/<id>/` — one conversation with its messages (owner only). `?after=<message id>`
 * returns only the messages saved after that one: a client that lost its stream reads what the run saved since
 * (messages are saved step by step).
 */
export class ConversationDetailView extends AgentBaseView {
  protected async conversation(request: APIRequest, id: string): Promise<any> {
    return this.ownedConversation(request, id)
  }

  async get(request: APIRequest, kwargs: Record<string, any>): Promise<APIResponse> {
    const conv = await this.conversation(request, String(kwargs.id))
    const after = request.queryParams.get('after')
    if (after !== null && !/^\d+$/.test(after)) throw new RestValidationError({ after: ['A message id.'] })
    const rows: any[] = await Message.objects
      .filter({ conversation: String(conv.pk), ...(after !== null ? { id__gt: Number(after) } : {}) })
      .orderBy('id')
    return new APIResponse({
      ...conversationJSON(conv),
      messages: rows.map((m) => ({ id: m.pk, role: m.role, content: m.parts(), createdAt: m.createdAt })),
    })
  }

  async delete(request: APIRequest, kwargs: Record<string, any>): Promise<APIResponse> {
    const conv = await this.conversation(request, String(kwargs.id))
    await conv.delete()
    return new APIResponse(null, { status: 204 })
  }
}

/**
 * `GET <name>/chat/<conversationId>/stream` — resume the stream of the conversation's running turn (what
 * `useChat({ resume: true })` requests, with the conversation id as the chat id): the recorded chunks from the start,
 * then the new ones until the answer ends. 204 when nothing is running or the agent does not record its streams
 * (`resumableStreams`); then read the saved messages (`conversations/<id>/`).
 */
export class AgentStreamResumeView extends AgentBaseView {
  async get(request: APIRequest, kwargs: Record<string, any>): Promise<Response> {
    const conv = await this.ownedConversation(request, String(kwargs.id))
    const turn = await runningTurn(String(conv.pk))
    if (!turn?.resumable) return new Response(null, { status: 204 })
    return uiStreamResponse(followStream(String(conv.pk), String(turn.runId), { ghuri: tryGetContext() }), {
      headers: { 'x-conversation-id': String(conv.pk) },
    })
  }
}

/**
 * `GET usage/` — the requesting user's token usage of the current UTC day and month, with limits
 * (`AGENTS.USAGE_LIMITS`): `{ results: [{ scope, key, period, start, resetsAt, used, limit, remaining, … }] }`.
 * Permissions: `AGENTS.PERMISSION_CLASSES` (default `IsAuthenticated`).
 */
export class UsageView extends APIView {
  override rendererClasses = [JSONRenderer]

  override getAuthenticators(): BaseAuthentication[] {
    const classes = this.authenticationClasses ?? agentAuthenticationClasses()
    return classes ? classes.map((A) => new A()) : super.getAuthenticators()
  }

  override getPermissions(): BasePermission[] {
    if (this.permissionClasses) return super.getPermissions()
    return defaultPermissionClasses().map((P) => new P())
  }

  override performContentNegotiation(request: APIRequest, _force = false): [any, string] {
    return super.performContentNegotiation(request, true)
  }

  async get(request: APIRequest): Promise<APIResponse> {
    const windows = await getUsage({ user: request.user, request })
    return new APIResponse({ results: windows.map(usageWindowJSON) })
  }
}

export interface AgentRouterOptions {
  /** URL name prefix (default `'agents'`: `agents-support-chat`). */
  urlNamePrefix?: string
}

/**
 * Serves agents over HTTP (and MCP).
 *
 * ```ts
 * const agents = new AgentRouter()
 * agents.register('support', SupportAgent)
 * export const urlpatterns = [path('agents/', include(agents.urls)), path('mcp/', agents.mcp({ name: 'shop' }))]
 * // POST /agents/support/chat   GET /agents/support/conversations/   GET|DELETE /agents/support/conversations/<id>/
 * // GET /agents/usage/ (token usage and limits of the requesting user)
 * ```
 */
export class AgentRouter {
  readonly registry = new Map<string, AgentClass>()
  readonly opts: AgentRouterOptions
  _urls?: UrlPatterns

  constructor(opts: AgentRouterOptions = {}) {
    this.opts = opts
  }

  /** Register an agent class under `name` (URL segment, conversation `agent` value, MCP `ask_<name>`). */
  register(name: string, agentClass: AgentClass): this {
    if (!/^[A-Za-z0-9_-]+$/.test(name))
      throw new ImproperlyConfigured(`Agent name '${name}' may only contain letters, digits, '_' and '-'.`)
    if (this.registry.has(name))
      throw new ImproperlyConfigured(`An agent named '${name}' is already registered.`)
    this.registry.set(name, agentClass)
    registerAgent(name, agentClass)
    this._urls = undefined
    return this
  }

  /**
   * Consume queued runs (`agent.enqueue()`) from the Cloudflare Queue named `queue` (default: every queue).
   * Call it once, e.g. from an AppConfig's `ready()`. Returns an unregister function.
   */
  consumeQueue(queue = '*'): () => void {
    return consumeAgentQueue(queue, (name) => this.create(name))
  }

  /** A fresh agent instance for `name`. */
  create(name: string): Agent {
    const cls = this.registry.get(name)
    if (!cls) throw new ImproperlyConfigured(`No agent registered as '${name}'.`)
    const agent = new cls()
    agent.agentName = name
    return agent
  }

  /** Registered agent names. */
  get names(): string[] {
    return [...this.registry.keys()]
  }

  getUrls(): UrlPatterns {
    const prefix = this.opts.urlNamePrefix ?? 'agents'
    const out: UrlPatterns = [path('usage/', UsageView.asView(), { name: `${prefix}-usage` })]
    for (const name of this.registry.keys()) {
      const init = { agentRouter: this, agentName: name }
      const chat = AgentChatView.asView(init)
      out.push(
        path(`${name}/chat/`, chat, { name: `${prefix}-${name}-chat` }),
        path(`${name}/chat`, chat),
        path(`${name}/conversations/`, ConversationListView.asView(init), {
          name: `${prefix}-${name}-conversations`,
        }),
        path(`${name}/conversations/<uuid:id>/`, ConversationDetailView.asView(init), {
          name: `${prefix}-${name}-conversation`,
        }),
        path(`${name}/chat/<uuid:id>/stream`, AgentStreamResumeView.asView(init), {
          name: `${prefix}-${name}-stream`,
        }),
      )
    }
    return out
  }

  /**
   * A Streamable HTTP MCP endpoint exposing `tools` plus the registered agents as `ask_<name>` tools
   * (`agents: false` to leave them out, or a list of names). Mount it with `path('mcp/', agents.mcp())`.
   */
  mcp(opts: Omit<McpServerOptions, 'agents'> & { agents?: boolean | string[] } = {}): UrlPatterns {
    return this.mcpServer(opts).urls
  }

  /** The `McpServer` behind `mcp()` (for tests / custom mounting). */
  mcpServer(opts: Omit<McpServerOptions, 'agents'> & { agents?: boolean | string[] } = {}): McpServer {
    const { agents = true, ...rest } = opts
    const names = agents === true ? this.names : agents === false ? [] : agents
    const factories: Record<string, () => Agent> = {}
    for (const name of names) factories[name] = () => this.create(name)
    return new McpServer({ ...rest, agents: factories })
  }

  /** URL patterns to `include()`. */
  get urls(): UrlPatterns {
    this._urls ??= this.getUrls()
    return this._urls
  }
}
