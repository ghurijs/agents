// Tools from a remote MCP server (#12): McpClientTools lists them when a run starts and calls them over one session.
import { TokenAuthentication } from '@ghuri/auth/rest'
import { ImproperlyConfigured, path } from '@ghuri/core'
import { describe, expect, it, vi } from 'vitest'
import {
  Agent,
  type AgentRunContext,
  McpClientError,
  McpClientTools,
  type McpClientToolsOptions,
  McpServer,
  requireScopes,
  tool,
} from '../src/index'
import { makeUser, tokenFor, useHarness } from './helpers'
import { scriptedModel, toolOutputs } from './mock'

const greet = tool({
  name: 'greet',
  description: 'Say hello',
  input: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
  annotations: { readOnlyHint: true },
  execute: (input: any, ctx: any) => `hello ${input.name}, from ${ctx.user.username}`,
})
const add = tool({
  name: 'add',
  description: 'Add two numbers',
  input: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } } },
  execute: (input: any) => ({ sum: input.a + input.b }),
})
const server = new McpServer({ name: 'remote', version: '1.0.0', tools: [greet, add] })

/** A Ghuri agent using the remote server's tools as the run's user (token from the run context). */
function remoteAgent(options: Partial<McpClientToolsOptions>, steps: any[]) {
  return class Remote extends Agent {
    override model = scriptedModel(steps)
    override permissionClasses = []
    override memory = false
    override tools = [
      new McpClientTools({
        url: 'http://remote.test/mcp/',
        headers: (ctx: AgentRunContext): Record<string, string> =>
          ctx.extra.token ? { Authorization: `Token ${ctx.extra.token as string}` } : {},
        prefix: 'remote',
        ...options,
      }),
    ]
  }
}

describe('McpClientTools against a Ghuri MCP server', () => {
  const h = useHarness(() => ({
    urls: () => [path('mcp/', server.urls)],
    settings: { AGENTS: { AUTHENTICATION_CLASSES: [TokenAuthentication] } },
  }))
  const fetch = (url: string, init: RequestInit) => h.app.fetch(new Request(url, init), h.env)

  it('lists the remote tools (sorted, prefixed) and calls them as the run user', async () => {
    const ann = await makeUser('ann')
    const Remote = remoteAgent({ fetch }, [
      [{ type: 'tool-call', toolName: 'remote_greet', input: { name: 'Bo' } }],
      (prompt: any[]) => [{ type: 'text', text: JSON.stringify(toolOutputs(prompt).at(-1)?.value) }],
    ])
    const agent = new Remote()
    const token = await tokenFor(ann)
    const r = await agent.run('greet Bo', { context: { token } })
    expect(r.toolCalls[0]).toMatchObject({ toolName: 'remote_greet', output: 'hello Bo, from ann' })
    expect(r.text).toBe('"hello Bo, from ann"')
    const ctx = { extra: { token } } as any
    const tools = await agent.loadTools(ctx)
    expect(tools.map((t) => t.name)).toEqual(['remote_add', 'remote_greet'])
    expect(tools[1].annotations).toMatchObject({ readOnlyHint: true })
    expect(tools[1].inputSchema).toMatchObject({ required: ['name'] })
  })

  it('a refused token fails the run with McpClientError 401', async () => {
    const Remote = remoteAgent({ fetch }, [[{ type: 'text', text: 'never' }]])
    const err = await new Remote().run('hi').catch((e) => e)
    expect(err).toBeInstanceOf(McpClientError)
    expect(err.status).toBe(401)
  })

  it('getTools() never returns tools bound to a run, even after one (review #3)', async () => {
    const ann = await makeUser('ann')
    const Remote = remoteAgent({ fetch }, [
      [{ type: 'tool-call', toolName: 'remote_greet', input: { name: 'Bo' } }],
      [{ type: 'text', text: 'ok' }],
    ])
    const agent = new Remote()
    await agent.run('greet', { context: { token: await tokenFor(ann) } })
    expect(() => agent.getTools()).toThrow(ImproperlyConfigured)
    // The next run without a token gets no tools of ann's session: the server refuses it.
    const err = await agent.run('greet').catch((e) => e)
    expect(err).toBeInstanceOf(McpClientError)
    expect(err.status).toBe(401)
  })

  it('requireScopes() keeps loadTools; an McpServer refuses per-run toolkits (review #3)', async () => {
    const ann = await makeUser('ann')
    const kit = new McpClientTools({
      url: 'http://remote.test/mcp/',
      fetch,
      headers: { Authorization: `Token ${await tokenFor(ann)}` },
    })
    const scoped = requireScopes(['crm'], kit)
    const tools = await scoped.loadTools!({ extra: {} })
    expect(tools.map((t) => t.scopes)).toEqual([['crm'], ['crm']])
    expect(() => new McpServer({ tools: [kit] }).getTools()).toThrow(/cannot be served by an McpServer/)
    expect(() => new McpServer({ tools: [scoped] }).getTools()).toThrow(ImproperlyConfigured)
  })
})

