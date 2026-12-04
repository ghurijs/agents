// Tools from a remote MCP server (Streamable HTTP): `McpClientTools` lists them when a run starts — as the run's
// user, with per-run headers such as a Bearer token — and calls them over the same session. Workers-safe: only
// `fetch`, streams and `TextDecoder`.
import { ImproperlyConfigured } from '@ghuri/core'
import type { AgentRunContext } from './agent'
import { AgentError, ToolError } from './errors'
import { sanitizeToolName } from './tools/schema'
import {
  type AgentTool,
  approvalFor,
  type JSONSchema,
  type ToolAnnotations,
  type ToolContext,
  Toolkit,
  type ToolkitApproval,
} from './tools/types'

/** The MCP protocol revision the client asks for (sessions, JSON or SSE answers). */
export const MCP_CLIENT_PROTOCOL_VERSION = '2025-06-18'

type MaybePromise<T> = T | Promise<T>
type PerRun<T> = T | ((ctx: AgentRunContext) => MaybePromise<T>)

export interface McpClientToolsOptions {
  /** The server's MCP endpoint (`https://api.example.com/mcp/`), or a function of the run. */
  url: PerRun<string>
  /** Extra request headers, or a function of the run (e.g. the signed-in user's credentials). */
  headers?: PerRun<Record<string, string>>
  /** A Bearer token (`Authorization: Bearer …`), or a function of the run returning the user's token. */
  token?: PerRun<string | null | undefined>
  /** Prefix of the tool names (`crm` → `crm_search`). Default: the server's names. */
  prefix?: string
  /** Only these remote tools (server names). */
  include?: string[]
  /** Leave these remote tools out (server names). */
  exclude?: string[]
  /**
   * Confirm calls with the user before they run: `true`, `'writes'` (tools not annotated `readOnlyHint`), a list of
   * server tool names, or per name (`{ delete_contact: true, '*': false }`).
   */
  needsApproval?: ToolkitApproval
  /**
   * Called with the URL before every request; throw to refuse it (an allow-list of hosts, no private addresses…).
   * Redirects are never followed.
   */
  checkUrl?: (url: URL, ctx: AgentRunContext) => MaybePromise<void>
  /** Largest response body read, in bytes (default 4 MiB). */
  maxResponseBytes?: number
  /** Time limit of each request in milliseconds (default 30 s). */
  timeoutMs?: number
  /** At most this many `tools/list` pages (default 20). */
  maxPages?: number
  /** `fetch` to use (a service binding's, a test's). Default: the global `fetch`. */
  fetch?: (input: string, init: RequestInit) => Promise<Response>
  /** `clientInfo` sent in `initialize` (default `{ name: 'ghuri-agents', version: '1' }`). */
  clientInfo?: { name: string; version: string }
}

/** A remote MCP server refused or failed a request. `status` is the HTTP status (401: authenticate again). */
export class McpClientError extends AgentError {
  status?: number
  /** JSON-RPC error code, when the server answered one. */
  code?: number
  constructor(message: string, opts: { status?: number; code?: number; cause?: unknown } = {}) {
    super(message, { cause: opts.cause })
    this.status = opts.status
    this.code = opts.code
  }
}

/** A tool as `tools/list` describes it. */
export interface McpRemoteTool {
  name: string
  title?: string
  description?: string
  inputSchema?: JSONSchema
  outputSchema?: JSONSchema
  annotations?: ToolAnnotations
}

/** What `tools/call` answers. */
export interface McpCallToolResult {
  content?: Array<{ type: string; text?: string; [key: string]: unknown }>
  structuredContent?: unknown
  isError?: boolean
}

const DEFAULT_MAX_BYTES = 4 * 1024 * 1024
const DEFAULT_TIMEOUT = 30_000

