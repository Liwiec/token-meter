import crypto from 'node:crypto'
import path from 'node:path'
import type { HostResult } from 'orca/host'
import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import {
  ALL_AGENTS,
  buildDashboardSnapshot,
  type KnownOrcaWorkspace,
  liveAgentKind,
  mapOrcaAgentKind,
  normalizeFsPath,
  type OrcaLiveAgentInfo,
  pollSingleLiveAgent,
  stripGitRefPrefix,
  type WorkspaceRuntimeContext
} from './aggregator'
import {
  ALL_TIME_ARCHIVE_STORAGE_KEY,
  archiveBackupSlot,
  buildAllTimeStatsPayload,
  checkDailyTotals,
  DAILY_TOTALS_STORAGE_KEY,
  DEEP_SCAN_LOOKBACK_DAYS,
  freezeArchiveEntries,
  needsDeepScanForFreeze,
  parseAllTimeArchive,
  parseDailyTotals,
  shouldRunScheduledFreeze,
  type AllTimeArchiveV1,
  type AllTimeSessionInput
} from './all-time-archive'
import { cleanConversationTitle, inferAgentFromTerminalTitle, isGenericTerminalTabLabel, type JournalIndex } from './journal'
import {
  isOrcaCliErrorPayload,
  isUncPath,
  normalizeWorktreePathForBotMap,
  parseOrcaTabTitles,
  parseOrcaWorktreeBots,
  runOrcaJson
} from './orca-cli'
import { formatCostDisplay, formatHostNotice, formatTokens, getCostDisplayTooltip, getMessages } from './panel/i18n'
import type { SessionTranscriptState } from './parsers'
import { PRICING_STORAGE_KEY, PricingEngine } from './pricing'
import {
  type AllTimeStatsPayload,
  type AgentKind,
  applyCostAvailabilityFlags,
  type BotSummaryRow,
  classifyQuotaSeverity,
  type DashboardSnapshot,
  type LiveAgentCard,
  mergeCostAvailabilityState,
  type ModelSummaryRow,
  type PeriodSummary,
  type ProjectSummaryRow,
  type ProvenanceClientBreakdownEntry,
  type ProvenanceSummary,
  type QuotaProviderSnapshot,
  type QuotaSeverity,
  type QuotasSnapshot,
  type ScopeMode,
  type ScopedPeriodsSnapshot,
  type TokenBreakdown,
  type ViewTab,
  type WorktreeSessionItem
} from './protocol'
import { type ExecQuotaCli, QUOTAS_STORAGE_KEY, QuotaEngine } from './quotas'
import {
  HOST_OPTIONS_REFRESH_MS,
  LOCAL_HOST_CHOICE,
  REMOTE_POLL_INTERVAL_MS,
  RemoteHostView,
  type RemoteHostRunner,
  VIEW_HOST_STORAGE_KEY
} from './remote-host'
import { SHARE_INTERVAL_MS, SharePublisher } from './share-channel'
import {
  HISTORICAL_CACHE_STORAGE_KEY,
  LEGACY_HISTORICAL_CACHE_STORAGE_KEY,
  TranscriptScanner
} from './scanner'

const LOCALE_STORAGE_KEY = 'lastLocale.v1'
const SHARE_ALL_TIME_REFRESH_MS = 5 * 60_000
const VALID_TABS: readonly ViewTab[] = ['live', 'sessions', 'day', 'week', 'month', 'all', 'quotas']
export const MAX_TAB_TITLE_CONCURRENCY = 3
export const BOT_OWNERSHIP_TTL_MS = 60_000
export const WORKTREE_PS_ARGS = ['worktree', 'ps', '--environment', 'local', '--limit', '500', '--json'] as const
const HOT_PASS_WINDOW_MS = 24 * 3600_000
const BACKFILL_PROGRESS_INTERVAL_MS = 1500
const SCAN_YIELD_BUDGET_MS = 20
const SCAN_SLICE_BYTES = 4 * 1024 * 1024
/** Written back to TZ later, because deleting TZ does not bring the system zone back. */
const SYSTEM_TZ = process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone
/** Hard payload budget well below Orca's 256 KiB panel IPC limit. */
export const MAX_PANEL_IPC_PAYLOAD_BYTES = 200 * 1024

function sanitizeJsonNode(value: unknown): unknown {
  if (value === null) return null
  const t = typeof value
  if (t === 'string' || t === 'boolean') return value
  if (t === 'number') {
    if (!Number.isFinite(value as number)) return 0
    return Object.is(value, -0) ? 0 : value
  }
  if (t === 'bigint') {
    const num = Number(value)
    return Number.isFinite(num) ? num : 0
  }
  if (Array.isArray(value)) {
    return value.map((item) => {
      const it = typeof item
      if (item === undefined || it === 'function' || it === 'symbol') return null
      return sanitizeJsonNode(item)
    })
  }
  if (t === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const vt = typeof v
      if (v === undefined || vt === 'function' || vt === 'symbol') continue
      out[k] = sanitizeJsonNode(v)
    }
    return out
  }
  return null
}

/**
 * Recursively strips non-JSON object properties (`undefined`, functions, symbols) and
 * normalizes non-finite numbers (`NaN`, `Infinity`, `-Infinity`) to `0` so Orca's strict
 * IPC JSON validator never rejects a panel RPC reply or post payload.
 */
export function sanitizeJsonValue<T>(value: T): T {
  return sanitizeJsonNode(value) as T
}

function jsonUtf8ByteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

function sumTokensInto(target: TokenBreakdown, src: TokenBreakdown): void {
  const targetPriced = target.total > 0 && !target.costUnavailable
  const targetUnpriced = Boolean(target.costUnavailable || target.hasUnpricedCost)
  const srcPriced = src.total > 0 && !src.costUnavailable
  const srcUnpriced = Boolean(src.costUnavailable || src.hasUnpricedCost)
  target.input += src.input
  target.output += src.output
  target.reasoning += src.reasoning
  target.cacheRead += src.cacheRead
  target.cacheWrite += src.cacheWrite
  target.total += src.total
  target.costUsd = +(target.costUsd + src.costUsd).toFixed(6)
  applyCostAvailabilityFlags(target, targetPriced || srcPriced, targetUnpriced || srcUnpriced)
}

function mergeProvenanceSummaries(
  summaries: Array<ProvenanceSummary | undefined>
): ProvenanceSummary | undefined {
  const present = summaries.filter((p): p is ProvenanceSummary => Boolean(p))
  if (present.length === 0) return undefined
  const out: ProvenanceSummary = {
    orca: { tokens: 0, costUsd: 0, sessionCount: 0 },
    external: { tokens: 0, costUsd: 0, sessionCount: 0 },
    cli: { tokens: 0, costUsd: 0, sessionCount: 0 },
    clients: []
  }
  const bucketFlags = {
    orca: { hasPriced: false, hasUnpriced: false },
    external: { hasPriced: false, hasUnpriced: false },
    cli: { hasPriced: false, hasUnpriced: false }
  }
  const clientMap = new Map<
    string,
    { entry: ProvenanceClientBreakdownEntry; hasPriced: boolean; hasUnpriced: boolean }
  >()
  for (const p of present) {
    for (const bucket of ['orca', 'external', 'cli'] as const) {
      out[bucket].tokens += p[bucket].tokens
      out[bucket].costUsd = +(out[bucket].costUsd + p[bucket].costUsd).toFixed(6)
      out[bucket].sessionCount += p[bucket].sessionCount
      if (p[bucket].costUnavailable || p[bucket].hasUnpricedCost) {
        bucketFlags[bucket].hasUnpriced = true
      }
      if (p[bucket].tokens > 0 && !p[bucket].costUnavailable) {
        bucketFlags[bucket].hasPriced = true
      }
    }
    for (const c of p.clients ?? []) {
      const key = `${c.client}:${c.label}`
      const cUnpriced = Boolean(c.costUnavailable || c.hasUnpricedCost)
      const cPriced = c.tokens > 0 && !c.costUnavailable
      const prev = clientMap.get(key)
      if (prev) {
        prev.entry.tokens += c.tokens
        prev.entry.costUsd = +(prev.entry.costUsd + c.costUsd).toFixed(6)
        prev.entry.sessionCount += c.sessionCount
        prev.hasPriced = prev.hasPriced || cPriced
        prev.hasUnpriced = prev.hasUnpriced || cUnpriced
      } else {
        clientMap.set(key, {
          entry: { ...c },
          hasPriced: cPriced,
          hasUnpriced: cUnpriced
        })
      }
    }
  }
  for (const bucket of ['orca', 'external', 'cli'] as const) {
    applyCostAvailabilityFlags(out[bucket], bucketFlags[bucket].hasPriced, bucketFlags[bucket].hasUnpriced)
  }
  const sortedClients = Array.from(clientMap.values())
    .map((slot) => applyCostAvailabilityFlags(slot.entry, slot.hasPriced, slot.hasUnpriced))
    .sort((a, b) => b.costUsd - a.costUsd || b.tokens - a.tokens || a.label.localeCompare(b.label))
  out.clients = sortedClients.slice(0, 4)
  if (sortedClients.length > 4) {
    const rest = sortedClients.slice(4)
    const restFlags = mergeCostAvailabilityState(
      rest.map((r) => ({
        totalTokens: r.tokens,
        costUnavailable: r.costUnavailable,
        hasUnpricedCost: r.hasUnpricedCost
      }))
    )
    out.clients.push({
      client: 'external-other',
      bucket: rest[0].bucket,
      label: 'Other',
      tokens: rest.reduce((s, r) => s + r.tokens, 0),
      costUsd: +rest.reduce((s, r) => s + r.costUsd, 0).toFixed(6),
      sessionCount: rest.reduce((s, r) => s + r.sessionCount, 0),
      ...restFlags
    })
  }
  return out
}

function capProjectRowsForIpc(period: PeriodSummary, keep: number): void {
  const rows = period.byProject
  if (!rows || rows.length <= keep + 1) return
  const head = rows.slice(0, keep)
  const tail = rows.slice(keep)
  const otherTokens: TokenBreakdown = {
    input: 0,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0,
    costUsd: 0
  }
  let sessionCount = 0
  for (const r of tail) {
    sumTokensInto(otherTokens, r.tokens)
    sessionCount += r.sessionCount
  }
  const prov = mergeProvenanceSummaries(tail.map((r) => r.provenance))
  const sharePercent =
    period.tokens.total > 0 ? +((otherTokens.total / period.tokens.total) * 100).toFixed(1) : 0
  const merged: ProjectSummaryRow = {
    projectKey: '__other__',
    label: `Other (+${tail.length})`,
    sharePercent,
    tokens: otherTokens,
    sessionCount,
    ...(prov ? { provenance: prov } : {})
  }
  period.byProject = [...head, merged]
}

function capBotRowsForIpc(period: PeriodSummary, keep: number): void {
  const rows = period.byBot
  if (!rows || rows.length <= keep + 1) return
  const head = rows.slice(0, keep)
  const tail = rows.slice(keep)
  const otherTokens: TokenBreakdown = {
    input: 0,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0,
    costUsd: 0
  }
  let sessionCount = 0
  for (const r of tail) {
    sumTokensInto(otherTokens, r.tokens)
    sessionCount += r.sessionCount
  }
  const prov = mergeProvenanceSummaries(tail.map((r) => r.provenance))
  const sharePercent =
    period.tokens.total > 0 ? +((otherTokens.total / period.tokens.total) * 100).toFixed(1) : 0
  const merged: BotSummaryRow = {
    botKey: '__other__',
    label: `Other (+${tail.length})`,
    isManual: false,
    sharePercent,
    tokens: otherTokens,
    sessionCount,
    ...(prov ? { provenance: prov } : {})
  }
  period.byBot = [...head, merged]
}

function trimSessionsDualAxisForIpc(
  items: WorktreeSessionItem[],
  newestKeep: number,
  costKeep: number
): WorktreeSessionItem[] {
  if (newestKeep <= 0 && costKeep <= 0) return []
  if (items.length <= newestKeep + costKeep) return items
  const newest = [...items]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, newestKeep)
  const topCost = [...items]
    .sort(
      (a, b) =>
        b.tokens.costUsd - a.tokens.costUsd ||
        b.tokens.total - a.tokens.total ||
        b.updatedAt - a.updatedAt
    )
    .slice(0, costKeep)
  const deduped = new Map<string, WorktreeSessionItem>()
  for (const item of [...newest, ...topCost]) {
    const key = `${item.agent}:${item.sessionId}`
    if (!deduped.has(key)) deduped.set(key, item)
  }
  return Array.from(deduped.values()).sort((a, b) => b.updatedAt - a.updatedAt)
}

