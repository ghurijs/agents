import { MockLanguageModelV4 } from 'ai/test'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  Agent,
  appendInstructions,
  callCost,
  Run,
  type RunFinishedArgs,
  runFinished,
  stepCost,
  tool,
  Usage,
  type UsageRecordedArgs,
  usageRecorded,
} from '../src/index'
import { backends, makeUser, useHarness } from './helpers'
import { scriptedModel } from './mock'

/** Provider usage of one model call: `noCache` + `cacheRead` + `cacheWrite` input tokens. */
function callUsage(noCache: number, cacheRead: number, cacheWrite: number, output: number) {
  return {
    inputTokens: { total: noCache + cacheRead + cacheWrite, noCache, cacheRead, cacheWrite },
    outputTokens: { total: output, text: output, reasoning: undefined },
  }
}

const PRICE = { input: 1, output: 5, cachedInput: 0.1, cacheWrite: 1.25 }

function lookup(steps: any[], usage: (step: number) => any) {
  return class Lookup extends Agent {
    static override agentName = 'lookup'
    override model = scriptedModel(steps, { usage })
    override permissionClasses = []
    @tool({ description: 'Look a word up', input: z.object({ word: z.string() }) })
    async define({ word }: { word: string }) {
      return { word, meaning: 'a test' }
    }
  }
}

const twoSteps = [
  [{ type: 'tool-call', toolName: 'define', input: { word: 'cache' } }],
  [{ type: 'text', text: 'It means a test.' }],
]
// Step 0 writes the prefix to the cache, step 1 reads it.
const cachedUsage = (step: number) => (step === 0 ? callUsage(100, 0, 1000, 20) : callUsage(150, 1000, 0, 10))

describe('callCost()', () => {
  it('prices uncached, cache-read and cache-write input tokens and output', () => {
    const usage: any = {
      inputTokens: 1300,
      inputTokenDetails: { noCacheTokens: 100, cacheReadTokens: 1000, cacheWriteTokens: 200 },
      outputTokens: 50,
    }
    // (100*1 + 1000*0.1 + 200*1.25 + 50*5) / 1e6
    expect(callCost(usage, PRICE)).toBeCloseTo(700 / 1e6, 12)
    expect(callCost(usage, null)).toBeNull()
    // Without cache rates, cached tokens cost the input rate.
    expect(callCost(usage, { input: 1, output: 5 })).toBeCloseTo((1300 + 250) / 1e6, 12)
  })

  it('derives uncached tokens when the provider gives only totals', () => {
    const usage: any = { inputTokens: 1000, inputTokenDetails: { cacheReadTokens: 600 }, outputTokens: 0 }
    expect(callCost(usage, PRICE)).toBeCloseTo((400 + 60) / 1e6, 12)
  })

  it('uses the `above` rates for a call whose input is over the threshold', () => {
    const price = { input: 3, output: 15, above: { tokens: 200_000, input: 6, output: 22.5 } }
    const small: any = { inputTokens: 200_000, outputTokens: 1000 }
    const large: any = { inputTokens: 200_001, outputTokens: 1000 }
    expect(callCost(small, price)).toBeCloseTo((200_000 * 3 + 1000 * 15) / 1e6, 9)
    expect(callCost(large, price)).toBeCloseTo((200_001 * 6 + 1000 * 22.5) / 1e6, 9)
  })
})

