import { apps, ImproperlyConfigured, type RequestUser } from '@ghuri/core'
import type { ModelMessage } from 'ai'
import { ToolError } from './errors'
import { type Conversation, getConversationModel, Message } from './models'

/** The conversation does not exist, belongs to another agent, or is not owned by the user. */
export class ConversationNotFound extends ToolError {
  constructor(message: string) {
    super(message, { status: 404 })
  }
}

/** Is conversation memory available (the `agents` app installed)? */
export function memoryAvailable(): boolean {
  try {
    return apps.ready && apps.isInstalled('agents')
  } catch {
    return false
  }
}

/**
 * Who owns a conversation when it is not (only) the auth user: field values of the conversation model
 * (`AGENTS.CONVERSATION_MODEL`), e.g. `{ app: 'shop', externalUser: '42' }`. Conversations are created with them and
 * found only by them.
 */
export type ConversationOwner = Record<string, unknown>

/** Check an owner lookup against the conversation model: a non-empty object of its fields, no `undefined`. */
export function ownerLookup(owner: ConversationOwner): ConversationOwner {
  const model = getConversationModel()
  if (!owner || typeof owner !== 'object' || Array.isArray(owner) || !Object.keys(owner).length) {
    throw new ImproperlyConfigured(
      'A conversation owner must name at least one field of the conversation model (an empty owner matches every conversation).',
    )
  }
  for (const [key, value] of Object.entries(owner)) {
    if (value === undefined) {
      throw new ImproperlyConfigured(`Conversation owner field '${key}' is undefined.`)
    }
    try {
      model._meta.getField(key.split('__')[0])
    } catch {
      throw new ImproperlyConfigured(
        `Conversation owner field '${key}' is not a field of ${model._meta.label} (set AGENTS.CONVERSATION_MODEL to a model with it).`,
      )
    }
  }
  return owner
}

/** `user.pk` for authenticated users, otherwise null (anonymous conversations have no owner). */
export function ownerPk(user: RequestUser | null | undefined): unknown {
  return user?.isAuthenticated ? user.pk : null
}

/** Is `user` the owner of `conversation`? (Anonymous conversations are owned by anonymous users.) */
export function isOwner(conversation: Conversation, user: RequestUser | null | undefined): boolean {
  const owner = conversation.userId ?? null
  const pk = ownerPk(user)
  if (owner === null || pk === null) return owner === null && pk === null
  return String(owner) === String(pk)
}

/**
 * A user's conversation with `agent`, or `ConversationNotFound`. Reads `AGENTS.CONVERSATION_MODEL`, so a
 * tenant-scoped conversation model only finds the current tenant's conversations. With `owner`, the conversation
 * must have those field values instead of belonging to `user`.
 */
export async function getConversation(
  agent: string,
  id: string,
  user: RequestUser | null | undefined,
  opts: { owner?: ConversationOwner | null } = {},
): Promise<Conversation> {
  const owner = opts.owner ? ownerLookup(opts.owner) : null
  let conv: Conversation | null = null
  try {
    conv = (await getConversationModel()
      .objects.filter({ id: String(id), agent, ...(owner ?? {}) })
      .first()) as Conversation | null
  } catch {
    conv = null
  }
  if (!conv || (!owner && !isOwner(conv, user)))
    throw new ConversationNotFound(`Conversation '${id}' not found.`)
  return conv
}

/** Start a conversation owned by `user` (and by `owner`'s field values, when given). */
export async function createConversation(
  agent: string,
  user: RequestUser | null | undefined,
  opts: { title?: string; metadata?: Record<string, unknown>; owner?: ConversationOwner | null } = {},
): Promise<Conversation> {
  const pk = ownerPk(user)
  const owner = opts.owner ? ownerLookup(opts.owner) : null
  return getConversationModel().objects.create({
    agent,
    title: (opts.title ?? '').slice(0, 200),
    metadata: opts.metadata ?? {},
    ...(pk !== null ? { userId: pk } : {}),
    ...(owner ?? {}),
  } as any) as Promise<Conversation>
}

/** The stored messages of a conversation, as AI SDK model messages (oldest first). */
export async function loadMessages(conversation: Conversation | string): Promise<ModelMessage[]> {
  const id = typeof conversation === 'string' ? conversation : String(conversation.pk)
  const rows = await Message.objects.filter({ conversation: id }).orderBy('id')
  return rows.map((r) => r.toModelMessage())
}

/**
 * A message's content as stored: JSON text, keys in the order they were sent (binary file data base64-encoded).
 * Loading it back gives a message that serializes exactly like the one sent.
 */
export function serializeContent(content: unknown): string {
  return JSON.stringify(content ?? null, (_k, v) => {
    if (v instanceof Uint8Array) {
      let s = ''
      for (const b of v) s += String.fromCharCode(b)
      return btoa(s)
    }
    if (v instanceof URL) return v.toString()
    return v
  })
}

/** Id of a conversation's last message (0 when it has none): where a background job's messages will start. */
export async function lastMessageId(conversationId: string): Promise<number> {
  const last: any = await Message.objects.filter({ conversation: conversationId }).orderBy('-id').first()
  return last ? Number(last.pk) : 0
}

/** Append messages to a conversation and touch its `updatedAt`. */
export async function saveMessages(
  conversation: Conversation,
  messages: ModelMessage[],
  opts: { runId?: string } = {},
): Promise<void> {
  if (!messages.length) return
  await insertMessages(conversation, messages, opts)
  await conversation.save({ updateFields: ['updatedAt'] })
}

/** Insert messages without touching the conversation (`saveMessages()` without `updatedAt`). */
export async function insertMessages(
  conversation: Conversation,
  messages: ModelMessage[],
  opts: { runId?: string } = {},
): Promise<void> {
  if (!messages.length) return
  await Message.objects.bulkCreate(
    messages.map(
      (m) =>
        new Message({
          conversationId: String(conversation.pk),
          role: m.role,
          content: serializeContent(m.content),
          ...(opts.runId ? { runId: opts.runId } : {}),
        } as any),
    ),
  )
}

/** A short title from the first user message. */
export function titleFrom(input: string | ModelMessage[]): string {
  let text = ''
  if (typeof input === 'string') text = input
  else {
    const first = input.find((m) => m.role === 'user')
    const c = first?.content
    if (typeof c === 'string') text = c
    else if (Array.isArray(c)) text = c.map((p: any) => (p.type === 'text' ? p.text : '')).join(' ')
  }
  text = text.replace(/\s+/g, ' ').trim()
  return text.length > 80 ? `${text.slice(0, 77)}...` : text
}
