// Conversations owned by something other than the auth user (#17): a service whose users are another product's
// users, identified by external ids on a swapped conversation model.
import { AuthConfig, ContentTypesConfig, PBKDF2PasswordHasher, User } from '@ghuri/auth'
import {
  AppConfig,
  anonymousUser,
  apps,
  createApp,
  defineSettings,
  ImproperlyConfigured,
  include,
  path,
  type RequestUser,
  tryGetContext,
} from '@ghuri/core'
import { CharField, type Manager, Model } from '@ghuri/orm'
import { setupTestDatabase, type TestDatabase } from '@ghuri/orm/testing'
import type { APIRequest } from '@ghuri/rest'
import { APIClient } from '@ghuri/rest/testing'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  Agent,
  AgentRouter,
  AgentsConfig,
  agentTool,
  ConversationNotFound,
  conversationFields,
  getConversationModel,
  InvalidConversationOwner,
  loadMessages,
} from '../src/index'
import { backends } from './helpers'
import { scriptedModel } from './mock'

/** The service's conversation model: the agents fields plus the external owner. */
class Conversation extends Model({
  ...conversationFields,
  app: new CharField({ maxLength: 50, default: '' }),
  externalUser: new CharField({ maxLength: 100, default: '' }),
}) {
  declare static objects: Manager<Conversation>
  static Meta = { appLabel: 'ext', ordering: ['-updatedAt'] }
  /** Who owns a conversation: the calling app and its user. */
  static ownerFields = ['app', 'externalUser']
}

class ExtConfig extends AppConfig {
  name = 'ext'
  override models = { Conversation }
}

class Assistant extends Agent {
  override model = scriptedModel([[{ type: 'text', text: 'Hello!' }], [{ type: 'text', text: 'Again.' }]])
  override permissionClasses = []
  /** Over HTTP the calling app names its user in headers (after authenticating the app itself). */
  override getConversationOwner(_user: RequestUser, request?: APIRequest) {
    const app = request?.header('x-app')
    const externalUser = request?.header('x-user')
    // A half-identified caller gives a partial owner, which is refused.
    return app || externalUser ? { app, externalUser } : undefined
  }
}

const router = new AgentRouter().register('assistant', Assistant)
const ann = { app: 'shop', externalUser: 'ann' }
const ben = { app: 'shop', externalUser: 'ben' }

