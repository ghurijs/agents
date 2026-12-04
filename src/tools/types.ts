import type { RequestUser } from '@ghuri/core'
import type { APIRequest } from '@ghuri/rest'

/** A JSON Schema object (draft 2020-12). */
export type JSONSchema = Record<string, unknown>

/** Who and what a tool runs for. Every tool executes as `user`. */
export interface ToolContext {
  /** The requesting user (tools never escalate beyond this user's permissions). */
  user: RequestUser
  /** The agent running the tool (absent for direct MCP calls). */
  agent?: unknown
  conversationId?: string
  toolCallId?: string
  signal?: AbortSignal
  /** The REST request of the HTTP chat / MCP call, when there is one. */
  request?: APIRequest
}

/**
 * Whether a call must be confirmed by the user before the tool runs: `true`, or a function of the call's arguments
 * (`(input, ctx) => input.amount > 100`). The run stops with the call in `result.pendingApprovals`;
 * `agent.resume(conversationId, decisions)` runs (or denies) it.
 */
export type NeedsApproval = boolean | ((input: any, ctx: ToolContext) => boolean | Promise<boolean>)

/**
 * `needsApproval` of a toolkit (`ModelTools`, `ViewSetTools`, `RouterTools`): for every tool (`true`), for every tool
 * that is not read-only (`'writes'`), for some actions (`['create', 'delete']`), or per action
 * (`{ delete: true, update: (input) => 'price' in input, '*': false }`).
 */
export type ToolkitApproval = boolean | 'writes' | string[] | Record<string, NeedsApproval>

/** The `needsApproval` of one toolkit action (`'*'` is the fallback of a per-action map). */
export function approvalFor(
  option: ToolkitApproval | undefined,
  names: string[],
  readOnly: boolean,
): NeedsApproval | undefined {
  if (option === undefined || option === false) return undefined
  if (option === true) return true
  if (option === 'writes') return readOnly ? undefined : true
  if (Array.isArray(option)) return names.some((n) => option.includes(n)) ? true : undefined
  for (const n of names) if (Object.hasOwn(option, n)) return option[n] || undefined
  return Object.hasOwn(option, '*') ? option['*'] || undefined : undefined
}

/** MCP tool annotations (hints for clients; also useful for UIs). */
export interface ToolAnnotations {
  title?: string
  readOnlyHint?: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
}

/**
 * A normalized tool, the common currency of agents (AI SDK tools) and the MCP server. `ModelTools`,
 * `ViewSetTools`, `RouterTools`, `tool()` and `@tool` methods all produce these.
 */
export interface AgentTool {
  /** Sanitized name (`posts_list`), unique within an agent / MCP server. */
  name: string
  description: string
  /** JSON Schema of the arguments (always `type: 'object'`). */
  inputSchema: JSONSchema
  /** JSON Schema of the result, when known. */
  outputSchema?: JSONSchema
  annotations?: ToolAnnotations
  /**
   * OAuth scopes the access token must grant to see and call this tool over MCP (all of them). Ignored when the MCP
   * server is not in OAuth mode and by agents.
   */
  scopes?: string[]
  /**
   * Example arguments, shown to models after the description (`Example input: {...}`, at most three). One or two
   * realistic examples help smaller models fill in arguments correctly.
   */
  examples?: Array<Record<string, unknown>>
  /** Confirm calls with the user before running them (agents only; MCP clients confirm on their own). */
  needsApproval?: NeedsApproval
  /** Validate / coerce raw arguments; throws `ToolInputError`. Defaults to accepting any object. */
  parse?(input: unknown): unknown
  /** Run the tool. Throw `ToolError` for failures the model should see. */
  execute(input: any, ctx: ToolContext): unknown
}

/**
 * A collection of tools (`ModelTools`, `ViewSetTools`, `RouterTools`, `McpClientTools`, or your own). A toolkit whose
 * tools depend on the run or must be fetched (a remote server's) implements `loadTools(ctx)`, which agents await
 * when a run starts.
 */
export abstract class Toolkit {
  abstract getTools(): AgentTool[]
  /** The tools for one run (awaited by `Agent.loadTools()`); default: `getTools()`. */
  loadTools?(ctx: any): Promise<AgentTool[]>
}

export function isToolkit(value: unknown): value is Toolkit {
  return !!value && typeof (value as Toolkit).getTools === 'function'
}

export function isAgentTool(value: unknown): value is AgentTool {
  return (
    !!value &&
    typeof value === 'object' &&
    typeof (value as AgentTool).name === 'string' &&
    typeof (value as AgentTool).execute === 'function' &&
    typeof (value as AgentTool).inputSchema === 'object'
  )
}
