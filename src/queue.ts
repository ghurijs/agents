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
import { createConversation, lastMessageId, memoryAvailable, ownerPk, titleFrom } from './memory'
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
  /** Id of the conversation's last message when the job was enqueued (see `runJob()`). */
  after?: number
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
  let conversationId = opts.conversationId ?? undefined
  if (!conversationId && agent.memory !== false && memoryAvailable()) {
    const conv = await createConversation(agent.getName(), opts.user, { title: titleFrom(input) })
    conversationId = String(conv.pk)
  }
  const carried = captureCarried()
  const job: AgentJob = {
    type: AGENT_JOB_TYPE,
    agent: agent.getName(),
    input,
    userId: ownerPk(opts.user),
    ...(conversationId ? { conversationId, after: await lastMessageId(conversationId) } : {}),
    ...(opts.context ? { context: opts.context } : {}),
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

/**
 * Run a background job (queue consumer, `agents.run` task). Messages are saved step by step, so a retry of a job
 * whose earlier attempt failed after some steps finds them in the conversation (after `job.after`): it continues
 * from there instead of sending the input again and repeating the tool calls; when the earlier attempt already
 * answered, the answer is returned without running the model again.
 */
export async function runJob(
  agent: Agent,
  job: { input: AgentInput; conversationId?: string; context?: Record<string, unknown>; after?: number },
  user: RequestUser,
): Promise<JobRunResult> {
  const conversationId = job.conversationId ?? null
  let input = job.input
  if (conversationId && typeof job.after === 'number' && memoryAvailable()) {
    const saved: any[] = await Message.objects
      .filter({ conversation: conversationId, id__gt: job.after })
      .orderBy('-id')
      .slice(0, 1)
    const last = saved[0]
    if (last) {
      const content = typeof last.content === 'string' ? safeParse(last.content) : last.content
      const toolCalls = Array.isArray(content) && content.some((p: any) => p?.type === 'tool-call')
      if (last.role === 'assistant' && !toolCalls) {
        return { conversationId, text: textOf(content), finishReason: 'stop' }
      }
      input = []
    }
  }
  const result = await agent.run(input, { user, conversationId, context: job.context })
  return {
    conversationId: result.conversationId ?? conversationId,
    text: result.text,
    finishReason: result.finishReason,
  }
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return text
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