async function readCapped(res: Response, max: number): Promise<string> {
  const declared = Number(res.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > max) {
    await res.body?.cancel()
    throw new McpClientError(`MCP response too large (${declared} bytes, limit ${max}).`)
  }
  if (!res.body) return ''
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let size = 0
  let text = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > max) {
      await reader.cancel()
      throw new McpClientError(`MCP response too large (over ${max} bytes).`)
    }
    text += decoder.decode(value, { stream: true })
  }
  return text + decoder.decode()
}

/** The JSON-RPC messages of an SSE body (`data:` lines of each event). */
function sseMessages(text: string): unknown[] {
  const out: unknown[] = []
  for (const event of text.split(/\r?\n\r?\n/)) {
    const data = event
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).replace(/^ /, ''))
      .join('\n')
    if (!data) continue
    try {
      out.push(JSON.parse(data))
    } catch {
      // not JSON: ignore (comments, keep-alives)
    }
  }
  return out
}

/** One MCP session with a server (`initialize`, then requests with its `Mcp-Session-Id`). */
export class McpClient {
  private sessionId?: string
  private protocolVersion?: string
  private nextId = 1
  private initialized = false

  constructor(
    readonly url: string,
    private readonly opts: {
      headers: Record<string, string>
      checkUrl?: (url: URL) => MaybePromise<void>
      maxResponseBytes?: number
      timeoutMs?: number
      fetch?: McpClientToolsOptions['fetch']
      clientInfo?: { name: string; version: string }
      signal?: AbortSignal
    },
  ) {}

  /** `initialize` + `notifications/initialized` (once). */
  async initialize(): Promise<void> {
    if (this.initialized) return
    const result = await this.send('initialize', {
      protocolVersion: MCP_CLIENT_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: this.opts.clientInfo ?? { name: 'ghuri-agents', version: '1' },
    })
    this.protocolVersion =
      typeof result?.protocolVersion === 'string' ? result.protocolVersion : MCP_CLIENT_PROTOCOL_VERSION
    this.initialized = true
    await this.send('notifications/initialized', undefined, { notification: true })
  }

  /** Every tool of the server (`tools/list`, all pages). */
  async listTools(maxPages = 20): Promise<McpRemoteTool[]> {
    await this.initialize()
    const tools: McpRemoteTool[] = []
    let cursor: string | undefined
    for (let page = 0; page < maxPages; page++) {
      const result = await this.request('tools/list', cursor ? { cursor } : {})
      if (Array.isArray(result?.tools)) tools.push(...result.tools)
      cursor = typeof result?.nextCursor === 'string' && result.nextCursor ? result.nextCursor : undefined
      if (!cursor) return tools
    }
    throw new McpClientError(`MCP server ${this.url} listed more than ${maxPages} pages of tools.`)
  }

  /** `tools/call`. */
  async callTool(name: string, args: unknown, signal?: AbortSignal): Promise<McpCallToolResult> {
    await this.initialize()
    return this.request('tools/call', { name, arguments: args ?? {} }, signal)
  }

  /** A request; a session the server forgot (404) is started again once. */
  async request(method: string, params?: unknown, signal?: AbortSignal): Promise<any> {
    try {
      return await this.send(method, params, { signal })
    } catch (err) {
      if (!(err instanceof McpClientError) || err.status !== 404 || !this.sessionId) throw err
      this.sessionId = undefined
      this.initialized = false
      await this.initialize()
      return this.send(method, params, { signal })
    }
  }