function capModelRowsForIpc(period: PeriodSummary, keep: number): void {
  const rows = period.byModel
  if (!rows || rows.length <= keep + 1) return
  const head = rows.slice(0, keep)
  const tail = rows.slice(keep)
  const otherTokens: TokenBreakdown = {
    input: 0,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0,
    costUsd: 0
  }
  let peakTps = 0
  let weightedNum = 0
  let weightedDen = 0
  for (const r of tail) {
    sumTokensInto(otherTokens, r.tokens)
    if (r.tps.peakTps > peakTps) peakTps = r.tps.peakTps
    const genOut = r.tokens.output + r.tokens.reasoning
    if (r.tps.avgTps > 0 && genOut > 0) {
      weightedNum += r.tps.avgTps * genOut
      weightedDen += genOut
    }
  }
  const avgTps = weightedDen > 0 ? +(weightedNum / weightedDen).toFixed(1) : 0
  const prov = mergeProvenanceSummaries(tail.map((r) => r.provenance))
  const sharePercent =
    period.tokens.total > 0 ? +((otherTokens.total / period.tokens.total) * 100).toFixed(1) : 0
  const merged: ModelSummaryRow = {
    modelLabel: `Other (+${tail.length})`,
    providerLabel: 'Other',
    agent: tail[0].agent,
    sharePercent,
    tokens: otherTokens,
    tps: { liveTps: avgTps, avgTps, peakTps: +peakTps.toFixed(1) },
    ...(prov ? { provenance: prov } : {})
  }
  period.byModel = [...head, merged]
}

function collectScopedPeriods(scoped: ScopedPeriodsSnapshot): PeriodSummary[] {
  return [
    scoped.all.day,
    scoped.all.week,
    scoped.all.month,
    scoped.worktree.day,
    scoped.worktree.week,
    scoped.worktree.month
  ]
}

function trimDoneLiveCards(cards: LiveAgentCard[], maxDone: number): LiveAgentCard[] {
  const active = cards.filter((c) => c.state !== 'done')
  const done = cards.filter((c) => c.state === 'done').slice(0, maxDone)
  return [...active, ...done]
}

/**
 * Guarantees a DashboardSnapshot is strictly JSON-safe and fits within `maxBytes`
 * (default 200 KiB, comfortably below Orca's 256 KiB panel IPC ceiling). Applies
 * progressive, least-lossy trimming only when the serialized UTF-8 payload exceeds `maxBytes`.
 */
export function boundDashboardSnapshotForIpc(
  snap: DashboardSnapshot,
  maxBytes = MAX_PANEL_IPC_PAYLOAD_BYTES
): DashboardSnapshot {
  const clean = sanitizeJsonValue(snap)

  const allSourcePeriods = (): PeriodSummary[] =>
    clean.periodsBySource
      ? [
          ...collectScopedPeriods(clean.periodsBySource.orca),
          ...collectScopedPeriods(clean.periodsBySource.external)
        ]
      : []

  const allPeriods = (): PeriodSummary[] => [
    ...collectScopedPeriods(clean.periods),
    ...allSourcePeriods()
  ]

  // Always enforce baseline cap on byBot (top 20 + conserved Other)
  for (const p of allPeriods()) capBotRowsForIpc(p, 20)
  if (jsonUtf8ByteLength(clean) <= maxBytes) return clean

  // Stage 1: tighten byProject & byBot to top 8 + Other, clear zero-rate 60s series on done live cards, dual-axis trim sessions & sessionsAll
  for (const p of allPeriods()) {
    capProjectRowsForIpc(p, 8)
    capBotRowsForIpc(p, 8)
  }
  for (const card of [...clean.live.agents, ...clean.live.subagents]) {
    if (card.state === 'done') {
      card.outSeries = []
      card.inSeries = []
    }
  }
  clean.sessions = trimSessionsDualAxisForIpc(clean.sessions, 25, 25)
  if (clean.sessionsAll) {
    clean.sessionsAll = trimSessionsDualAxisForIpc(clean.sessionsAll, 25, 25)
  }
  if (jsonUtf8ByteLength(clean) <= maxBytes) return clean

  // Stage 2: dual-axis trim sessions (15+15) & sessionsAll (20+20), cap periodsBySource byProject & byBot to top 5 + Other
  clean.sessions = trimSessionsDualAxisForIpc(clean.sessions, 15, 15)
  if (clean.sessionsAll) {
    clean.sessionsAll = trimSessionsDualAxisForIpc(clean.sessionsAll, 20, 20)
  }
  for (const p of allSourcePeriods()) {
    capProjectRowsForIpc(p, 5)
    capBotRowsForIpc(p, 5)
  }
  if (jsonUtf8ByteLength(clean) <= maxBytes) return clean

  // Stage 3: dual-axis trim sessions (10+10) & sessionsAll (12+12), tighten byProject (5), byBot (5) & byModel (12), cap done live cards
  clean.sessions = trimSessionsDualAxisForIpc(clean.sessions, 10, 10)
  if (clean.sessionsAll) {
    clean.sessionsAll = trimSessionsDualAxisForIpc(clean.sessionsAll, 12, 12)
  }
  for (const p of allPeriods()) {
    capProjectRowsForIpc(p, 5)
    capBotRowsForIpc(p, 5)
    capModelRowsForIpc(p, 12)
  }
  clean.live.agents = trimDoneLiveCards(clean.live.agents, 4)
  clean.live.subagents = trimDoneLiveCards(clean.live.subagents, 4)
  if (jsonUtf8ByteLength(clean) <= maxBytes) return clean

  // Stage 4: drop byProject & byBot inside periodsBySource, dual-axis trim sessions (8+8) & sessionsAll (8+8)
  for (const p of allSourcePeriods()) {
    p.byProject = []
    p.byBot = []
  }
  clean.sessions = trimSessionsDualAxisForIpc(clean.sessions, 8, 8)
  if (clean.sessionsAll) {
    clean.sessionsAll = trimSessionsDualAxisForIpc(clean.sessionsAll, 8, 8)
  }
  if (jsonUtf8ByteLength(clean) <= maxBytes) return clean

  // Stage 5: strip row provenance on byProject & byBot in periods, drop empty zero-token buckets, dual-axis trim sessions (5+5) & sessionsAll (6+6)
  for (const p of collectScopedPeriods(clean.periods)) {
    for (const row of p.byProject ?? []) delete row.provenance
    for (const row of p.byBot ?? []) delete row.provenance
  }
  for (const p of allPeriods()) {
    if (p.tokens.total === 0) p.buckets = []
  }
  clean.sessions = trimSessionsDualAxisForIpc(clean.sessions, 5, 5)
  if (clean.sessionsAll) {
    clean.sessionsAll = trimSessionsDualAxisForIpc(clean.sessionsAll, 6, 6)
  }
  if (jsonUtf8ByteLength(clean) <= maxBytes) return clean

  // Stage 6: cap byModel to 8 + Other, trim per-model clients list, dual-axis trim sessions (3+3) & sessionsAll (4+4)
  for (const p of allPeriods()) {
    capModelRowsForIpc(p, 8)
    for (const row of p.byModel ?? []) {
      if (row.provenance) row.provenance.clients = []
    }
  }
  clean.sessions = trimSessionsDualAxisForIpc(clean.sessions, 3, 3)
  if (clean.sessionsAll) {
    clean.sessionsAll = trimSessionsDualAxisForIpc(clean.sessionsAll, 4, 4)
  }
  if (jsonUtf8ByteLength(clean) <= maxBytes) return clean

  // Stage 7 (emergency floor): drop periodsBySource, worktree byProject & byBot, done subagents, dual-axis trim sessions (2+2) & sessionsAll (3+3)
  delete clean.periodsBySource
  for (const p of [clean.periods.worktree.day, clean.periods.worktree.week, clean.periods.worktree.month]) {
    p.byProject = []
    p.byBot = []
  }
  clean.live.subagents = trimDoneLiveCards(clean.live.subagents, 0)
  clean.sessions = trimSessionsDualAxisForIpc(clean.sessions, 2, 2)
  if (clean.sessionsAll) {
    clean.sessionsAll = trimSessionsDualAxisForIpc(clean.sessionsAll, 3, 3)
  }
  if (jsonUtf8ByteLength(clean) <= maxBytes) return clean

  // Final hard floor if caller passed an unusually small budget or gigantic live/quota payload
  for (const p of [clean.periods.worktree.day, clean.periods.worktree.week, clean.periods.worktree.month]) {
    p.buckets = []
  }
  clean.sessions = []
  if (clean.sessionsAll) clean.sessionsAll = []
  if (jsonUtf8ByteLength(clean) <= maxBytes) return clean
  for (const p of [clean.periods.all.month, clean.periods.all.day, clean.periods.all.week]) {
    p.byProject = []
    p.byBot = []
    p.buckets = []
  }
  return clean
}

function shortQuotaProviderLabel(provider: QuotaProviderSnapshot): string {
  if (provider.provider === 'codex') return 'Codex'
  if (provider.provider === 'claude') return 'Claude'
  if (provider.provider === 'antigravity') return 'Antigravity'
  return provider.label || provider.provider
}

export function summarizeQuotasForStatus(quotasSnap: QuotasSnapshot | undefined): {
  maxPercent: number
  maxProviderLabel: string | null
  summaryParts: string[]
} {
  const summaryParts: string[] = []
  let maxPercent = 0
  let maxProviderLabel: string | null = null
  if (!quotasSnap) return { maxPercent, maxProviderLabel, summaryParts }

  for (const provider of quotasSnap.providers) {
    if (provider.status !== 'ok') continue
    const shortLabel = shortQuotaProviderLabel(provider)
    const inspectWindow = (
      poolLabel: string,
      winLabel: '5h' | '7d',
      win: { usedPercent: number } | null | undefined
    ): void => {
      if (!win || !Number.isFinite(win.usedPercent)) return
      const rawPct = Math.max(0, Math.min(100, win.usedPercent))
      if (rawPct > maxPercent || (rawPct === maxPercent && maxProviderLabel === null)) {
        maxPercent = rawPct
        maxProviderLabel = shortLabel
      }
      const roundedPct = Math.round(rawPct)
      const tag = poolLabel ? `${provider.label} ${poolLabel} ${winLabel}` : `${provider.label} ${winLabel}`
      if (rawPct >= 50) summaryParts.push(`${tag}: ${roundedPct}%`)
    }

    if (provider.pools && provider.pools.length > 0) {
      for (const pool of provider.pools) {
        inspectWindow(pool.label, '5h', pool.session)
        inspectWindow(pool.label, '7d', pool.weekly)
      }
    } else {
      inspectWindow('', '5h', provider.session)
      inspectWindow('', '7d', provider.weekly)
    }
  }

  return { maxPercent, maxProviderLabel, summaryParts: summaryParts.slice(0, 4) }
}

export function evaluateStatusBarQuotaAlert(
  quotasSnap: QuotasSnapshot | undefined,
  quotaAlertPercent: number
): {
  maxPercent: number
  maxProviderLabel: string | null
  summaryParts: string[]
  severity: QuotaSeverity
  suffix: string
} {
  const summary = summarizeQuotasForStatus(quotasSnap)
  const severity = classifyQuotaSeverity(summary.maxPercent, quotaAlertPercent)
  const suffix =
    severity !== 'normal' && summary.maxProviderLabel
      ? ` · ${summary.maxProviderLabel} ${Math.round(summary.maxPercent)}%`
      : ''
  return { ...summary, severity, suffix }
}

export type WorktreePsRunner = (
  args: readonly string[],
  signal: AbortSignal,
  timeoutMs: number
) => Promise<unknown>

let customWorktreePsRunner: WorktreePsRunner | null = null

export function setWorktreePsRunnerForTests(runner: WorktreePsRunner | null): void {
  customWorktreePsRunner = runner
}

let customRemoteHostRunner: RemoteHostRunner | null = null

export function setRemoteHostRunnerForTests(runner: RemoteHostRunner | null): void {
  customRemoteHostRunner = runner
}

export type QuotaEngineOptionsForTests = {
  execCli?: ExecQuotaCli
  warmupRetryDelaysMs?: readonly number[]
}

let customQuotaEngineOptionsForTests: QuotaEngineOptionsForTests | null = null

export function setQuotaEngineOptionsForTests(options: QuotaEngineOptionsForTests | null): void {
  customQuotaEngineOptionsForTests = options
}

let activeCleanup: (() => Promise<void>) | null = null

export const HISTORICAL_PERSIST_MIN_INTERVAL_MS = 30_000
export const HISTORICAL_PERSIST_BASE_BACKOFF_MS = 60_000
export const HISTORICAL_PERSIST_MAX_BACKOFF_MS = 30 * 60_000
export const HISTORICAL_PERSIST_MAX_IDENTICAL_FAILURES = 3
export const HISTORICAL_PERSIST_ERROR_LOG_INTERVAL_MS = 10 * 60_000

