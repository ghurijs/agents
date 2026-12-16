# @ghuri/agents

AI agents for [Ghuri](https://github.com/ghurijs/ghuri) whose tools are **the models, serializers, viewsets
and permission classes you already wrote for your REST API** — plus a built-in **MCP server** so Claude
Desktop, Claude Code and other MCP clients can use the same tools. Built on the
[Vercel AI SDK](https://ai-sdk.dev) (v7): Workers AI, Anthropic and OpenAI out of the box.

> Status: alpha (`0.1.0-alpha.0`). APIs may change.

```bash
npm install @ghuri/agents@next ai zod
# plus the provider(s) you use:
npm install workers-ai-provider     # 'workers-ai:…' models (Cloudflare)
npm install @ai-sdk/anthropic       # 'anthropic:…'
npm install @ai-sdk/openai          # 'openai:…'
```

## Contents

1. [Concepts](#1-concepts)
2. [Quick start (Workers AI on Cloudflare)](#2-quick-start-workers-ai-on-cloudflare)
3. [Models and providers](#3-models-and-providers)
4. [Tools from your API: ModelTools, ViewSetTools, RouterTools](#4-tools-from-your-api)
5. [Custom tools](#5-custom-tools)
6. [Running agents from code](#6-running-agents-from-code)
7. [Conversation memory](#7-conversation-memory)
8. [HTTP endpoints and streaming to a frontend](#8-http-endpoints-and-streaming-to-a-frontend)
9. [MCP server (Claude Desktop / Claude Code)](#9-mcp-server)
10. [Background runs, traces, usage limits, evals](#10-background-runs)
11. [Security model](#11-security-model)
12. [Settings](#12-settings)
13. [Testing your agents](#13-testing-your-agents)

## 1. Concepts

| Piece | What it is |
|---|---|
| `Agent` | A class with a `model`, `instructions`, `tools` and `permissionClasses`. `run()` / `stream()` drive the AI SDK tool loop. |
| Tools | `ModelTools(Model)`, `ViewSetTools(ViewSet)`, `RouterTools(router)` generate tools (with JSON Schemas from your serializers) that execute through the **same REST pipeline** as HTTP; `@tool` / `tool()` for your own. |
| User | Every run has a user (`run(input, { user })`). Every tool executes **as that user**: your permission classes, querysets and `filter` scoping decide what the model may see or change. |
| Memory | `AgentsConfig` stores `Conversation`s and `Message`s with the ORM (D1, Postgres, SQLite). |
| `AgentRouter` | Mounts agents as HTTP endpoints (JSON or SSE in the AI SDK UI message stream format) and as an MCP server. |

## 2. Quick start (Workers AI on Cloudflare)

`wrangler.jsonc` — add the Workers AI binding:

```jsonc
{
  "compatibility_flags": ["nodejs_compat"],
  "ai": { "binding": "AI" }
}
```

`src/settings.ts`:

```ts
import { AuthConfig, AuthenticationMiddleware, ContentTypesConfig, SessionMiddleware, SessionsConfig, AuthTokenConfig } from '@ghuri/auth'
import { SessionAuthentication, TokenAuthentication } from '@ghuri/auth/rest'
import { AgentsConfig } from '@ghuri/agents'

export default defineSettings((env) => ({
  // …
  INSTALLED_APPS: [ContentTypesConfig, AuthConfig, SessionsConfig, AuthTokenConfig, ShopConfig, AgentsConfig],
  AGENTS: {
    DEFAULT_MODEL: 'workers-ai:@cf/meta/llama-3.3-70b-instruct-fp8-fast',
    AUTHENTICATION_CLASSES: [TokenAuthentication, SessionAuthentication],
  },
}))
```

`src/shop/agents.ts`:

```ts
import { Agent, ModelTools, ToolError, ViewSetTools, tool } from '@ghuri/agents'
import { IsAuthenticated } from '@ghuri/rest'
import { z } from 'zod'
import { Order } from './models'
import { OrderSerializer } from './serializers'
import { TicketViewSet } from './views'

export class SupportAgent extends Agent {
  static agentName = 'support'
  instructions = 'You help customers with their orders. Be brief.'
  tools = [
    new ModelTools(Order, {
      actions: ['list', 'retrieve'],
      serializer: OrderSerializer,
      filter: (qs, user) => qs.filter({ customer: user.pk }),   // users only ever see their own orders
      searchFields: ['number'],
      orderingFields: ['createdAt'],
    }),
    new ViewSetTools(TicketViewSet, { actions: ['create'] }),     // tickets_create, with TicketViewSet's rules
  ]
  permissionClasses = [IsAuthenticated]

  @tool({ description: 'Request a refund for an order', input: z.object({ orderId: z.number() }) })
  async refund({ orderId }: { orderId: number }, { user }) {
    const order = await Order.objects.filter({ id: orderId, customer: user.pk }).first()
    if (!order) throw new ToolError(`Order ${orderId} not found.`)
    // …
    return { ok: true }
  }
}
```

`src/urls.ts`:

```ts
import { AgentRouter } from '@ghuri/agents'
import { include, path } from '@ghuri/core'
import { SupportAgent } from './shop/agents'

export const agents = new AgentRouter()
agents.register('support', SupportAgent)

export const urlpatterns = [
  path('agents/', include(agents.urls)),          // POST /agents/support/chat, GET /agents/support/conversations/
  path('mcp/', agents.mcp({ name: 'shop' })),     // Streamable HTTP MCP endpoint
]
```

The agents app ships its migration (`Conversation`, `Message`; the user foreign key follows
`AUTH_USER_MODEL`): create the tables with `ghuri migrate`. `Conversation` is swappable: set
`AGENTS.CONVERSATION_MODEL` to your own model built from `conversationFields` (for example a tenant-scoped
`StoreModel({ ...conversationFields })`) before the first `migrate`.

```bash
curl -X POST https://shop.example.com/agents/support/chat \
  -H 'Authorization: Token <key>' -H 'Content-Type: application/json' \
  -d '{"message": "Where is my last order?"}'
# {"conversationId":"7c0e…","text":"Your order A-1042 shipped yesterday.","toolCalls":[…],"usage":{…}}
```

> `@tool` works as a standard TC39 decorator (TypeScript 5, esbuild, wrangler) and as a legacy one (Vitest's
> oxc with `oxc: { decorator: { legacy: true } }`, as `ghuri startproject` configures; jiti / the `ghuri` CLI).
> Prefer no decorators? See [Custom tools](#5-custom-tools).

## 3. Models and providers

`model` is a `'provider:model-id'` string or any AI SDK `LanguageModel` instance. Unset → `AGENTS.DEFAULT_MODEL`.

| Prefix | Package (loaded lazily) | Credentials |
|---|---|---|
| `workers-ai:` | `workers-ai-provider` | the `AI` binding (`AGENTS.AI_BINDING`) |
| `anthropic:` | `@ai-sdk/anthropic` | `AGENTS.PROVIDERS.anthropic.apiKey`, else env `ANTHROPIC_API_KEY` |
| `openai:` | `@ai-sdk/openai` | `AGENTS.PROVIDERS.openai.apiKey`, else env `OPENAI_API_KEY` |
| `ghuri-ai:` | `@ai-sdk/openai` / `@ai-sdk/anthropic` | `AGENTS.PROVIDERS['ghuri-ai']: { baseURL, apiKey }`, else env `GHURI_AI_URL` / `GHURI_AI_API_KEY` |

```ts
class Analyst extends Agent {
  model = 'anthropic:claude-sonnet-4-5'
  temperature = 0.2
  maxSteps = 8                                  // tool round trips (default AGENTS.MAX_STEPS = 10)
  providerOptions = { anthropic: { thinking: { type: 'enabled', budgetTokens: 4000 } } }
}
// or an instance: model = createOpenAI({ apiKey, baseURL })('gpt-5-mini')
```

Extra options in `AGENTS.PROVIDERS[name]` are passed to the provider factory (`baseURL`, `headers`, Workers AI
`gateway`…). Provider packages are imported only when a model of that provider is first resolved, so unused
providers need not be installed (bundlers skip missing ones). Add providers with `registerProvider`:

```ts
import { registerProvider } from '@ghuri/agents'
registerProvider('google', async (id, { config, env }) => {
  const { createGoogleGenerativeAI } = await import('@ai-sdk/google')
  return createGoogleGenerativeAI({ apiKey: config.apiKey ?? env.GOOGLE_API_KEY })(id)
})
```

`headers` may be a function, called once per run with the provider context, whose `run` is
`{ agent, user, carried }` (`carried` is `captureContext()` from `@ghuri/core`, e.g. `{ tenant: '42' }`). Factories
registered with `registerProvider` receive the same `run`.

`ghuri-ai:` talks to a ghuri-ai model gateway: `ghuri-ai:<alias>` (`fast`, `smart`) goes to its OpenAI-compatible
`/v1/chat/completions`, `ghuri-ai:anthropic/<model>` and `ghuri-ai:openai/<model>` to its pass-through routes with the
provider SDKs (so `providerOptions` keep working). Calls carry `x-ghuri-agent`, `x-ghuri-user` and `x-ghuri-tenant`
for metering and budgets. A provider 429 (rate limit, spending cap) answers 429 with `Retry-After` on the chat
endpoint; 401 / 402 / 403 answer 503.

## 4. Tools from your API

All generated tools run through `router.registry[i].invoke()` — the full DRF pipeline without HTTP:
authentication is forced to the run's user, then **permission classes, throttles, `getQueryset()`,
filters, pagination, serializer validation and representation** apply exactly as for an HTTP request.
4xx answers become tool errors the model can read (`"You do not have permission to perform this action. (HTTP 403)"`).

### ModelTools

```ts
new ModelTools(Order, {
  actions: ['list', 'retrieve', 'create', 'update', 'delete'],   // default ['list', 'retrieve']
  serializer: OrderSerializer,              // default: ModelSerializer with fields '__all__'
  filter: (qs, user) => qs.filter({ customer: user.pk }),         // applies to every action
  searchFields: ['number'],                 // → `search` argument
  orderingFields: ['createdAt', 'total'],   // → `ordering` argument
  filterFields: ['status'],                 // → exact-match arguments
  pageSize: 20,                             // → `page`, `pageSize` arguments
  permissionClasses: [IsAuthenticated],     // default REST_FRAMEWORK.DEFAULT_PERMISSION_CLASSES
  saveKwargs: (user) => ({ customer: user.pk }),   // values forced on create / update
})
```

Generates `orders_list`, `orders_retrieve`, `orders_create`, `orders_update` (partial update: only the given
fields change) and `orders_delete`. Input schemas come from the serializer (`jsonSchema({ mode: 'input' })`), so
read-only fields are not offered and choices become `enum`s. Tools carry MCP annotations
(`readOnlyHint`, `destructiveHint`, `idempotentHint`).

### ViewSetTools

```ts
new ViewSetTools(PostViewSet, { actions: ['list', 'retrieve', 'create', 'publish'] })   // posts_list, …, posts_publish
new ViewSetTools(router.registry[0])                                                    // every routed action
```

Any routed action works, including `@action`s (detail actions take an `id`; bodies use the action's serializer
when it sets `serializerClass`, otherwise a free-form `data` object). `'delete'` is accepted as an alias of `destroy`.
Options: `prefix` (tool name prefix), `basename`, `descriptions: { list: '…' }`.

### RouterTools

```ts
new RouterTools(router)                                     // the whole API
new RouterTools(router, { include: ['posts', 'comments'], readOnly: true })
new RouterTools(router, { exclude: ['users', 'posts_destroy'], actions: { posts: ['list', 'create'] } })
```

### Tools from a remote MCP server

`McpClientTools` lists another service's MCP tools when a run starts and calls them over one session, as the run's
user (Streamable HTTP; works on Workers):

```ts
import { McpClientTools } from '@ghuri/agents'

class CrmAgent extends Agent {
  tools = [
    new McpClientTools({
      url: 'https://crm.example.com/mcp/',
      token: (ctx) => ctx.extra.crmToken as string,      // Authorization: Bearer …, per run
      prefix: 'crm',                                     // crm_search_contacts, …
      needsApproval: 'writes',                           // confirm tools not annotated readOnlyHint
      checkUrl: (url) => { if (url.hostname !== 'crm.example.com') throw new Error('host not allowed') },
    }),
  ]
}
await new CrmAgent().run('Find Ann', { user, context: { crmToken } })
```

Tools come sorted by name, so the prompt prefix (and its cache) stays the same between runs. Redirects are not
followed, answers are capped at `maxResponseBytes` (4 MiB), and a refused token fails the run with
`McpClientError` (`status` 401). **Set `checkUrl` whenever the URL is not a fixed, trusted one**: without it nothing
stops a URL from reaching internal addresses on Node. `needsApproval: 'writes'` trusts the server's `readOnlyHint`
annotations; for a server you don't control, confirm everything but an allow-list (`{ search: false, '*': true }`).
A remote tool named like one of your tools is skipped (with a warning). The tools exist only inside a run (they
hold its credentials): `getTools()` throws, and an `McpServer` cannot serve this toolkit. Any toolkit can load its tools per run like this by implementing
`loadTools(ctx)`; `agent.loadTools(ctx)` returns a run's tools.

## 5. Custom tools

Three equivalent forms; tools receive `(input, ctx)` where `ctx.user` is the requesting user:

```ts
class OpsAgent extends Agent {
  // 1. decorator
  @tool({ description: 'Restart a job', input: z.object({ jobId: z.string() }) })
  async restartJob({ jobId }, { user }) { … }

  // 2. no decorators: options here, implementation in the method of the same name
  static tools = { cancelJob: tool({ description: 'Cancel a job', input: z.object({ jobId: z.string() }) }) }
  async cancelJob({ jobId }, ctx) { … }

  // 3. standalone, in the tools list
  tools = [tool({ name: 'now', description: 'Current server time', execute: () => new Date().toISOString() })]
}
```

`input` is a Zod schema (validated; descriptions and defaults reach the model) or a plain JSON Schema object.
Throw `ToolError` for failures the model should see; other exceptions are reported to the model as
"The tool failed with an internal error." (the real message only when `DEBUG`) and logged. Implement the
`Toolkit` interface (`getTools(): AgentTool[]`) to package your own tool collections.

## 6. Running agents from code

```ts
const result = await new SupportAgent().run('Where is order A-1042?', { user })
result.text            // final answer
result.toolCalls       // [{ toolName, input, output } | { toolName, input, error }]
result.messages        // AI SDK messages added by this run
result.usage           // tokens
result.conversationId  // pass it back to continue

await SupportAgent.run('…', { user, conversationId })   // static shortcut
```

Options: `user`, `conversationId`, `signal`, `memory` (force on/off), `checkPermissions` (check the agent's
`permissionClasses` — the HTTP and MCP layers always do), `context` (free-form values for hooks).

Instructions may depend on the run:

```ts
instructions = (ctx: AgentRunContext) => `You help ${ctx.user.username}. Today is ${new Date().toDateString()}.`
```

Instructions may also be AI SDK system messages, which carry `providerOptions`. On Anthropic, a cache breakpoint
on the (static) instructions caches the tools and instructions once for every conversation of the agent:

```ts
instructions = {
  role: 'system',
  content: 'You help customers with their orders.',
  providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } },
}
```

`result.stepUsage` has the usage of every model call (`inputTokenDetails.cacheReadTokens` / `cacheWriteTokens`
included) and its `cost`; `result.cost` is the run's cost at `AGENTS.PRICES`:

```ts
AGENTS: {
  PRICES: {
    'anthropic:claude-haiku-4-5': { input: 1, output: 5, cachedInput: 0.1, cacheWrite: 1.25 },   // $ per 1M tokens
    'anthropic:claude-sonnet-4-5': { input: 3, output: 15, cachedInput: 0.3, cacheWrite: 3.75,
                                     above: { tokens: 200_000, input: 6, output: 22.5 } },        // long context
  },
}
```

Hooks:

```ts
class Audited extends Agent {
  async beforeRun(ctx) { /* edit ctx.messages, throw to abort */ }
  async onToolCall(call, ctx) {                 // before every tool call
    if (call.toolName.endsWith('_delete') && !ctx.user.isStaff) throw new ToolError('Ask a staff member.')
  }
  async afterRun(result, ctx) { await AuditLog.objects.create({ … }) }
}
```

### Confirming write tools

Tools with `needsApproval` don't run until the user confirms the call. The run stops before it, with the call in
`result.pendingApprovals`; `resume()` continues with the decisions:

```ts
@tool({ description: 'Refund an order', input: z.object({ orderId: z.number(), amount: z.number() }),
        needsApproval: ({ amount }) => amount > 50 })            // or `true`
async refund({ orderId, amount }, ctx) { … }

tools = [new ModelTools(Order, { actions: ['list', 'update'], needsApproval: 'writes' })]   // or ['update'], { update: fn }

const r = await agent.run('Refund order 12', { user })
r.pendingApprovals   // [{ approvalId, toolCallId, toolName: 'refund', input: { orderId: 12, amount: 80 } }]
const done = await agent.resume(r.conversationId, [{ approvalId: r.pendingApprovals[0].approvalId, approved: true }],
                                { user })
```

Approved calls run (`onToolCall` included), denied ones reach the model as `execution-denied` with your `reason`.
Every pending approval needs a decision; a new message instead denies them. Decisions are single use: they are
recorded in `agents.ToolApproval` (unique `approvalId`) and saved before the call runs, so a second resume of the
same approval, or one racing a new message, gets `ApprovalConflict` (409) and runs nothing. A confirmed call whose
run died is closed once, with an "outcome unknown" result, after ten minutes. Over HTTP the chat
answers `pendingApprovals` and takes `{ conversationId, approvals: [...] }` (or a `useChat` body after
`addToolApprovalResponse()`); MCP `ask_<agent>` works the same way, but there the **MCP client** decides: a client
set to always allow tools approves your write tools on its own. Keep tools that need a person's confirmation off
MCP, or confirm them in your own UI.

## 7. Conversation memory

With `AgentsConfig` installed, every run is stored as a `Conversation` (owner, agent name, title, metadata,
timestamps) with its `Message`s (role + AI SDK content parts — text, tool calls with inputs, tool results and
errors), saved step by step: a run that fails after a tool ran keeps that tool call and its result in the history
(continuing does not repeat it), and a run that fails before its first step saves nothing. Passing
`conversationId` loads the history first. Conversations belong to their user: another user's
id fails with `ConversationNotFound` (404 over HTTP). Set `memory = false` on an agent (or `run(…, { memory: false })`)
for stateless runs. `loadMessages()`, `saveMessages()`, `createConversation()` are exported for custom flows.

`Message.content` holds the content as JSON text, exactly as it was sent (not `jsonb`, which reorders keys): a
replayed history serializes byte for byte like the original, which Anthropic's signed thinking blocks and prompt
caching need. Use `message.parts()` / `message.toModelMessage()` to read it.

When the people talking to an agent are not `auth.User`s — say, another product's users, known by external ids —
swap in a conversation model with owner columns and pass `owner` (field values of that model) instead of a user;
conversations are created with them and found only by them:

```ts
class Conversation extends Model({ ...conversationFields, app: new CharField({ maxLength: 50, default: '' }),
                                   externalUser: new CharField({ maxLength: 100, default: '' }) }) {
  static ownerFields = ['app', 'externalUser']      // an owner gives a value to each of these
}
// AGENTS: { CONVERSATION_MODEL: 'myapp.Conversation' }

await agent.run('Hi', { owner: { app: 'shop', externalUser: '42' }, conversationId })

class Assistant extends Agent {
  // used by run(), the chat / conversation endpoints and MCP when no `owner` is passed
  getConversationOwner(user, request) { return { app: request?.auth?.app, externalUser: request?.header('x-user') } }
}
```

A conversation with an owner is only ever found with that same owner: never by an anonymous caller, `owner: null`
or the account that created it. Return `undefined` from `getConversationOwner()` when the caller can't be
identified; the endpoints then refuse unauthenticated callers, and an incomplete owner is
`InvalidConversationOwner` (401).

Long conversations: `history = { maxMessages: 40, summarize: true, keepToolResults: 3 }` on an agent (or
`AGENTS.HISTORY`) sends only what fits. Over a limit, the oldest whole turns are cut down to half of it (a
`ConversationSummary` row records the cut, runs load only later messages), `summarize` has a model write a summary
of them that is added to the instructions (its tokens count towards usage limits), and `keepToolResults` replaces
large tool results of older turns with a note. `maxTokens` estimates 4 characters per token. The database keeps
every message.

The conversation's `agent` column is the agent name: the `AgentRouter.register()` name over HTTP/MCP, otherwise
`static agentName` (falling back to the class name — set `agentName` explicitly, minifiers rename classes).

## 8. HTTP endpoints and streaming to a frontend

`include(agents.urls)` serves, per registered agent:

| Route | |
|---|---|
| `POST <name>/chat` | body `{ message, conversationId? }` (or an AI SDK `useChat` body with `messages`), or `{ conversationId, approvals }` to decide pending approvals. JSON `{ conversationId, text, toolCalls, usage, finishReason, pendingApprovals }`, or **SSE** in the AI SDK UI message stream format with `Accept: text/event-stream` or `?stream=1`. |
| `GET <name>/conversations/` | the user's conversations `{ count, results }` (`?limit=&offset=`). |
| `GET <name>/conversations/<id>/` | one conversation with its messages (owner only); `?after=<message id>` returns only the messages saved since (a client that lost its stream catches up). |
| `DELETE <name>/conversations/<id>/` | delete it (owner only). |

When the model can't be used (provider package missing, no API key, no Workers AI binding) the chat answers
**503** `{ "detail": "The agent's language model is not available." }` — with the reason when `DEBUG` is on.

Authentication uses `AGENTS.AUTHENTICATION_CLASSES` (default: `REST_FRAMEWORK.DEFAULT_AUTHENTICATION_CLASSES`);
access uses the agent's `permissionClasses` (default `AGENTS.PERMISSION_CLASSES`, i.e. `[IsAuthenticated]`). With
session authentication, unsafe requests need the CSRF token (`X-CSRFToken`) like any API view.

The SSE stream's `start` chunk carries `messageMetadata: { conversationId }` (also in the `x-conversation-id`
header) and closes only after the conversation was saved. With React and `@ai-sdk/react`:

```tsx
import { useChat } from '@ai-sdk/react'
import { DefaultChatTransport } from 'ai'

const conversationId = useRef<string>()
const { messages, sendMessage, status } = useChat({
  transport: new DefaultChatTransport({
    api: '/agents/support/chat?stream=1',
    headers: { 'X-CSRFToken': getCookie('csrftoken') },
    prepareSendMessagesRequest: ({ messages }) => ({
      body: { message: textOf(messages.at(-1)), conversationId: conversationId.current },
    }),
  }),
  onFinish: ({ message }) => { conversationId.current ??= message.metadata?.conversationId },
})
```

Programmatically: `const s = await agent.stream(input, { user })` → `s.toUIMessageStreamResponse()`,
`s.toUIMessageStream()`, `s.textStream`, `await s.done` (final `AgentRunResult`; rejects with the provider's error —
rate limit, overload, bad request — when the stream fails).

### Reliable chat

One answer at a time per conversation: a run takes the conversation's turn (`ConversationTurn`, a lease renewed while
it runs) before it reads the history; a second message meanwhile gets **409** `conversation_busy` with `Retry-After`
(`ConversationBusy` from code; `waitForTurn: ms` waits, background runs wait a minute; `concurrentTurns = true`
opts out). Streams send `: keep-alive` SSE comments after 15 s of silence (`AGENTS.STREAM_KEEPALIVE`). With
`resumableStreams = true` (or `AGENTS.RESUMABLE_STREAMS`), streams are recorded (`StreamChunk`) and
`GET <name>/chat/<conversationId>/stream` replays and follows a running answer (204 when none), which is what
`useChat({ id: conversationId, resume: true })` requests. Runs finish and save even when the client disconnects.
Migration `0009_turns_and_streams`.

## 9. MCP server

`agents.mcp(options)` returns URL patterns for a **Streamable HTTP** MCP endpoint (JSON-RPC 2.0 over POST with
JSON responses; GET answers 405 — no server-initiated stream). Implemented in-house, Workers-safe.

```ts
path('mcp/', agents.mcp({
  name: 'shop', version: '1.0.0',
  instructions: 'Tools for the Example shop.',
  tools: [new RouterTools(router, { readOnly: true }), new ModelTools(Order, { filter: … })],
  agents: true,                         // registered agents as ask_<name> tools (or a list of names, or false)
  // authenticationClasses / permissionClasses: default AGENTS.AUTHENTICATION_CLASSES / AGENTS.PERMISSION_CLASSES
}))
// without an AgentRouter: new McpServer({ tools, agents: { support: SupportAgent } }).urls (classes or factories)
```

Protocol revisions: **`2026-07-28`** (stateless: no `initialize` or session; `_meta` version + capabilities and the
`MCP-Protocol-Version` / `Mcp-Method` / `Mcp-Name` headers are validated; `server/discover`; `resultType`,
`serverInfo` and `ttlMs` / `cacheScope` on results; errors `-32020` / `-32021` / `-32022`; unknown methods 404) and the
legacy `2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05` (`initialize`, `ping`, batches), on the same endpoint.
Methods: `tools/list` (JSON Schema `inputSchema`, annotations), `tools/call` (text + `structuredContent`; tool
failures are results with `isError: true`), empty `resources/list`, `resources/templates/list`, `prompts/list`,
notifications (202). Requests without valid credentials get HTTP 401 with `WWW-Authenticate`; browser `Origin`s other
than your host / `CSRF_TRUSTED_ORIGINS` are refused (DNS rebinding).

**OAuth mode** (MCP authorization) for Claude.ai, ChatGPT, Claude Code and Codex: pair with
[`@ghuri/oauth-provider`](https://github.com/ghurijs/oauth-provider) as the authorization server.

```ts
import { oauth2ProviderUrls, oauth2WellKnownUrls, verifyAccessToken } from '@ghuri/oauth-provider'

const mcp = new McpServer({
  tools: [tool({ name: 'theme_update', description: '…', scopes: ['theme:write'], execute })],
  oauth: { verifyAccessToken },                  // tokens must have aud = this MCP URL (RFC 8707)
})
urlpatterns = [
  path('oauth/', include(oauth2ProviderUrls)),
  path('mcp/', mcp.urls),
  path('', include(oauth2WellKnownUrls)),        // /.well-known/oauth-authorization-server
  path('', include(mcp.wellKnownUrls)),          // /.well-known/oauth-protected-resource/mcp (RFC 9728)
]
```

Anonymous requests get `401 WWW-Authenticate: Bearer resource_metadata="…", scope="…"`; tools the token lacks scopes
for are hidden from `tools/list` and answer `403 Bearer error="insufficient_scope"` (step-up). Options:
`requiredScopes`, `impliedScopes`, `scopesSupported`, `resource`, `authorizationServers`, `hideUnauthorizedTools`;
`requireScopes(scopes, toolOrToolkit)` and the toolkit option `scopes` set per-tool scopes. See the docs topic
"MCP server with OAuth".

Create a token for the user the client acts as (`ghuri drf_create_token alice`, or `Token.objects.create({ user })`).

**Claude Code** — `claude mcp add --transport http shop https://shop.example.com/mcp/ --header "Authorization: Token <key>"`,
or in `.mcp.json`:

```json
{
  "mcpServers": {
    "shop": {
      "type": "http",
      "url": "https://shop.example.com/mcp/",
      "headers": { "Authorization": "Token ${SHOP_TOKEN}" }
    }
  }
}
```

**Claude Desktop** (`claude_desktop_config.json`, through the `mcp-remote` bridge):

```json
{
  "mcpServers": {
    "shop": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://shop.example.com/mcp/", "--header", "Authorization:${SHOP_AUTH}"],
      "env": { "SHOP_AUTH": "Token 0123456789abcdef0123456789abcdef01234567" }
    }
  }
}
```

Clients that only send `Authorization: Bearer <token>`: add a keyword variant of `TokenAuthentication`
(or use `JWTAuthentication`):

```ts
class BearerTokenAuthentication extends TokenAuthentication { keyword = 'Bearer' }
AGENTS: { AUTHENTICATION_CLASSES: [TokenAuthentication, BearerTokenAuthentication] }
```

Mount the endpoint with a trailing slash and use that exact URL (`APPEND_SLASH` only redirects GETs).

## 10. Background runs

With [`@ghuri/tasks`](https://github.com/ghurijs/tasks) installed, `enqueue()` enqueues the `agents.run` task on
your `TASKS` backend (Cloudflare Queues, the database with `ghuri db_worker`, or in-process):

```ts
const { conversationId, taskResult } = await agents.create('support').enqueue('Summarize my week', { user })
await taskResult.refresh()                 // later: READY, RUNNING, SUCCESSFUL or FAILED
taskResult.returnValue                     // { conversationId, text, finishReason } once SUCCESSFUL
```

The task reloads the user (`AUTH_USER_MODEL`), runs the agent and stores the result in the conversation (created
up front so you can poll `GET …/conversations/<id>/`). A failing run is tried 3 times; a retry continues after the steps
its own failed attempt saved (messages carry the job's `runId`), so it neither duplicates the input nor repeats
tool calls that already ran. Agents are found by the name they were registered with on
an `AgentRouter` (or `registerAgent(name, AgentClass)`). `AGENTS.TASK` sets the task's `backend`, `queueName` and
`priority`.

Without `@ghuri/tasks` (or with `AGENTS.QUEUE_BINDING` set, or `AGENTS.ENQUEUE: 'queue'`), `enqueue()` sends a job
to a Cloudflare Queue instead, run by a consumer you register:

```ts
// wrangler.jsonc: "queues": { "producers": [{ "binding": "AGENTS_QUEUE", "queue": "agents" }],
//                            "consumers": [{ "queue": "agents" }] }
agents.consumeQueue('agents')                                   // once, e.g. in an AppConfig.ready()
```

Either way the run carries the request context (`captureContext()`), so with `@ghuri/tenants` it happens as the
tenant that enqueued it.

### Run traces

`runFinished` (a signal) is sent after every run with `agent`, `context`, `model`, `result` or `error` and
`durationMs`; receivers that throw never fail the run. With `AGENTS.TRACE_RUNS: true` each run is also saved as a
`Run` (table `agents_run`, migration `0002_run`): model, conversation, user, status, steps, tokens (cache reads and
writes included), cost and per-step usage (`AGENTS.PRICES`), tool calls, carried context, error and duration. A
failed run records the usage of the steps that finished. `{ messages: true }` also stores the messages (prompts and answers).

### Usage limits

Token budgets per user, tenant and anonymous client, per UTC day and month, so one heavy user can't run up the
model bill. Set `AGENTS.USAGE_LIMITS` and run `ghuri migrate` (table `agents_usage`, migration `0003_usage`):

```ts
AGENTS: {
  USAGE_LIMITS: {
    user: { day: 200_000, month: 2_000_000 },        // input + output tokens
    tenant: (subject) => planLimits(subject.key),    // a function: plans, staff exemptions (null: no limit)
    anon: { day: 20_000 },                           // per client address
  },
}
```

Every run is checked before it starts (`run()`, `stream()`, the chat view, MCP `ask_<agent>`, `enqueue()` and the
queued run itself) and counted when it ends. Over the limit, `run()` / `enqueue()` throw `UsageLimitExceeded`
(`period`, `limit`, `used`, `resetsAt`, `wait`), the chat view and your own views answer `429` with `Retry-After`
until the window resets, and MCP returns an `isError` result. The tenant is the carried one (`@ghuri/tenants`); only the scopes
you name are counted. `getUsage({ user })` and `GET /agents/usage/` report `{ used, limit, remaining, resetsAt }`
per scope and period; `usageLimitReached` and `usageRecorded` are signals; `import '@ghuri/agents/admin'` shows
`Usage` and `Run` in the admin. Limits are soft: runs that start together pass the same check, and the run that
crosses the limit is finished.

### Evals

`@ghuri/agents/evals` runs real tasks against one or more models and grades each run, to compare a cheap model
with an expensive one on your own tools:

```ts
import { calledTool, defineEval, formatEvalReport, judge, runEval } from '@ghuri/agents/evals'

const suite = defineEval({
  name: 'support',
  agent: SupportAgent,
  models: ['anthropic:claude-haiku-5-5', 'anthropic:claude-opus-5-5'],
  judgeModel: 'anthropic:claude-opus-5-5',
  prices: { 'anthropic:claude-haiku-5-5': { input: 0.1, output: 0.5 } },   // $ per million tokens
  setup: async () => ({ user: await makeUser() }),
  cases: [{ name: 'tracks an order', input: 'Where is order A-1?',
            checks: [calledTool('orders_retrieve'), judge('Gives the shipping status of A-1.')] }],
})
console.log(formatEvalReport(await runEval(suite, { beforeEach: () => db.flush() })))
```

Put suites in `*.eval.ts` files and run them with `npx ghuri eval [--models a,b] [--repeat n] [--report dir]`.

### Shaping tools for smaller models

All opt-in; measure each with an eval.

```ts
class StoreAgent extends Agent {
  tools = [new ModelTools(Product, { resultFields: { list: ['id', 'title', 'price'] }, compact: true }), ...more]
  toolSearch = { alwaysLoaded: ['products_list'] }   // other tools are loaded by the model with find_tools
  strictToolInput = true                             // bad arguments come back as one clear, fixable error
}
```

`examples: [{ ... }]` on `tool()` / `@tool` (or per action on `ModelTools`) shows example arguments after the
description. `toolReport(agent)` from `@ghuri/agents/evals` shows what each tool costs per request.

## 11. Security model

- **Tools act as the user, never as the server.** Generated tools force-authenticate the run's user and go
  through your viewset's permission classes, `getQueryset()` / `filter` scoping, object permissions and serializer
  validation. Anonymous runs are unauthenticated requests. The model cannot do anything the user could not do
  with your REST API — but it can do *anything* the user could, so expose only the actions you want
  (`ModelTools` is read-only by default) and keep `filter` scoping on multi-tenant data.
- **Endpoints require authentication by default** (`AGENTS.PERMISSION_CLASSES = [IsAuthenticated]`); set
  `[AllowAny]` deliberately for public agents (and consider throttling — LLM calls cost money).
- **Errors**: permission / validation / not-found failures are shown to the model; unexpected exceptions are not
  (generic message unless `DEBUG`).
- **Conversations** are owner-only; anonymous conversations are reachable only by their unguessable UUID.
- **Prompt injection**: data returned by tools (e.g. user-written text) can steer the model. Gate destructive or
  irreversible tools with `onToolCall`, keep `maxSteps` low, and audit with `afterRun`.
- **MCP**: token or session authentication through REST authentication classes; `Origin` validation; tools run as
  the token's user.

## 12. Settings

```ts
AGENTS: {
  DEFAULT_MODEL: 'workers-ai:@cf/meta/llama-3.3-70b-instruct-fp8-fast',   // or a LanguageModel
  AI_BINDING: 'AI',                                        // Workers AI binding name
  PROVIDERS: { anthropic: { apiKey: env.ANTHROPIC_API_KEY }, openai: { apiKey: env.OPENAI_API_KEY } },
  MAX_STEPS: 10,                                           // default tool-loop steps
  AUTHENTICATION_CLASSES: [TokenAuthentication, SessionAuthentication],   // default: REST defaults
  PERMISSION_CLASSES: [IsAuthenticated],                   // default for agents / MCP
  ENQUEUE: 'tasks',                                        // or 'queue'; default: 'tasks' with @ghuri/tasks
  TASK: { backend: 'default', queueName: 'default' },      // 'tasks' mode: where agents.run goes
  QUEUE_BINDING: 'AGENTS_QUEUE',                           // 'queue' mode producer binding (selects 'queue')
  TRACE_RUNS: false,                                       // true / { messages: true }: save a Run per run
  USAGE_LIMITS: { user: { day: 200_000 } },                // token budgets (user / tenant / anon); off by default
  PRICES: { 'anthropic:claude-haiku-4-5': { input: 1, output: 5, cachedInput: 0.1, cacheWrite: 1.25 } },
  HISTORY: { maxMessages: 40, summarize: true },           // long conversations; default: send everything
  STREAM_KEEPALIVE: 15_000,                                // SSE ': keep-alive' after 15 s of silence (false: off)
  RESUMABLE_STREAMS: false,                                // record streams so clients can resume them
}
```

## 13. Testing your agents

Use the AI SDK mock model — no network:

```ts
import { MockLanguageModelV4 } from 'ai/test'

const model = new MockLanguageModelV4({
  doGenerate: [
    { content: [{ type: 'tool-call', toolCallId: '1', toolName: 'orders_list', input: '{}' }],
      finishReason: { unified: 'tool-calls', raw: undefined }, usage, warnings: [] },
    { content: [{ type: 'text', text: 'You have 2 orders.' }],
      finishReason: { unified: 'stop', raw: undefined }, usage, warnings: [] },
  ],
})
class TestAgent extends SupportAgent { model = model }
const result = await new TestAgent().run('orders?', { user })
expect(result.toolCalls[0].output.count).toBe(2)
```

For HTTP / MCP tests, mount the router in `ROOT_URLCONF` and use `@ghuri/core/testing` / `@ghuri/rest/testing`
clients (`client.forceAuthenticate(user)` or a real `Authorization: Token …` header).

## License

MIT