  private async send(
    method: string,
    params: unknown,
    opts: { notification?: boolean; signal?: AbortSignal } = {},
  ): Promise<any> {
    const target = new URL(this.url)
    await this.opts.checkUrl?.(target)
    const id = opts.notification ? undefined : this.nextId++
    const headers: Record<string, string> = {
      ...this.opts.headers,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(this.sessionId ? { 'Mcp-Session-Id': this.sessionId } : {}),
      ...(this.protocolVersion ? { 'MCP-Protocol-Version': this.protocolVersion } : {}),
    }
    const signals = [AbortSignal.timeout(this.opts.timeoutMs ?? DEFAULT_TIMEOUT)]
    if (this.opts.signal) signals.push(this.opts.signal)
    if (opts.signal) signals.push(opts.signal)
    const fetcher = this.opts.fetch ?? ((input: string, init: RequestInit) => fetch(input, init))
    let res: Response
    try {
      res = await fetcher(target.toString(), {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          ...(id !== undefined ? { id } : {}),
          method,
          ...(params !== undefined ? { params } : {}),
        }),
        redirect: 'manual',
        signal: AbortSignal.any(signals),
      })
    } catch (err) {
      throw new McpClientError(`MCP request to ${target.host} failed: ${(err as Error)?.message ?? err}`, {
        cause: err,
      })
    }
    const session = res.headers.get('mcp-session-id')
    if (session) this.sessionId = session
    if ((res.status >= 300 && res.status < 400) || res.type === 'opaqueredirect') {
      await res.body?.cancel()
      throw new McpClientError(`MCP server ${target.host} answered a redirect, which is not followed.`, {
        status: res.status,
      })
    }
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel()
      throw new McpClientError(
        `MCP server ${target.host} refused the credentials (HTTP ${res.status}): authenticate again.`,
        { status: res.status },
      )
    }
    if (opts.notification && (res.status === 202 || res.status === 204 || res.ok)) {
      await res.body?.cancel()
      return undefined
    }
    if (!res.ok) {
      const body = await readCapped(res, 4096).catch(() => '')
      throw new McpClientError(
        `MCP server ${target.host} answered HTTP ${res.status}${body ? `: ${body.slice(0, 200)}` : ''}.`,
        { status: res.status },
      )
    }
    const text = await readCapped(res, this.opts.maxResponseBytes ?? DEFAULT_MAX_BYTES)
    const type = res.headers.get('content-type') ?? ''
    let messages: unknown[]
    if (type.includes('text/event-stream')) messages = sseMessages(text)
    else {
      try {
        const parsed = JSON.parse(text)
        messages = Array.isArray(parsed) ? parsed : [parsed]
      } catch (err) {
        throw new McpClientError(`MCP server ${target.host} answered invalid JSON.`, { cause: err })
      }
    }
    const reply = messages.find(
      (m: any) => m && typeof m === 'object' && m.id === id && ('result' in m || 'error' in m),
    ) as any
    if (!reply) throw new McpClientError(`MCP server ${target.host} sent no answer to '${method}'.`)
    if (reply.error) {
      throw new McpClientError(`MCP '${method}' failed: ${reply.error.message ?? 'error'}`, {
        code: reply.error.code,
        status: res.status,
      })
    }
    return reply.result
  }
}

function resolve<T>(value: PerRun<T> | undefined, ctx: AgentRunContext): MaybePromise<T | undefined> {
  return typeof value === 'function' ? (value as (ctx: AgentRunContext) => MaybePromise<T>)(ctx) : value
}

/** A `tools/call` result as the model sees it: structured content, the text, or the content parts. */
export function mcpToolOutput(result: McpCallToolResult, toolName: string): unknown {
  const content = Array.isArray(result?.content) ? result.content : []
  const text = content
    .filter((c) => c?.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text)
    .join('\n')
  if (result?.isError) throw new ToolError(text || `${toolName} failed.`)
  if (result?.structuredContent !== undefined) return result.structuredContent
  if (content.length && content.every((c) => c?.type === 'text')) return text
  return content
}

/**
 * The tools of a remote MCP server, listed when a run starts and called over one session per run, with headers
 * of the run (the signed-in user's token):
 *
 * ```ts
 * tools = [new McpClientTools({
 *   url: 'https://crm.example.com/mcp/',
 *   token: (ctx) => ctx.extra.crmToken as string,
 *   prefix: 'crm',
 *   needsApproval: 'writes',
 *   checkUrl: (url) => { if (url.hostname !== 'crm.example.com') throw new Error('host not allowed') },
 * })]
 * ```
 *
 * Tools come in name order, so a cached prompt prefix stays the same. Redirects are not followed and answers are
 * capped (`maxResponseBytes`). A refused token is `McpClientError` with `status` 401.
 */