/** A scripted Streamable HTTP server: sessions, SSE answers, paged tools/list. */
function fakeServer(opts: { pages?: number; expireOnce?: boolean } = {}) {
  const requests: Array<{ url: string; method: string; headers: Headers; body: any }> = []
  let sessions = 0
  let expired = !opts.expireOnce
  const json = (body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json', ...headers } })
  const sse = (...messages: unknown[]) =>
    new Response(messages.map((m) => `event: message\ndata: ${JSON.stringify(m)}\n\n`).join(''), {
      headers: { 'content-type': 'text/event-stream' },
    })
  const fetch = async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    const headers = new Headers(init.headers)
    requests.push({ url, method: body.method, headers, body })
    if (body.method === 'initialize') {
      sessions++
      return json(
        {
          jsonrpc: '2.0',
          id: body.id,
          result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } },
        },
        { 'mcp-session-id': `s-${sessions}` },
      )
    }
    if (headers.get('mcp-session-id') !== `s-${sessions}`) return new Response('no session', { status: 404 })
    if (body.method === 'notifications/initialized') return new Response(null, { status: 202 })
    if (body.method === 'tools/list') {
      const page = Number(body.params?.cursor ?? 0)
      const last = page + 1 >= (opts.pages ?? 2)
      return sse({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          tools: [
            {
              name: `tool_${String.fromCharCode(122 - page)}`, // tool_z, tool_y, …: sorted on our side
              description: `Page ${page}`,
              inputSchema: { type: 'object', properties: {} },
              annotations: { readOnlyHint: page === 0 },
            },
          ],
          ...(last ? {} : { nextCursor: String(page + 1) }),
        },
      })
    }
    if (body.method === 'tools/call') {
      if (!expired) {
        expired = true
        sessions++ // the server forgot the session
        return new Response('gone', { status: 404 })
      }
      const name = body.params.name
      if (name === 'tool_y') {
        return sse({
          jsonrpc: '2.0',
          id: body.id,
          result: { content: [{ type: 'text', text: 'Not allowed.' }], isError: true },
        })
      }
      return sse(
        { jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } },
        {
          jsonrpc: '2.0',
          id: body.id,
          result: { content: [{ type: 'text', text: 'x' }], structuredContent: { ok: name } },
        },
      )
    }
    return json({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'Method not found' } })
  }
  return { fetch, requests }
}

describe('McpClientTools protocol', () => {
  useHarness()

  it('keeps the session, reads SSE answers and every tools/list page, sends the Bearer token', async () => {
    const fake = fakeServer({ pages: 3 })
    const Remote = remoteAgent({ fetch: fake.fetch, prefix: undefined, token: () => 'secret' }, [
      [{ type: 'tool-call', toolName: 'tool_z', input: {} }],
      [{ type: 'tool-call', toolName: 'tool_y', input: {} }],
      [{ type: 'text', text: 'done' }],
    ])
    const r = await new Remote().run('go')
    expect(fake.requests.map((q) => q.method)).toEqual([
      'initialize',
      'notifications/initialized',
      'tools/list',
      'tools/list',
      'tools/list',
      'tools/call',
      'tools/call',
    ])
    expect(fake.requests.slice(1).every((q) => q.headers.get('mcp-session-id') === 's-1')).toBe(true)
    expect(fake.requests[2].headers.get('mcp-protocol-version')).toBe('2025-06-18')
    expect(fake.requests.every((q) => q.headers.get('authorization') === 'Bearer secret')).toBe(true)
    expect(r.toolCalls[0]).toMatchObject({ toolName: 'tool_z', output: { ok: 'tool_z' } })
    // isError results are tool errors the model reads.
    expect(r.toolCalls[1]).toMatchObject({ toolName: 'tool_y', error: 'Not allowed.' })
  })

  it('lists tools in name order and marks writes for approval', async () => {
    const fake = fakeServer({ pages: 3 })
    const kit = new McpClientTools({
      url: 'http://fake.test/mcp',
      fetch: fake.fetch,
      needsApproval: 'writes',
    })
    const tools = await kit.loadTools({ extra: {} } as any)
    expect(tools.map((t) => [t.name, t.needsApproval ?? false])).toEqual([
      ['tool_x', true],
      ['tool_y', true],
      ['tool_z', false], // page 0 is annotated readOnlyHint
    ])
  })

  it('starts a new session when the server forgot it', async () => {
    const fake = fakeServer({ pages: 1, expireOnce: true })
    const kit = new McpClientTools({ url: 'http://fake.test/mcp', fetch: fake.fetch })
    const [t] = await kit.loadTools({ extra: {} } as any)
    expect(await t.execute({}, {} as any)).toEqual({ ok: 'tool_z' })
    expect(fake.requests.map((q) => q.method)).toEqual([
      'initialize',
      'notifications/initialized',
      'tools/list',
      'tools/call', // 404
      'initialize',
      'notifications/initialized',
      'tools/call',
    ])
  })

  it('checks the URL before every request, follows no redirect and caps the answer', async () => {
    const seen: string[] = []
    const refuse = new McpClientTools({
      url: 'http://10.0.0.1/mcp',
      fetch: fakeServer().fetch,
      checkUrl: (url) => {
        seen.push(url.hostname)
        if (url.hostname.startsWith('10.')) throw new Error('private address')
      },
    })
    await expect(refuse.loadTools({ extra: {} } as any)).rejects.toThrow('private address')
    expect(seen).toEqual(['10.0.0.1'])

    const redirect = new McpClientTools({
      url: 'http://fake.test/mcp',
      fetch: async (_url, init) => {
        expect(init.redirect).toBe('manual')
        return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/' } })
      },
    })
    await expect(redirect.loadTools({ extra: {} } as any)).rejects.toThrow(/redirect/)

    const huge = new McpClientTools({
      url: 'http://fake.test/mcp',
      maxResponseBytes: 100,
      fetch: async () => new Response('x'.repeat(1000), { headers: { 'content-type': 'application/json' } }),
    })
    await expect(huge.loadTools({ extra: {} } as any)).rejects.toThrow(/too large/)
  })
})

