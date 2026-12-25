import { runOrcaJson } from './orca-cli'
import type { SessionTranscriptState } from './parsers'
import { baseModelLabel, type PricingEngine } from './pricing'
import {
  applyCostAvailabilityFlags,
  type LocalActivityBucket,
  type LocalDailyBucket,
  type LocalModelMixEntry,
  type LocalQuotaUsageWindow,
  type QuotaAccountSummary,
  type QuotaPool,
  type QuotaProviderKind,
  type QuotaProviderSnapshot,
  type QuotaProviderStatus,
  type QuotaResetCredits,
  type QuotasSnapshot,
  type QuotaWindow
} from './protocol'

type LocalUsageByProvider = {
  window5h: LocalQuotaUsageWindow
  window7d: LocalQuotaUsageWindow
  activity5h: LocalActivityBucket[]
  daily7d: LocalDailyBucket[]
  modelMix7d: LocalModelMixEntry[]
  cacheHitRate7d: number | null
}

export const QUOTAS_STORAGE_KEY = 'quotasCache.v1'
export const DEFAULT_QUOTA_TTL_MS = 5 * 60_000
export const DEFAULT_QUOTA_TIMEOUT_MS = 15_000
export const WARMUP_RETRY_DELAYS_MS: readonly number[] = [12_000, 18_000, 25_000]

const FIVE_HOURS_MS = 5 * 3600_000
const THIRTY_MINUTES_MS = 30 * 60_000
const ACTIVITY_5H_BUCKETS = 10
const SEVEN_DAYS_MS = 7 * 86400_000
const DAILY_7D_BUCKETS = 7

export const QUOTA_PROVIDERS: readonly QuotaProviderKind[] = ['codex', 'antigravity', 'claude']

const PROVIDER_LABELS: Record<QuotaProviderKind, string> = {
  codex: 'Codex',
  antigravity: 'Antigravity',
  claude: 'Claude'
}

export type ExecQuotaCli = (signal: AbortSignal) => Promise<unknown>