for (const using of backends) {
  describe(`cache tokens, per-step usage and cost (${using})`, () => {
    const h = useHarness(() => ({ using }))
    const finished: RunFinishedArgs[] = []
    const recorded: UsageRecordedArgs[] = []
    const onFinished = async (a: RunFinishedArgs) => void finished.push(a)
    const onRecorded = async (a: UsageRecordedArgs) => void recorded.push(a)
    function agents(value: Record<string, unknown> | undefined) {
      ;(h.ctx.settings as any).AGENTS = value
    }
    afterEach(() => {
      agents(undefined)
      runFinished.disconnect(onFinished)
      usageRecorded.disconnect(onRecorded)
      finished.length = 0
      recorded.length = 0
      vi.restoreAllMocks()
    })

    it('reports usage and cost per step, and saves cache writes and cost', async () => {
      agents({
        PRICES: { 'mock:mock-model': PRICE },
        TRACE_RUNS: true,
        USAGE_LIMITS: { user: {} },
      })
      runFinished.connect(onFinished)
      usageRecorded.connect(onRecorded)
      const alice = await makeUser('alice')
      const Lookup = lookup(twoSteps, cachedUsage)
      const r = await new Lookup().run('what is a cache?', { user: alice })
      const step0 = (100 * 1 + 1000 * 1.25 + 20 * 5) / 1e6
      const step1 = (150 * 1 + 1000 * 0.1 + 10 * 5) / 1e6
      expect(r.stepUsage.map((s) => [s.step, s.model, s.finishReason])).toEqual([
        [0, 'mock:mock-model', 'tool-calls'],
        [1, 'mock:mock-model', 'stop'],
      ])
      expect(r.stepUsage[0].usage.inputTokenDetails.cacheWriteTokens).toBe(1000)
      expect(r.stepUsage[1].usage.inputTokenDetails.cacheReadTokens).toBe(1000)
      expect(r.stepUsage[0].cost).toBeCloseTo(step0, 12)
      expect(r.stepUsage[1].cost).toBeCloseTo(step1, 12)
      expect(r.cost).toBeCloseTo(step0 + step1, 12)

      const run: any = await Run.objects.get({})
      expect(run.cacheWriteTokens).toBe(1000)
      expect(run.cachedInputTokens).toBe(1000)
      expect(Number(run.cost)).toBeCloseTo(step0 + step1, 8)
      expect(run.stepUsage).toHaveLength(2)
      expect(finished[0].cost).toBe(r.cost)
      expect(finished[0].stepUsage).toBe(r.stepUsage)

      const day: any = await Usage.objects.get({ scope: 'user', period: 'day' })
      expect(Number(day.cacheWriteTokens)).toBe(1000)
      expect(Number(day.cachedInputTokens)).toBe(1000)
      expect(recorded[0].tokens).toMatchObject({ cachedInputTokens: 1000, cacheWriteTokens: 1000 })
      expect(recorded[0].cost).toBe(r.cost)
    })

    it('streams report the same per-step usage', async () => {
      agents({ PRICES: { 'mock-model': PRICE } }) // a bare model id matches too
      const Lookup = lookup(twoSteps, cachedUsage)
      const stream = await new Lookup().stream('what is a cache?')
      for await (const _ of stream.textStream) {
        // drain
      }
      const r = await stream.done
      expect(r.stepUsage).toHaveLength(2)
      expect(r.cost).toBeGreaterThan(0)
    })

    it('without a price the cost is null; PRICES may be a function of the model call', async () => {
      const Lookup = lookup(twoSteps, cachedUsage)
      expect((await new Lookup().run('?', { memory: false })).cost).toBeNull()
      const seen: string[] = []
      agents({
        PRICES: (model: string, usage: any) => {
          seen.push(model)
          return usage.outputTokens / 1000
        },
      })
      const r = await new Lookup().run('?', { memory: false })
      expect(seen).toEqual(['mock:mock-model', 'mock:mock-model'])
      expect(r.cost).toBeCloseTo(0.03, 12)
      expect(stepCost('x:y', r.stepUsage[0].usage, { 'x:y': PRICE })).toBeGreaterThan(0)
    })

    it('a failed run counts and reports the tokens of its finished steps', async () => {
      agents({ PRICES: { 'mock:mock-model': PRICE }, TRACE_RUNS: true, USAGE_LIMITS: { user: {} } })
      runFinished.connect(onFinished)
      const alice = await makeUser('alice')
      const Lookup = lookup(
        [twoSteps[0], [{ type: 'throw', error: new Error('provider down') }]],
        cachedUsage,
      )
      await expect(new Lookup().run('?', { user: alice })).rejects.toThrow('provider down')
      const day: any = await Usage.objects.get({ scope: 'user', period: 'day' })
      expect(Number(day.totalTokens)).toBe(1120)
      expect(Number(day.cacheWriteTokens)).toBe(1000)
      expect(finished[0].stepUsage).toHaveLength(1)
      expect(finished[0].usage.inputTokens).toBe(1100)
      expect(finished[0].cost).toBeCloseTo((100 + 1250 + 100) / 1e6, 12)
      const run: any = await Run.objects.get({})
      expect(run).toMatchObject({ status: 'error', error: 'provider down', steps: 1, inputTokens: 1100 })
      expect(Number(run.cost)).toBeCloseTo(0.00145, 8)
    })
  })
}

describe('instructions as system messages (prompt-cache breakpoint)', () => {
  useHarness()
  const cache = { anthropic: { cacheControl: { type: 'ephemeral' } } }

  function recording(prompts: any[]) {
    return new MockLanguageModelV4({
      provider: 'mock',
      modelId: 'm',
      doGenerate: async (options: any) => {
        prompts.push(options.prompt)
        return {
          content: [{ type: 'text', text: 'ok' }],
          finishReason: { unified: 'stop', raw: undefined },
          usage: callUsage(1, 0, 0, 1),
          warnings: [],
        } as any
      },
    })
  }

  it('passes a SystemModelMessage with providerOptions to the model', async () => {
    const prompts: any[] = []
    class Cached extends Agent {
      override model = recording(prompts)
      override memory = false
      override instructions = { role: 'system' as const, content: 'Be brief.', providerOptions: cache }
    }
    await new Cached().run('hi')
    expect(prompts[0][0]).toEqual({ role: 'system', content: 'Be brief.', providerOptions: cache })
  })

  it('a function may return system messages; the tool-search note joins the last one', async () => {
    const prompts: any[] = []
    class Searching extends Agent {
      override model = recording(prompts)
      override memory = false
      override toolSearch = true
      override tools = [tool({ name: 'now', description: 'Current time', execute: () => 'noon' })]
      override instructions = async () => [
        { role: 'system' as const, content: 'You are a clock.' },
        { role: 'system' as const, content: 'Static rules.', providerOptions: cache },
      ]
    }
    await new Searching().run('time?')
    const system = prompts[0].filter((m: any) => m.role === 'system')
    expect(system).toHaveLength(2)
    expect(system[0].content).toBe('You are a clock.')
    expect(system[1].content).toMatch(/^Static rules\.\n\nNot every tool is loaded yet\./)
    expect(system[1].providerOptions).toEqual(cache)
  })
})

describe('appendInstructions() (review #12: instructions may be system messages)', () => {
  it('appends to a string, or to the last system message keeping its providerOptions', () => {
    expect(appendInstructions(undefined, 'B')).toBe('B')
    expect(appendInstructions('A', 'B')).toBe('A\n\nB')
    const cache = { anthropic: { cacheControl: { type: 'ephemeral' } } }
    expect(appendInstructions({ role: 'system', content: 'A', providerOptions: cache }, 'B')).toEqual({
      role: 'system',
      content: 'A\n\nB',
      providerOptions: cache,
    })
    expect(
      appendInstructions(
        [
          { role: 'system', content: 'A' },
          { role: 'system', content: 'C' },
        ],
        'B',
      ),
    ).toEqual([
      { role: 'system', content: 'A' },
      { role: 'system', content: 'C\n\nB' },
    ])
  })
})