describe.each(backends)('conversation owners (%s)', (using) => {
  let db: TestDatabase
  let api: APIClient

  beforeAll(async () => {
    const settings = defineSettings(() => ({
      SECRET_KEY: 'test-secret',
      INSTALLED_APPS: [ContentTypesConfig, AuthConfig, ExtConfig, AgentsConfig],
      ROOT_URLCONF: [path('agents/', include(router.urls))],
      PASSWORD_HASHERS: [new PBKDF2PasswordHasher({ iterations: 1000 })],
      AGENTS: { CONVERSATION_MODEL: 'ext.Conversation' },
    }))
    const app = createApp(settings as any, { checks: false })
    const env = {}
    await app.setup(env)
    db = await setupTestDatabase({ using })
    api = new APIClient(app, { env, defaultFormat: 'json' })
  }, 60_000)
  afterAll(async () => {
    await db?.teardown()
    apps.reset()
  })
  beforeEach(async () => {
    await db.flush()
  })

  it('creates and finds conversations by owner, not by user', async () => {
    expect(getConversationModel()).toBe(Conversation)
    const r = await new Assistant().run('hi', { owner: ann })
    const conv: any = await Conversation.objects.get({ id: r.conversationId })
    expect(conv).toMatchObject({ app: 'shop', externalUser: 'ann', userId: null })

    const again = await new Assistant().run('hi again', { owner: ann, conversationId: r.conversationId })
    expect(again.conversationId).toBe(r.conversationId)
    expect((await loadMessages(r.conversationId!)).length).toBe(4)

    await expect(
      new Assistant().run('peek', { owner: ben, conversationId: r.conversationId }),
    ).rejects.toBeInstanceOf(ConversationNotFound)
  })

  it('an owner must give a value to every owner field and nothing else (review #7)', async () => {
    for (const owner of [
      {},
      { app: 'shop' },
      { app: 'shop', externalUser: null },
      { app: 'shop', externalUser: '' },
      { app: 'shop', externalUser: undefined },
      { app: 'shop', externalUser: { in: ['a'] } },
      { ...ann, tenant: 'x' },
      { ...ann, id: 'x' },
      { ...ann, agent: 'other' },
      { app: 'shop', externalUser__startswith: 'a' },
    ]) {
      await expect(new Assistant().run('hi', { owner: owner as any })).rejects.toBeInstanceOf(
        InvalidConversationOwner,
      )
    }
    expect(await Conversation.objects.count()).toBe(0)
  })

  it('an unresolved owner never reaches an owner conversation (review #1)', async () => {
    const mine = await new Assistant().run('hi', { owner: ann })
    const id = mine.conversationId!
    // From code: anonymous, or `owner: null`.
    await expect(new Assistant().run('peek', { conversationId: id })).rejects.toBeInstanceOf(
      ConversationNotFound,
    )
    await expect(new Assistant().run('peek', { conversationId: id, owner: null })).rejects.toBeInstanceOf(
      ConversationNotFound,
    )
    // Over HTTP: no owner headers, or only one of them.
    expect((await api.post('/agents/assistant/chat', { message: 'peek', conversationId: id })).status).toBe(
      403,
    )
    const half = await api.post(
      '/agents/assistant/chat',
      { message: 'peek', conversationId: id },
      { headers: { 'X-App': 'shop' } },
    )
    expect(half.status).toBe(403)
    expect(
      (await api.get(`/agents/assistant/conversations/${id}/`, undefined, { headers: { 'X-App': 'shop' } }))
        .status,
    ).toBe(403)
    // Over MCP (the ask tool runs the agent as the anonymous user, without an owner).
    const ask = agentTool('assistant', Assistant)
    await expect(
      ask.execute({ message: 'peek', conversationId: id }, { user: anonymousUser }),
    ).rejects.toBeInstanceOf(ConversationNotFound)
    expect((await loadMessages(id)).length).toBe(2)
  })

  it('a service account that creates owner conversations cannot reach them without the owner (review #1)', async () => {
    const service = await User.objects.createUser('service', 'service@example.com', 'pw')
    const mine = await new Assistant().run('hi', { owner: ann, user: service })
    const conv: any = await Conversation.objects.get({ id: mine.conversationId })
    expect(conv.userId).toBeNull()
    await expect(
      new Assistant().run('peek', { user: service, conversationId: mine.conversationId }),
    ).rejects.toBeInstanceOf(ConversationNotFound)
    // A conversation of the service account itself (no owner) is still its own.
    const own = await new Assistant().run('mine', { user: service, owner: null })
    api.forceAuthenticate(service)
    try {
      const list = await api.get('/agents/assistant/conversations/')
      expect(list.data.results.map((c: any) => c.id)).toEqual([own.conversationId])
      expect((await api.get(`/agents/assistant/conversations/${mine.conversationId}/`)).status).toBe(404)
      expect((await api.delete(`/agents/assistant/conversations/${mine.conversationId}/`)).status).toBe(404)
    } finally {
      api.forceAuthenticate(null)
    }
  })

  it('needs a conversation model that declares ownerFields', async () => {
    const declared = (Conversation as any).ownerFields
    ;(Conversation as any).ownerFields = undefined
    try {
      await expect(new Assistant().run('hi', { owner: ann })).rejects.toThrow(/static ownerFields/)
      ;(Conversation as any).ownerFields = ['id']
      await expect(new Assistant().run('hi', { owner: ann })).rejects.toBeInstanceOf(ImproperlyConfigured)
    } finally {
      ;(Conversation as any).ownerFields = declared
    }
  })

  it('the conversation endpoints use getConversationOwner()', async () => {
    const mine = await new Assistant().run('hi', { owner: ann })
    await new Assistant().run('hi', { owner: ben })
    const as = (owner: { app: string; externalUser: string }) => ({
      headers: { 'X-App': owner.app, 'X-User': owner.externalUser },
    })
    const list = await api.get('/agents/assistant/conversations/', undefined, as(ann))
    expect(list.status).toBe(200)
    expect(list.data.results.map((c: any) => c.id)).toEqual([mine.conversationId])

    const detail = await api.get(
      `/agents/assistant/conversations/${mine.conversationId}/`,
      undefined,
      as(ann),
    )
    expect(detail.status).toBe(200)
    expect(detail.data.messages).toHaveLength(2)
    expect(
      (await api.get(`/agents/assistant/conversations/${mine.conversationId}/`, undefined, as(ben))).status,
    ).toBe(404)
    // Without an owner the endpoints are for authenticated users, as before.
    expect((await api.get('/agents/assistant/conversations/')).status).toBe(403) // NotAuthenticated, no auth scheme

    const chat = await api.post(
      '/agents/assistant/chat',
      { message: 'more', conversationId: mine.conversationId },
      as(ann),
    )
    expect(chat.status).toBe(200)
    const stolen = await api.post(
      '/agents/assistant/chat',
      { message: 'more', conversationId: mine.conversationId },
      as(ben),
    )
    expect(stolen.status).toBe(404)
  })

  it('enqueue() creates the conversation for the owner and the job carries it', async () => {
    const sent: any[] = []
    const ctx: any = tryGetContext()
    ctx.env.AGENTS_QUEUE = { send: async (body: unknown) => void sent.push(body) }
    try {
      const { conversationId } = await router.create('assistant').enqueue('later', {
        user: anonymousUser,
        owner: ann,
      })
      expect(sent[0]).toMatchObject({ conversationId, owner: ann })
      await router.create('assistant').enqueue('later', { user: anonymousUser, owner: null })
      expect(sent[1].owner).toBeNull() // an explicit null is kept, not resolved again by the consumer
      expect(await Conversation.objects.filter({ id: conversationId, ...ann }).count()).toBe(1)
    } finally {
      delete ctx.env.AGENTS_QUEUE
    }
  })
})
