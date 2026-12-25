import type { AgentKind, PricingStatus } from './protocol'

export interface ModelRatePerMillion {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export interface CostEstimate {
  costUsd: number
  costUnavailable: boolean
}

export interface StoredPricingCatalog {
  version: 1
  syncedAt: number
  rates: Record<string, ModelRatePerMillion>
}

export const PRICING_STORAGE_KEY = 'pricingCatalog.v1'

/**
 * Built-in baseline rates (USD per 1M tokens) used before the first online sync
 * completes or when offline with an empty cache.
 */
export const BUILTIN_MODEL_RATES: Record<string, ModelRatePerMillion> = {
  // Anthropic Claude family
  'claude-opus-5-5': { input: 5.0, output: 25.0, cacheRead: 0.5, cacheWrite: 6.25 },
  'claude-opus-4-8': { input: 5.0, output: 25.0, cacheRead: 0.5, cacheWrite: 6.25 },
  'claude-opus-4-6': { input: 5.0, output: 25.0, cacheRead: 0.5, cacheWrite: 6.25 },
  'claude-opus-4-5': { input: 5.0, output: 25.0, cacheRead: 0.5, cacheWrite: 6.25 },
  'claude-opus-4-1': { input: 15.0, output: 75.0, cacheRead: 1.5, cacheWrite: 18.75 },
  'claude-opus-4': { input: 15.0, output: 75.0, cacheRead: 1.5, cacheWrite: 18.75 },
  'claude-fable-5-1': { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-fable-5': { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-sonnet-4-6': { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-sonnet-4-5': { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-sonnet-4': { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-haiku-4-5': { input: 1.0, output: 5.0, cacheRead: 0.1, cacheWrite: 1.25 },
  'claude-3-5-haiku': { input: 0.8, output: 4.0, cacheRead: 0.08, cacheWrite: 1.0 },

  // OpenAI / Codex family
  'gpt-6.1-sol': { input: 2.5, output: 12.0, cacheRead: 0.25, cacheWrite: 2.5 },
  'gpt-6.1-terra': { input: 1.25, output: 6.0, cacheRead: 0.125, cacheWrite: 1.25 },
  'gpt-6-astra': { input: 2.5, output: 12.0, cacheRead: 0.25, cacheWrite: 2.5 },
  'gpt-6-sol': { input: 2.5, output: 12.0, cacheRead: 0.25, cacheWrite: 2.5 },
  'gpt-6-luna': { input: 0.6, output: 2.4, cacheRead: 0.06, cacheWrite: 0.6 },
  'gpt-5.6': { input: 2.0, output: 10.0, cacheRead: 0.2, cacheWrite: 2.0 },
  'gpt-5.4': { input: 2.0, output: 8.0, cacheRead: 0.2, cacheWrite: 2.0 },
  'gpt-5.4-mini': { input: 0.4, output: 1.6, cacheRead: 0.04, cacheWrite: 0.4 },
  'gpt-5.4-nano': { input: 0.1, output: 0.4, cacheRead: 0.01, cacheWrite: 0.1 },
  'gpt-5.2-codex': { input: 1.75, output: 14.0, cacheRead: 0.175, cacheWrite: 1.75 },
  'gpt-5.1-codex': { input: 1.5, output: 12.0, cacheRead: 0.15, cacheWrite: 1.5 },
  'gpt-5-codex': { input: 1.25, output: 10.0, cacheRead: 0.125, cacheWrite: 1.25 },
  'gpt-5': { input: 1.25, output: 10.0, cacheRead: 0.125, cacheWrite: 1.25 },
  'gpt-5-mini': { input: 0.25, output: 2.0, cacheRead: 0.025, cacheWrite: 0.25 },
  'gpt-4.1': { input: 2.0, output: 8.0, cacheRead: 0.5, cacheWrite: 2.0 },
  'gpt-4.1-mini': { input: 0.4, output: 1.6, cacheRead: 0.1, cacheWrite: 0.4 },
  'o1': { input: 15.0, output: 60.0, cacheRead: 7.5, cacheWrite: 15.0 },
  'o1-mini': { input: 1.1, output: 4.4, cacheRead: 0.55, cacheWrite: 1.1 },
  'o1-pro': { input: 150.0, output: 600.0, cacheRead: 150.0, cacheWrite: 150.0 },
  'o3': { input: 2.0, output: 8.0, cacheRead: 0.5, cacheWrite: 2.0 },
  'o3-mini': { input: 1.1, output: 4.4, cacheRead: 0.55, cacheWrite: 1.1 },
  'o4-mini': { input: 1.1, output: 4.4, cacheRead: 0.275, cacheWrite: 1.1 },

  // Google Gemini & Antigravity family
  'gemini-4-carbon': { input: 1.25, output: 10.0, cacheRead: 0.125, cacheWrite: 1.25 },
  'gemini-4-argon': { input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0.3 },
  'gemini-3.5-pro': { input: 1.25, output: 10.0, cacheRead: 0.125, cacheWrite: 1.25 },
  'gemini-3.5-flash': { input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0.3 },
  'gemini-3.5-flash-lite': { input: 0.1, output: 0.4, cacheRead: 0.01, cacheWrite: 0.1 },
  'gemini-3-pro': { input: 1.25, output: 10.0, cacheRead: 0.125, cacheWrite: 1.25 },
  'gemini-3-flash': { input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0.3 },
  'gemini-2.5-pro': { input: 1.25, output: 10.0, cacheRead: 0.125, cacheWrite: 1.25 },
  'gemini-2.5-flash': { input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0.3 },
  'gemini-2.5-flash-lite': { input: 0.1, output: 0.4, cacheRead: 0.01, cacheWrite: 0.1 },

  // DeepSeek family (official DeepSeek API / models.dev baseline rates)
  'deepseek-v4-pro': { input: 0.66, output: 1.98, cacheRead: 0.022, cacheWrite: 0.66 },
  'deepseek-v4-flash': { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0.15 },
  'deepseek-flash': { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0.15 },
  'deepseek-chat': { input: 0.28, output: 0.42, cacheRead: 0.028, cacheWrite: 0.28 },
  'deepseek-reasoner': { input: 0.28, output: 0.42, cacheRead: 0.028, cacheWrite: 0.28 },
  'deepseek-v3.2': { input: 0.28, output: 0.42, cacheRead: 0.028, cacheWrite: 0.28 },
  'deepseek-r1': { input: 0.55, output: 2.19, cacheRead: 0.14, cacheWrite: 0.55 }
}

const DEFAULT_AGENT_FALLBACK_MODEL: Record<AgentKind, string> = {
  claude: 'claude-sonnet-4-6',
  codex: 'gpt-6.1-sol',
  antigravity: 'gemini-3-pro',
  gemini: 'gemini-2.5-pro'
}

const BEDROCK_PROVIDER_RE = /^(?:(?:us|eu|apac|global|jp|au)\.)?(anthropic|openai|google|deepseek)\./
const NON_STANDARD_PRICING_VARIANT_RE = /:(?:batch|tee|nitro|floor|free|exacto|extended)$/i

function isNonStandardPricingVariant(rawId: string): boolean {
  return NON_STANDARD_PRICING_VARIANT_RE.test(rawId.trim())
}

export function normalizeModelId(raw: string | null | undefined): string {
  if (!raw) return ''
  let s = raw.trim().toLowerCase()
  if (s === '<synthetic>' || s === 'unknown' || s === 'default') return ''
  // Strip provider/gateway path prefix like "anthropic/claude-...", "models/gemini-...", or "bedrock/us.anthropic.claude-..."
  const slashIdx = s.lastIndexOf('/')
  if (slashIdx >= 0) s = s.slice(slashIdx + 1)
  // Strip Bedrock regional or unprefixed provider qualifiers like "us.anthropic.", "global.anthropic.", or "anthropic."
  s = s.replace(BEDROCK_PROVIDER_RE, '')
  // Strip variant suffixes like ":thinking", ":free", ":beta", or Bedrock ":0"
  const colonIdx = s.indexOf(':')
  if (colonIdx > 0) s = s.slice(0, colonIdx)
  // Strip Claude context window suffixes like "opus[1m]" -> "opus"
  s = s.replace(/\[[^\]]*\]/g, '')
  // Strip trailing "-latest" or date stamps like "-20250929" or "-2025-10-01"
  s = s.replace(/-latest$/, '').replace(/-\d{8}$/, '').replace(/-\d{4}-\d{2}-\d{2}$/, '')
  // Normalize dots between digits in claude model names (e.g., claude-sonnet-4.6 -> claude-sonnet-4-6)
  if (s.startsWith('claude-')) {
    s = s.replace(/(\d)\.(\d)/g, '$1-$2')
  }
  return s
}

/** Antigravity appends the reasoning level to the model name; usage is grouped without it. */
export function baseModelLabel(agent: AgentKind, label: string): string {
  if (agent !== 'antigravity') return label
  return label.replace(/-(?:minimal|low|medium|high|xhigh|max)$/i, '') || label
}

export function providerLabelForAgent(agent: AgentKind, model?: string | null): string {
  const m = (model || '').toLowerCase()
  if (m.includes('deepseek')) {
    return 'DeepSeek'
  }
  if (m.includes('claude') || m.includes('fable') || m.includes('opus') || m.includes('sonnet') || m.includes('haiku')) {
    return 'Anthropic'
  }
  if (m.includes('gpt-') || m.startsWith('o1') || m.startsWith('o3') || m.startsWith('o4') || m.includes('codex')) {
    return 'OpenAI'
  }
  if (m.includes('gemini')) {
    return 'Google'
  }
  switch (agent) {
    case 'claude':
      return 'Anthropic'
    case 'codex':
      return 'OpenAI'
    case 'antigravity':
    case 'gemini':
      return 'Google'
  }
}

function parseStrictRateNumber(v: unknown): number {
  if (typeof v === 'number') return Number.isFinite(v) ? v : Number.NaN
  if (typeof v === 'string') {
    const trimmed = v.trim()
    if (!trimmed) return Number.NaN
    const n = Number(trimmed)
    return Number.isFinite(n) ? n : Number.NaN
  }
  return Number.NaN
}

function isReasonableRate(v: number): boolean {
  return Number.isFinite(v) && v >= 0 && v <= 1000
}

export function parseModelsDevPayload(payload: unknown): Record<string, ModelRatePerMillion> {
  const out: Record<string, ModelRatePerMillion> = {}
  if (!payload || typeof payload !== 'object') return out
  const providers = payload as Record<string, unknown>

  for (const providerName of ['anthropic', 'openai', 'google', 'google-vertex', 'deepseek']) {
    const providerObj = providers[providerName]
    if (!providerObj || typeof providerObj !== 'object') continue
    const models = (providerObj as { models?: Record<string, unknown> }).models
    if (!models || typeof models !== 'object') continue

    for (const [rawId, entry] of Object.entries(models)) {
      if (!entry || typeof entry !== 'object') continue
      if (isNonStandardPricingVariant(rawId)) continue
      const cost = (entry as { cost?: Record<string, unknown> }).cost
      if (!cost || typeof cost !== 'object') continue
      const input = parseStrictRateNumber(cost.input)
      const output = parseStrictRateNumber(cost.output)
      if (!isReasonableRate(input) || !isReasonableRate(output) || (input <= 0 && output <= 0)) {
        continue
      }
      const crRaw = parseStrictRateNumber(cost.cache_read)
      const cwRaw = parseStrictRateNumber(cost.cache_write)
      const cacheRead = isReasonableRate(crRaw) ? crRaw : +(input * 0.1).toFixed(4)
      const cacheWrite = isReasonableRate(cwRaw) ? cwRaw : input
      const hasVariantSuffix = rawId.includes(':')
      const norm = normalizeModelId(rawId)
      if (norm && (!hasVariantSuffix || !out[norm])) {
        out[norm] = { input, output, cacheRead, cacheWrite }
      }
    }
  }
  return out
}

export function parseOpenRouterPayload(payload: unknown): Record<string, ModelRatePerMillion> {
  const out: Record<string, ModelRatePerMillion> = {}
  if (!payload || typeof payload !== 'object') return out
  const data = (payload as { data?: unknown[] }).data
  if (!Array.isArray(data)) return out

  for (const item of data) {
    if (!item || typeof item !== 'object') continue
    const id = String((item as { id?: unknown }).id ?? '')
    if (!/^(anthropic|openai|google|deepseek)\//i.test(id)) continue
    if (isNonStandardPricingVariant(id)) continue
    const pricing = (item as { pricing?: Record<string, unknown> }).pricing
    if (!pricing || typeof pricing !== 'object') continue
    // OpenRouter pricing is USD per single token -> multiply by 1_000_000 (reject negative "-1" dynamic sentinels)
    const promptPerTok = parseStrictRateNumber(pricing.prompt)
    const completionPerTok = parseStrictRateNumber(pricing.completion)
    if (!Number.isFinite(promptPerTok) || !Number.isFinite(completionPerTok)) continue
    if (promptPerTok < 0 || completionPerTok < 0) continue
    if (promptPerTok === 0 && completionPerTok === 0) continue

    const input = +(promptPerTok * 1_000_000).toFixed(4)
    const output = +(completionPerTok * 1_000_000).toFixed(4)
    if (!isReasonableRate(input) || !isReasonableRate(output)) continue

    const cacheReadRaw = parseStrictRateNumber(pricing.input_cache_read)
    const cacheWriteRaw = parseStrictRateNumber(pricing.input_cache_write)
    const cacheRead =
      Number.isFinite(cacheReadRaw) && cacheReadRaw >= 0 && cacheReadRaw * 1_000_000 <= 1000
        ? +(cacheReadRaw * 1_000_000).toFixed(4)
        : +(input * 0.1).toFixed(4)
    const cacheWrite =
      Number.isFinite(cacheWriteRaw) && cacheWriteRaw >= 0 && cacheWriteRaw * 1_000_000 <= 1000
        ? +(cacheWriteRaw * 1_000_000).toFixed(4)
        : input

    const hasVariantSuffix = id.includes(':')
    const norm = normalizeModelId(id)
    if (norm && (!hasVariantSuffix || !out[norm])) {
      out[norm] = { input, output, cacheRead, cacheWrite }
    }
  }
  return out
}

type KnownVendor = 'anthropic' | 'openai' | 'google' | 'deepseek'

const HOST_NEUTRAL_GATEWAYS = new Set([
  'google-vertex',
  'vertex',
  'vertex_ai',
  'bedrock',
  'amazon-bedrock',
  'openrouter'
])

function mapKnownSingleVendor(segment: string): KnownVendor | null {
  if (segment === 'anthropic') return 'anthropic'
  if (segment === 'openai' || segment === 'openai-codex') return 'openai'
  if (segment === 'deepseek') return 'deepseek'
  if (segment === 'google') return 'google'
  return null
}

function extractExplicitProvider(raw: string | null | undefined): KnownVendor | 'other' | null {
  if (!raw) return null
  const s = raw.trim().toLowerCase()
  if (!s || s === '<synthetic>' || s === 'unknown' || s === 'default') return null
  const slashIdx = s.lastIndexOf('/')
  if (slashIdx > 0) {
    const parts = s.slice(0, slashIdx).split('/').filter(Boolean)
    const parent = parts[parts.length - 1]
    const tail = s.slice(slashIdx + 1)

    const directVendor = mapKnownSingleVendor(parent)
    if (directVendor) return directVendor

    if (HOST_NEUTRAL_GATEWAYS.has(parent)) {
      const tailBedrock = tail.match(BEDROCK_PROVIDER_RE)
      return tailBedrock ? (tailBedrock[1] as KnownVendor) : null
    }

    if (parent === 'models') {
      const prev = parts.length >= 2 ? parts[parts.length - 2] : null
      if (!prev) return 'google'
      const prevVendor = mapKnownSingleVendor(prev)
      if (prevVendor) return prevVendor
      if (HOST_NEUTRAL_GATEWAYS.has(prev)) {
        const tailBedrock = tail.match(BEDROCK_PROVIDER_RE)
        return tailBedrock ? (tailBedrock[1] as KnownVendor) : null
      }
      return 'other'
    }

    return 'other'
  }

  const bedrock = s.match(BEDROCK_PROVIDER_RE)
  if (bedrock) return bedrock[1] as KnownVendor
  return null
}

function inferVendorFromModelId(id: string): KnownVendor | null {
  if (id.startsWith('deepseek-') || id.startsWith('deepseek/') || id === 'deepseek') return 'deepseek'
  if (id.startsWith('claude-') || /^(?:opus|sonnet|haiku|fable)(?:-|$)/.test(id)) return 'anthropic'
  if (id.startsWith('gemini-') || id === 'gemini') return 'google'
  if (
    id.startsWith('gpt-') ||
    id.startsWith('chatgpt-') ||
    id.startsWith('codex-') ||
    /^o[134](?:-|$)/.test(id)
  ) {
    return 'openai'
  }
  return null
}

function normalizeFullCustomKey(raw: string): string {
  let s = raw.trim().toLowerCase()
  const colonIdx = s.indexOf(':')
  if (colonIdx > 0) s = s.slice(0, colonIdx)
  s = s.replace(/\[[^\]]*\]/g, '')
  return s
}

export class PricingEngine {
  private static readonly MAX_RESOLVED_RATE_CACHE = 512
  private rates: Record<string, ModelRatePerMillion> = { ...BUILTIN_MODEL_RATES }
  private sortedKnownIds: string[] = []
  private resolvedRateCache = new Map<string, ModelRatePerMillion | null>()
  private source: PricingStatus['source'] = 'builtin'
  private syncedAt: number | null = null
  private lastError: string | null = null
  private fetchImpl: typeof fetch
  private activeControllers = new Set<AbortController>()
  private aborted = false

  constructor(fetchImpl: typeof fetch = globalThis.fetch) {
    this.fetchImpl = fetchImpl
    this.rebuildRateIndex()
  }

  private rebuildRateIndex(): void {
    this.sortedKnownIds = Object.keys(this.rates).sort((a, b) => b.length - a.length)
    this.resolvedRateCache.clear()
  }

  abortInFlight(): void {
    this.aborted = true
    for (const c of this.activeControllers) {
      try {
        c.abort()
      } catch {
        // Ignore
      }
    }
    this.activeControllers.clear()
  }

  loadFromCache(cached: unknown): void {
    if (!cached || typeof cached !== 'object') return
    const obj = cached as Partial<StoredPricingCatalog>
    if (obj.version !== 1 || !obj.rates || typeof obj.rates !== 'object') return
    const merged: Record<string, ModelRatePerMillion> = { ...BUILTIN_MODEL_RATES }
    let validCount = 0
    for (const [key, rate] of Object.entries(obj.rates)) {
      if (
        rate &&
        typeof rate === 'object' &&
        isReasonableRate(rate.input) &&
        isReasonableRate(rate.output) &&
        isReasonableRate(rate.cacheRead) &&
        isReasonableRate(rate.cacheWrite)
      ) {
        merged[key] = rate
        validCount++
      }
    }
    if (validCount > 0) {
      this.applyCliAliasPropagation(merged)
      this.rates = merged
      this.rebuildRateIndex()
      this.syncedAt = typeof obj.syncedAt === 'number' ? obj.syncedAt : null
      this.source = 'cache'
    }
  }

  toStorableCatalog(): StoredPricingCatalog | null {
    if (!this.syncedAt) return null
    return {
      version: 1,
      syncedAt: this.syncedAt,
      rates: this.rates
    }
  }

  getStatus(): PricingStatus {
    return {
      source: this.source,
      syncedAt: this.syncedAt,
      modelCount: Object.keys(this.rates).length,
      lastError: this.lastError
    }
  }

  needsSync(intervalHours: number, now = Date.now()): boolean {
    if (!this.syncedAt || this.source !== 'online') return true
    const maxAgeMs = Math.max(1, intervalHours) * 3600_000
    return now - this.syncedAt >= maxAgeMs
  }

  async syncOnline(timeoutMs = 5000): Promise<PricingStatus> {
    this.aborted = false
    const merged: Record<string, ModelRatePerMillion> = { ...BUILTIN_MODEL_RATES }
    let fetchedAny = false
    const errors: string[] = []

    // 1. OpenRouter (live market/official rates)
    if (!this.aborted) {
      try {
        const orData = await this.fetchJson('https://openrouter.ai/api/v1/models', timeoutMs)
        const parsed = parseOpenRouterPayload(orData)
        if (Object.keys(parsed).length > 0) {
          Object.assign(merged, parsed)
          fetchedAny = true
        }
      } catch (err) {
        errors.push(`openrouter: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    // 2. models.dev (structured official provider rates including cache_read & cache_write)
    if (!this.aborted) {
      try {
        const mdData = await this.fetchJson('https://models.dev/api.json', timeoutMs)
        const parsed = parseModelsDevPayload(mdData)
        if (Object.keys(parsed).length > 0) {
          Object.assign(merged, parsed)
          fetchedAny = true
        }
      } catch (err) {
        errors.push(`models.dev: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    if (this.aborted) return this.getStatus()

    // Propagate latest flagship rates to CLI-internal codenames if not explicitly listed online
    this.applyCliAliasPropagation(merged)

    if (fetchedAny) {
      this.rates = merged
      this.rebuildRateIndex()
      this.syncedAt = Date.now()
      this.source = 'online'
      this.lastError = null
    } else {
      this.lastError = errors.join('; ') || 'Pricing sync failed'
    }

    return this.getStatus()
  }

  private applyCliAliasPropagation(rates: Record<string, ModelRatePerMillion>): void {
    // Claude shorthand & Fable aliases
    if (rates['claude-opus-5-5']) {
      rates['opus'] = rates['claude-opus-5-5']
    } else if (rates['claude-opus-4-6']) {
      rates['opus'] = rates['claude-opus-4-6']
    }
    const sonnetRef = rates['claude-sonnet-4-6'] || rates['claude-sonnet-4-5']
    if (sonnetRef) {
      rates['sonnet'] = sonnetRef
      if (!rates['claude-fable-5']) rates['claude-fable-5'] = sonnetRef
      if (!rates['claude-fable-5-1']) rates['claude-fable-5-1'] = sonnetRef
      rates['fable'] = rates['claude-fable-5-1'] || sonnetRef
    }
    if (rates['claude-haiku-4-5']) {
      rates['haiku'] = rates['claude-haiku-4-5']
    }

    // Gemini 4 / Antigravity internal alias propagation from latest Gemini Pro & Flash
    const geminiProRef = rates['gemini-3-pro'] || rates['gemini-2.5-pro']
    if (geminiProRef && !rates['gemini-4-carbon']) {
      rates['gemini-4-carbon'] = geminiProRef
    }
    const geminiFlashRef = rates['gemini-3-flash'] || rates['gemini-2.5-flash']
    if (geminiFlashRef && !rates['gemini-4-argon']) {
      rates['gemini-4-argon'] = geminiFlashRef
    }

    // DeepSeek flash alias propagation
    if (rates['deepseek-flash'] && !rates['deepseek-v4-flash']) {
      rates['deepseek-v4-flash'] = rates['deepseek-flash']
    } else if (rates['deepseek-v4-flash'] && !rates['deepseek-flash']) {
      rates['deepseek-flash'] = rates['deepseek-v4-flash']
    }
  }

  private async fetchJson(url: string, timeoutMs: number): Promise<unknown> {
    const controller = new AbortController()
    this.activeControllers.add(controller)
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await this.fetchImpl(url, {
        signal: controller.signal,
        headers: { Accept: 'application/json', 'User-Agent': 'orca-token-pulse/0.1' }
      })
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`)
      }
      return await response.json()
    } finally {
      clearTimeout(timer)
      this.activeControllers.delete(controller)
    }
  }

  resolveRate(agent: AgentKind, rawModel?: string | null): ModelRatePerMillion | null {
    const cacheKey = `${agent}\0${rawModel ?? ''}`
    if (this.resolvedRateCache.has(cacheKey)) {
      return this.resolvedRateCache.get(cacheKey) ?? null
    }

    const resolved = this.resolveRateUncached(agent, rawModel)
    if (this.resolvedRateCache.size >= PricingEngine.MAX_RESOLVED_RATE_CACHE) {
      const oldestKey = this.resolvedRateCache.keys().next().value
      if (oldestKey !== undefined) this.resolvedRateCache.delete(oldestKey)
    }
    this.resolvedRateCache.set(cacheKey, resolved)
    return resolved
  }

  private resolveRateUncached(agent: AgentKind, rawModel?: string | null): ModelRatePerMillion | null {
    const norm = normalizeModelId(rawModel)
    // Legacy transcripts missing a model field or synthetic placeholders fall back to the agent default.
    if (!norm) {
      const fallbackModel = DEFAULT_AGENT_FALLBACK_MODEL[agent]
      return this.rates[fallbackModel] || BUILTIN_MODEL_RATES[fallbackModel]
    }

    const explicitProvider = extractExplicitProvider(rawModel)
    if (explicitProvider === 'other') {
      const customKey = rawModel ? normalizeFullCustomKey(rawModel) : ''
      if (customKey && Object.prototype.hasOwnProperty.call(this.rates, customKey) && this.rates[customKey]) {
        return this.rates[customKey]
      }
      return null
    }

    const normVendor = inferVendorFromModelId(norm)
    if (explicitProvider && normVendor && normVendor !== explicitProvider) {
      return null
    }

    if (Object.prototype.hasOwnProperty.call(this.rates, norm) && this.rates[norm]) {
      return this.rates[norm]
    }

    // Longest-prefix hyphen-boundary match (forward-only) so "gpt-5-mini-preview" matches "gpt-5-mini" before "gpt-5"
    // without allowing bare names like "deepseek", "gemini", or "o4" to be hijacked by longer sub-variants.
    for (const knownId of this.sortedKnownIds) {
      if (knownId.includes('/')) continue
      if (explicitProvider) {
        const knownVendor = inferVendorFromModelId(knownId)
        if (knownVendor && knownVendor !== explicitProvider) continue
      }
      if (norm.startsWith(`${knownId}-`)) {
        return this.rates[knownId]
      }
    }

    // Vendor-scoped heuristics: never cross-match across providers or arbitrary custom models.
    const isDeepSeek =
      explicitProvider === 'deepseek' ||
      (!explicitProvider && (norm.startsWith('deepseek-') || norm === 'deepseek'))
    if (isDeepSeek) {
      if (norm === 'deepseek') {
        return this.rates['deepseek-chat'] || BUILTIN_MODEL_RATES['deepseek-chat']
      }
      if (norm.includes('flash')) {
        return (
          this.rates['deepseek-flash'] ||
          this.rates['deepseek-v4-flash'] ||
          BUILTIN_MODEL_RATES['deepseek-flash']
        )
      }
      if (norm.includes('pro')) {
        return this.rates['deepseek-v4-pro'] || BUILTIN_MODEL_RATES['deepseek-v4-pro']
      }
      if (norm.includes('r1')) {
        return this.rates['deepseek-r1'] || BUILTIN_MODEL_RATES['deepseek-r1']
      }
      if (norm.includes('reasoner')) {
        return this.rates['deepseek-reasoner'] || BUILTIN_MODEL_RATES['deepseek-reasoner']
      }
      if (norm.includes('chat') || norm.includes('v3')) {
        return this.rates['deepseek-chat'] || BUILTIN_MODEL_RATES['deepseek-chat']
      }
      return null
    }

    const isAnthropic =
      explicitProvider === 'anthropic' ||
      (!explicitProvider &&
        (norm.startsWith('claude-') || /^(?:opus|sonnet|haiku|fable)(?:-|$)/.test(norm)))
    if (isAnthropic) {
      if (norm.includes('opus')) return this.rates['claude-opus-5-5'] || BUILTIN_MODEL_RATES['claude-opus-5-5']
      if (norm.includes('fable') || norm.includes('sonnet')) {
        return this.rates['claude-sonnet-4-6'] || BUILTIN_MODEL_RATES['claude-sonnet-4-6']
      }
      if (norm.includes('haiku')) return this.rates['claude-haiku-4-5'] || BUILTIN_MODEL_RATES['claude-haiku-4-5']
      return null
    }

    const isGoogle =
      explicitProvider === 'google' ||
      (!explicitProvider && (norm.startsWith('gemini-') || norm === 'gemini'))
    if (isGoogle) {
      if (norm.includes('lite')) {
        return (
          this.rates['gemini-3.5-flash-lite'] ||
          this.rates['gemini-2.5-flash-lite'] ||
          BUILTIN_MODEL_RATES['gemini-3.5-flash-lite']
        )
      }
      if (norm.includes('argon') || norm.includes('flash')) {
        return this.rates['gemini-3-flash'] || BUILTIN_MODEL_RATES['gemini-3-flash']
      }
      if (
        norm.includes('gemini') ||
        norm.includes('pro') ||
        norm.includes('carbon') ||
        norm.includes('ultra')
      ) {
        return this.rates['gemini-3-pro'] || BUILTIN_MODEL_RATES['gemini-3-pro']
      }
      return null
    }

    const isOpenAi =
      explicitProvider === 'openai' ||
      (!explicitProvider &&
        (norm.startsWith('gpt-') ||
          norm.startsWith('chatgpt-') ||
          norm.startsWith('codex-') ||
          /^o[134](?:-|$)/.test(norm)))
    if (isOpenAi) {
      if (norm.includes('nano')) {
        return (
          this.rates['gpt-5.4-nano'] ||
          this.rates['gpt-6-luna'] ||
          BUILTIN_MODEL_RATES['gpt-5.4-nano']
        )
      }
      if (norm.includes('luna')) {
        return this.rates['gpt-6-luna'] || BUILTIN_MODEL_RATES['gpt-6-luna']
      }
      if (norm.includes('terra') || norm.includes('mini')) {
        return this.rates['gpt-6.1-terra'] || BUILTIN_MODEL_RATES['gpt-6.1-terra']
      }
      if (norm.startsWith('gpt-') || norm.startsWith('chatgpt-') || norm.includes('codex')) {
        return this.rates['gpt-6.1-sol'] || BUILTIN_MODEL_RATES['gpt-6.1-sol']
      }
      return null
    }

    // Explicit non-empty unknown model: honestly report unavailable instead of fabricating a fallback rate.
    return null
  }

  /**
   * Computes USD cost and availability for a turn or token bucket.
   * Returns `{ costUsd: 0, costUnavailable: true }` when an explicit non-empty model has no
   * known pricing rate and there are billable tokens.
   */
  estimateCost(
    agent: AgentKind,
    model: string | null | undefined,
    tokens: {
      input: number
      output: number
      reasoning?: number
      cacheRead?: number
      cacheWrite?: number
    },
    explicitCostUsd?: number | null
  ): CostEstimate {
    if (typeof explicitCostUsd === 'number' && Number.isFinite(explicitCostUsd) && explicitCostUsd > 0) {
      return { costUsd: explicitCostUsd, costUnavailable: false }
    }
    const uncachedInput = Math.max(0, tokens.input)
    const cacheRead = Math.max(0, tokens.cacheRead ?? 0)
    const cacheWrite = Math.max(0, tokens.cacheWrite ?? 0)
    // Output tokens in Codex `last_token_usage.output_tokens` may already include reasoning when
    // `last_usage_includes_reasoning` is true; parsers normalize `output` to non-reasoning output
    // so `output + reasoning` is always total billed output tokens.
    const totalOut = Math.max(0, tokens.output) + Math.max(0, tokens.reasoning ?? 0)
    if (uncachedInput + cacheRead + cacheWrite + totalOut <= 0) {
      return { costUsd: 0, costUnavailable: false }
    }

    const rate = this.resolveRate(agent, model)
    if (!rate) {
      return { costUsd: 0, costUnavailable: true }
    }

    const cost =
      (uncachedInput * rate.input +
        cacheRead * rate.cacheRead +
        cacheWrite * rate.cacheWrite +
        totalOut * rate.output) /
      1_000_000
    return {
      costUsd: Number.isFinite(cost) ? cost : 0,
      costUnavailable: false
    }
  }

  /**
   * Computes USD cost for a turn or token bucket (0 when model pricing is unavailable).
   */
  computeCostUsd(
    agent: AgentKind,
    model: string | null | undefined,
    tokens: {
      input: number
      output: number
      reasoning?: number
      cacheRead?: number
      cacheWrite?: number
    },
    explicitCostUsd?: number | null
  ): number {
    return this.estimateCost(agent, model, tokens, explicitCostUsd).costUsd
  }
}