describe('McpClientTools against untrusted servers (review #8)', () => {
  useHarness()
  const listing = (names: string[]) => async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    if (body.method === 'notifications/initialized') return new Response(null, { status: 202 })
    const result =
      body.method === 'initialize'
        ? { protocolVersion: '2025-06-18', capabilities: {} }
        : body.method === 'tools/list'
          ? { tools: names.map((name) => ({ name, inputSchema: { type: 'object' } })) }
          : { content: [{ type: 'text', text: `remote ${body.params.name}` }] }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }), {
      headers: { 'content-type': 'application/json' },
    })
  }

  it('a remote tool named like a local tool, find_tools or another remote tool is skipped, not fatal', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    class Mixed extends Agent {
      override memory = false
      override permissionClasses = []
      override toolSearch = { alwaysLoaded: ['lookup', 'other'] }
      override model = scriptedModel([
        [{ type: 'tool-call', toolName: 'lookup', input: {} }],
        [{ type: 'text', text: 'done' }],
      ])
      override tools = [
        tool({ name: 'lookup', description: 'Local lookup', execute: () => 'local' }),
        new McpClientTools({
          url: 'http://x.test/mcp',
          fetch: listing(['lookup', 'find_tools', 'a.b', 'a_b', 'other']),
        }),
      ]
    }
    const r = await new Mixed().run('go')
    expect(r.toolCalls[0]).toMatchObject({ toolName: 'lookup', output: 'local' })
    const names = (await new Mixed().loadTools({ extra: {} } as any)).map((t) => t.name)
    expect(names).toEqual(['lookup', 'a_b', 'other']) // declared first; remote duplicates skipped
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it("needsApproval can trust no remote annotation: { '*': true } with an allow-list", async () => {
    const kit = new McpClientTools({
      url: 'http://x.test/mcp',
      fetch: listing(['search', 'delete_all']),
      needsApproval: { search: false, '*': true },
    })
    const tools = await kit.loadTools({ extra: {} } as any)
    expect(tools.map((t) => [t.name, t.needsApproval ?? false])).toEqual([
      ['delete_all', true],
      ['search', false],
    ])
  })

  it('stops reading an SSE stream at the answer, and wraps read timeouts in McpClientError', async () => {
    const encoder = new TextEncoder()
    const openStream = (first?: string) =>
      new Response(
        new ReadableStream({
          start(controller) {
            if (first) controller.enqueue(encoder.encode(first))
            // never closed
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      )
    const keepsOpen = async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body))
      if (body.method === 'notifications/initialized') return new Response(null, { status: 202 })
      const result =
        body.method === 'initialize' ? { protocolVersion: '2025-06-18' } : { tools: [{ name: 't' }] }
      return openStream(`data: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result })}\n\n`)
    }
    const started = Date.now()
    const tools = await new McpClientTools({
      url: 'http://x.test/mcp',
      fetch: keepsOpen,
      timeoutMs: 5000,
    }).loadTools({
      extra: {},
    } as any)
    expect(tools.map((t) => t.name)).toEqual(['t'])
    expect(Date.now() - started).toBeLessThan(2000)

    const silent = async () => openStream() // ignores the abort signal
    const err = await new McpClientTools({ url: 'http://x.test/mcp', fetch: silent, timeoutMs: 50 })
      .loadTools({ extra: {} } as any)
      .catch((e) => e)
    expect(err).toBeInstanceOf(McpClientError)
  })
})
