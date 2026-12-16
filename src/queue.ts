import {
  anonymousUser,
  apps,
  ImproperlyConfigured,
  type MessageBatchLike,
  onQueue,
  type RequestUser,
  tryGetContext,
} from '@ghuri/core'
import type { Agent, AgentInput } from './agent'
import { captureCarried, restoreCarried } from './carry'
import { UsageLimitExceeded } from './errors'
import {
  type ConversationOwner,
  createConversation,
  lastMessageId,
  memoryAvailable,
  ownerPk,
  titleFrom,
} from './memory'
import { Message } from './models'
import { agentsSettings } from './settings'

/** Message body sent to the queue by `enqueue()`. */
export interface AgentJob {
  type: 'ghuri.agents.run'
  agent: string
  input: AgentInput
  /** Primary key of the user to run as (null: anonymous). */
  userId: unknown
  conversationId?: string
  context?: Record<string, unknown>
  /** The job's run id, the same on every attempt: written on the messages it saves (see `runJob()`). */
  runId?: string
  /** The conversation's owner as resolved at enqueue (`RunOptions.owner`); null: the user. */
  owner?: ConversationOwner | null
  /**
   * Request context to restore around the run (`captureContext()` of `@ghuri/core`, e.g. `{ tenant: '42' }`).
   * Left out when there is nothing to carry.
   */
  carried?: Record<string, string>
}

export const AGENT_JOB_TYPE = 'ghuri.agents.run'

export interface EnqueueOptions {
  user?: RequestUser | null
  conversationId?: string | null
  /** Queue producer binding (default `AGENTS.QUEUE_BINDING`, else `'AGENTS_QUEUE'`). */
  binding?: string
  context?: Record<string, unknown>
  /** Who owns the conversation when it is not the user (see `RunOptions.owner`). */
  owner?: ConversationOwner | null
}

/**
 * Send a run to a Cloudflare Queue (consumed by `AgentRouter.consumeQueue()`). A conversation is created up
 * front (when memory is available) so callers can poll it.
 */
export async function enqueueRun(
  agent: Agent,
  input: AgentInput,
  opts: EnqueueOptions = {},
): Promise<{ conversationId?: string }> {
  const name = opts.binding ?? agentsSettings().QUEUE_BINDING ?? 'AGENTS_QUEUE'
  const queue = tryGetContext()?.env?.[name]
  if (!queue || typeof queue.send !== 'function') {
    throw new ImproperlyConfigured(
      `Queue producer binding '${name}' not found: add it to wrangler.jsonc ("queues": { "producers": [...] }) or set AGENTS.QUEUE_BINDING.`,
    )
  }
  const owner = await agent.resolveOwner(opts.user ?? anonymousUser, opts)
  let conversationId = opts.conversationId ?? undefined
  if (!conversationId && agent.memory !== false && memoryAvailable()) {
    const conv = await createConversation(agent.getName(), opts.user, { title: titleFrom(input), owner })
    conversationId = String(conv.pk)
  }
  const carried = captureCarried()
  const job: AgentJob = {
    type: AGENT_JOB_TYPE,
    agent: agent.getName(),
    input,
    userId: ownerPk(opts.user),
    runId: crypto.randomUUID(),
    ...(conversationId ? { conversationId } : {}),
    ...(opts.context ? { context: opts.context } : {}),
    owner: owner ?? null,
    ...(Object.keys(carried).length ? { carried } : {}),
  }
  await queue.send(job)
  return { conversationId }
}

/** What a background run of `runJob()` returns. */
export interface JobRunResult {
  conversationId: string | null
  text: string
  finishReason: string
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((p: any) => (p?.type === 'text' ? p.text : '')).join('')
}

/** How long a background run waits for a running turn of its conversation (`RunOptions.waitForTurn`). */
export const BACKGROUND_TURN_WAIT_MS = 60_000

