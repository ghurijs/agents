// Confirmation pauses for tools with `needsApproval` (AI SDK tool approvals). A run that wants to call such a tool
// stops with the call pending; its approval request is saved in the conversation. The decision is a tool message
// with `tool-approval-response` parts, from which the AI SDK runs (or denies) the call before the next model step.
import type { ModelMessage } from 'ai'
import { ToolError } from './errors'

/** A tool call waiting for the user's confirmation (`result.pendingApprovals`). */
export interface PendingApproval {
  /** Pass it back in an `ApprovalDecision`. */
  approvalId: string
  toolCallId: string
  toolName: string
  /** The arguments the tool would run with: show them to the user. */
  input: unknown
}

/** The user's decision on a pending approval (`agent.resume()`, `RunOptions.approvals`). */
export interface ApprovalDecision {
  approvalId: string
  approved: boolean
  /** Shown to the model when the call is denied. */
  reason?: string
}

/** A decision names no pending approval, misses one, or comes with a new message. Status 400. */
export class InvalidApproval extends ToolError {
  constructor(message: string, detail?: unknown) {
    super(message, { status: 400, detail })
  }
}

/** Why calls left pending are denied when the user sends a new message instead of deciding. */
export const SUPERSEDED_REASON = 'The user sent a new message instead of confirming this call.'

function partsOf(message: ModelMessage): any[] {
  return Array.isArray(message.content) ? (message.content as any[]) : []
}

/**
 * The approval requests in `messages` that have neither a decision nor a tool result: what a conversation is waiting
 * for. Oldest first.
 */
export function pendingApprovals(messages: ReadonlyArray<ModelMessage>): PendingApproval[] {
  const calls = new Map<string, { toolName: string; input: unknown }>()
  const requests: Array<{ approvalId: string; toolCallId: string }> = []
  const decided = new Set<string>()
  const finished = new Set<string>()
  for (const m of messages) {
    for (const part of partsOf(m)) {
      if (m.role === 'assistant' && part?.type === 'tool-call') {
        calls.set(part.toolCallId, { toolName: part.toolName, input: part.input })
      } else if (m.role === 'assistant' && part?.type === 'tool-approval-request') {
        requests.push({ approvalId: part.approvalId, toolCallId: part.toolCallId })
      } else if (m.role === 'tool' && part?.type === 'tool-approval-response') {
        decided.add(part.approvalId)
      } else if (m.role === 'tool' && (part?.type === 'tool-result' || part?.type === 'tool-error')) {
        finished.add(part.toolCallId)
      }
    }
  }
  return requests
    .filter((r) => !decided.has(r.approvalId) && !finished.has(r.toolCallId))
    .map((r) => {
      const call = calls.get(r.toolCallId)
      return { ...r, toolName: call?.toolName ?? '', input: call?.input }
    })
}

/**
 * The tool message carrying the decisions on `pending`: every pending approval must be decided, and only those.
 * Throws `InvalidApproval`.
 */
export function decisionMessage(pending: PendingApproval[], decisions: ApprovalDecision[]): ModelMessage {
  if (!Array.isArray(decisions) || !decisions.length) {
    throw new InvalidApproval('No approval decisions given.')
  }
  const ids = new Set(pending.map((p) => p.approvalId))
  const seen = new Set<string>()
  for (const d of decisions) {
    if (!d || typeof d.approvalId !== 'string' || typeof d.approved !== 'boolean') {
      throw new InvalidApproval('Each decision needs an approvalId and approved: true or false.')
    }
    if (!ids.has(d.approvalId)) {
      throw new InvalidApproval(`No pending approval '${d.approvalId}' in this conversation.`, {
        pending: pending.map((p) => p.approvalId),
      })
    }
    if (seen.has(d.approvalId)) throw new InvalidApproval(`Approval '${d.approvalId}' was decided twice.`)
    seen.add(d.approvalId)
  }
  const missing = pending.filter((p) => !seen.has(p.approvalId))
  if (missing.length) {
    throw new InvalidApproval(
      `Decide every pending approval: ${missing.map((p) => `'${p.approvalId}' (${p.toolName})`).join(', ')}.`,
      { missing: missing.map((p) => p.approvalId) },
    )
  }
  return {
    role: 'tool',
    content: decisions.map((d) => ({
      type: 'tool-approval-response' as const,
      approvalId: d.approvalId,
      approved: d.approved,
      ...(d.reason ? { reason: d.reason } : {}),
    })),
  } as ModelMessage
}

/**
 * Deny `pending` without running anything, as a tool message with the denials and `execution-denied` results, so the
 * history stays valid (every tool call has a result) when the conversation moves on.
 */
export function denialMessage(pending: PendingApproval[], reason = SUPERSEDED_REASON): ModelMessage {
  return {
    role: 'tool',
    content: [
      ...pending.map((p) => ({
        type: 'tool-approval-response' as const,
        approvalId: p.approvalId,
        approved: false,
        reason,
      })),
      ...pending.map((p) => ({
        type: 'tool-result' as const,
        toolCallId: p.toolCallId,
        toolName: p.toolName,
        output: { type: 'execution-denied' as const, reason },
      })),
    ],
  } as ModelMessage
}