const PERMANENT_STORAGE_ERROR_RE =
  /value exceeds|exceeds\s+\d+\s*bytes|too large|not json-serializable|key limit|storage limit/i

function sanitizeStorageErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  const cleaned = raw
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/(?:\/Users\/[^/\s]+|\/home\/[^/\s]+|[A-Za-z]:[\\/]Users[\\/][^\\/\s]+)/g, '<home>')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return 'unknown storage error'
  return cleaned.length > 200 ? `${cleaned.slice(0, 199)}…` : cleaned
}

export interface HistoricalCachePersisterOptions {
  hasDirty: () => boolean
  consumeSnapshot: (now: number) => unknown | null
  markDirty: () => void
  writeStorage: (value: unknown) => Promise<void>
  cleanupLegacy?: () => void
  log: (message: string) => void
  now?: () => number
  minIntervalMs?: number
  baseBackoffMs?: number
  maxBackoffMs?: number
  maxIdenticalFailures?: number
  errorLogIntervalMs?: number
}

export interface HistoricalCachePersisterState {
  consecutiveFailures: number
  identicalPayloadFailures: number
  backoffUntilMs: number
  trippedPayloadHash: string | null
  lastPersistAttemptMs: number
}

/**
 * Coordinates `historicalSessions.v7` writes with exponential backoff, per-payload-hash
 * circuit breaking (eliminating 30s infinite retry loops on host limit / persistent errors),
 * and rate-limited sanitized diagnostics.
 */
export function createHistoricalCachePersister(options: HistoricalCachePersisterOptions): {
  flush: (force?: boolean) => Promise<boolean>
  getState: () => HistoricalCachePersisterState
} {
  const getNow = options.now ?? (() => Date.now())
  const minIntervalMs = options.minIntervalMs ?? HISTORICAL_PERSIST_MIN_INTERVAL_MS
  const baseBackoffMs = options.baseBackoffMs ?? HISTORICAL_PERSIST_BASE_BACKOFF_MS
  const maxBackoffMs = options.maxBackoffMs ?? HISTORICAL_PERSIST_MAX_BACKOFF_MS
  const maxIdenticalFailures =
    options.maxIdenticalFailures ?? HISTORICAL_PERSIST_MAX_IDENTICAL_FAILURES
  const errorLogIntervalMs =
    options.errorLogIntervalMs ?? HISTORICAL_PERSIST_ERROR_LOG_INTERVAL_MS

  let lastPersistAttemptMs = 0
  let consecutiveFailures = 0
  let identicalPayloadFailures = 0
  let backoffUntilMs = 0
  let lastFailedHash: string | null = null
  let trippedPayloadHash: string | null = null
  let lastLoggedErrorMsg: string | null = null
  let lastLoggedErrorMs = 0
  let lastLoggedPermanent = false
  let cleanedLegacy = false

  return {
    getState: () => ({
      consecutiveFailures,
      identicalPayloadFailures,
      backoffUntilMs,
      trippedPayloadHash,
      lastPersistAttemptMs
    }),
    flush: async (force = false): Promise<boolean> => {
      const now = getNow()
      if (!force) {
        if (now < backoffUntilMs) return false
        if (lastPersistAttemptMs > 0 && now - lastPersistAttemptMs < minIntervalMs) return false
      }
      if (!options.hasDirty()) return false
      const payload = options.consumeSnapshot(now)
      if (!payload) return false

      const serialized = JSON.stringify(payload)
      const payloadBytes = Buffer.byteLength(serialized, 'utf8')
      const payloadHash = crypto
        .createHash('sha256')
        .update(serialized)
        .digest('hex')
        .slice(0, 16)

      // Identical payload already tripped the circuit breaker: stay silent until scanner has new content.
      if (trippedPayloadHash !== null && payloadHash === trippedPayloadHash) {
        return false
      }

      lastPersistAttemptMs = now
      try {
        await options.writeStorage(payload)
        consecutiveFailures = 0
        identicalPayloadFailures = 0
        backoffUntilMs = 0
        lastFailedHash = null
        trippedPayloadHash = null
        lastLoggedErrorMsg = null
        lastLoggedErrorMs = 0
        lastLoggedPermanent = false
        if (!cleanedLegacy) {
          cleanedLegacy = true
          options.cleanupLegacy?.()
        }
        return true
      } catch (err) {
        const errMsg = sanitizeStorageErrorMessage(err)
        const samePayload = lastFailedHash === payloadHash
        consecutiveFailures += 1
        identicalPayloadFailures = samePayload ? identicalPayloadFailures + 1 : 1
        lastFailedHash = payloadHash

        const isPermanent =
          PERMANENT_STORAGE_ERROR_RE.test(errMsg) ||
          identicalPayloadFailures >= maxIdenticalFailures
        const backoffMs = Math.min(
          maxBackoffMs,
          baseBackoffMs * 2 ** Math.min(10, Math.max(0, consecutiveFailures - 1))
        )
        backoffUntilMs = now + backoffMs

        if (isPermanent) {
          trippedPayloadHash = payloadHash
          // Do NOT call markDirty(): wait until scanner records genuinely new changes.
        } else {
          trippedPayloadHash = null
          options.markDirty()
        }

        const shouldLog =
          consecutiveFailures === 1 ||
          errMsg !== lastLoggedErrorMsg ||
          (isPermanent && !lastLoggedPermanent) ||
          now - lastLoggedErrorMs >= errorLogIntervalMs
        if (shouldLog) {
          lastLoggedErrorMsg = errMsg
          lastLoggedErrorMs = now
          lastLoggedPermanent = isPermanent
          const nextAction = isPermanent
            ? 'circuit open until data changes'
            : `retry in ${Math.round(backoffMs / 1000)}s`
          options.log(
            `${HISTORICAL_CACHE_STORAGE_KEY} persist failed (${payloadBytes}B, attempt ${consecutiveFailures}, ${nextAction}): ${errMsg}`
          )
        }
        return false
      }
    }
  }
}

export function createConcurrencyLimiter(maxConcurrency: number): <T>(
  fn: () => Promise<T>,
  priority?: number
) => Promise<T> {
  const limit = Math.max(1, Math.floor(maxConcurrency))
  let active = 0
  const queue: Array<{ priority: number; run: () => void }> = []

  const drain = (): void => {
    while (active < limit && queue.length > 0) {
      let bestIdx = 0
      for (let i = 1; i < queue.length; i++) {
        if (queue[i].priority > queue[bestIdx].priority) bestIdx = i
      }
      const [next] = queue.splice(bestIdx, 1)
      active++
      next.run()
    }
  }

  return function schedule<T>(fn: () => Promise<T>, priority = 0): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const run = () => {
        Promise.resolve()
          .then(fn)
          .then(resolve, reject)
          .finally(() => {
            active--
            drain()
          })
      }
      if (active < limit) {
        active++
        run()
      } else {
        queue.push({ priority, run })
      }
    })
  }
}

type ReadContextResult = HostResult<'workspace.readContext'>
type HistoryRow = HostResult<'agent.listSessions'>['sessions'][number]
type WorkspaceRow = KnownOrcaWorkspace & { hostId: string | null; mayRunAgents: boolean }

function isLocalWorkspace(workspace: WorkspaceRow): boolean {
  return !workspace.hostId || workspace.hostId === 'local'
}

function liveAgentKey(agent: OrcaLiveAgentInfo): string {
  if (agent.terminalId) return `terminal:${agent.terminalId}`
  return `session:${agent.workspaceId ?? ''}:${mapOrcaAgentKind(agent.agent) ?? ''}:${agent.sessionId ?? ''}`
}

function setHistoryRow(rows: Map<string, HistoryRow>, row: HistoryRow, disabled: ReadonlySet<AgentKind>): void {
  const provider = mapOrcaAgentKind(row.agent)
  if (!provider || disabled.has(provider) || !row.sessionId || row.hostId !== 'local') return
  const key = `${provider}:${row.sessionId}`
  if (!rows.has(key) || (rows.get(key)?.updatedAt ?? 0) <= row.updatedAt) rows.set(key, row)
}

