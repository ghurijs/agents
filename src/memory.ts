import { apps, ImproperlyConfigured, type RequestUser } from '@ghuri/core'
import { Q, type QNode } from '@ghuri/orm'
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

/**
 * An owner that does not name every owner field of the conversation model, or names one with no value. Status 401:
 * the caller could not be identified (over HTTP it becomes `NotAuthenticated`).
 */
export class InvalidConversationOwner extends ToolError {
  constructor(message: string) {
    super(message, { status: 401 })
  }
}

/** Fields a declared owner field may not be: they identify the conversation itself. */
const RESERVED_OWNER_FIELDS = new Set([
  'id',
  'pk',
  'agent',
  'title',
  'metadata',
  'user',
  'createdAt',
  'updatedAt',
])

/**
 * The owner fields the conversation model declares (`static ownerFields = ['app', 'externalUser']`), or undefined.
 * Checked: they must be fields of the model and not the conversation's own fields (`id`, `agent`, `user`…).
 */
export function conversationOwnerFields(): string[] | undefined {
  const model = getConversationModel() as ReturnType<typeof getConversationModel> & { ownerFields?: unknown }
  const fields = model.ownerFields
  if (fields === undefined || fields === null) return undefined
  if (!Array.isArray(fields) || !fields.length || !fields.every((f) => typeof f === 'string')) {
    throw new ImproperlyConfigured(
      `${model._meta.label}.ownerFields must be a non-empty list of field names.`,
    )
  }
  for (const f of fields) {
    if (RESERVED_OWNER_FIELDS.has(f) || f.includes('__')) {
      throw new ImproperlyConfigured(`${model._meta.label}.ownerFields cannot include '${f}'.`)
    }
    try {
      model._meta.getField(f)
    } catch {
      throw new ImproperlyConfigured(
        `${model._meta.label}.ownerFields names '${f}', which is not one of its fields.`,
      )
    }
  }
  return fields as string[]
}

function hasValue(value: unknown): boolean {
  return value !== undefined && value !== null && value !== ''
}

/**
 * Check an owner against the conversation model: it must give a value (not null, undefined or '') to each of the
 * model's `ownerFields` and nothing else. Throws `ImproperlyConfigured` when the model declares no `ownerFields`, and
 * `InvalidConversationOwner` for an incomplete owner. Returns the lookup (exact field values).
 */
export function ownerLookup(owner: ConversationOwner): ConversationOwner {
  const model = getConversationModel()
  const fields = conversationOwnerFields()
  if (!fields) {
    throw new ImproperlyConfigured(
      `Conversation owners need a conversation model that declares its owner fields: set AGENTS.CONVERSATION_MODEL to a model with \`static ownerFields = [...]\` (${model._meta.label} has none).`,
    )
  }
  if (!owner || typeof owner !== 'object' || Array.isArray(owner)) {
    throw new InvalidConversationOwner('A conversation owner must be an object of owner field values.')
  }
  const extra = Object.keys(owner).filter((k) => !fields.includes(k))
  if (extra.length) {
    throw new InvalidConversationOwner(
      `Conversation owner fields of ${model._meta.label} are ${fields.join(', ')}; got ${extra.join(', ')}.`,
    )
  }
  const lookup: ConversationOwner = {}
  for (const f of fields) {
    const value = owner[f]
    if (!hasValue(value) || typeof value === 'object') {
      throw new InvalidConversationOwner(`Conversation owner field '${f}' needs a value.`)
    }
    lookup[f] = value
  }
  return lookup
}

const TEXT_FIELDS = new Set(['CharField', 'TextField', 'SlugField', 'EmailField', 'URLField'])

/** A filter for conversations without an owner (every owner field null, or '' for text fields); undefined: all. */
export function unownedFilter(): QNode | undefined {
  const fields = conversationOwnerFields()
  if (!fields) return undefined
  const model = getConversationModel()
  const parts = fields.map((f) => {
    const type = (model._meta.getField(f) as any)?.constructor?.internalType
    return TEXT_FIELDS.has(type)
      ? Q.or({ [`${f}__isnull`]: true }, { [f]: '' })
      : Q({ [`${f}__isnull`]: true })
  })
  return parts.length === 1 ? parts[0] : Q.and(...parts)
}

/** Does the conversation have an owner (a value in one of the model's `ownerFields`)? */
export function hasOwner(conversation: Conversation): boolean {
  const fields = conversationOwnerFields()
  return !!fields?.some((f) => hasValue((conversation as any)[f]))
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
      .objects.filter({ ...(owner ?? {}), id: String(id), agent })
      .first()) as Conversation | null
  } catch {
    conv = null
  }
  // Without an owner, only conversations that have none: an owner's conversation is never the user's.
  if (!conv || (!owner && (hasOwner(conv) || !isOwner(conv, user))))
    throw new ConversationNotFound(`Conversation '${id}' not found.`)
  return conv
}

/** Start a conversation owned by `user`, or, with `owner`, by those field values (then not by the user). */
export async function createConversation(
  agent: string,
  user: RequestUser | null | undefined,
  opts: { title?: string; metadata?: Record<string, unknown>; owner?: ConversationOwner | null } = {},
): Promise<Conversation> {
  const pk = ownerPk(user)
  const owner = opts.owner ? ownerLookup(opts.owner) : null
  return getConversationModel().objects.create({
    ...(owner ?? {}),
    agent,
    title: (opts.title ?? '').slice(0, 200),
    metadata: opts.metadata ?? {},
    ...(pk !== null && !owner ? { userId: pk } : {}),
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
