// Confirmation pauses for tools with `needsApproval` (AI SDK tool approvals). A run that wants to call such a tool
// stops with the call pending; its approval request is saved in the conversation. The decision is a tool message
// with `tool-approval-response` parts, from which the AI SDK runs (or denies) the call before the next model step.
import { IntegrityError } from '@ghuri/orm'
import type { ModelMessage } from 'ai'
import { ToolError } from './errors'
import { type Conversation, ToolApproval } from './models'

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

/**
 * The approval was decided by another request (a concurrent resume, or a new message that denied it), or a confirmed
 * call is still running. Status 409: read the conversation again.
 */
export class ApprovalConflict extends InvalidApproval {
  constructor(message: string, detail?: unknown) {
    super(message, detail)
    this.status = 409
  }
}

/** A decided call with no result this long after the decision is treated as interrupted (its run died). */
export const STALE_DECISION_MS = 10 * 60_000

/** The result given to a confirmed call whose run stopped before it reported one. */
export const UNKNOWN_OUTCOME =
  'The outcome of this call is unknown: the run that executed it stopped before it finished. Check before retrying.'

/** A decision to record: what `claimApprovals()` inserts. */
export interface ApprovalClaim {
  approvalId: string
  toolCallId: string
  toolName: string
  approved: boolean
  reason?: string
}

/**
 * Claim decisions before anything runs: one INSERT of `ToolApproval` rows, whose `approvalId` is unique. A decision
 * another request already claimed fails the whole claim with `ApprovalConflict`, so a call runs at most once.
 */
export async function claimApprovals(
  conversation: Conversation,
  claims: ApprovalClaim[],
  runId?: string,
): Promise<void> {
  if (!claims.length) return
  try {
    await ToolApproval.objects.bulkCreate(
      claims.map(
        (c) =>
          new ToolApproval({
            conversationId: String(conversation.pk),
            approvalId: c.approvalId,
            toolCallId: c.toolCallId,
            toolName: c.toolName.slice(0, 200),
            approved: c.approved,
            reason: c.reason ?? '',
            ...(runId ? { runId } : {}),
          } as any),
      ),
    )
  } catch (err) {
    if (err instanceof IntegrityError) {
      throw new ApprovalConflict('These approvals were already decided by another request.', {
        approvals: claims.map((c) => c.approvalId),
      })
    }
    throw err
  }
}

/** A decision saved in the history whose call has no result yet. */
export interface UnfinishedDecision extends ApprovalClaim {}

/** Decisions in `messages` (approval responses) whose tool call has no result: running, or interrupted. */
export function unfinishedDecisions(messages: ReadonlyArray<ModelMessage>): UnfinishedDecision[] {
  const calls = new Map<string, string>()
  const requests = new Map<string, string>()
  const finished = new Set<string>()
  const decisions: Array<{ approvalId: string; approved: boolean; reason?: string }> = []
  for (const m of messages) {
    for (const part of partsOf(m)) {
      if (m.role === 'assistant' && part?.type === 'tool-call') calls.set(part.toolCallId, part.toolName)
      else if (m.role === 'assistant' && part?.type === 'tool-approval-request')
        requests.set(part.approvalId, part.toolCallId)
      else if (m.role === 'tool' && part?.type === 'tool-approval-response')
        decisions.push({ approvalId: part.approvalId, approved: part.approved === true, reason: part.reason })
      else if (m.role === 'tool' && (part?.type === 'tool-result' || part?.type === 'tool-error'))
        finished.add(part.toolCallId)
    }
  }
  const out: UnfinishedDecision[] = []
  for (const d of decisions) {
    const toolCallId = requests.get(d.approvalId)
    if (!toolCallId || finished.has(toolCallId)) continue
    out.push({ ...d, toolCallId, toolName: calls.get(toolCallId) ?? '' })
  }
  return out
}

/** Results closing decided calls whose run died: an unknown outcome for approved ones, a denial for the others. */
export function closingMessage(decisions: UnfinishedDecision[]): ModelMessage {
  return {
    role: 'tool',
    content: decisions.map((d) => ({
      type: 'tool-result' as const,
      toolCallId: d.toolCallId,
      toolName: d.toolName,
      output: d.approved
        ? { type: 'error-text' as const, value: UNKNOWN_OUTCOME }
        : { type: 'execution-denied' as const, ...(d.reason ? { reason: d.reason } : {}) },
    })),
  } as ModelMessage
}

/**
 * Decided calls without a result: refused (`ApprovalConflict`) while one may still be running, returned for closing
 * once every decision is older than `STALE_DECISION_MS` (or has no claim, e.g. saved before claims existed).
 */
export async function staleDecisions(messages: ReadonlyArray<ModelMessage>): Promise<UnfinishedDecision[]> {
  const open = unfinishedDecisions(messages)
  if (!open.length) return []
  const claims = await ToolApproval.objects.filter({ approvalId__in: open.map((d) => d.approvalId) })
  const cutoff = Date.now() - STALE_DECISION_MS
  const running = claims.filter((c: any) => new Date(c.decidedAt).getTime() > cutoff)
  if (running.length) {
    throw new ApprovalConflict(
      'A confirmed tool call of this conversation is still running; try again shortly.',
      {
        approvals: running.map((c: any) => c.approvalId),
      },
    )
  }
  return open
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