export class McpClientTools extends Toolkit {
  private last?: AgentTool[]

  constructor(readonly options: McpClientToolsOptions) {
    super()
    if (!options?.url) throw new ImproperlyConfigured('McpClientTools needs a `url`.')
  }

  /** The tools of the last run that loaded them (for reports); a run loads its own with `loadTools()`. */
  getTools(): AgentTool[] {
    if (!this.last) {
      throw new ImproperlyConfigured(
        'McpClientTools lists its tools over the network when a run starts: use `await agent.loadTools(ctx)`.',
      )
    }
    return this.last
  }

  /** A session with the server for `ctx` (headers and token of the run). */
  async connect(ctx: AgentRunContext): Promise<McpClient> {
    const o = this.options
    const url = await resolve(o.url, ctx)
    if (!url) throw new ImproperlyConfigured('McpClientTools: `url` gave no URL.')
    const token = await resolve(o.token, ctx)
    const headers = {
      ...((await resolve(o.headers, ctx)) ?? {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    }
    return new McpClient(url, {
      headers,
      ...(o.checkUrl ? { checkUrl: (u: URL) => o.checkUrl!(u, ctx) } : {}),
      ...(o.maxResponseBytes ? { maxResponseBytes: o.maxResponseBytes } : {}),
      ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}),
      ...(o.fetch ? { fetch: o.fetch } : {}),
      ...(o.clientInfo ? { clientInfo: o.clientInfo } : {}),
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    })
  }

  /** List the server's tools for a run (`Agent.loadTools()` calls this). */
  async loadTools(ctx: AgentRunContext): Promise<AgentTool[]> {
    const o = this.options
    const client = await this.connect(ctx)
    const remote = (await client.listTools(o.maxPages ?? 20))
      .filter((t) => t && typeof t.name === 'string')
      .filter((t) => !o.include || o.include.includes(t.name))
      .filter((t) => !o.exclude?.includes(t.name))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    const tools = remote.map((t) => this.toAgentTool(client, t))
    const seen = new Set<string>()
    for (const t of tools) {
      if (seen.has(t.name))
        throw new ImproperlyConfigured(`McpClientTools: two remote tools are named '${t.name}'.`)
      seen.add(t.name)
    }
    this.last = tools
    return tools
  }

  protected toAgentTool(client: McpClient, remote: McpRemoteTool): AgentTool {
    const name = sanitizeToolName(this.options.prefix ? `${this.options.prefix}_${remote.name}` : remote.name)
    const schema =
      remote.inputSchema && typeof remote.inputSchema === 'object'
        ? { type: 'object', ...remote.inputSchema }
        : { type: 'object', properties: {} }
    const annotations: ToolAnnotations | undefined =
      remote.annotations || remote.title
        ? { ...(remote.title ? { title: remote.title } : {}), ...remote.annotations }
        : undefined
    const approval = approvalFor(
      this.options.needsApproval,
      [remote.name],
      remote.annotations?.readOnlyHint === true,
    )
    return {
      name,
      description: remote.description ?? remote.title ?? remote.name,
      inputSchema: schema,
      ...(remote.outputSchema ? { outputSchema: remote.outputSchema } : {}),
      ...(annotations ? { annotations } : {}),
      ...(approval ? { needsApproval: approval } : {}),
      async execute(input: unknown, ctx: ToolContext) {
        let result: McpCallToolResult
        try {
          result = await client.callTool(remote.name, input, ctx.signal)
        } catch (err) {
          if (err instanceof McpClientError) {
            throw new ToolError(err.message, { status: err.status ?? 502, cause: err })
          }
          throw err
        }
        return mcpToolOutput(result, remote.name)
      },
    }
  }
}