/**
 * Run a background job (queue consumer, `agents.run` task). Every attempt saves its messages with the job's
 * `runId`, step by step. A retry whose earlier attempt saved some steps continues from them (no input sent again,
 * no tool call repeated); when that attempt already answered, its answer is returned without calling the model. A
 * retry whose saved steps were followed by other messages (the user went on chatting) does not run again.
 */
export async function runJob(
  agent: Agent,
  job: {
    input: AgentInput
    conversationId?: string
    context?: Record<string, unknown>
    runId?: string
    owner?: ConversationOwner | null
  },
  user: RequestUser,
): Promise<JobRunResult> {
  const conversationId = job.conversationId ?? null
  let input = job.input
  if (conversationId && job.runId && memoryAvailable()) {
    const own: any = await Message.objects
      .filter({ conversation: conversationId, runId: job.runId })
      .orderBy('-id')
      .first()
    if (own) {
      const content = own.parts()
      const parts: any[] = Array.isArray(content) ? content : []
      const toolCalls = parts.some((p) => p?.type === 'tool-call')
      // Answered, or stopped for approvals (decided later with `resume()`): nothing to run again.
      const paused = parts.some((p) => p?.type === 'tool-approval-request')
      if (own.role === 'assistant' && (!toolCalls || paused)) {
        return { conversationId, text: textOf(content), finishReason: paused ? 'tool-calls' : 'stop' }
      }
      if ((await lastMessageId(conversationId)) !== Number(own.pk)) {
        console.warn(
          `[ghuri.agents] background run ${job.runId} is not retried: conversation ${conversationId} went on after its saved steps.`,
        )
        return { conversationId, text: '', finishReason: 'other' }
      }
      input = []
    }
  }
  const result = await agent.run(input, {
    user,
    conversationId,
    context: job.context,
    ...(job.runId ? { runId: job.runId } : {}),
    // A chat turn still answering in the same conversation: wait for it rather than fail the job.
    waitForTurn: BACKGROUND_TURN_WAIT_MS,
    // The owner resolved at enqueue (null: the user); there is no request here for `getConversationOwner()`.
    ...(job.owner !== undefined ? { owner: job.owner } : {}),
  })
  return {
    conversationId: result.conversationId ?? conversationId,
    text: result.text,
    finishReason: result.finishReason,
  }
}

/** Load the user a queued run acts for (`AUTH_USER_MODEL`); anonymous when `userId` is null. */
export async function loadJobUser(userId: unknown): Promise<RequestUser> {
  if (userId === null || userId === undefined) return anonymousUser
  const label = (tryGetContext()?.settings.AUTH_USER_MODEL as string | undefined) ?? 'auth.User'
  const model = apps.getModel(label) as any
  return model.objects.get({ pk: userId })
}

/**
 * Register a queue consumer running queued agent jobs with `create(name)` (an `AgentRouter`'s factory).
 * Each run happens inside the request context captured by `enqueue()` (the tenant, …). Messages that are not agent
 * jobs are left alone; failed runs are retried, runs refused by `AGENTS.USAGE_LIMITS` are acked and logged.
 */
export function consumeAgentQueue(queue: string, create: (name: string) => Agent): () => void {
  return onQueue(queue, async (batch: MessageBatchLike<any>) => {
    for (const msg of batch.messages) {
      const job = msg.body as AgentJob
      if (!job || job.type !== AGENT_JOB_TYPE) continue
      try {
        const agent = create(job.agent)
        await restoreCarried(job.carried, async () => {
          await runJob(agent, job, await loadJobUser(job.userId))
        })
        msg.ack()
      } catch (err) {
        if (err instanceof UsageLimitExceeded) {
          // Retrying cannot help before the window resets (hours or weeks): drop the job, like a 429.
          console.warn(`[ghuri.agents] queued run of '${job.agent}' refused: ${err.message}`)
          msg.ack()
          continue
        }
        console.error(`[ghuri.agents] queued run of '${job.agent}' failed:`, err)
        msg.retry()
      }
    }
  })
}
