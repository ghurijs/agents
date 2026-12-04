// Tools from a remote MCP server (#12): McpClientTools lists them when a run starts and calls them over one session.
import { TokenAuthentication } from '@ghuri/auth/rest'
import { ImproperlyConfigured, path } from '@ghuri/core'
import { describe, expect, it } from 'vitest'
import {
  Agent,
  type AgentRunContext,
  McpClientError,
  McpClientTools,
  type McpClientToolsOptions,
  McpServer,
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
    const r = await agent.run('greet Bo', { context: { token: await tokenFor(ann) } })
    expect(r.toolCalls[0]).toMatchObject({ toolName: 'remote_greet', output: 'hello Bo, from ann' })
    expect(r.text).toBe('"hello Bo, from ann"')
    const tools = agent.getTools() // the last run's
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

  it('getTools() before a run explains that the tools load per run', () => {
    const Remote = remoteAgent({ fetch }, [])
    expect(() => new Remote().getTools()).toThrow(ImproperlyConfigured)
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
