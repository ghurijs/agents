// One turn at a time per conversation: a run leases its conversation (`ConversationTurn`) before it reads the history,
// renews the lease while it lives and gives it back when it finishes. Leases are taken with one compare-and-set UPDATE
// (or an INSERT the unique conversation column guards), so this works on D1 (no transactions) as on Postgres.
import { IntegrityError, Q } from '@ghuri/orm'
import { AgentError } from './errors'
import type { Conversation } from './models'
import { ConversationTurn, StreamChunk } from './models'

/** How long a turn's lease lasts without renewal; a running turn renews it every third of that. */
export const TURN_LEASE_MS = 60_000

/** Another turn of this conversation is still running (HTTP 409 with `Retry-After`). */
export class ConversationBusy extends AgentError {
  constructor(
    message = 'This conversation is still answering an earlier message. Try again when it has finished.',
    /** Seconds until the running turn's lease ends at the latest. */
    readonly retryAfter = 2,
  ) {
    super(message)
  }
}

/** A conversation's turn, held by one run. */
export interface TurnLease {
  conversationId: string
  runId: string
  /** Mark the turn's stream as recorded (`StreamChunk`), so clients can resume it. */
  markResumable(): Promise<void>
  /** Give the turn back (idempotent). */
  release(): Promise<void>
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

/** Take the turn once: renew our own, take a free or expired one, or create the conversation's row. */
async function tryTake(conversationId: string, runId: string, now: Date): Promise<boolean> {
  const fields = {
    runId,
    startedAt: now,
    expiresAt: new Date(now.getTime() + TURN_LEASE_MS),
    finishedAt: null,
  }
  const taken = await ConversationTurn.objects
    .filter({ conversation: conversationId })
    .filter(Q({ expiresAt__lte: now }).or({ finishedAt__isnull: false }).or({ runId }))
    .update({ ...fields, resumable: false })
  if (taken) return true
  try {
    await ConversationTurn.objects.create({ conversation: conversationId, ...fields } as any)
    return true
  } catch (err) {
    if (err instanceof IntegrityError) return false
    throw err
  }
}

/**
 * Take `conversation`'s turn for `runId`, waiting up to `waitMs` for a running one to finish, or throw
 * `ConversationBusy`. The same `runId` takes its own turn back (a background job's retry). The lease is renewed every
 * third of `TURN_LEASE_MS` until `release()`. Deletes the stream chunks of the conversation's earlier turns.
 */
export async function acquireTurn(
  conversation: Conversation,
  runId: string,
  opts: { waitMs?: number } = {},
): Promise<TurnLease> {
  const conversationId = String(conversation.pk)
  const deadline = Date.now() + (opts.waitMs ?? 0)
  let delay = 250
  while (!(await tryTake(conversationId, runId, new Date()))) {
    if (Date.now() >= deadline) {
      const held = (await ConversationTurn.objects
        .filter({ conversation: conversationId })
        .first()) as ConversationTurn | null
      const left = held ? Math.ceil((new Date(held.expiresAt).getTime() - Date.now()) / 1000) : 2
      throw new ConversationBusy(undefined, Math.min(Math.max(left, 1), 5))
    }
    await sleep(Math.min(delay, Math.max(deadline - Date.now(), 1)))
    delay = Math.min(delay * 2, 2000)
  }
  await StreamChunk.objects.filter({ conversation: conversationId }).exclude({ runId }).delete()
  const mine = () =>
    ConversationTurn.objects.filter({ conversation: conversationId, runId, finishedAt__isnull: true })
  let released = false
  const timer = setInterval(() => {
    mine()
      .update({ expiresAt: new Date(Date.now() + TURN_LEASE_MS) })
      .catch(() => {})
  }, TURN_LEASE_MS / 3)
  ;(timer as { unref?: () => void }).unref?.()
  return {
    conversationId,
    runId,
    async markResumable() {
      await mine().update({ resumable: true })
    },
    async release() {
      if (released) return
      released = true
      clearInterval(timer)
      const now = new Date()
      await mine().update({ finishedAt: now, expiresAt: now })
    },
  }
}

/** The conversation's running turn (unfinished, lease not expired), or null. */
export async function runningTurn(conversationId: string): Promise<ConversationTurn | null> {
  return (await ConversationTurn.objects
    .filter({ conversation: conversationId, finishedAt__isnull: true, expiresAt__gt: new Date() })
    .first()) as ConversationTurn | null
}