const AGENT_ENABLE_SETTING: ReadonlyArray<readonly [AgentKind, string]> = [
  ['claude', 'enableClaude'],
  ['codex', 'enableCodex'],
  ['antigravity', 'enableAntigravity'],
  ['gemini', 'enableGemini']
]

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const disposables: Disposable[] = []
  const pricing = new PricingEngine()
  const quotas = new QuotaEngine(customQuotaEngineOptionsForTests ?? undefined)
  const scanner = new TranscriptScanner()
  let allTimeArchive: AllTimeArchiveV1 | null = null
  let allTimeFreezeInFlight: Promise<AllTimeArchiveV1> | null = null

  let pricingSyncHours = 6
  let livePollSeconds = 2
  let dailyBudgetUsd = 0
  let quotaAlertPercent = 85
  let shareWithPaired = true
  const share = new SharePublisher((line) => orca.log(line))
  let sharedAllTime: { at: number; payload: AllTimeStatsPayload } | null = null
  let timeZone: string | undefined
  let disabledAgents = new Set<AgentKind>()
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let pricingTimer: ReturnType<typeof setInterval> | null = null
  let quotaTimer: ReturnType<typeof setInterval> | null = null
  let allTimeFreezeTimer: ReturnType<typeof setInterval> | null = null
  let followSoleHost = true
  let shareTimer: ReturnType<typeof setInterval> | null = null
  let remotePollTimer: ReturnType<typeof setInterval> | null = null
  let hostOptionsTimer: ReturnType<typeof setInterval> | null = null
  let quotaWarmupTimer: ReturnType<typeof setTimeout> | null = null
  let statusDebounceTimer: ReturnType<typeof setTimeout> | null = null
  let stopped = false
  let refreshInFlight: Promise<DashboardSnapshot> | null = null
  let latestSnapshot: DashboardSnapshot | null = null
  let lastScannedSessions: SessionTranscriptState[] = []
  let currentLocale = 'zh-TW'
  let activePanelTab: ViewTab = 'live'
  let activePanelScope: ScopeMode = 'all'
  let activeLiveAgentKey: string | null = null

  let lastReadContext: ReadContextResult = null
  let contextRevision = 0
  let contextFromEvent = false
  let historyRows = new Map<string, HistoryRow>()
  let historyRequest: AbortController | null = null
  let lastHistoryRequestMs = 0
  let historyDone: Promise<void> = Promise.resolve()

  let botByWorkspacePath = new Map<string, string | null>()
  let botOwnershipExpiresAt = 0
  let botOwnershipInFlight: Promise<void> | null = null
  let botOwnershipPendingRefresh = false
  const botOwnershipAbort = new AbortController()
  let hadInitialWorkspaceList = false
  const seenLocalWorkspacePaths = new Set<string>()

  const runtime: WorkspaceRuntimeContext = {
    focusedId: null,
    focusedProject: null,
    focusedName: null,
    focusedBranch: null,
    focusedPath: null,
    knownWorkspaces: [],
    liveAgents: [],
    botByWorkspacePath,
    homeDir: scanner.getHomeDir(),
    orcaAppDirs: scanner.getOrcaAppDirs()
  }

  function mapsEqual(
    a: ReadonlyMap<string, string | null>,
    b: ReadonlyMap<string, string | null>
  ): boolean {
    if (a.size !== b.size) return false
    for (const [k, v] of a) {
      if (!b.has(k) || b.get(k) !== v) return false
    }
    return true
  }

  function refreshBotOwnershipInBackground(force = false): void {
    if (stopped || botOwnershipAbort.signal.aborted) return
    if (botOwnershipInFlight) {
      if (force) botOwnershipPendingRefresh = true
      return
    }
    const now = Date.now()
    if (!force && now < botOwnershipExpiresAt) return

    const run = (async () => {
      try {
        const runner = customWorktreePsRunner ?? runOrcaJson
        const payload = await runner(WORKTREE_PS_ARGS, botOwnershipAbort.signal, 1500)
        if (stopped || botOwnershipAbort.signal.aborted) return
        if (!payload || typeof payload !== 'object' || isOrcaCliErrorPayload(payload)) {
          botOwnershipExpiresAt = Date.now() + BOT_OWNERSHIP_TTL_MS
          return
        }
        const parsed = parseOrcaWorktreeBots(payload)
        const enriched = new Map<string, string | null>(parsed)
        for (const [normPath, botName] of parsed) {
          if (isUncPath(normPath)) continue
          const real = normalizeFsPath(normPath)
          const normReal = normalizeWorktreePathForBotMap(real)
          if (normReal && !enriched.has(normReal)) {
            enriched.set(normReal, botName)
          }
        }
        botOwnershipExpiresAt = Date.now() + BOT_OWNERSHIP_TTL_MS
        const changed = !mapsEqual(botByWorkspacePath, enriched)
        botByWorkspacePath = enriched
        runtime.botByWorkspacePath = enriched
        if (changed && !stopped && phase1Done) {
          await publishSnapshot(false)
        }
      } catch {
        if (!stopped && !botOwnershipAbort.signal.aborted) {
          botOwnershipExpiresAt = Date.now() + BOT_OWNERSHIP_TTL_MS
        }
      }
    })()

    botOwnershipInFlight = run
    void run.finally(() => {
      if (botOwnershipInFlight === run) {
        botOwnershipInFlight = null
        if (botOwnershipPendingRefresh && !stopped && !botOwnershipAbort.signal.aborted) {
          botOwnershipPendingRefresh = false
          refreshBotOwnershipInBackground(true)
        }
      }
    })
  }

  const tabTitlesByWorkspace = new Map<string, { expiresAt: number; titles: Promise<Map<string, string>> }>()
  const tabTitlesAbort = new AbortController()
  const scheduleTabTitleRead = createConcurrencyLimiter(MAX_TAB_TITLE_CONCURRENCY)
  function readTabTitles(workspace: WorkspaceRow, isFocused = false): Promise<Map<string, string>> {
    if (stopped || tabTitlesAbort.signal.aborted) return Promise.resolve(new Map<string, string>())
    const cached = tabTitlesByWorkspace.get(workspace.id)
    const now = Date.now()
    if (cached && cached.expiresAt > now) return cached.titles
    // Host terminal titles describe the pane. Orca's public layout also exposes the tab label.
    const titles = scheduleTabTitleRead(async () => {
      if (stopped || tabTitlesAbort.signal.aborted) return new Map<string, string>()
      return await runOrcaJson([
        'terminal', 'list', '--environment', 'local', '--worktree', `path:${workspace.path}`,
        '--include-visual-layouts', '--limit', '50', '--json'
      ], tabTitlesAbort.signal, 1000).then(parseOrcaTabTitles).catch(() => new Map<string, string>())
    }, isFocused ? 1 : 0)
    tabTitlesByWorkspace.set(workspace.id, { expiresAt: now + 15_000, titles })
    return titles
  }

  let workspaceListCache: WorkspaceRow[] = []
  let lastWorkspaceListMs = 0

  function isLiveAgentDisabled(agent: OrcaLiveAgentInfo): boolean {
    const kind = liveAgentKind(agent)
    return kind !== null && disabledAgents.has(kind)
  }

  /** Every date in the worker is counted in local time, and the worker is a process of its own. */
  function setTimeZone(next: string | undefined): void {
    if (next === timeZone) return
    timeZone = next
    process.env.TZ = next ?? SYSTEM_TZ
    sharedAllTime = null
  }

  async function loadSettings(): Promise<void> {
    try {
      const all = await orca.settings.get()
      const syncH = Number(all.pricingSyncHours)
      if (Number.isFinite(syncH) && syncH >= 1 && syncH <= 24) {
        pricingSyncHours = Math.round(syncH)
      }
      const pollS = Number(all.livePollSeconds)
      if (Number.isFinite(pollS) && pollS >= 1 && pollS <= 10) {
        livePollSeconds = Math.round(pollS)
      }
      const budget = Number(all.dailyBudgetUsd)
      if (Number.isFinite(budget) && budget >= 0 && budget <= 10000) {
        dailyBudgetUsd = budget
      }
      const quotaPct = Number(all.quotaAlertPercent)
      if (Number.isFinite(quotaPct) && quotaPct >= 0 && quotaPct <= 100) {
        quotaAlertPercent = Math.round(quotaPct)
      }
      shareWithPaired = all.shareWithPairedComputers !== false
      if (!shareWithPaired) share.clear()
      setTimeZone(all.timeZone === 'Asia/Shanghai' ? all.timeZone : undefined)
      const disabled = new Set<AgentKind>()
      for (const [agent, key] of AGENT_ENABLE_SETTING) {
        if (all[key] === false) disabled.add(agent)
      }
      disabledAgents = disabled
      runtime.disabledAgents = disabled
      scanner.setDisabledAgents(disabled)
      quotas.setDisabledProviders(
        [...disabled].filter((a): a is 'claude' | 'codex' | 'antigravity' => a === 'claude' || a === 'codex' || a === 'antigravity')
      )
    } catch {
      // Use defaults if settings:own unavailable
    }
  }

  function resolveFocusedWorkspace(): void {
    const ctx = lastReadContext
    const branch = stripGitRefPrefix(ctx?.branch)
    const candidates = ctx && !ctx.workspaceId
      ? workspaceListCache.filter((w) => w.name === ctx.displayName && stripGitRefPrefix(w.branch) === branch)
      : []
    const workspace = ctx?.workspaceId
      ? workspaceListCache.find((w) => w.id === ctx.workspaceId && isLocalWorkspace(w))
      : candidates.length === 1 && isLocalWorkspace(candidates[0]) ? candidates[0] : undefined
    runtime.focusedId = workspace?.id ?? ctx?.workspaceId ?? null
    runtime.focusedProject = workspace?.project ?? null
    runtime.focusedName = workspace?.name ?? ctx?.displayName ?? null
    runtime.focusedBranch = stripGitRefPrefix(workspace?.branch) ?? branch
    runtime.focusedPath = workspace?.path ?? null
  }

  async function refreshWorkspaces(): Promise<void> {
    if (stopped || !orca.host.has('workspace.list')) return
    const result = await orca.host.call('workspace.list', { includeStatus: true })
    if (stopped) return
    const next = new Map(result.truncated ? workspaceListCache.map((w) => [w.id, w]) : [])
    for (const w of result.workspaces) {
      next.set(w.id, {
        id: w.id,
        name: w.name,
        branch: w.branch,
        path: w.path,
        project: w.project || path.basename(w.path),
        hostId: w.hostId,
        mayRunAgents: Boolean(w.status && (
          w.status.terminalCount > 0 ||
          w.status.state === 'working' || w.status.state === 'permission' || w.status.state === 'active'
        ))
      })
    }
    const removedWorkspaces = workspaceListCache.filter((w) => !next.has(w.id))
    const removedIds = new Set(removedWorkspaces.map((w) => w.id))
    for (const removed of removedWorkspaces) {
      const norm = normalizeWorktreePathForBotMap(removed.path)
      if (norm) seenLocalWorkspacePaths.delete(norm)
    }
    workspaceListCache = [...next.values()]
    runtime.knownWorkspaces = workspaceListCache.filter(isLocalWorkspace)
    scanner.setKnownWorkspacePaths(runtime.knownWorkspaces.map((w) => w.path))
    let hasUnknownLocalWorkspace = false
    for (const w of runtime.knownWorkspaces) {
      const norm = normalizeWorktreePathForBotMap(w.path)
      if (!norm) continue
      if (hadInitialWorkspaceList && !seenLocalWorkspacePaths.has(norm)) {
        hasUnknownLocalWorkspace = true
      }
      seenLocalWorkspacePaths.add(norm)
    }
    hadInitialWorkspaceList = true
    if (hasUnknownLocalWorkspace || Date.now() >= botOwnershipExpiresAt) {
      refreshBotOwnershipInBackground(hasUnknownLocalWorkspace)
    }
    const remoteIds = new Set(workspaceListCache.filter((w) => !isLocalWorkspace(w)).map((w) => w.id))
    runtime.liveAgents = runtime.liveAgents.filter((a) =>
      !a.workspaceId || (!remoteIds.has(a.workspaceId) && !removedIds.has(a.workspaceId))
    )
  }

  async function refreshWorkspaceAndAgents(forceList = false): Promise<void> {
    if (stopped) return
    const now = Date.now()
    const refreshRoster = forceList || now - lastWorkspaceListMs >= 15_000
    if (refreshRoster) {
      lastWorkspaceListMs = now
      try {
        await refreshWorkspaces()
      } catch (err) {
        if (!stopped) share.log(`workspace.list failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    if (stopped) return

    const revision = contextRevision
    try {
      // workspace.changed supplies the current context, including when focus is cleared.
      if (!contextFromEvent && orca.host.has('workspace.readContext')) {
        const context = await orca.host.call('workspace.readContext', {})
        if (stopped) return
        if (revision === contextRevision) lastReadContext = context
      }
    } catch (err) {
      if (!stopped) share.log(`workspace.readContext failed: ${err instanceof Error ? err.message : String(err)}`)
    }
    resolveFocusedWorkspace()
    if (stopped || revision !== contextRevision || !orca.host.has('agents.list')) return

    const context = lastReadContext
    const focusedId = runtime.focusedId ?? undefined
    const focused = workspaceListCache.find((w) => w.id === focusedId)
    const previous = runtime.liveAgents
    const previousByKey = new Map(previous.map((agent) => [liveAgentKey(agent), agent]))
    const canListByWorkspace = orca.api.major > 1 || (orca.api.major === 1 && orca.api.minor >= 10)
    const backgroundIds = new Set(previous
      .filter((a) => a.workspaceId !== focusedId && a.state !== 'done')
      .map((a) => a.workspaceId))
    const background = workspaceListCache.filter((w) => isLocalWorkspace(w) && backgroundIds.has(w.id))

    async function readAgents(
      workspace: WorkspaceRow | undefined,
      isFocused: boolean
    ): Promise<{ workspaceId?: string; agents: OrcaLiveAgentInfo[] } | null> {
      if (stopped) return null
      const workspaceId = workspace?.id ?? (isFocused ? focusedId : undefined)
      try {
        const response = await orca.host.call('agents.list', canListByWorkspace && workspaceId
          ? { workspaceId }
          : {})
        if (stopped) return null
        const terminals = isFocused
          ? context?.terminals
          : response.agents.some((a) => a.terminalId)
            ? (await readTerminals(workspaceId))?.terminals
            : undefined
        if (stopped) return null
        const terminalTitles = new Map((terminals ?? []).map((terminal) => [terminal.id, terminal.title]))
        const tabTitles = workspace && response.agents.some((a) => a.terminalId)
          ? await readTabTitles(workspace, isFocused)
          : undefined
        if (stopped) return null
        const agents: OrcaLiveAgentInfo[] = []
        for (const a of response.agents) {
          if (!a.terminalId && (!a.sessionId || !mapOrcaAgentKind(a.agent))) continue
          const raw = { ...a, workspaceId, workspacePath: workspace?.path ?? null }
          const cached = previousByKey.get(liveAgentKey(raw))
          const sameTurn = cached && cached.workspaceId === workspaceId &&
            cached.stateStartedAt === a.stateStartedAt && cached.state === a.state &&
            mapOrcaAgentKind(cached.agent) === mapOrcaAgentKind(a.agent)
          const sessionId = a.sessionId === undefined && sameTurn ? cached.sessionId : a.sessionId
          const prev = cached?.sessionId === sessionId && cached?.workspaceId === workspaceId
            ? cached
            : undefined
          const staleState = prev && prev.stateStartedAt > a.stateStartedAt
          const terminalTitle = a.terminalId ? tabTitles?.get(a.terminalId) ?? terminalTitles.get(a.terminalId) : undefined
          agents.push({
            ...raw,
            sessionId,
            title: terminalTitle && !isGenericTerminalTabLabel(terminalTitle)
              ? terminalTitle
              : a.title ?? prev?.title ?? terminalTitle ?? null,
            agent: a.agent ?? prev?.agent ?? null,
            state: staleState ? prev.state : a.state,
            stateStartedAt: staleState ? prev.stateStartedAt : a.stateStartedAt
          })
        }
        return { workspaceId, agents }
      } catch (err) {
        if (!stopped) share.log(`agents.list failed: ${err instanceof Error ? err.message : String(err)}`)
        return null
      }
    }

    async function readTerminals(workspaceId?: string): Promise<HostResult<'terminal.list'> | null> {
      if (stopped || !workspaceId || !orca.host.has('terminal.list')) return null
      return await orca.host.call('terminal.list', { workspaceId }).catch(() => null)
    }

    const runningHistoryWorkspaces = new Set([...historyRows.values()]
      .filter((row) => row.running).map((row) => row.workspaceId))
    const backgroundToList = canListByWorkspace && refreshRoster
      ? workspaceListCache.filter((w) => w.id !== focusedId && isLocalWorkspace(w) &&
        (w.mayRunAgents || backgroundIds.has(w.id) || runningHistoryWorkspaces.has(w.id)))
      : []
    const rosters = await Promise.all([
      focused && isLocalWorkspace(focused) ? readAgents(focused, true) : Promise.resolve(null),
      ...backgroundToList.map((w) => readAgents(w, false))
    ])
    const validatedBackground = new Map(await Promise.all(
      background.filter((w) => (!canListByWorkspace || refreshRoster) && !rosters.some((r) => r?.workspaceId === w.id))
        .map(async (w) => [w.id, await readTerminals(w.id)] as const)
    ))
    if (revision !== contextRevision) return

    const next = new Map<string, OrcaLiveAgentInfo>()
    for (const roster of rosters) {
      for (const agent of roster?.agents ?? []) {
        const key = liveAgentKey(agent)
        if (!next.has(key)) next.set(key, agent)
      }
    }
    const staleDoneCutoff = now - 15 * 60_000
    for (const prev of previous) {
      const key = liveAgentKey(prev)
      if (next.has(key) || (prev.state === 'done' && prev.stateStartedAt < staleDoneCutoff)) continue
      if (rosters.some((r) => r && r.workspaceId === prev.workspaceId)) continue
      const roster = prev.workspaceId ? validatedBackground.get(prev.workspaceId) : undefined
      const terminal = roster?.terminals.find((t) => t.id === prev.terminalId)
      if (prev.terminalId && roster && !roster.truncated && !terminal) continue
      next.set(key, terminal?.title && !isGenericTerminalTabLabel(terminal.title)
        ? { ...prev, title: terminal.title }
        : prev)
    }
    // Preserve status updates that arrived after the roster request began.
    for (const current of runtime.liveAgents) {
      const key = liveAgentKey(current)
      const fresh = next.get(key)
      if (current !== previousByKey.get(key) && (!fresh || fresh.stateStartedAt <= current.stateStartedAt)) {
        next.set(key, current)
      }
    }
    runtime.liveAgents = [...next.values()].filter((a) => !isLiveAgentDisabled(a))
    scanner.recordObservedOrcaAgents(runtime.liveAgents, now)
  }

  function refreshHistory(force = false): Promise<void> {
    const now = Date.now()
    if (stopped || historyRequest || (!force && now - lastHistoryRequestMs < 30_000)) return historyDone
    if (!orca.host.has('agent.listSessions') || ALL_AGENTS.every((a) => disabledAgents.has(a))) {
      // Nothing to look up when every agent is switched off.
      historyRows.clear()
      return historyDone
    }
    lastHistoryRequestMs = now
    const request = new AbortController()
    historyRequest = request
    const timeout = setTimeout(() => request.abort(), 5_000)
    const workspaceId = runtime.focusedPath ? runtime.focusedId : null
    const publishRows = (rows: Map<string, HistoryRow>) => {
      // Settings may change while a request is in flight: filter by the settings valid right now.
      const enabledRows = [...rows].filter(([, row]) => {
        const kind = mapOrcaAgentKind(row.agent)
        return !(kind && disabledAgents.has(kind))
      })
      historyRows = new Map(enabledRows.sort(([, a], [, b]) =>
        Number(Boolean(workspaceId && b.workspaceId === workspaceId)) -
        Number(Boolean(workspaceId && a.workspaceId === workspaceId)) ||
        b.updatedAt - a.updatedAt
      ).slice(0, 400))
    }
    historyDone = (async () => {
      try {
        const global = await orca.host.call('agent.listSessions', { limit: 200 }, { signal: request.signal })
        if (stopped || request.signal.aborted) return
        const rows = global.truncated ? new Map(historyRows) : new Map<string, HistoryRow>()
        for (const row of global.sessions) setHistoryRow(rows, row, disabledAgents)
        // The history endpoint may truncate and provides no pagination. Cache a bounded
        // recent metadata index alongside the transcript scanner's independent history.
        publishRows(rows)
        if (global.truncated && workspaceId) {
          const scoped = await orca.host.call('agent.listSessions', { workspaceId, limit: 200 }, { signal: request.signal })
          if (stopped || request.signal.aborted) return
          for (const row of scoped.sessions) setHistoryRow(rows, row, disabledAgents)
          publishRows(rows)
        }
      } catch (err) {
        if (stopped || request.signal.aborted) return
        if (err instanceof Error && 'code' in err &&
          (err.code === 'capability_denied' || err.code === 'consent_required' || err.code === 'not_permitted')) {
          historyRows.clear()
        }
        share.log(`agent.listSessions failed: ${err instanceof Error ? err.message : String(err)}`)
      } finally {
        clearTimeout(timeout)
        if (historyRequest === request) historyRequest = null
      }
    })()
    return historyDone
  }

  function getSessionIndex(local = scanner.getJournalIndex()): JournalIndex {
    const byNativeId = new Map(local.byNativeId)
    const workspaces = new Map(workspaceListCache.filter(isLocalWorkspace).map((w) => [w.id, w.path]))
    function add(sessionId: string, agent: string | null, title: string | null, workspacePath: string | null, updatedAt: number) {
      const provider = mapOrcaAgentKind(agent)
      if (!provider) return
      const key = `${provider}:${sessionId}`
      const previous = byNativeId.get(key)
      byNativeId.set(key, {
        provider,
        title: cleanConversationTitle(title) ?? previous?.title ?? null,
        workspacePath: workspacePath ?? previous?.workspacePath ?? null,
        updatedAt: Math.max(updatedAt, previous?.updatedAt ?? 0),
        model: null
      })
    }
    for (const row of historyRows.values()) {
      add(row.sessionId, row.agent, row.title, row.workspaceId ? workspaces.get(row.workspaceId) ?? null : null, row.updatedAt)
    }
    for (const agent of runtime.liveAgents) {
      if (agent.sessionId) {
        const title = isGenericTerminalTabLabel(agent.title) ? null : agent.title
        add(agent.sessionId, agent.agent, title, agent.workspacePath ?? null, agent.stateStartedAt)
      }
    }
    return { ...local, byNativeId }
  }

  let pricingSyncPromise: Promise<void> | null = null
  function syncPricingAndPersist(): Promise<void> {
    const run = (async () => {
      const status = await pricing.syncOnline(5000)
      if (stopped) return
      if (status.source === 'online') {
        const cat = pricing.toStorableCatalog()
        if (cat && !stopped) {
          try {
            await orca.storage.set(PRICING_STORAGE_KEY, cat as unknown as import('orca/worker').JsonValue)
          } catch {
            // Ignore storage write error
          }
        }
      }
    })()
    pricingSyncPromise = run
    void run.finally(() => {
      if (pricingSyncPromise === run) pricingSyncPromise = null
    })
    return run
  }

  let quotaPersistChain: Promise<void> = Promise.resolve()
  function persistQuotaCache(): Promise<void> {
    const write = quotaPersistChain.then(async () => {
      if (stopped) return
      try {
        const cached = quotas.hasActiveProviders() ? quotas.toStorableCache() : null
        if (cached) {
          await orca.storage.set(QUOTAS_STORAGE_KEY, cached as unknown as import('orca/worker').JsonValue)
        } else {
          // Every quota provider is off: no quota data (accounts, e-mails) may stay on disk.
          await orca.storage.delete(QUOTAS_STORAGE_KEY)
        }
      } catch {
        // Ignore storage write error
      }
    })
    quotaPersistChain = write
    return write
  }

  function clearQuotaWarmupTimer(): void {
    if (quotaWarmupTimer) {
      clearTimeout(quotaWarmupTimer)
      quotaWarmupTimer = null
    }
  }

  function syncQuotaWarmupTimer(): void {
    clearQuotaWarmupTimer()
    if (stopped) return
    const delayMs = quotas.getNextWarmupDelayMs()
    if (delayMs === null) return
    quotaWarmupTimer = setTimeout(() => {
      quotaWarmupTimer = null
      if (stopped) return
      void refreshQuotasAndPersist(false).then(() => {
        if (!stopped && phase1Done) void computeAndPublish(false, { hotOnly: phase2Running })
      })
    }, delayMs)
  }

  let quotaRefreshPromise: Promise<QuotasSnapshot> | null = null
  function refreshQuotasAndPersist(force = false): Promise<QuotasSnapshot> {
    clearQuotaWarmupTimer()
    const run = (async () => {
      const snap = await quotas.refresh(force, undefined, lastScannedSessions, pricing)
      if (!stopped && snap.source === 'live') await persistQuotaCache()
      if (!stopped) syncQuotaWarmupTimer()
      return snap
    })()
    quotaRefreshPromise = run
    void run.finally(() => {
      if (quotaRefreshPromise === run) quotaRefreshPromise = null
    })
    return run
  }

  let histPersistChain: Promise<void> = Promise.resolve()
  const histPersister = createHistoricalCachePersister({
    hasDirty: () => scanner.hasDirtyHistoricalCache(),
    consumeSnapshot: (now) => scanner.consumeHistoricalCacheSnapshot(now),
    markDirty: () => scanner.markHistoricalCacheDirty(),
    writeStorage: async (payload) => {
      await orca.storage.set(
        HISTORICAL_CACHE_STORAGE_KEY,
        payload as import('orca/worker').JsonValue
      )
    },
    cleanupLegacy: () => {
      void orca.storage.delete(LEGACY_HISTORICAL_CACHE_STORAGE_KEY).catch(() => {
        // Ignore missing legacy v6 cache key or transient delete failure
      })
    },
    log: (msg) => {
      if (!stopped) share.log(msg)
    }
  })
  function flushHistoricalCache(force = false, allowWhenStopped = false): Promise<void> {
    const write = histPersistChain.then(async () => {
      if (stopped && !allowWhenStopped) return
      if (!force && phase2Running) return
      await histPersister.flush(force)
    })
    histPersistChain = write
    return write
  }

  const remoteHost = new RemoteHostView(() => {
    if (stopped) return
    const snap = getViewSnapshot()
    try {
      orca.panels.post('dashboard.updated', snap)
    } catch {
      // Ignore if no panels are open
    }
    scheduleStatusBarUpdate(snap)
  }, customRemoteHostRunner ?? undefined)

  /** The snapshot the panel shows: the selected remote host's, or this machine's. */
  function getViewSnapshot(): DashboardSnapshot {
    if (!remoteHost.isRemote) return remoteHost.decorate(latestSnapshot ?? buildSnapshotFromCurrentState())
    // Until the first answer the panel shows only the connection state, never this machine's numbers.
    const empty = (): DashboardSnapshot =>
      buildDashboardSnapshot([], { byNativeId: new Map(), accountHomes: new Map() }, pricing, {
        ...runtime,
        focusedId: null,
        focusedProject: null,
        focusedName: null,
        focusedBranch: null,
        focusedPath: null,
        knownWorkspaces: [],
        liveAgents: []
      }, 0)
    return sanitizeJsonValue(remoteHost.decorate(remoteHost.current ?? empty()))
  }

  async function updateStatusBar(snap: DashboardSnapshot): Promise<void> {
    if (stopped || !orca.host.has('statusBar.update')) return
    const hostName = remoteHost.hostName
    if (hostName !== null) {
      if (!remoteHost.current) {
        const state = remoteHost.getState()
        try {
          await orca.host.call('statusBar.update', {
            id: 'summary',
            text: `${hostName} · —`,
            icon: 'activity',
            tone: state.status === 'error' ? 'warning' : 'neutral',
            tooltip: formatHostNotice(state, getMessages(currentLocale)) ?? hostName,
            visible: true
          })
        } catch {
          // Ignore on headless or unsupported surface
        }
        return
      }
      snap = remoteHost.current
    }
    const quotaAlert = evaluateStatusBarQuotaAlert(snap.quotas, quotaAlertPercent)
    const msg = getMessages(currentLocale)
    const dayTokens = snap.periods.all.day.tokens
    const anyWorking = snap.live.tps.liveTps > 0 || snap.live.agents.some((a) => a.state === 'working')
    const tpsVal = anyWorking ? snap.live.tps.liveTps : snap.periods.all.day.tps.avgTps
    const tokStr = formatTokens(dayTokens.total)
    const costStr = formatCostDisplay(dayTokens)
    const costTip = getCostDisplayTooltip(dayTokens, msg)
    const tpsPart = tpsVal > 0 ? `${tpsVal.toFixed(1)} tok/s · ` : ''
    const text = `${hostName !== null ? `${hostName} · ` : ''}${tpsPart}${tokStr} (${costStr})${quotaAlert.suffix}`

    const activeModels = snap.live.agents
      .slice(0, 3)
      .map((a) => `${a.providerLabel} ${a.modelLabel} (${msg.states[a.state]})`)
      .join(' | ')
    const tooltipLines = [`${msg.appTitle} — ${msg.tabs.day}: ${tokStr} tok · ${costStr}`]
    const hostNotice = hostName !== null ? formatHostNotice(remoteHost.getState(), msg) : null
    if (hostNotice) tooltipLines.push(hostNotice)
    if (costTip) tooltipLines.push(costTip)
    if (activeModels) tooltipLines.push(activeModels)
    if (quotaAlert.summaryParts.length > 0) {
      tooltipLines.push(`${msg.navShort.quotas}: ${quotaAlert.summaryParts.join(' · ')}`)
    }
    const tooltip = tooltipLines.join('\n')

    const budgetExceeded =
      dailyBudgetUsd > 0 && !dayTokens.costUnavailable && dayTokens.costUsd >= dailyBudgetUsd
    const tone: 'neutral' | 'accent' | 'warning' | 'danger' =
      budgetExceeded || quotaAlert.severity === 'crit'
        ? 'danger'
        : quotaAlert.severity === 'warn'
          ? 'warning'
          : anyWorking
            ? 'accent'
            : 'neutral'

    try {
      await orca.host.call('statusBar.update', {
        id: 'summary',
        text,
        icon: anyWorking ? 'zap' : 'activity',
        tone,
        tooltip,
        visible: true
      })
    } catch {
      // Ignore on headless or unsupported surface
    }
  }

  let phase1Done = false
  let phase1Promise: Promise<DashboardSnapshot | null> | null = null
  let initialWorkspacesReady: Promise<void> | null = null
  let resolveInitialWorkspaces: (() => void) | null = null
  let phase2Running = false
  let phase2Promise: Promise<void> | null = null
  let backfillGeneration = 0
  /** False until a scan has read every transcript; the freeze must not run on less. */
  let fullScanDone = false

  function buildSnapshotFromCurrentState(now = Date.now()): DashboardSnapshot {
    scanner.recordObservedOrcaAgents(runtime.liveAgents, now)
    const sessions = scanner.getSessions()
    lastScannedSessions = sessions
    const journal = getSessionIndex()
    const snap = buildDashboardSnapshot(sessions, journal, pricing, runtime, now)
    snap.quotas = {
      ...quotas.getSnapshot(sessions, pricing, now),
      alertPercent: quotaAlertPercent
    }
    snap.disabledAgents = [...disabledAgents]
    if (timeZone) snap.timeZone = timeZone
    const bounded = boundDashboardSnapshotForIpc(snap)
    latestSnapshot = bounded
    return bounded
  }

  function scheduleStatusBarUpdate(snap: DashboardSnapshot): void {
    setImmediate(() => {
      if (stopped) return
      void updateStatusBar(snap).catch(() => {
        // Ignore status bar update failure
      })
    })
  }

  async function publishSnapshot(forceHistFlush: boolean): Promise<DashboardSnapshot> {
    const snap = buildSnapshotFromCurrentState()
    if (stopped) return snap
    if (!remoteHost.isRemote) {
      try {
        orca.panels.post('dashboard.updated', remoteHost.decorate(snap))
      } catch {
        // Ignore if no panels are open
      }
      scheduleStatusBarUpdate(snap)
    }
    if (!stopped) {
      void flushHistoricalCache(forceHistFlush).catch(() => {
        // Ignore background historical cache flush failure
      })
    }
    return snap
  }

  async function runStartupPhase2(gen: number): Promise<void> {
    if (stopped || gen !== backfillGeneration) return
    phase2Running = true
    try {
      await scanner.scanAsync({
        reuseDiscovery: true,
        sortNewestFirst: true,
        shouldStop: () => stopped || gen !== backfillGeneration,
        yieldBudgetMs: SCAN_YIELD_BUDGET_MS,
        maxBytesPerSlice: SCAN_SLICE_BYTES,
        progressIntervalMs: BACKFILL_PROGRESS_INTERVAL_MS,
        onProgress: async () => {
          if (stopped || gen !== backfillGeneration) return
          await publishSnapshot(true)
        }
      })
      if (stopped || gen !== backfillGeneration) return
      await publishSnapshot(true)
      if (stopped || gen !== backfillGeneration) return
      fullScanDone = true
      runScheduledFreeze()
    } catch (err) {
      if (!stopped) {
        share.log(`background backfill failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    } finally {
      if (gen === backfillGeneration) {
        phase2Running = false
      }
    }
  }

  async function runStartupPhase1(): Promise<DashboardSnapshot | null> {
    const startupGen = backfillGeneration
    try {
      if (stopped || backfillGeneration !== startupGen) return null
      await refreshWorkspaceAndAgents(true)
      resolveInitialWorkspaces?.()
      resolveInitialWorkspaces = null
      if (stopped || backfillGeneration !== startupGen) return null
      refreshHistory(true)
      const now = Date.now()
      await scanner.scanAsync({
        forceFullDiscovery: true,
        now,
        minMtimeMs: now - HOT_PASS_WINDOW_MS,
        sortNewestFirst: true,
        shouldStop: () => stopped || backfillGeneration !== startupGen,
        yieldBudgetMs: SCAN_YIELD_BUDGET_MS,
        maxBytesPerSlice: SCAN_SLICE_BYTES
      })
      if (stopped || backfillGeneration !== startupGen) return latestSnapshot
      const botMapAtPublish = runtime.botByWorkspacePath
      let snap = await publishSnapshot(false)
      phase1Done = true
      if (!stopped && runtime.botByWorkspacePath !== botMapAtPublish) {
        snap = await publishSnapshot(false)
      }
      if (!stopped && backfillGeneration === startupGen) {
        phase2Promise = runStartupPhase2(startupGen)
      }
      return snap
    } catch (err) {
      if (!stopped) {
        share.log(`startup hot scan failed: ${err instanceof Error ? err.message : String(err)}`)
      }
      return latestSnapshot
    } finally {
      resolveInitialWorkspaces?.()
      resolveInitialWorkspaces = null
      phase1Done = true
    }
  }

  async function computeAndPublish(
    forceFullScan = false,
    options?: { hotOnly?: boolean }
  ): Promise<DashboardSnapshot> {
    if (stopped) return latestSnapshot ?? buildSnapshotFromCurrentState()
    if (refreshInFlight) {
      if (!forceFullScan) return refreshInFlight
      return await refreshInFlight.then((snap) =>
        stopped ? snap : computeAndPublish(true, options)
      )
    }
    const run = (async () => {
      let effectiveHotOnly = Boolean(options?.hotOnly)
      if (!effectiveHotOnly) {
        if (forceFullScan) {
          backfillGeneration++
          phase2Running = false
          fullScanDone = false
          await Promise.allSettled(
            [phase1Promise, phase2Promise].filter((p): p is Promise<unknown> => p !== null)
          )
        } else {
          if (!phase1Done && phase1Promise) {
            await phase1Promise
          }
          if (phase2Running) {
            effectiveHotOnly = true
          }
        }
      }
      if (stopped) return latestSnapshot ?? buildSnapshotFromCurrentState()
      const runGen = backfillGeneration
      await refreshWorkspaceAndAgents(forceFullScan)
      if (stopped || (!effectiveHotOnly && backfillGeneration !== runGen)) {
        return latestSnapshot ?? buildSnapshotFromCurrentState()
      }
      const now = Date.now()
      await scanner.scanAsync({
        forceFullDiscovery: forceFullScan,
        now,
        minMtimeMs: effectiveHotOnly ? now - HOT_PASS_WINDOW_MS : undefined,
        sortNewestFirst: true,
        shouldStop: () => stopped || (!effectiveHotOnly && backfillGeneration !== runGen),
        yieldBudgetMs: SCAN_YIELD_BUDGET_MS,
        maxBytesPerSlice: SCAN_SLICE_BYTES
      })
      if (stopped || (!effectiveHotOnly && backfillGeneration !== runGen)) {
        return latestSnapshot ?? buildSnapshotFromCurrentState()
      }
      refreshHistory(forceFullScan)
      const snap = await publishSnapshot(false)
      if (!effectiveHotOnly && backfillGeneration === runGen) fullScanDone = true
      return snap
    })()

    refreshInFlight = run
    try {
      return await run
    } finally {
      if (refreshInFlight === run) {
        refreshInFlight = null
      }
    }
  }

  function scheduleTimers(): void {
    if (pollTimer) clearInterval(pollTimer)
    if (pricingTimer) clearInterval(pricingTimer)
    if (quotaTimer) clearInterval(quotaTimer)
    if (stopped) return

    pollTimer = setInterval(() => {
      if (stopped || !phase1Done) return
      if (phase2Running) {
        if (!refreshInFlight) void computeAndPublish(false, { hotOnly: true })
      } else {
        void computeAndPublish(false)
      }
    }, Math.max(1, livePollSeconds) * 1000)

    pricingTimer = setInterval(() => {
      if (!stopped && pricing.needsSync(pricingSyncHours)) {
        void syncPricingAndPersist().then(() => {
          if (!stopped) void computeAndPublish(false, { hotOnly: phase2Running })
        })
      }
    }, 15 * 60_000)

    quotaTimer = setInterval(() => {
      if (!stopped && quotas.needsRefresh()) {
        void refreshQuotasAndPersist(false).then(() => {
          if (!stopped) void computeAndPublish(false, { hotOnly: phase2Running })
        })
      }
    }, 60_000)
  }

  await loadSettings()

  let hadQuotaCache = false
  try {
    const [cachedPricing, cachedHist, cachedQuotas, savedLocale, cachedAllTime, savedHost] = await Promise.all([
      orca.storage.get(PRICING_STORAGE_KEY),
      orca.storage.get(HISTORICAL_CACHE_STORAGE_KEY),
      orca.storage.get(QUOTAS_STORAGE_KEY),
      orca.storage.get(LOCALE_STORAGE_KEY),
      orca.storage.get(ALL_TIME_ARCHIVE_STORAGE_KEY),
      orca.storage.get(VIEW_HOST_STORAGE_KEY)
    ])
    if (typeof savedHost === 'string' && savedHost) {
      followSoleHost = false
      if (savedHost !== LOCAL_HOST_CHOICE) remoteHost.select(savedHost)
    }
    if (cachedPricing) pricing.loadFromCache(cachedPricing)
    if (cachedHist) scanner.hydrateHistoricalCache(cachedHist)
    if (cachedQuotas) quotas.loadFromCache(cachedQuotas)
    if (cachedAllTime) allTimeArchive = parseAllTimeArchive(cachedAllTime)
    hadQuotaCache = Boolean(cachedQuotas)
    if (typeof savedLocale === 'string' && savedLocale.trim()) {
      currentLocale = savedLocale.trim()
    }
  } catch {
    // Proceed cleanly on cold start
  }

  const toAllTimeSessionInputs = (rawSessions: readonly SessionTranscriptState[]): AllTimeSessionInput[] => {
    const focusedPathNorm = runtime.focusedPath ? normalizeFsPath(runtime.focusedPath) : null
    return rawSessions.map((state) => {
      const cwdNorm = state.cwd ? normalizeFsPath(state.cwd) : null
      const matchedWs = cwdNorm
        ? runtime.knownWorkspaces.find((w) => {
            if (!w.path) return false
            const wp = normalizeFsPath(w.path)
            return cwdNorm === wp || cwdNorm.startsWith(`${wp}/`)
          })
        : undefined
      const projectLabel = matchedWs
        ? matchedWs.project && matchedWs.name && matchedWs.project !== matchedWs.name
          ? `${matchedWs.project} / ${matchedWs.name}`
          : matchedWs.project || matchedWs.name || 'Global'
        : state.cwd
          ? path.basename(state.cwd) || 'Global'
          : 'Global'
      const projectKey = projectLabel.toLowerCase()
      const inWorktree = Boolean(
        focusedPathNorm &&
          cwdNorm &&
          (cwdNorm === focusedPathNorm || cwdNorm.startsWith(`${focusedPathNorm}/`))
      )
      const provKind = state.sourceDirKind
      const provenance =
        provKind === 'external-app'
          ? 'external'
          : provKind === 'shared-cli'
            ? 'cli'
            : 'orca'
      const fallbackModelLabel =
        state.model ||
        (state.agent === 'claude'
          ? 'Claude'
          : state.agent === 'codex'
            ? 'Codex'
            : state.agent === 'antigravity'
              ? 'Antigravity'
              : 'Gemini')
      return {
        state,
        projectKey,
        projectLabel,
        botKey: '__manual__',
        botLabel: 'Manual workspace',
        botIsManual: true,
        provenance,
        inWorktree,
        fallbackModelLabel
      }
    })
  }

  const ensureAllTimeArchive = async (forceFreeze = false): Promise<AllTimeArchiveV1> => {
    const now = Date.now()
    if (!forceFreeze && allTimeArchive && !shouldRunScheduledFreeze(allTimeArchive, now)) {
      return allTimeArchive
    }
    if (allTimeFreezeInFlight) return allTimeFreezeInFlight
    const deepScan = needsDeepScanForFreeze(allTimeArchive, 65, now)
    // Frozen days are never read again, so wait for the startup backfill. Until then the days
    // after the old boundary are still counted from the transcripts.
    if (allTimeArchive && !deepScan && !fullScanDone) return allTimeArchive
    const run = (async (): Promise<AllTimeArchiveV1> => {
      let scanSessions: SessionTranscriptState[]
      if (deepScan) {
        // One-time deep scan using a temporary scanner that is discarded immediately after freeze
        const deepScanner = new TranscriptScanner({
          homeDir: scanner.getHomeDir(),
          orcaAppDirs: [...scanner.getOrcaAppDirs()],
          lookbackDays: DEEP_SCAN_LOOKBACK_DAYS
        })
        deepScanner.setDisabledAgents(disabledAgents)
        scanSessions = await deepScanner.scanAsync({
          timeSliceMs: 12,
          shouldStop: () => stopped
        })
      } else {
        scanSessions = lastScannedSessions.length > 0 ? lastScannedSessions : scanner.getSessions()
      }
      const sessions = toAllTimeSessionInputs(scanSessions)
      const prevArchive = allTimeArchive
      const check = checkDailyTotals(
        parseDailyTotals(await orca.storage.get(DAILY_TOTALS_STORAGE_KEY).catch(() => null)),
        prevArchive,
        sessions,
        ALL_AGENTS.filter((a) => !disabledAgents.has(a)),
        now,
        timeZone
      )
      if (!stopped) {
        await orca.storage
          .set(DAILY_TOTALS_STORAGE_KEY, check.totals as unknown as import('orca/worker').JsonValue)
          .catch(() => {})
      }
      if (check.shrunk.length > 0) {
        share.log(
          `all-time freeze ${check.ready ? 'went ahead' : 'held back'}: fewer tokens than recorded for ${check.shrunk.join(', ')}`
        )
      }
      if (prevArchive && !check.ready) return prevArchive
      const nextArchive = freezeArchiveEntries(prevArchive, sessions, pricing, now)
      allTimeArchive = nextArchive
      if (!stopped) {
        if (prevArchive) await backUpArchive(prevArchive, now)
        try {
          await orca.storage.set(
            ALL_TIME_ARCHIVE_STORAGE_KEY,
            nextArchive as unknown as import('orca/worker').JsonValue
          )
        } catch {
          // Ignore storage error; keep in-memory archive for current session
        }
      }
      return nextArchive
    })()
    allTimeFreezeInFlight = run
    try {
      return await run
    } finally {
      if (allTimeFreezeInFlight === run) allTimeFreezeInFlight = null
    }
  }

  /** Keeps the archive as it was before this week's first freeze. */
  async function backUpArchive(archive: AllTimeArchiveV1, now: number): Promise<void> {
    const { key, week } = archiveBackupSlot(now)
    try {
      const saved = (await orca.storage.get(key)) as { week?: number } | null | undefined
      if (saved?.week === week) return
      await orca.storage.set(key, { week, savedAt: now, archive } as unknown as import('orca/worker').JsonValue)
    } catch (err) {
      share.log(`all-time backup failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  function buildLocalAllTime(archive: AllTimeArchiveV1): AllTimeStatsPayload {
    const recentSessions = lastScannedSessions.length > 0 ? lastScannedSessions : scanner.getSessions()
    const focusedLabel =
      runtime.focusedProject && runtime.focusedName && runtime.focusedProject !== runtime.focusedName
        ? `${runtime.focusedProject} / ${runtime.focusedName}`
        : runtime.focusedProject || runtime.focusedName || null
    return buildAllTimeStatsPayload({
      archive,
      recentSessions: toAllTimeSessionInputs(recentSessions),
      pricing,
      enabledAgents: ALL_AGENTS.filter((a) => !disabledAgents.has(a)),
      focusedProjectKey: focusedLabel ? focusedLabel.toLowerCase() : null,
      now: Date.now()
    })
  }

  /** Prints this machine's own dashboard for paired computers, even while the panel shows another host. */
  function shareDashboard(): void {
    if (stopped || !shareWithPaired || !phase1Done || !latestSnapshot) return
    try {
      const now = Date.now()
      if (allTimeArchive && (!sharedAllTime || now - sharedAllTime.at >= SHARE_ALL_TIME_REFRESH_MS)) {
        // Totals are incomplete until the startup backfill ends, so do not keep them.
        sharedAllTime = { at: phase2Running ? 0 : now, payload: buildLocalAllTime(allTimeArchive) }
      }
      share.publish({ snapshot: latestSnapshot, allTime: sharedAllTime?.payload ?? null }, now)
    } catch (err) {
      share.log(`sharing with paired computers failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // Daily background roll-up, only once the user has opened All-time and an archive exists.
  // Checked hourly because Orca often stays open across days.
  function runScheduledFreeze(): void {
    if (stopped || !allTimeArchive || !shouldRunScheduledFreeze(allTimeArchive, Date.now())) return
    void ensureAllTimeArchive(false).catch(() => {
      // Ignore background freeze error; the next check retries
    })
  }
  allTimeFreezeTimer = setInterval(runScheduledFreeze, 60 * 60_000)

  if (hadQuotaCache && disabledAgents.size > 0) await persistQuotaCache()

  // Register Panel RPC handlers
  disposables.push(
    orca.panels.handle('dashboard.get', async (input) => {
      if (remoteHost.isRemote) {
        applyRequestedLocale(input?.locale)
        if (input?.forceScan) void refreshHostOptions().catch(() => {})
        if (input?.forceScan || !remoteHost.current) await remoteHost.refresh()
        return getViewSnapshot()
      }
      if (input?.forceScan) void refreshHostOptions().catch(() => {})
      const local = await getLocalDashboard(input)
      // The user may have switched hosts while the scan ran.
      return remoteHost.isRemote ? getViewSnapshot() : remoteHost.decorate(local)
    })
  )

  function applyRequestedLocale(locale: unknown): void {
    const requestedLocale = typeof locale === 'string' ? locale.trim() : ''
    if (requestedLocale && requestedLocale !== currentLocale) {
      currentLocale = requestedLocale
      if (!stopped) {
        const localeToSave = currentLocale
        setImmediate(() => {
          if (stopped) return
          void orca.storage.set(LOCALE_STORAGE_KEY, localeToSave).catch(() => {
            // Ignore storage error
          })
        })
        if (latestSnapshot) {
          scheduleStatusBarUpdate(latestSnapshot)
        }
      }
    }
  }

  async function getLocalDashboard(input?: {
    forceScan?: boolean
    locale?: string
  }): Promise<DashboardSnapshot> {
    if (stopped) return latestSnapshot ?? buildSnapshotFromCurrentState()
    applyRequestedLocale(input?.locale)
    if (stopped) return latestSnapshot ?? buildSnapshotFromCurrentState()
    if (input?.forceScan) {
      return await computeAndPublish(true)
    }
    if (latestSnapshot !== null) {
      const snapshotAgeMs = Date.now() - latestSnapshot.generatedAt
      const isStale = snapshotAgeMs >= Math.max(1000, livePollSeconds * 1000)
      const focusChanged = latestSnapshot.workspace.id !== runtime.focusedId
      if (!refreshInFlight && phase1Done) {
        if (focusChanged) {
          setImmediate(() => {
            if (stopped || refreshInFlight) return
            void computeAndPublish(false, phase2Running ? { hotOnly: true } : undefined).catch(() => {
              // Ignore background workspace-context refresh error
            })
          })
        } else if (!phase2Running && isStale) {
          setImmediate(() => {
            if (stopped || refreshInFlight) return
            void computeAndPublish(false).catch(() => {
              // Ignore background refresh error
            })
          })
        }
      }
      return latestSnapshot
    }
    if (!phase1Done && phase1Promise) {
      await phase1Promise
    }
    if (stopped) return latestSnapshot ?? buildSnapshotFromCurrentState()
    if (latestSnapshot !== null) {
      return latestSnapshot
    }
    return await computeAndPublish(false)
  }

  disposables.push(
    orca.panels.handle('host.select', async (input) => {
      const hostId = typeof input?.hostId === 'string' && input.hostId ? input.hostId : null
      followSoleHost = false
      remoteHost.select(hostId)
      void orca.storage.set(VIEW_HOST_STORAGE_KEY, hostId ?? LOCAL_HOST_CHOICE).catch(() => {
        // Ignore storage error; the choice still holds for this session
      })
      if (!stopped) scheduleStatusBarUpdate(getViewSnapshot())
      await remoteHost.refresh()
      return getViewSnapshot()
    })
  )

  disposables.push(
    orca.panels.handle('agent.livePoll', async (input) => {
      const now = Date.now()
      const sessionKey = typeof input?.sessionKey === 'string' ? input.sessionKey.trim() : ''
      if (!sessionKey || sessionKey.length > 512) {
        return { generatedAt: now, agent: null }
      }
      if (remoteHost.isRemote) return remoteHost.pollLiveAgent(sessionKey)
      if (!phase1Done && phase1Promise) await phase1Promise
      if (stopped) return { generatedAt: now, agent: null }
      scanner.refreshJournal(now, 800)
      scanner.recordObservedOrcaAgents(runtime.liveAgents, now)
      const sessions = scanner.pollHotFiles(now, sessionKey, { allowSyncFallback: false })
      const journal = getSessionIndex()
      const agent = pollSingleLiveAgent(
        sessionKey,
        sessions,
        journal,
        pricing,
        runtime,
        now
      )
      return sanitizeJsonValue({ generatedAt: now, agent })
    })
  )

  disposables.push(
    orca.panels.handle('session.focus', async (input) => {
      const terminalId = typeof input?.terminalId === 'string' ? input.terminalId.trim() : ''
      const knownTerminal =
        runtime.liveAgents.some((agent) => agent.terminalId === terminalId) ||
        Boolean(lastReadContext?.terminals.some((terminal) => terminal.id === terminalId))
      if (!terminalId || terminalId.length > 512 || !knownTerminal || !orca.host.has('terminal.focus')) {
        return { focused: false }
      }
      try {
        return sanitizeJsonValue(await orca.host.call('terminal.focus', { terminalId }))
      } catch {
        return { focused: false }
      }
    })
  )

  disposables.push(
    orca.panels.handle('pricing.refresh', async () => {
      if (remoteHost.isRemote) {
        await remoteHost.refresh()
        return getViewSnapshot().pricing
      }
      await Promise.allSettled([syncPricingAndPersist(), refreshQuotasAndPersist(true)])
      await computeAndPublish(false, { hotOnly: phase2Running })
      return sanitizeJsonValue(pricing.getStatus())
    })
  )

  disposables.push(
    orca.panels.handle('quotas.refresh', async () => {
      if (remoteHost.isRemote) {
        // The host refreshes its own quotas; this reads the latest it shared.
        await remoteHost.refresh()
        const shared = remoteHost.current?.quotas
        if (!shared) throw new Error(remoteHost.getState().errorDetail ?? 'The host shared no quotas')
        return shared
      }
      await refreshQuotasAndPersist(true)
      const snap = await computeAndPublish(false, { hotOnly: phase2Running })
      return sanitizeJsonValue(
        snap.quotas ?? {
          ...quotas.getSnapshot(lastScannedSessions, pricing, Date.now()),
          alertPercent: quotaAlertPercent
        }
      )
    })
  )

  disposables.push(
    orca.panels.handle('stats.allTime', async (input) => {
      if (remoteHost.isRemote) {
        await remoteHost.refresh()
        if (!remoteHost.allTime) throw new Error('The host shared no all-time statistics')
        return sanitizeJsonValue(remoteHost.allTime)
      }
      const archive = await ensureAllTimeArchive(Boolean(input?.forceFreeze))
      return sanitizeJsonValue(buildLocalAllTime(archive))
    })
  )

  disposables.push(
    orca.panels.handle('view.set', async (input) => {
      if (stopped) {
        return {
          tab: activePanelTab,
          scope: activePanelScope,
          locale: null,
          liveAgentKey: activeLiveAgentKey
        }
      }
      if (input?.tab && VALID_TABS.includes(input.tab)) {
        activePanelTab = input.tab
        if (input.tab !== 'live' && input.liveAgentKey === undefined) {
          activeLiveAgentKey = null
        }
      }
      if (input && 'liveAgentKey' in input) {
        const rawKey = input.liveAgentKey
        activeLiveAgentKey =
          typeof rawKey === 'string' && rawKey.trim() && rawKey.length <= 512
            ? rawKey.trim()
            : null
        if (activeLiveAgentKey !== null) {
          activePanelTab = 'live'
        }
      }
      if (input?.scope === 'all' || input?.scope === 'worktree') {
        activePanelScope = input.scope
      }
      const localeToSend =
        typeof input?.locale === 'string' && input.locale.trim() ? input.locale.trim() : undefined
      if (localeToSend) {
        currentLocale = localeToSend
      }
      const viewPayload = sanitizeJsonValue({
        tab: activePanelTab,
        scope: activePanelScope,
        locale: localeToSend ?? null,
        liveAgentKey: activeLiveAgentKey
      })
      if (!stopped) {
        try {
          orca.panels.post('view.changed', viewPayload)
        } catch {
          // Ignore if panel not open
        }
      }
      if (!stopped && latestSnapshot) {
        await updateStatusBar(latestSnapshot)
      }
      if (!stopped && activePanelTab === 'quotas' && quotas.needsRefresh()) {
        void refreshQuotasAndPersist(false).then(() => {
          if (!stopped) void computeAndPublish(false, { hotOnly: phase2Running })
        })
      }
      return viewPayload
    })
  )

  // Register Command Palette / Status Bar click command
  disposables.push(
    orca.commands.register('tokenPulse.refresh', async () => {
      let snap: DashboardSnapshot
      if (remoteHost.isRemote) {
        await remoteHost.refresh()
        const state = remoteHost.getState()
        if (state.status === 'error' || !remoteHost.current) {
          return formatHostNotice(state, getMessages(currentLocale)) ?? 'Token Meter: remote host unavailable'
        }
        snap = remoteHost.current
      } else {
        await Promise.allSettled([syncPricingAndPersist(), refreshQuotasAndPersist(true)])
        snap = await computeAndPublish(true)
      }
      const dayTok = formatTokens(snap.periods.all.day.tokens.total)
      const dayCost = formatCostDisplay(snap.periods.all.day.tokens)
      return `Token Meter refreshed — Today: ${dayTok} tokens (${dayCost}), Live TPS: ${snap.live.tps.liveTps.toFixed(1)} tok/s`
    })
  )

  disposables.push(
    orca.events.on('workspace.changed', async ({ context }) => {
      if (stopped) return
      if (context?.workspaceId) tabTitlesByWorkspace.delete(context.workspaceId)
      lastReadContext = context
      contextFromEvent = true
      contextRevision++
      resolveFocusedWorkspace()
      const focusedNorm = normalizeWorktreePathForBotMap(runtime.focusedPath)
      const isUnknownFocused = Boolean(
        focusedNorm && hadInitialWorkspaceList && !seenLocalWorkspacePaths.has(focusedNorm)
      )
      if (isUnknownFocused && focusedNorm) seenLocalWorkspacePaths.add(focusedNorm)
      refreshBotOwnershipInBackground(isUnknownFocused)
      await computeAndPublish(true, !phase1Done || phase2Running ? { hotOnly: true } : undefined)
    })
  )

  disposables.push(
    orca.events.on('workspace.created', async (ev) => {
      if (stopped) return
      const createdNorm = normalizeWorktreePathForBotMap(ev?.path)
      if (createdNorm) seenLocalWorkspacePaths.add(createdNorm)
      refreshBotOwnershipInBackground(true)
      await computeAndPublish(true, !phase1Done || phase2Running ? { hotOnly: true } : undefined)
    })
  )

  disposables.push(
    orca.events.on('workspace.removed', async (ev) => {
      if (stopped) return
      const workspaceId = ev.workspaceListId ?? ev.workspaceId
      tabTitlesByWorkspace.delete(workspaceId)
      const removedPath = normalizeWorktreePathForBotMap(ev.path)
      if (removedPath) seenLocalWorkspacePaths.delete(removedPath)
      for (const workspace of workspaceListCache) {
        if (workspace.id === workspaceId) {
          const norm = normalizeWorktreePathForBotMap(workspace.path)
          if (norm) seenLocalWorkspacePaths.delete(norm)
        }
      }
      workspaceListCache = workspaceListCache.filter((workspace) => workspace.id !== workspaceId)
      runtime.liveAgents = runtime.liveAgents.filter((agent) => agent.workspaceId !== workspaceId)
      if (lastReadContext?.workspaceId === workspaceId) lastReadContext = null
      contextRevision++
      await computeAndPublish(true, !phase1Done || phase2Running ? { hotOnly: true } : undefined)
    })
  )

  disposables.push(
    orca.events.on('agent.status.changed', async (ev) => {
      if (stopped || (!ev.terminalId && !ev.sessionId)) return
      const workspaceId = ev.workspaceListId ?? ev.workspaceId ?? undefined
      let workspace = workspaceListCache.find((w) => w.id === workspaceId)
      let matching = runtime.liveAgents.filter((a) =>
        ev.terminalId ? a.terminalId === ev.terminalId
          : a.sessionId === ev.sessionId && a.workspaceId === workspaceId
      )
      if (!workspace && matching.length === 0 && initialWorkspacesReady) {
        await initialWorkspacesReady
        if (stopped) return
        workspace = workspaceListCache.find((w) => w.id === workspaceId)
        matching = runtime.liveAgents.filter((a) =>
          ev.terminalId ? a.terminalId === ev.terminalId
            : a.sessionId === ev.sessionId && a.workspaceId === workspaceId
        )
      }
      if (stopped) return
      if (workspace && !isLocalWorkspace(workspace)) return
      if (matching.length > 1 || (!workspace && matching.length === 0)) return
      const previous = matching[0]
      const sessionId = ev.sessionId ?? previous?.sessionId
      const prev = previous?.sessionId === sessionId ? previous : undefined
      const startedAt = ev.mainAgent?.stateStartedAt ?? ev.receivedAt
      if (previous && previous.stateStartedAt > startedAt) return
      let kind = prev?.agent ?? inferAgentFromTerminalTitle(ev.title)
      if (!kind && sessionId) {
        const knownKinds = new Set([...historyRows.values()]
          .filter((row) => row.sessionId === sessionId && row.workspaceId === (workspaceId ?? prev?.workspaceId))
          .map((row) => mapOrcaAgentKind(row.agent)))
        if (knownKinds.size === 1) kind = knownKinds.values().next().value ?? null
      }
      const agent: OrcaLiveAgentInfo = {
        terminalId: ev.terminalId ?? prev?.terminalId ?? null,
        sessionId,
        workspaceId: workspaceId ?? prev?.workspaceId,
        workspacePath: workspace?.path ?? prev?.workspacePath ?? null,
        title: ev.title ?? prev?.title ?? null,
        agent: kind,
        state: ev.mainAgent?.state ?? ev.state,
        stateStartedAt: startedAt
      }
      runtime.liveAgents = [agent, ...runtime.liveAgents.filter((a) => a !== previous)]
      scanner.recordObservedOrcaAgents([agent], Date.now())
      if (stopped) return
      if (statusDebounceTimer) clearTimeout(statusDebounceTimer)
      statusDebounceTimer = setTimeout(() => {
        statusDebounceTimer = null
        if (!stopped && phase1Done) void computeAndPublish(false, { hotOnly: phase2Running })
      }, 180)
    })
  )

  disposables.push(
    orca.settings.onDidChange(async () => {
      if (stopped) return
      const wasDisabled = disabledAgents
      await loadSettings()
      if (stopped) return
      backfillGeneration++
      phase2Running = false
      fullScanDone = false
      const reenabled = [...wasDisabled].some((a) => !disabledAgents.has(a))
      runtime.liveAgents = runtime.liveAgents.filter((a) => !isLiveAgentDisabled(a))
      historyRows = new Map(
        [...historyRows].filter(([, row]) => {
          const kind = mapOrcaAgentKind(row.agent)
          return !(kind && disabledAgents.has(kind))
        })
      )
      // Drop cached quota data of providers that were just switched off.
      void persistQuotaCache()
      if ([...disabledAgents].some((a) => !wasDisabled.has(a))) void flushHistoricalCache(true)
      scheduleTimers()
      syncQuotaWarmupTimer()
      if (reenabled) {
        historyRequest?.abort()
        historyRequest = null
        void computeAndPublish(true).then(() => historyDone).then(() => {
          if (!stopped) void computeAndPublish(false, { hotOnly: phase2Running })
        })
      } else {
        void computeAndPublish(true)
      }
      // A provider switched back on needs fresh data (the quota call is skipped while all are off).
      if (!stopped && quotas.needsRefresh()) {
        void refreshQuotasAndPersist(false).then(() => {
          if (!stopped) void computeAndPublish(false, { hotOnly: phase2Running })
        })
      }
    })
  )

  // Build an immediate in-memory snapshot from hydrated caches (<5ms) so activate() never blocks
  // and panel opens return cached history/quotas instantaneously before Phase 1 completes.
  // On a blank first boot (no hydrated history or quota cache), keep latestSnapshot = null so
  // dashboard.get awaits Phase 1's hot pass instead of flashing an empty placeholder.
  const hasHydratedCache =
    scanner.getSessions().length > 0 || quotas.getSnapshot([], pricing).source === 'cache'
  if (hasHydratedCache) {
    try {
      buildSnapshotFromCurrentState()
    } catch (err) {
      share.log(`initial cached snapshot build failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  activeCleanup = async () => {
    stopped = true
    backfillGeneration++
    phase2Running = false
    // Dispose all RPC/event/command listeners and clear timers BEFORE awaiting in-flight work
    // so no new events or timers can re-arm work or touch closed host APIs during shutdown.
    for (const d of disposables) {
      try {
        d.dispose()
      } catch {
        // Ignore
      }
    }
    disposables.length = 0
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    if (pricingTimer) {
      clearInterval(pricingTimer)
      pricingTimer = null
    }
    if (quotaTimer) {
      clearInterval(quotaTimer)
      quotaTimer = null
    }
    if (allTimeFreezeTimer) {
      clearInterval(allTimeFreezeTimer)
      allTimeFreezeTimer = null
    }
    if (shareTimer) {
      clearInterval(shareTimer)
      shareTimer = null
    }
    if (remotePollTimer) {
      clearInterval(remotePollTimer)
      remotePollTimer = null
    }
    if (hostOptionsTimer) {
      clearInterval(hostOptionsTimer)
      hostOptionsTimer = null
    }
    remoteHost.dispose()
    clearQuotaWarmupTimer()
    if (statusDebounceTimer) {
      clearTimeout(statusDebounceTimer)
      statusDebounceTimer = null
    }
    pricing.abortInFlight()
    quotas.abortInFlight()
    historyRequest?.abort()
    tabTitlesAbort.abort()
    botOwnershipAbort.abort()
    await Promise.allSettled(
      [
        phase1Promise,
        phase2Promise,
        refreshInFlight,
        pricingSyncPromise,
        quotaRefreshPromise,
        botOwnershipInFlight
      ].filter((p): p is Promise<unknown> => p !== null)
    )
    clearQuotaWarmupTimer()
    if (statusDebounceTimer) {
      clearTimeout(statusDebounceTimer)
      statusDebounceTimer = null
    }
    await flushHistoricalCache(true, true)
    await Promise.allSettled([quotaPersistChain, histPersistChain])
  }

  scheduleTimers()
  const refreshHostOptions = async (): Promise<void> => {
    const lost = await remoteHost.loadOptions()
    if (stopped) return
    if (lost) followSoleHost = true
    if (followSoleHost && remoteHost.selectSoleHost()) void remoteHost.refresh()
    if (lost) await orca.storage.set(VIEW_HOST_STORAGE_KEY, null)
  }
  void refreshHostOptions().catch(() => {
    // Ignore; the next check retries
  })
  void remoteHost.refresh()
  hostOptionsTimer = setInterval(() => {
    void refreshHostOptions().catch(() => {})
  }, HOST_OPTIONS_REFRESH_MS)
  shareTimer = setInterval(shareDashboard, SHARE_INTERVAL_MS)
  remotePollTimer = setInterval(() => void remoteHost.refresh(), REMOTE_POLL_INTERVAL_MS)
  // Launch non-blocking two-phase startup (Phase 1 hot pass -> Phase 2 time-sliced 65-day backfill)
  initialWorkspacesReady = new Promise<void>((resolve) => {
    resolveInitialWorkspaces = resolve
  })
  phase1Promise = runStartupPhase1()
  void phase1Promise.then(shareDashboard)
  refreshBotOwnershipInBackground(true)

  if (pricing.needsSync(pricingSyncHours)) {
    void syncPricingAndPersist().then(() => {
      if (!stopped && phase1Done) void computeAndPublish(false, { hotOnly: phase2Running })
    })
  }
  if (quotas.needsRefresh()) {
    void refreshQuotasAndPersist(false).then(() => {
      if (!stopped && phase1Done) void computeAndPublish(false, { hotOnly: phase2Running })
    })
  }
}

export async function deactivate(): Promise<void> {
  if (activeCleanup) {
    await activeCleanup()
    activeCleanup = null
  }
}