interface StoredQuotasCache {
  version: 1
  syncedAt: number
  providers: QuotaProviderSnapshot[]
  coveredProviders?: QuotaProviderKind[]
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function asString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function asFiniteNumber(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return value
}

function normalizeEpochMs(value: unknown): number | null {
  const num = asFiniteNumber(value)
  if (num === null || num <= 0) return null
  return num < 1e12 ? num * 1000 : num
}

function clampPercent(value: unknown): number | null {
  const num = asFiniteNumber(value)
  if (num === null) return null
  const clamped = Math.min(100, Math.max(0, num))
  return Number.isInteger(clamped) ? clamped : +clamped.toFixed(1)
}

function slugifyPoolId(label: string): string {
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return slug || 'default'
}

export function emptyLocalQuotaUsageWindow(): LocalQuotaUsageWindow {
  return {
    totalTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
    turnCount: 0,
    sessionCount: 0,
    rateLimitHits: null
  }
}

function formatLocalDayKey(date: Date): string {
  const mm = String(date.getMonth() + 1).padStart(2, '0')
  const dd = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${mm}-${dd}`
}

function buildEmptyActivity5h(now: number): LocalActivityBucket[] {
  const start = now - FIVE_HOURS_MS
  return Array.from({ length: ACTIVITY_5H_BUCKETS }, (_, i) => ({
    startMs: start + i * THIRTY_MINUTES_MS,
    totalTokens: 0,
    costUsd: 0,
    turnCount: 0
  }))
}

function buildEmptyDaily7d(now: number): LocalDailyBucket[] {
  const today = new Date(now)
  today.setHours(0, 0, 0, 0)
  return Array.from({ length: DAILY_7D_BUCKETS }, (_, i) => {
    const d = new Date(today)
    d.setDate(d.getDate() - (DAILY_7D_BUCKETS - 1 - i))
    return {
      dayKey: formatLocalDayKey(d),
      totalTokens: 0,
      costUsd: 0,
      turnCount: 0,
      isToday: i === DAILY_7D_BUCKETS - 1
    }
  })
}

export function emptyLocalUsageByProvider(now?: number): Record<QuotaProviderKind, LocalUsageByProvider> {
  const empty = (): LocalUsageByProvider => ({
    window5h: emptyLocalQuotaUsageWindow(),
    window7d: emptyLocalQuotaUsageWindow(),
    activity5h: now !== undefined ? buildEmptyActivity5h(now) : [],
    daily7d: now !== undefined ? buildEmptyDaily7d(now) : [],
    modelMix7d: [],
    cacheHitRate7d: null
  })
  return {
    codex: empty(),
    antigravity: empty(),
    claude: empty()
  }
}

function parseQuotaWindow(raw: unknown): QuotaWindow | null {
  const obj = asRecord(raw)
  if (!obj) return null
  const usedPercent = clampPercent(obj.usedPercent)
  if (usedPercent === null) return null
  const windowMinutesRaw = asFiniteNumber(obj.windowMinutes)
  const windowMinutes = windowMinutesRaw !== null && windowMinutesRaw >= 0 ? windowMinutesRaw : 0
  const resetsAt = normalizeEpochMs(obj.resetsAt)
  const resetDescription = asString(obj.resetDescription)
  return {
    usedPercent,
    windowMinutes,
    resetsAt,
    resetDescription
  }
}

function parseResetCredits(raw: unknown): QuotaResetCredits | null {
  const obj = asRecord(raw)
  if (!obj) return null
  const availableCount = asFiniteNumber(obj.availableCount)
  const totalEarnedCount = asFiniteNumber(obj.totalEarnedCount)
  if (availableCount === null && totalEarnedCount === null) return null
  return {
    availableCount: Math.max(0, Math.round(availableCount ?? 0)),
    totalEarnedCount: Math.max(0, Math.round(totalEarnedCount ?? 0)),
    nextExpiresAt: normalizeEpochMs(obj.nextExpiresAt)
  }
}

function classifyBucketKind(
  windowMinutes: number,
  windowName: string | null,
  fullName: string | null
): 'session' | 'weekly' | null {
  const label = `${windowName ?? ''} ${fullName ?? ''}`.toLowerCase()
  if ((windowMinutes > 0 && windowMinutes <= 360) || /\b(5h|5-hour|five\s*hour|session)\b/.test(label)) {
    return 'session'
  }
  if (windowMinutes >= 1440 || /\b(7d|7-day|weekly|week)\b/.test(label)) {
    return 'weekly'
  }
  return null
}

function parsePoolsFromBuckets(bucketsRaw: unknown): QuotaPool[] {
  if (!Array.isArray(bucketsRaw)) return []
  const byGroup = new Map<string, QuotaPool>()

  for (const item of bucketsRaw) {
    const b = asRecord(item)
    if (!b) continue
    const win = parseQuotaWindow(b)
    if (!win) continue

    const fullName = asString(b.name)
    const windowName = asString(b.windowName)
    const groupFromName = fullName && fullName.includes('·') ? fullName.split('·')[0].trim() : null
    const groupLabel = asString(b.group) ?? groupFromName ?? 'Default'

    const kind = classifyBucketKind(win.windowMinutes, windowName, fullName)
    if (!kind) continue

    let pool = byGroup.get(groupLabel)
    if (!pool) {
      pool = {
        id: slugifyPoolId(groupLabel),
        label: groupLabel,
        session: null,
        weekly: null
      }
      byGroup.set(groupLabel, pool)
    }
    if (kind === 'session' && !pool.session) {
      pool.session = win
    } else if (kind === 'weekly' && !pool.weekly) {
      pool.weekly = win
    }
  }

  return Array.from(byGroup.values())
}

function normalizeStatus(
  rawStatus: unknown,
  session: QuotaWindow | null,
  weekly: QuotaWindow | null,
  pools: QuotaPool[],
  error: string | null
): QuotaProviderStatus {
  const s = asString(rawStatus)?.toLowerCase()
  if (s === 'ok' || s === 'unavailable' || s === 'error' || s === 'loading') {
    return s
  }
  if (session || weekly || pools.length > 0) return 'ok'
  if (error) return 'error'
  if (s === 'fetching' || s === 'idle') return 'loading'
  return 'unavailable'
}

function normalizeCachedStatus(
  rawStatus: unknown,
  session: QuotaWindow | null,
  weekly: QuotaWindow | null,
  pools: QuotaPool[],
  error: string | null
): QuotaProviderStatus {
  const status = normalizeStatus(rawStatus, session, weekly, pools, error)
  if (status === 'loading' && !session && !weekly && pools.length === 0 && !error) {
    return 'unavailable'
  }
  return status
}

interface AccountIdentityHint {
  id?: string | null
  email?: string | null
}

function extractIdentityHintFromMetadata(usageObj: Record<string, unknown> | null): AccountIdentityHint {
  if (!usageObj) return { id: null, email: null }
  const meta = asRecord(usageObj.usageMetadata)
  if (!meta) return { id: null, email: null }
  const acct = asRecord(meta.account)
  const id = asString(acct?.id) ?? asString(acct?.accountId)
  const acctEmail = asString(acct?.email)
  if (acctEmail) return { id, email: acctEmail }
  const prov = asString(meta.authProvenance)
  return { id, email: prov && prov.includes('@') ? prov : null }
}

function extractEmailFromMetadata(usageObj: Record<string, unknown> | null): string | null {
  return extractIdentityHintFromMetadata(usageObj).email ?? null
}

function parseAccountListEntries(
  accountsRaw: unknown,
  activeAccountId: string | null
): QuotaAccountSummary[] {
  if (!Array.isArray(accountsRaw)) return []
  const out: QuotaAccountSummary[] = []
  for (const item of accountsRaw) {
    const obj = asRecord(item)
    if (!obj) continue
    const id = asString(obj.id) ?? asString(obj.accountId)
    const email = asString(obj.email)
    const label = asString(obj.label) ?? asString(obj.workspaceLabel)
    const authKind = asString(obj.authKind) ?? asString(obj.authMethod)
    const usageObj = asRecord(obj.usage) ?? asRecord(obj.rateLimits)
    const session = parseQuotaWindow(usageObj?.session)
    const weekly = parseQuotaWindow(usageObj?.weekly)
    const pools = parsePoolsFromBuckets(usageObj?.buckets)
    const error = asString(usageObj?.error) ?? asString(obj.error)
    const status = normalizeStatus(usageObj?.status ?? obj.status, session, weekly, pools, error)
    const active =
      typeof obj.active === 'boolean'
        ? obj.active
        : Boolean(activeAccountId && id && id === activeAccountId)
    out.push({
      id,
      email,
      label,
      authKind,
      active,
      status,
      session,
      weekly,
      pools,
      error
    })
  }
  return out
}

function mergeAccounts(
  primary: QuotaAccountSummary[],
  secondary: QuotaAccountSummary[]
): QuotaAccountSummary[] {
  const byKey = new Map<string, QuotaAccountSummary>()
  const keyFor = (a: QuotaAccountSummary, idx: number): string =>
    a.id || a.email || a.label || `idx-${idx}`

  primary.forEach((a, idx) => {
    byKey.set(keyFor(a, idx), { ...a })
  })
  secondary.forEach((b, idx) => {
    const k = keyFor(b, idx + primary.length)
    const existing = byKey.get(k)
    if (!existing) {
      byKey.set(k, { ...b })
    } else {
      byKey.set(k, {
        id: existing.id ?? b.id,
        email: existing.email ?? b.email,
        label: existing.label ?? b.label,
        authKind: existing.authKind ?? b.authKind,
        active: existing.active || b.active,
        status: existing.status !== 'unavailable' ? existing.status : b.status,
        session: existing.session ?? b.session,
        weekly: existing.weekly ?? b.weekly,
        pools: existing.pools.length > 0 ? existing.pools : b.pools,
        error: existing.error ?? b.error
      })
    }
  })
  return Array.from(byKey.values())
}

function cloneQuotaWindow(win: QuotaWindow | null): QuotaWindow | null {
  return win ? { ...win } : null
}

function cloneQuotaPools(pools: QuotaPool[]): QuotaPool[] {
  return pools.map((pool) => ({
    ...pool,
    session: cloneQuotaWindow(pool.session),
    weekly: cloneQuotaWindow(pool.weekly)
  }))
}

function hasIdentityConflict(
  activeAccount: QuotaAccountSummary,
  accounts: QuotaAccountSummary[],
  identityHints: AccountIdentityHint[]
): boolean {
  const activeEmailLower = activeAccount.email?.toLowerCase() ?? null
  for (const hint of identityHints) {
    const hintId = asString(hint.id)
    const hintEmail = asString(hint.email)
    const hintEmailLower = hintEmail?.toLowerCase() ?? null

    if (hintId) {
      if (activeAccount.id && activeAccount.id !== hintId) return true
      if (!activeAccount.id && accounts.some((a) => !a.active && a.id === hintId)) return true
    }
    if (hintEmailLower) {
      if (activeEmailLower && activeEmailLower !== hintEmailLower) return true
      if (
        !activeEmailLower &&
        accounts.some((a) => !a.active && a.email?.toLowerCase() === hintEmailLower)
      ) {
        return true
      }
    }
  }
  return false
}

function backfillActiveAccountQuota(
  accounts: QuotaAccountSummary[],
  top: {
    session: QuotaWindow | null
    weekly: QuotaWindow | null
    pools: QuotaPool[]
    status: QuotaProviderStatus
    error: string | null
    identityHints?: AccountIdentityHint[]
  }
): QuotaAccountSummary[] {
  const hasTopQuota = Boolean(top.session || top.weekly || top.pools.length > 0)
  if (!hasTopQuota && !top.error) return accounts

  const activeIdx = accounts.findIndex((a) => a.active)
  if (activeIdx < 0) return accounts

  const activeAccount = accounts[activeIdx]
  if (hasIdentityConflict(activeAccount, accounts, top.identityHints ?? [])) {
    return accounts
  }

  const accountHasQuota =
    activeAccount.pools.length > 0 || activeAccount.session !== null || activeAccount.weekly !== null
  if (accountHasQuota || activeAccount.error) {
    return accounts
  }

  const pools = cloneQuotaPools(top.pools)
  const session = cloneQuotaWindow(top.session)
  const weekly = cloneQuotaWindow(top.weekly)
  const error = activeAccount.error ?? top.error
  const status =
    activeAccount.status && activeAccount.status !== 'unavailable' && activeAccount.status !== 'loading'
      ? activeAccount.status
      : normalizeStatus(top.status, session, weekly, pools, error)

  const updated: QuotaAccountSummary = {
    ...activeAccount,
    pools,
    session,
    weekly,
    error,
    status
  }
  return accounts.map((a, idx) => (idx === activeIdx ? updated : a))
}

function buildCodexSnapshot(result: Record<string, unknown>): QuotaProviderSnapshot {
  const rateLimits = asRecord(result.rateLimits)
  const codexLimits = asRecord(rateLimits?.codex)
  const codexSection = asRecord(result.codex)
  const systemDefault = asRecord(codexSection?.systemDefault)

  const activeId = asString(codexSection?.activeAccountId)
  const sectionAccounts = parseAccountListEntries(codexSection?.accounts, activeId)
  const inactiveAccounts = parseAccountListEntries(rateLimits?.inactiveCodexAccounts, activeId)
  const mergedAccounts = mergeAccounts(sectionAccounts, inactiveAccounts)
  const activeAccount = mergedAccounts.find((a) => a.active) ?? null

  const session = parseQuotaWindow(codexLimits?.session)
  const weekly = parseQuotaWindow(codexLimits?.weekly)
  const resetCredits = parseResetCredits(codexLimits?.rateLimitResetCredits)
  const error = asString(codexLimits?.error)
  const status = normalizeStatus(codexLimits?.status, session, weekly, [], error)
  const updatedAt = asFiniteNumber(codexLimits?.updatedAt)

  const accounts = backfillActiveAccountQuota(mergedAccounts, {
    session,
    weekly,
    pools: [],
    status,
    error,
    identityHints: [extractIdentityHintFromMetadata(codexLimits)]
  })

  const accountEmail =
    activeAccount?.email ??
    asString(systemDefault?.email) ??
    extractEmailFromMetadata(codexLimits) ??
    null
  const authKind =
    activeAccount?.authKind ??
    asString(systemDefault?.authKind) ??
    asString(asRecord(codexLimits?.usageMetadata)?.credentialSource) ??
    null

  return {
    provider: 'codex',
    label: PROVIDER_LABELS.codex,
    status,
    error,
    accountEmail,
    authKind,
    session,
    weekly,
    pools: [],
    resetCredits,
    accounts,
    updatedAt,
    local: {
      window5h: emptyLocalQuotaUsageWindow(),
      window7d: emptyLocalQuotaUsageWindow()
    }
  }
}

function buildAntigravitySnapshot(result: Record<string, unknown>): QuotaProviderSnapshot {
  const rateLimits = asRecord(result.rateLimits)
  const agSection = asRecord(result.antigravity)
  const activeId = asString(agSection?.activeAccountId) ?? asString(agSection?.selectedAccountId)

  const sectionAccounts = parseAccountListEntries(agSection?.accounts, activeId)
  const rateLimitAccounts = parseAccountListEntries(rateLimits?.antigravityAccounts, activeId)
  const mergedAccounts = mergeAccounts(rateLimitAccounts, sectionAccounts)

  const activeAccount = mergedAccounts.find((a) => a.active) ?? mergedAccounts[0] ?? null
  const agLimits = asRecord(rateLimits?.antigravity)
  const currentAccount = asRecord(agSection?.currentAccount)

  const session = parseQuotaWindow(agLimits?.session) ?? activeAccount?.session ?? null
  const weekly = parseQuotaWindow(agLimits?.weekly) ?? activeAccount?.weekly ?? null
  const poolsFromLimits = parsePoolsFromBuckets(agLimits?.buckets)
  const pools =
    poolsFromLimits.length > 0 ? poolsFromLimits : (activeAccount?.pools ?? [])
  const officialQuotaAvailable = Boolean(
    session || weekly || poolsFromLimits.length > 0 ||
      rateLimitAccounts.some((account) => account.session || account.weekly || account.pools.length > 0) ||
      sectionAccounts.some((account) => account.session || account.weekly || account.pools.length > 0)
  )
  const error = asString(agLimits?.error) ?? activeAccount?.error ?? null
  const status = normalizeStatus(agLimits?.status ?? activeAccount?.status, session, weekly, pools, error)
  const updatedAt = asFiniteNumber(agLimits?.updatedAt)

  const accounts = backfillActiveAccountQuota(mergedAccounts, {
    session,
    weekly,
    pools,
    status,
    error,
    identityHints: [
      {
        id: asString(currentAccount?.id) ?? asString(currentAccount?.accountId),
        email: asString(currentAccount?.email)
      },
      extractIdentityHintFromMetadata(agLimits)
    ]
  })

  const accountEmail =
    asString(currentAccount?.email) ??
    activeAccount?.email ??
    extractEmailFromMetadata(agLimits) ??
    null
  const authKind =
    asString(currentAccount?.authMethod) ??
    activeAccount?.authKind ??
    asString(asRecord(agLimits?.usageMetadata)?.credentialSource) ??
    null

  return {
    provider: 'antigravity',
    label: PROVIDER_LABELS.antigravity,
    status,
    error,
    accountEmail,
    authKind,
    session,
    weekly,
    pools,
    resetCredits: null,
    accounts,
    updatedAt,
    officialQuotaAvailable,
    local: {
      window5h: emptyLocalQuotaUsageWindow(),
      window7d: emptyLocalQuotaUsageWindow()
    }
  }
}

function buildClaudeSnapshot(result: Record<string, unknown>): QuotaProviderSnapshot {
  const rateLimits = asRecord(result.rateLimits)
  const claudeLimits = asRecord(rateLimits?.claude)
  const claudeSection = asRecord(result.claude)

  const activeId = asString(claudeSection?.activeAccountId)
  const sectionAccounts = parseAccountListEntries(claudeSection?.accounts, activeId)
  const inactiveAccounts = parseAccountListEntries(rateLimits?.inactiveClaudeAccounts, activeId)
  const mergedAccounts = mergeAccounts(sectionAccounts, inactiveAccounts)
  const activeAccount = mergedAccounts.find((a) => a.active) ?? null

  const session = parseQuotaWindow(claudeLimits?.session)
  const weekly = parseQuotaWindow(claudeLimits?.weekly)
  const error = asString(claudeLimits?.error)
  const status = normalizeStatus(claudeLimits?.status, session, weekly, [], error)
  const updatedAt = asFiniteNumber(claudeLimits?.updatedAt)

  const accounts = backfillActiveAccountQuota(mergedAccounts, {
    session,
    weekly,
    pools: [],
    status,
    error,
    identityHints: [extractIdentityHintFromMetadata(claudeLimits)]
  })

  const meta = asRecord(claudeLimits?.usageMetadata)
  const credSource = asString(meta?.credentialSource)
  const inferredApiKey =
    error && /api\s*key/i.test(error) ? 'api-key' : credSource && credSource !== 'none' ? credSource : null

  const accountEmail = activeAccount?.email ?? extractEmailFromMetadata(claudeLimits) ?? null
  const authKind = activeAccount?.authKind ?? inferredApiKey

  return {
    provider: 'claude',
    label: PROVIDER_LABELS.claude,
    status,
    error,
    accountEmail,
    authKind,
    session,
    weekly,
    pools: [],
    resetCredits: null,
    accounts,
    updatedAt,
    local: {
      window5h: emptyLocalQuotaUsageWindow(),
      window7d: emptyLocalQuotaUsageWindow()
    }
  }
}

export function parseOrcaAccountListPayload(payload: unknown): QuotaProviderSnapshot[] {
  const root = asRecord(payload)
  if (!root) {
    throw new Error('Invalid response from orca account list --json')
  }
  if (root.ok !== true) {
    const errObj = asRecord(root.error)
    const msg = asString(errObj?.message) ?? asString(root.error) ?? 'orca account list failed'
    throw new Error(msg)
  }
  const result = asRecord(root.result)
  if (!result) {
    throw new Error('Missing result field in orca account list --json')
  }

  return [
    buildCodexSnapshot(result),
    buildAntigravitySnapshot(result),
    buildClaudeSnapshot(result)
  ]
}

export function computeLocalRollingUsage(
  sessions: SessionTranscriptState[],
  pricing: PricingEngine,
  now = Date.now()
): Record<QuotaProviderKind, LocalUsageByProvider> {
  const out = emptyLocalUsageByProvider(now)
  const cutoff5h = now - FIVE_HOURS_MS
  const cutoff7d = now - SEVEN_DAYS_MS

  const dailyStartDate = new Date(now)
  dailyStartDate.setHours(0, 0, 0, 0)
  dailyStartDate.setDate(dailyStartDate.getDate() - (DAILY_7D_BUCKETS - 1))
  const earliestMs = Math.min(cutoff7d, dailyStartDate.getTime())

  const dailyBucketMaps = new Map<QuotaProviderKind, Map<string, LocalDailyBucket>>()
  const modelTokens = new Map<QuotaProviderKind, Map<string, number>>()
  const costFlagsByProvider = new Map<
    QuotaProviderKind,
    {
      window5h: { hasPriced: boolean; hasUnpriced: boolean }
      window7d: { hasPriced: boolean; hasUnpriced: boolean }
      activity5h: Array<{ hasPriced: boolean; hasUnpriced: boolean }>
      daily7d: Map<string, { hasPriced: boolean; hasUnpriced: boolean }>
    }
  >()
  for (const provider of QUOTA_PROVIDERS) {
    dailyBucketMaps.set(
      provider,
      new Map(out[provider].daily7d.map((bucket) => [bucket.dayKey, bucket]))
    )
    modelTokens.set(provider, new Map())
    costFlagsByProvider.set(provider, {
      window5h: { hasPriced: false, hasUnpriced: false },
      window7d: { hasPriced: false, hasUnpriced: false },
      activity5h: out[provider].activity5h.map(() => ({ hasPriced: false, hasUnpriced: false })),
      daily7d: new Map(
        out[provider].daily7d.map((bucket) => [bucket.dayKey, { hasPriced: false, hasUnpriced: false }])
      )
    })
  }

  // Match aggregator deduplication so archived/multi-home copies never double-count.
  const sessionTokenTotal = (st: SessionTranscriptState): number => {
    let total = 0
    for (const t of st.turnsByKey.values()) total += t.total
    return total
  }
  const deduped = new Map<string, { state: SessionTranscriptState; totalTokens: number }>()
  for (const st of sessions) {
    if (st.isInternalHelper) continue
    if (st.agent !== 'codex' && st.agent !== 'antigravity' && st.agent !== 'claude') continue
    const key = `${st.agent}:${st.sessionId}`
    const totalTokens = sessionTokenTotal(st)
    const prev = deduped.get(key)
    if (
      !prev ||
      totalTokens > prev.totalTokens ||
      (totalTokens === prev.totalTokens &&
        (st.lastSizeBytes > prev.state.lastSizeBytes ||
          (st.lastSizeBytes === prev.state.lastSizeBytes &&
            (st.turnsByKey.size > prev.state.turnsByKey.size ||
              (st.turnsByKey.size === prev.state.turnsByKey.size && st.updatedAtMs > prev.state.updatedAtMs)))))
    ) {
      deduped.set(key, { state: st, totalTokens })
    }
  }

  for (const { state: st } of deduped.values()) {
    const provider = st.agent as QuotaProviderKind
    const target = out[provider]
    const providerDailyMap = dailyBucketMaps.get(provider)!
    const providerModels = modelTokens.get(provider)!
    const providerFlags = costFlagsByProvider.get(provider)!
    let seen5h = false
    let seen7d = false

    for (const t of st.turnsByKey.values()) {
      if (t.timestampMs < earliestMs) continue
      const turnWeight = t.turnCount && t.turnCount > 0 ? t.turnCount : 1

      const turnEst = pricing.estimateCost(
        st.agent,
        t.model || st.latestModel,
        {
          input: t.input,
          output: t.output,
          reasoning: t.reasoning,
          cacheRead: t.cacheRead,
          cacheWrite: t.cacheWrite
        },
        t.explicitCostUsd
      )
      const turnCost = turnEst.costUsd
      const recordCostFlag = (slot: { hasPriced: boolean; hasUnpriced: boolean }) => {
        if (turnEst.costUnavailable) slot.hasUnpriced = true
        else if (t.total > 0) slot.hasPriced = true
      }

      const addToWindow = (
        win: LocalQuotaUsageWindow,
        slot: { hasPriced: boolean; hasUnpriced: boolean }
      ) => {
        win.inputTokens += t.input
        win.outputTokens += t.output
        win.reasoningTokens += t.reasoning
        win.cacheReadTokens += t.cacheRead
        win.cacheWriteTokens += t.cacheWrite
        win.totalTokens += t.total
        win.costUsd += turnCost
        win.turnCount += turnWeight
        recordCostFlag(slot)
      }

      const dayKey = formatLocalDayKey(new Date(t.timestampMs))
      const dailyBucket = providerDailyMap.get(dayKey)
      if (dailyBucket) {
        dailyBucket.totalTokens += t.total
        dailyBucket.costUsd += turnCost
        dailyBucket.turnCount += turnWeight
        recordCostFlag(providerFlags.daily7d.get(dayKey)!)
      }

      if (t.timestampMs >= cutoff7d) {
        addToWindow(target.window7d, providerFlags.window7d)
        seen7d = true
        if (t.total > 0) {
          const model = baseModelLabel(st.agent, (t.model || st.latestModel || '').trim()) || 'unknown'
          providerModels.set(model, (providerModels.get(model) || 0) + t.total)
        }
      }

      if (t.timestampMs >= cutoff5h) {
        addToWindow(target.window5h, providerFlags.window5h)
        seen5h = true
        if (t.timestampMs <= now) {
          const rawIdx = Math.floor((t.timestampMs - cutoff5h) / THIRTY_MINUTES_MS)
          const activityIndex = Math.min(ACTIVITY_5H_BUCKETS - 1, Math.max(0, rawIdx))
          const bucket = target.activity5h[activityIndex]
          bucket.totalTokens += t.total
          bucket.costUsd += turnCost
          bucket.turnCount += turnWeight
          recordCostFlag(providerFlags.activity5h[activityIndex])
        }
      }
    }

    if (seen5h) target.window5h.sessionCount += 1
    if (seen7d) target.window7d.sessionCount += 1
  }

  for (const provider of QUOTA_PROVIDERS) {
    const entry = out[provider]
    const providerFlags = costFlagsByProvider.get(provider)!
    entry.window5h.costUsd = +entry.window5h.costUsd.toFixed(6)
    applyCostAvailabilityFlags(entry.window5h, providerFlags.window5h.hasPriced, providerFlags.window5h.hasUnpriced)
    entry.window7d.costUsd = +entry.window7d.costUsd.toFixed(6)
    applyCostAvailabilityFlags(entry.window7d, providerFlags.window7d.hasPriced, providerFlags.window7d.hasUnpriced)
    for (let i = 0; i < entry.activity5h.length; i++) {
      const bucket = entry.activity5h[i]
      bucket.costUsd = +bucket.costUsd.toFixed(6)
      applyCostAvailabilityFlags(bucket, providerFlags.activity5h[i].hasPriced, providerFlags.activity5h[i].hasUnpriced)
    }
    for (const bucket of entry.daily7d) {
      bucket.costUsd = +bucket.costUsd.toFixed(6)
      const f = providerFlags.daily7d.get(bucket.dayKey)!
      applyCostAvailabilityFlags(bucket, f.hasPriced, f.hasUnpriced)
    }

    const models = [...modelTokens.get(provider)!.entries()]
      .filter(([, tokens]) => tokens > 0)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    const totalModelTokens = models.reduce((sum, [, tokens]) => sum + tokens, 0)

    if (totalModelTokens > 0 && models.length > 0) {
      const selected: Array<{ model: string; totalTokens: number; isOther: boolean }> = models
        .slice(0, 3)
        .map(([model, totalTokens]) => ({ model, totalTokens, isOther: false }))
      if (models.length > 3) {
        const otherTokens = models.slice(3).reduce((sum, [, tokens]) => sum + tokens, 0)
        if (otherTokens > 0) {
          selected.push({ model: 'other', totalTokens: otherTokens, isOther: true })
        }
      }

      const shares = selected.map((item) => {
        const exact = (item.totalTokens / totalModelTokens) * 100
        const pct = Math.floor(exact)
        return { ...item, pct, remainder: exact - pct }
      })
      let missing = 100 - shares.reduce((sum, item) => sum + item.pct, 0)
      for (const item of [...shares].sort((a, b) => b.remainder - a.remainder || b.totalTokens - a.totalTokens)) {
        if (missing <= 0) break
        item.pct += 1
        missing -= 1
      }
      entry.modelMix7d = shares.map((item) =>
        item.isOther
          ? { model: item.model, totalTokens: item.totalTokens, pct: item.pct, isOther: true }
          : { model: item.model, totalTokens: item.totalTokens, pct: item.pct }
      )
    } else {
      entry.modelMix7d = []
    }

    const cacheDenom =
      entry.window7d.inputTokens + entry.window7d.cacheReadTokens + entry.window7d.cacheWriteTokens
    entry.cacheHitRate7d =
      cacheDenom >= 1000
        ? Math.max(0, Math.min(100, Math.round((entry.window7d.cacheReadTokens / cacheDenom) * 100)))
        : null
  }

  return out
}

function sanitizeCachedPools(raw: unknown): QuotaPool[] {
  if (!Array.isArray(raw)) return []
  const out: QuotaPool[] = []
  for (const item of raw) {
    const rec = asRecord(item)
    const id = asString(rec?.id)
    const label = asString(rec?.label)
    if (!rec || !id || !label) continue
    out.push({
      id,
      label,
      session: parseQuotaWindow(rec.session),
      weekly: parseQuotaWindow(rec.weekly)
    })
  }
  return out
}

function getActiveAccountIdentity(snap: QuotaProviderSnapshot): {
  active: QuotaAccountSummary | null
  id: string | null
  email: string | null
} {
  const active = snap.accounts.find((a) => a.active) ?? null
  const id = active?.id ?? null
  const email = (snap.accountEmail ?? active?.email)?.toLowerCase() ?? null
  return { active, id, email }
}

function getAccountIdentityKey(snap: QuotaProviderSnapshot): string {
  const { id, email } = getActiveAccountIdentity(snap)
  return `${id ?? ''}|${email ?? ''}`
}

function isProviderPendingWarmup(
  rawResult: Record<string, unknown>,
  parsed: QuotaProviderSnapshot
): boolean {
  if (
    parsed.session ||
    parsed.weekly ||
    parsed.pools.length > 0 ||
    parsed.officialQuotaAvailable === true
  ) {
    return false
  }
  if (parsed.error || parsed.status === 'error') return false
  const notYetFetched =
    parsed.status === 'loading' || parsed.updatedAt === 0 || parsed.updatedAt === null
  if (!notYetFetched) return false

  const rateLimits = asRecord(rawResult.rateLimits)
  if (!rateLimits) return false

  if (parsed.provider === 'antigravity') {
    if (!Object.prototype.hasOwnProperty.call(rateLimits, 'antigravity')) return false
    const agSection = asRecord(rawResult.antigravity)
    return agSection?.agyInstalled === true && agSection?.chatAgySignedOut !== true
  }

  if (parsed.provider === 'codex') {
    if (!Object.prototype.hasOwnProperty.call(rateLimits, 'codex')) return false
    const codexSection = asRecord(rawResult.codex)
    return (
      asRecord(codexSection?.systemDefault)?.hasAuth === true ||
      parsed.accounts.length > 0 ||
      parsed.accountEmail !== null ||
      parsed.status === 'loading'
    )
  }

  if (parsed.provider === 'claude') {
    if (!Object.prototype.hasOwnProperty.call(rateLimits, 'claude')) return false
    return (
      parsed.accounts.length > 0 ||
      parsed.accountEmail !== null ||
      parsed.status === 'loading'
    )
  }

  return false
}

function hasOnlyExpiredWindows(snap: QuotaProviderSnapshot, now: number): boolean {
  const resetsAtValues: number[] = []
  if (snap.session?.resetsAt !== null && snap.session?.resetsAt !== undefined) {
    resetsAtValues.push(snap.session.resetsAt)
  }
  if (snap.weekly?.resetsAt !== null && snap.weekly?.resetsAt !== undefined) {
    resetsAtValues.push(snap.weekly.resetsAt)
  }
  for (const pool of snap.pools) {
    if (pool.session?.resetsAt !== null && pool.session?.resetsAt !== undefined) {
      resetsAtValues.push(pool.session.resetsAt)
    }
    if (pool.weekly?.resetsAt !== null && pool.weekly?.resetsAt !== undefined) {
      resetsAtValues.push(pool.weekly.resetsAt)
    }
  }
  return resetsAtValues.length > 0 && resetsAtValues.every((ts) => ts <= now)
}

function canReuseCachedProviderOnWarmup(
  prev: QuotaProviderSnapshot | undefined,
  parsed: QuotaProviderSnapshot,
  now: number
): prev is QuotaProviderSnapshot {
  if (
    !prev ||
    prev.status !== 'ok' ||
    (!prev.session && !prev.weekly && prev.pools.length === 0 && !prev.resetCredits)
  ) {
    return false
  }
  if (hasOnlyExpiredWindows(prev, now)) return false

  const prevIdentity = getActiveAccountIdentity(prev)
  const nextIdentity = getActiveAccountIdentity(parsed)
  if (Boolean(prevIdentity.active) !== Boolean(nextIdentity.active)) return false
  if (prevIdentity.id && nextIdentity.id && prevIdentity.id !== nextIdentity.id) return false
  if (prevIdentity.email && nextIdentity.email && prevIdentity.email !== nextIdentity.email) {
    return false
  }
  if (
    nextIdentity.active &&
    hasIdentityConflict(nextIdentity.active, parsed.accounts, [
      { id: prevIdentity.id, email: prevIdentity.email }
    ])
  ) {
    return false
  }
  return true
}

function mergeReusedCachedProvider(
  prev: QuotaProviderSnapshot,
  parsed: QuotaProviderSnapshot
): QuotaProviderSnapshot {
  const session = cloneQuotaWindow(prev.session)
  const weekly = cloneQuotaWindow(prev.weekly)
  const pools = cloneQuotaPools(prev.pools)
  const resetCredits = prev.resetCredits ? { ...prev.resetCredits } : null
  const prevIdentity = getActiveAccountIdentity(prev)
  const accounts = backfillActiveAccountQuota(
    parsed.accounts.map((a) => ({
      ...a,
      session: cloneQuotaWindow(a.session),
      weekly: cloneQuotaWindow(a.weekly),
      pools: cloneQuotaPools(a.pools)
    })),
    {
      session,
      weekly,
      pools,
      status: 'ok',
      error: null,
      identityHints: [{ id: prevIdentity.id, email: prevIdentity.email }]
    }
  )
  return {
    provider: parsed.provider,
    label: parsed.label,
    status: 'ok',
    error: null,
    accountEmail: parsed.accountEmail ?? prev.accountEmail,
    authKind: parsed.authKind ?? prev.authKind,
    session,
    weekly,
    pools,
    resetCredits,
    accounts,
    updatedAt: prev.updatedAt,
    ...(prev.officialQuotaAvailable !== undefined
      ? { officialQuotaAvailable: prev.officialQuotaAvailable }
      : {}),
    local: parsed.local
  }
}

function coerceTransientLoadingToUnavailable(p: QuotaProviderSnapshot): QuotaProviderSnapshot {
  if (p.status === 'loading' && !p.session && !p.weekly && p.pools.length === 0 && !p.error) {
    return { ...p, status: 'unavailable' }
  }
  return p
}

function sanitizeCachedAccounts(raw: unknown): QuotaAccountSummary[] {
  if (!Array.isArray(raw)) return []
  const out: QuotaAccountSummary[] = []
  for (const item of raw) {
    const rec = asRecord(item)
    if (!rec) continue
    const session = parseQuotaWindow(rec.session)
    const weekly = parseQuotaWindow(rec.weekly)
    const pools = sanitizeCachedPools(rec.pools)
    const error = asString(rec.error)
    out.push({
      id: asString(rec.id),
      email: asString(rec.email),
      label: asString(rec.label),
      authKind: asString(rec.authKind),
      active: Boolean(rec.active),
      status: normalizeCachedStatus(rec.status, session, weekly, pools, error),
      session,
      weekly,
      pools,
      error
    })
  }
  return out
}

export class QuotaEngine {
  private readonly ttlMs: number
  private readonly timeoutMs: number
  private readonly execCli: ExecQuotaCli
  private readonly nowFn: () => number
  private readonly warmupRetryDelaysMs: readonly number[]
  private officialProviders: QuotaProviderSnapshot[] | null = null
  private source: QuotasSnapshot['source'] = 'loading'
  private syncedAt: number | null = null
  private lastError: string | null = null
  private refreshing = false
  private inFlight: Promise<QuotasSnapshot> | null = null
  private activeControllers = new Set<AbortController>()
  private warmupPending = new Set<QuotaProviderKind>()
  private warmupAttemptByProvider = new Map<QuotaProviderKind, number>()
  private warmupNextAtByProvider = new Map<QuotaProviderKind, number>()
  private warmupAccountKeyByProvider = new Map<QuotaProviderKind, string>()
  private warmupExhaustedKeyByProvider = new Map<QuotaProviderKind, string>()
  private pendingForceWarmupReset = false

  constructor(options?: {
    ttlMs?: number
    timeoutMs?: number
    execCli?: ExecQuotaCli
    nowFn?: () => number
    warmupRetryDelaysMs?: readonly number[]
  }) {
    this.ttlMs = Math.max(1000, options?.ttlMs ?? DEFAULT_QUOTA_TTL_MS)
    this.timeoutMs = Math.max(1000, options?.timeoutMs ?? DEFAULT_QUOTA_TIMEOUT_MS)
    this.execCli =
      options?.execCli ?? ((signal) => runOrcaJson(['account', 'list', '--json'], signal, this.timeoutMs))
    this.nowFn = options?.nowFn ?? (() => Date.now())
    this.warmupRetryDelaysMs =
      options?.warmupRetryDelaysMs !== undefined
        ? options.warmupRetryDelaysMs.filter((ms) => Number.isFinite(ms) && ms >= 0)
        : WARMUP_RETRY_DELAYS_MS
  }

  abortInFlight(): void {
    for (const controller of this.activeControllers) {
      try {
        controller.abort()
      } catch {
        // Ignore
      }
    }
    this.activeControllers.clear()
    this.inFlight = null
    this.refreshing = false
    this.pendingForceWarmupReset = false
  }

  private clearProviderWarmupState(provider: QuotaProviderKind, clearExhausted = false): void {
    this.warmupPending.delete(provider)
    this.warmupAttemptByProvider.delete(provider)
    this.warmupNextAtByProvider.delete(provider)
    this.warmupAccountKeyByProvider.delete(provider)
    if (clearExhausted) {
      this.warmupExhaustedKeyByProvider.delete(provider)
    }
  }

  private getEarliestWarmupAt(): number | null {
    let earliest: number | null = null
    for (const nextAt of this.warmupNextAtByProvider.values()) {
      if (earliest === null || nextAt < earliest) {
        earliest = nextAt
      }
    }
    return earliest
  }

  loadFromCache(cached: unknown): void {
    const obj = asRecord(cached)
    if (!obj || obj.version !== 1) return
    const syncedAt = asFiniteNumber(obj.syncedAt)
    if (!syncedAt || !Array.isArray(obj.providers) || obj.providers.length === 0) return

    const validProviders: QuotaProviderSnapshot[] = []
    for (const p of obj.providers) {
      const rec = asRecord(p)
      const kind = asString(rec?.provider) as QuotaProviderKind | null
      if (!rec || !kind || !QUOTA_PROVIDERS.includes(kind) || this.disabledProviders.has(kind)) continue
      const session = parseQuotaWindow(rec.session)
      const weekly = parseQuotaWindow(rec.weekly)
      const pools = sanitizeCachedPools(rec.pools)
      const error = asString(rec.error)
      const status = normalizeCachedStatus(rec.status, session, weekly, pools, error)
      const accountEmail = asString(rec.accountEmail)
      const accounts = backfillActiveAccountQuota(sanitizeCachedAccounts(rec.accounts), {
        session,
        weekly,
        pools,
        status,
        error,
        identityHints: [{ email: accountEmail }]
      })
      validProviders.push({
        provider: kind,
        label: asString(rec.label) ?? PROVIDER_LABELS[kind],
        status,
        error,
        accountEmail,
        authKind: asString(rec.authKind),
        session,
        weekly,
        pools,
        resetCredits: parseResetCredits(rec.resetCredits),
        accounts,
        updatedAt: asFiniteNumber(rec.updatedAt),
        ...(rec.officialQuotaAvailable === false
          ? { officialQuotaAvailable: false }
          : rec.officialQuotaAvailable === true
            ? { officialQuotaAvailable: true }
            : {}),
        local: {
          window5h: emptyLocalQuotaUsageWindow(),
          window7d: emptyLocalQuotaUsageWindow()
        }
      })
    }

    if (validProviders.length > 0) {
      const covered = Array.isArray(obj.coveredProviders)
        ? obj.coveredProviders.filter((p): p is QuotaProviderKind => QUOTA_PROVIDERS.includes(p as QuotaProviderKind))
        : QUOTA_PROVIDERS
      this.officialProviders = validProviders
      this.coveredProviders = new Set(covered.filter((p) => !this.disabledProviders.has(p)))
      this.syncedAt = syncedAt
      this.source = 'cache'
    }
  }

  toStorableCache(): StoredQuotasCache | null {
    if (!this.syncedAt || !this.officialProviders) return null
    return {
      version: 1,
      syncedAt: this.syncedAt,
      coveredProviders: [...this.coveredProviders].filter((p) => !this.warmupPending.has(p)),
      providers: this.officialProviders.map((p) => ({
        ...coerceTransientLoadingToUnavailable(p),
        local: {
          window5h: emptyLocalQuotaUsageWindow(),
          window7d: emptyLocalQuotaUsageWindow()
        }
      }))
    }
  }

  getNextWarmupDelayMs(now = this.nowFn()): number | null {
    const earliest = this.getEarliestWarmupAt()
    return earliest !== null ? Math.max(0, earliest - now) : null
  }

  needsRefresh(now = this.nowFn()): boolean {
    if (!this.syncedAt || !this.officialProviders) return true
    if (this.activeProviders().some((p) => !this.coveredProviders.has(p))) return true
    const earliest = this.getEarliestWarmupAt()
    if (this.warmupPending.size > 0 && earliest !== null && now >= earliest) {
      return true
    }
    return now - this.syncedAt >= this.ttlMs
  }

  async refresh(
    force = false,
    now?: number,
    sessions: SessionTranscriptState[] = [],
    pricing?: PricingEngine
  ): Promise<QuotasSnapshot> {
    const checkNow = now ?? this.nowFn()
    if (this.activeProviders().length === 0) {
      // Every provider is switched off in the settings: do not even run the account list command.
      return this.getSnapshot(sessions, pricing, checkNow)
    }
    if (!force && !this.needsRefresh(checkNow)) {
      return this.getSnapshot(sessions, pricing, checkNow)
    }
    if (force) {
      this.pendingForceWarmupReset = true
    }
    if (this.inFlight) {
      return this.inFlight
    }

    this.refreshing = true
    const controller = new AbortController()
    this.activeControllers.add(controller)

    const run = (async () => {
      try {
        const raw = await this.execCli(controller.signal)
        // The response always carries every provider (the per-agent form has no rate limits), so what belongs
        // to a switched-off provider is discarded right here: never kept, shown or cached.
        const providers = parseOrcaAccountListPayload(raw).filter((p) => !this.disabledProviders.has(p.provider))
        if (!controller.signal.aborted) {
          const completedAt = now ?? this.nowFn()
          const rawResult = asRecord(asRecord(raw)?.result) ?? {}
          const prevByKind = new Map((this.officialProviders ?? []).map((p) => [p.provider, p]))

          const shouldResetWarmup = force || this.pendingForceWarmupReset
          this.pendingForceWarmupReset = false
          if (shouldResetWarmup) {
            this.warmupExhaustedKeyByProvider.clear()
            this.warmupAttemptByProvider.clear()
            this.warmupNextAtByProvider.clear()
            this.warmupAccountKeyByProvider.clear()
          }

          const nextPending = new Set<QuotaProviderKind>()
          const reconciled: QuotaProviderSnapshot[] = []

          for (const parsed of providers) {
            const provider = parsed.provider
            const accountKey = getAccountIdentityKey(parsed)
            const hasRealOutcome =
              Boolean(parsed.session || parsed.weekly || parsed.pools.length > 0) ||
              parsed.officialQuotaAvailable === true ||
              parsed.error !== null ||
              (parsed.updatedAt !== null && parsed.updatedAt > 0 && parsed.status !== 'loading')

            if (hasRealOutcome) {
              this.clearProviderWarmupState(provider, true)
              reconciled.push(parsed)
              continue
            }

            if (!isProviderPendingWarmup(rawResult, parsed)) {
              this.clearProviderWarmupState(provider, true)
              reconciled.push(parsed)
              continue
            }

            const prevWarmupKey = this.warmupAccountKeyByProvider.get(provider)
            const prevExhaustedKey = this.warmupExhaustedKeyByProvider.get(provider)
            const accountKeyChanged =
              (prevWarmupKey !== undefined && prevWarmupKey !== accountKey) ||
              (prevExhaustedKey !== undefined && prevExhaustedKey !== accountKey)
            if (accountKeyChanged) {
              this.clearProviderWarmupState(provider, true)
            }

            const alreadyExhausted = this.warmupExhaustedKeyByProvider.get(provider) === accountKey
            if (alreadyExhausted) {
              this.clearProviderWarmupState(provider, false)
              reconciled.push(coerceTransientLoadingToUnavailable(parsed))
              continue
            }

            const wasPending = this.warmupPending.has(provider)
            const prevNextAt = this.warmupNextAtByProvider.get(provider)
            const isEarlyNonDueRefresh =
              !shouldResetWarmup &&
              !accountKeyChanged &&
              wasPending &&
              prevNextAt !== undefined &&
              completedAt < prevNextAt

            if (isEarlyNonDueRefresh) {
              nextPending.add(provider)
              this.warmupAccountKeyByProvider.set(provider, accountKey)
              const prev = prevByKind.get(provider)
              if (canReuseCachedProviderOnWarmup(prev, parsed, completedAt)) {
                reconciled.push(mergeReusedCachedProvider(prev, parsed))
              } else {
                reconciled.push({ ...parsed, status: 'loading' })
              }
              continue
            }

            const attempt = this.warmupAttemptByProvider.get(provider) ?? 0
            if (attempt >= this.warmupRetryDelaysMs.length) {
              this.clearProviderWarmupState(provider, false)
              this.warmupExhaustedKeyByProvider.set(provider, accountKey)
              reconciled.push(coerceTransientLoadingToUnavailable(parsed))
              continue
            }

            nextPending.add(provider)
            this.warmupAccountKeyByProvider.set(provider, accountKey)
            this.warmupAttemptByProvider.set(provider, attempt + 1)
            this.warmupNextAtByProvider.set(provider, completedAt + this.warmupRetryDelaysMs[attempt])

            const prev = prevByKind.get(provider)
            if (canReuseCachedProviderOnWarmup(prev, parsed, completedAt)) {
              reconciled.push(mergeReusedCachedProvider(prev, parsed))
            } else {
              reconciled.push({ ...parsed, status: 'loading' })
            }
          }

          this.warmupPending = nextPending
          this.officialProviders = reconciled
          this.coveredProviders = new Set(this.activeProviders())
          this.syncedAt = completedAt
          this.source = 'live'
          this.lastError = null
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          this.lastError = err instanceof Error ? err.message : String(err)
          this.source = this.officialProviders ? 'cache' : 'error'
          if (this.warmupPending.size > 0) {
            const errNow = now ?? this.nowFn()
            const exhaustedOnError = new Set<QuotaProviderKind>()
            for (const provider of [...this.warmupPending]) {
              const prevNextAt = this.warmupNextAtByProvider.get(provider)
              if (prevNextAt !== undefined && errNow < prevNextAt) {
                continue
              }
              const attempt = this.warmupAttemptByProvider.get(provider) ?? 0
              if (attempt < this.warmupRetryDelaysMs.length) {
                this.warmupAttemptByProvider.set(provider, attempt + 1)
                this.warmupNextAtByProvider.set(provider, errNow + this.warmupRetryDelaysMs[attempt])
              } else {
                this.clearProviderWarmupState(provider, false)
                exhaustedOnError.add(provider)
              }
            }
            if (exhaustedOnError.size > 0 && this.officialProviders) {
              this.officialProviders = this.officialProviders.map((p) =>
                exhaustedOnError.has(p.provider) ? coerceTransientLoadingToUnavailable(p) : p
              )
            }
          }
        }
      } finally {
        this.activeControllers.delete(controller)
        if (this.inFlight === run) {
          this.inFlight = null
          this.refreshing = false
        }
      }
      return this.getSnapshot(sessions, pricing, now ?? this.nowFn())
    })()

    this.inFlight = run
    return run
  }

  private disabledProviders = new Set<QuotaProviderKind>()
  private coveredProviders = new Set<QuotaProviderKind>()

  /** Providers switched off in the plugin settings are left out of every snapshot. */
  setDisabledProviders(providers: Iterable<QuotaProviderKind>): void {
    const next = new Set(providers)
    const newlyDisabled = [...next].some((p) => !this.disabledProviders.has(p))
    this.disabledProviders = next
    if (newlyDisabled && this.inFlight) this.abortInFlight()
    // Forget what was fetched for providers that are now off (so it is not cached either).
    for (const p of next) {
      this.coveredProviders.delete(p)
      this.clearProviderWarmupState(p, true)
    }
    if (this.officialProviders) {
      const remaining = this.officialProviders.filter((p) => !next.has(p.provider))
      if (remaining.length > 0 || this.officialProviders.length === 0) {
        this.officialProviders = remaining
      } else {
        this.officialProviders = null
        this.coveredProviders.clear()
        this.syncedAt = null
        this.lastError = null
        this.source = 'loading'
      }
    }
  }

  /** False when every quota provider is switched off (nothing is fetched, shown or cached). */
  hasActiveProviders(): boolean {
    return this.activeProviders().length > 0
  }

  private activeProviders(): QuotaProviderKind[] {
    return QUOTA_PROVIDERS.filter((p) => !this.disabledProviders.has(p))
  }

  getSnapshot(
    sessions: SessionTranscriptState[],
    pricing?: PricingEngine,
    now = this.nowFn()
  ): QuotasSnapshot {
    if (this.activeProviders().length === 0) {
      return { source: 'disabled', syncedAt: null, refreshing: false, lastError: null, providers: [] }
    }
    const localByProvider = pricing
      ? computeLocalRollingUsage(sessions, pricing, now)
      : emptyLocalUsageByProvider(now)

    if (!this.officialProviders) {
      const status: QuotaProviderStatus = this.lastError ? 'error' : 'loading'
      return {
        source: this.lastError ? 'error' : 'loading',
        syncedAt: this.syncedAt,
        refreshing: this.refreshing,
        lastError: this.lastError,
        providers: this.activeProviders().map((provider) => ({
          provider,
          label: PROVIDER_LABELS[provider],
          status,
          error: this.lastError,
          accountEmail: null,
          authKind: null,
          session: null,
          weekly: null,
          pools: [],
          resetCredits: null,
          accounts: [],
          updatedAt: null,
          local: localByProvider[provider]
        }))
      }
    }

    const byKind = new Map(this.officialProviders.map((p) => [p.provider, p]))
    const providers = this.activeProviders().map((kind) => {
      const base = byKind.get(kind)
      if (!base) {
        return {
          provider: kind,
          label: PROVIDER_LABELS[kind],
          status: 'unavailable' as QuotaProviderStatus,
          error: null,
          accountEmail: null,
          authKind: null,
          session: null,
          weekly: null,
          pools: [],
          resetCredits: null,
          accounts: [],
          updatedAt: null,
          local: localByProvider[kind]
        }
      }
      return {
        ...base,
        local: localByProvider[kind]
      }
    })

    return {
      source: this.source,
      syncedAt: this.syncedAt,
      refreshing: this.refreshing,
      lastError: this.lastError,
      providers
    }
  }
}
