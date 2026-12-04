// Prices and costs of model calls (`AGENTS.PRICES`). A run is priced step by step, because prompt-cache writes and
// reads have their own rates and some models charge more for every token of a request above a size threshold.
import type { LanguageModelUsage } from 'ai'
import { agentsSettings } from './settings'

/** Rates of a model in US dollars per million tokens. */
export interface TokenRates {
  /** Input tokens that were neither read from nor written to the prompt cache. */
  input: number
  output: number
  /** Input tokens read from the prompt cache (default `input`). */
  cachedInput?: number
  /** Input tokens written to the prompt cache (default `input`). */
  cacheWrite?: number
}

/**
 * Price of a model in US dollars per million tokens. `above` prices model calls whose input (cached or not) is more
 * than `above.tokens` tokens, for models with long-context rates: `{ input: 3, output: 15, above: { tokens: 200_000,
 * input: 6, output: 22.5 } }`. Rates `above` leaves out are the normal ones.
 */
export interface ModelPrice extends TokenRates {
  above?: { tokens: number } & Partial<TokenRates>
}

/** A price function: the cost in US dollars of one model call, or null/undefined when it is unknown. */
export type PriceFunction = (model: string, usage: LanguageModelUsage) => number | null | undefined

/** `AGENTS.PRICES`: prices by `'<provider>:<model-id>'` (or bare model id), or a function of the model call. */
export type PricesSetting = Record<string, ModelPrice> | PriceFunction

/** One model call (step) of a run. */
export interface StepUsage {
  /** 0-based step number. */
  step: number
  /** `'<provider>:<model-id>'` as the agent named it. */
  model: string
  usage: LanguageModelUsage
  finishReason: string
  /** US dollars at `AGENTS.PRICES`; null without a price for the model. */
  cost: number | null
}

function n(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

/** The input tokens of a model call by kind: not cached, read from the cache, written to the cache. */
export function inputTokenKinds(usage: Partial<LanguageModelUsage> | undefined): {
  noCache: number
  cacheRead: number
  cacheWrite: number
} {
  const details = usage?.inputTokenDetails
  const cacheRead = n(details?.cacheReadTokens)
  const cacheWrite = n(details?.cacheWriteTokens)
  const noCache =
    details?.noCacheTokens !== undefined
      ? n(details.noCacheTokens)
      : Math.max(0, n(usage?.inputTokens) - cacheRead - cacheWrite)
  return { noCache, cacheRead, cacheWrite }
}

/** Cost in US dollars of one model call at `price` (null without a price). */
export function callCost(
  usage: Partial<LanguageModelUsage> | undefined,
  price?: ModelPrice | null,
): number | null {
  if (!price) return null
  const { noCache, cacheRead, cacheWrite } = inputTokenKinds(usage)
  const above = price.above && noCache + cacheRead + cacheWrite > price.above.tokens ? price.above : undefined
  const input = above?.input ?? price.input
  const rates = {
    input,
    output: above?.output ?? price.output,
    cachedInput: above?.cachedInput ?? price.cachedInput ?? input,
    cacheWrite: above?.cacheWrite ?? price.cacheWrite ?? input,
  }
  return (
    (noCache * rates.input +
      cacheRead * rates.cachedInput +
      cacheWrite * rates.cacheWrite +
      n(usage?.outputTokens) * rates.output) /
    1_000_000
  )
}

/** The price of `model` in `prices` (default `AGENTS.PRICES`): by full label, then by bare model id. */
export function priceOf(
  model: string,
  prices: Record<string, ModelPrice> | undefined,
): ModelPrice | undefined {
  if (!prices || !model) return undefined
  if (Object.hasOwn(prices, model)) return prices[model]
  const bare = model.includes(':') ? model.slice(model.indexOf(':') + 1) : undefined
  return bare && Object.hasOwn(prices, bare) ? prices[bare] : undefined
}

/** Cost in US dollars of one model call of `model` at `AGENTS.PRICES` (or `prices`); null when unpriced. */
export function stepCost(
  model: string,
  usage: LanguageModelUsage,
  prices: PricesSetting | undefined = agentsSettings().PRICES,
): number | null {
  if (!prices) return null
  if (typeof prices === 'function') {
    try {
      const cost = prices(model, usage)
      return typeof cost === 'number' && Number.isFinite(cost) ? cost : null
    } catch (err) {
      console.error('[ghuri.agents] AGENTS.PRICES failed:', err)
      return null
    }
  }
  return callCost(usage, priceOf(model, prices))
}

/** The total cost of priced steps: null when there are none or one of them has no price. */
export function totalCost(steps: ReadonlyArray<{ cost: number | null }>): number | null {
  if (!steps.length || steps.some((s) => s.cost === null)) return null
  return steps.reduce((sum, s) => sum + (s.cost ?? 0), 0)
}

/** The sum of the usage of some steps (a failed run's finished steps). */
export function sumUsage(steps: ReadonlyArray<{ usage: LanguageModelUsage }>): LanguageModelUsage {
  const add = (pick: (u: LanguageModelUsage) => number | undefined) => {
    let any = false
    let total = 0
    for (const s of steps) {
      const v = pick(s.usage)
      if (typeof v === 'number') {
        any = true
        total += v
      }
    }
    return any ? total : undefined
  }
  return {
    inputTokens: add((u) => u.inputTokens),
    inputTokenDetails: {
      noCacheTokens: add((u) => u.inputTokenDetails?.noCacheTokens),
      cacheReadTokens: add((u) => u.inputTokenDetails?.cacheReadTokens),
      cacheWriteTokens: add((u) => u.inputTokenDetails?.cacheWriteTokens),
    },
    outputTokens: add((u) => u.outputTokens),
    outputTokenDetails: {
      textTokens: add((u) => u.outputTokenDetails?.textTokens),
      reasoningTokens: add((u) => u.outputTokenDetails?.reasoningTokens),
    },
    totalTokens: add((u) => u.totalTokens),
  }
}
