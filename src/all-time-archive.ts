import {
  applyCostAvailabilityFlags,
  type AgentKind,
  type AgentSummaryRow,
  type AllTimeArchiveMeta,
  type AllTimeStatsPayload,
  type BotSummaryRow,
  type ModelSummaryRow,
  type PeriodSummary,
  type ProjectSummaryRow,
  type ProvenanceBucket,
  type ProvenanceSummary,
  type TimeBucket,
  type TokenBreakdown
} from './protocol'
import type { SessionTranscriptState } from './parsers'
import { baseModelLabel, type PricingEngine } from './pricing'

export const ALL_TIME_ARCHIVE_STORAGE_KEY = 'allTimeArchive.v1'
/**
 * Turns older than this are frozen into the archive. Claude Code deletes transcripts 30 days
 * after their last activity by default (`cleanupPeriodDays`), so the boundary must sit well
 * inside that window: with a daily roll-up a turn is frozen at 21-22 days, leaving about a week
 * of slack for days when Orca is not running.
 */
export const FREEZE_AGE_DAYS = 21
/** Per-day totals seen by complete scans, used to notice a scan that would freeze too little. */
export const DAILY_TOTALS_STORAGE_KEY = 'allTimeDaily.v1'
export const DAILY_TOTALS_KEEP_DAYS = 60
/** Rescans of the same transcripts can differ slightly, so smaller drops are ignored. */
const DAILY_DROP_TOLERANCE = 0.01
/** Transcripts can also shrink for good, so a held freeze goes ahead after this many days. */
export const MAX_FREEZE_HOLD_DAYS = 5
export const DEEP_SCAN_LOOKBACK_DAYS = 3650
export const MAX_ARCHIVE_STORAGE_BYTES = 200 * 1024

const ALL_AGENTS: readonly AgentKind[] = ['claude', 'codex', 'antigravity', 'gemini']
const DAY_MS = 86_400_000
const MAX_MONTH_BUCKETS = 24
const MAX_MODEL_ROWS = 12
const MAX_PROJECT_ROWS = 12
const MAX_BOT_ROWS = 20

export interface AllTimeArchiveEntry {
  /** Calendar month key: YYYY-MM */
  monthKey: string
  agent: AgentKind
  providerLabel: string
  modelLabel: string
  projectKey: string
  projectLabel: string
  botKey: string
  botLabel: string
  botIsManual: boolean
  provenance: ProvenanceBucket
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
  total: number
  /** Locked USD cost computed once at freeze time; never re-priced on later updates. */
  costUsd: number
  hasPriced: boolean
  hasUnpriced: boolean
  sessionCount: number
  genOut: number
  durSec: number
  peakTps: number
}

export interface AllTimeArchiveV1 {
  version: 1
  /** Turns strictly `< frozenBeforeMs` are permanently frozen in `entries`. */
  frozenBeforeMs: number
  lastFrozenAt: number
  lastFreezeDateKey: string
  entries: AllTimeArchiveEntry[]
}

export interface AllTimeSessionInput {
  state: SessionTranscriptState
  projectKey: string
  projectLabel: string
  botKey: string
  botLabel: string
  botIsManual: boolean
  provenance: ProvenanceBucket
  inWorktree: boolean
  fallbackModelLabel: string
}

function emptyTokenBreakdown(): TokenBreakdown {
  return {
    input: 0,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0,
    costUsd: 0
  }
}

export function startOfLocalDayMs(ts: number): number {
  const d = new Date(ts)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
}

export function toLocalDateKey(ts: number): string {
  const d = new Date(ts)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

export function toLocalMonthKey(ts: number): string {
  const d = new Date(ts)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  return `${y}-${m}`
}

function monthKeyToStartMs(monthKey: string): number {
  const [yStr, mStr] = monthKey.split('-')
  const y = Number(yStr)
  const m = Number(mStr)
  if (!Number.isFinite(y) || !Number.isFinite(m) || m < 1 || m > 12) return 0
  return new Date(y, m - 1, 1).getTime()
}

export function computeFreezeBoundaryMs(now = Date.now()): number {
  return startOfLocalDayMs(now) - FREEZE_AGE_DAYS * DAY_MS
}

/**
 * Daily roll-up: true when the archive was never frozen or was last frozen on an earlier
 * local calendar day.
 */
export function shouldRunScheduledFreeze(
  archive: AllTimeArchiveV1 | null,
  now = Date.now()
): boolean {
  if (!archive || archive.frozenBeforeMs <= 0) return true
  return archive.lastFreezeDateKey !== toLocalDateKey(now)
}

/**
 * Returns true if freezing up to `now` requires a one-time deep disk scan (>65d lookback)
 * instead of reusing the regular in-memory 65-day scanner.
 */
export function needsDeepScanForFreeze(
  archive: AllTimeArchiveV1 | null,
  regularLookbackDays = 65,
  now = Date.now()
): boolean {
  if (!archive || archive.frozenBeforeMs <= 0) return true
  const regularCoverageStart = now - Math.max(1, regularLookbackDays - 2) * DAY_MS
  return archive.frozenBeforeMs < regularCoverageStart
}

export function parseAllTimeArchive(raw: unknown): AllTimeArchiveV1 | null {
  if (!raw || typeof raw !== 'object') return null
  const rec = raw as Record<string, unknown>
  if (rec.version !== 1) return null
  if (typeof rec.frozenBeforeMs !== 'number' || !Number.isFinite(rec.frozenBeforeMs)) return null
  if (typeof rec.lastFrozenAt !== 'number' || !Number.isFinite(rec.lastFrozenAt)) return null
  if (!Array.isArray(rec.entries)) return null
  const entries: AllTimeArchiveEntry[] = []
  for (const item of rec.entries) {
    if (!item || typeof item !== 'object') continue
    const e = item as Record<string, unknown>
    const agent = e.agent as AgentKind
    if (agent !== 'claude' && agent !== 'codex' && agent !== 'antigravity' && agent !== 'gemini') continue
    if (typeof e.monthKey !== 'string' || !/^\d{4}-\d{2}$/.test(e.monthKey)) continue
    const prov = e.provenance as ProvenanceBucket
    const provenance: ProvenanceBucket = prov === 'external' || prov === 'cli' ? prov : 'orca'
    entries.push({
      monthKey: e.monthKey,
      agent,
      providerLabel: typeof e.providerLabel === 'string' ? e.providerLabel : agent,
      modelLabel: typeof e.modelLabel === 'string' ? e.modelLabel : agent,
      projectKey: typeof e.projectKey === 'string' ? e.projectKey : 'global',
      projectLabel: typeof e.projectLabel === 'string' ? e.projectLabel : 'Global',
      botKey: typeof e.botKey === 'string' ? e.botKey : '__manual__',
      botLabel: typeof e.botLabel === 'string' ? e.botLabel : 'Manual workspace',
      botIsManual: typeof e.botIsManual === 'boolean' ? e.botIsManual : true,
      provenance,
      input: Number(e.input) || 0,
      output: Number(e.output) || 0,
      reasoning: Number(e.reasoning) || 0,
      cacheRead: Number(e.cacheRead) || 0,
      cacheWrite: Number(e.cacheWrite) || 0,
      total: Number(e.total) || 0,
      costUsd: Number(e.costUsd) || 0,
      hasPriced: Boolean(e.hasPriced),
      hasUnpriced: Boolean(e.hasUnpriced),
      sessionCount: Number(e.sessionCount) || 0,
      genOut: Number(e.genOut) || 0,
      durSec: Number(e.durSec) || 0,
      peakTps: Number(e.peakTps) || 0
    })
  }
  return {
    version: 1,
    frozenBeforeMs: rec.frozenBeforeMs,
    lastFrozenAt: rec.lastFrozenAt,
    lastFreezeDateKey:
      typeof rec.lastFreezeDateKey === 'string' ? rec.lastFreezeDateKey : toLocalDateKey(rec.lastFrozenAt),
    entries
  }
}

function providerLabelForAgent(agent: AgentKind, modelLabel?: string): string {
  if (agent === 'claude') return 'Anthropic'
  if (agent === 'codex') return 'OpenAI'
  if (agent === 'gemini') return 'Google'
  const lower = (modelLabel ?? '').toLowerCase()
  if (lower.includes('claude')) return 'Anthropic'
  if (lower.includes('gpt') || lower.includes('codex')) return 'OpenAI'
  return 'Antigravity'
}

function entryCompositeKey(e: Pick<
  AllTimeArchiveEntry,
  'monthKey' | 'agent' | 'modelLabel' | 'projectKey' | 'botKey' | 'provenance'
>): string {
  return `${e.monthKey}|${e.agent}|${e.modelLabel}|${e.projectKey}|${e.botKey}|${e.provenance}`
}

function mergeArchiveEntry(target: AllTimeArchiveEntry, add: AllTimeArchiveEntry): void {
  target.input += add.input
  target.output += add.output
  target.reasoning += add.reasoning
  target.cacheRead += add.cacheRead
  target.cacheWrite += add.cacheWrite
  target.total += add.total
  target.costUsd = +(target.costUsd + add.costUsd).toFixed(6)
  target.hasPriced = target.hasPriced || add.hasPriced
  target.hasUnpriced = target.hasUnpriced || add.hasUnpriced
  target.sessionCount += add.sessionCount
  target.genOut += add.genOut
  target.durSec = +(target.durSec + add.durSec).toFixed(4)
  if (add.peakTps > target.peakTps) target.peakTps = add.peakTps
}

function compactArchiveIfNeeded(archive: AllTimeArchiveV1, maxBytes = MAX_ARCHIVE_STORAGE_BYTES): AllTimeArchiveV1 {
  const utf8Len = (v: unknown) => Buffer.byteLength(JSON.stringify(v), 'utf8')
  if (utf8Len(archive) <= maxBytes) return archive

  // Stage 1: collapse projectKey into '__other__' on entries while keeping month/agent/model/provenance exact
  const stage1Map = new Map<string, AllTimeArchiveEntry>()
  for (const e of archive.entries) {
    const collapsed: AllTimeArchiveEntry = {
      ...e,
      projectKey: '__other__',
      projectLabel: 'Archived projects',
      botKey: '__manual__',
      botLabel: 'Manual workspace',
      botIsManual: true
    }
    const k = entryCompositeKey(collapsed)
    const prev = stage1Map.get(k)
    if (prev) mergeArchiveEntry(prev, collapsed)
    else stage1Map.set(k, collapsed)
  }
  const stage1: AllTimeArchiveV1 = { ...archive, entries: [...stage1Map.values()] }
  if (utf8Len(stage1) <= maxBytes) return stage1

  // Stage 2: collapse by month + agent + provenance (guarantees tiny fixed size even over decades)
  const stage2Map = new Map<string, AllTimeArchiveEntry>()
  for (const e of stage1.entries) {
    const collapsed: AllTimeArchiveEntry = {
      ...e,
      modelLabel: 'Other',
      providerLabel: providerLabelForAgent(e.agent)
    }
    const k = entryCompositeKey(collapsed)
    const prev = stage2Map.get(k)
    if (prev) mergeArchiveEntry(prev, collapsed)
    else stage2Map.set(k, collapsed)
  }
  return { ...archive, entries: [...stage2Map.values()] }
}

/**
 * Incrementally freezes turns in `[prevFrozenBeforeMs, targetFrozenBeforeMs)` into `archive`.
 *
 * Pricing lock guarantee:
 * - Already-frozen turns (`< prevFrozenBeforeMs`) are NEVER re-scanned or re-priced.
 * - Newly frozen turns are priced ONCE using the current `pricing` table and locked into `costUsd`.
 */
export function freezeArchiveEntries(
  prevArchive: AllTimeArchiveV1 | null,
  sessions: readonly AllTimeSessionInput[],
  pricing: PricingEngine,
  now = Date.now()
): AllTimeArchiveV1 {
  const prevBoundary = prevArchive?.frozenBeforeMs ?? 0
  const targetBoundary = computeFreezeBoundaryMs(now)
  const todayKey = toLocalDateKey(now)

  const entryMap = new Map<string, AllTimeArchiveEntry>()
  if (prevArchive) {
    for (const e of prevArchive.entries) {
      entryMap.set(entryCompositeKey(e), { ...e })
    }
  }

  if (targetBoundary <= prevBoundary) {
    return {
      version: 1,
      frozenBeforeMs: prevBoundary,
      lastFrozenAt: now,
      lastFreezeDateKey: todayKey,
      entries: [...entryMap.values()]
    }
  }

  const seenSessionsPerKey = new Map<string, Set<string>>()

  for (const s of sessions) {
    const agent = s.state.agent
    const sessionKey = `${agent}:${s.state.sessionId}`
    for (const turn of s.state.turnsByKey.values()) {
      const ts = turn.timestampMs
      if (!Number.isFinite(ts) || ts <= 0) continue
      if (ts < prevBoundary || ts >= targetBoundary) continue

      const modelLabel = turn.model || s.state.model || s.fallbackModelLabel
      const monthKey = toLocalMonthKey(ts)
      const est = pricing.estimateCost(agent, modelLabel, turn, turn.costUsd)
      const costUnavailable = est.costUnavailable === true
      const turnCost = costUnavailable ? 0 : est.costUsd

      const row: AllTimeArchiveEntry = {
        monthKey,
        agent,
        providerLabel: providerLabelForAgent(agent, modelLabel),
        modelLabel,
        projectKey: s.projectKey,
        projectLabel: s.projectLabel,
        botKey: s.botKey,
        botLabel: s.botLabel,
        botIsManual: s.botIsManual,
        provenance: s.provenance,
        input: turn.input,
        output: turn.output,
        reasoning: turn.reasoning,
        cacheRead: turn.cacheRead,
        cacheWrite: turn.cacheWrite,
        total: turn.total,
        costUsd: turnCost,
        hasPriced: !costUnavailable && turn.total > 0,
        hasUnpriced: costUnavailable && turn.total > 0,
        sessionCount: 0,
        genOut: turn.tps !== null && turn.durationSec !== null && turn.tps > 0 ? turn.output + turn.reasoning : 0,
        durSec: turn.tps !== null && turn.durationSec !== null && turn.tps > 0 ? turn.durationSec : 0,
        peakTps: turn.tps !== null && turn.tps > 0 ? turn.tps : 0
      }

      const key = entryCompositeKey(row)
      let seen = seenSessionsPerKey.get(key)
      if (!seen) {
        seen = new Set<string>()
        seenSessionsPerKey.set(key, seen)
      }
      if (!seen.has(sessionKey)) {
        seen.add(sessionKey)
        row.sessionCount = 1
      }

      const existing = entryMap.get(key)
      if (existing) {
        mergeArchiveEntry(existing, row)
      } else {
        entryMap.set(key, row)
      }
    }
  }

  return compactArchiveIfNeeded({
    version: 1,
    frozenBeforeMs: targetBoundary,
    lastFrozenAt: now,
    lastFreezeDateKey: todayKey,
    entries: [...entryMap.values()]
  })
}

export interface DailyTotalsV1 {
  version: 1
  /** Local date (YYYY-MM-DD) -> agent -> tokens. */
  days: Record<string, Partial<Record<AgentKind, number>>>
  /** When the freeze was first held back, or null while it is not. */
  heldSinceMs: number | null
  /** Time zone of the dates when it is not the system one. */
  timeZone?: string
}

export function parseDailyTotals(raw: unknown): DailyTotalsV1 {
  const rec = raw as DailyTotalsV1 | null | undefined
  if (rec?.version !== 1 || !rec.days || typeof rec.days !== 'object') {
    return { version: 1, days: {}, heldSinceMs: null }
  }
  return { version: 1, days: rec.days, heldSinceMs: rec.heldSinceMs ?? null, timeZone: rec.timeZone }
}

/** Totals of every complete local day in `[fromMs, toMs)`. */
function sumByDay(
  sessions: readonly AllTimeSessionInput[],
  fromMs: number,
  toMs: number
): DailyTotalsV1['days'] {
  const days: DailyTotalsV1['days'] = {}
  for (const s of sessions) {
    const agent = s.state.agent
    for (const turn of s.state.turnsByKey.values()) {
      const ts = turn.timestampMs
      if (!Number.isFinite(ts) || ts < fromMs || ts >= toMs) continue
      const day = (days[toLocalDateKey(ts)] ??= {})
      day[agent] = (day[agent] ?? 0) + turn.total
    }
  }
  return days
}

/**
 * Compares a complete scan with the totals recorded earlier. `ready` is false when a day about to
 * be frozen now has fewer tokens than before, which means the scan missed transcripts. Totals
 * recorded in another time zone have other day limits, so they are replaced instead.
 */
export function checkDailyTotals(
  prev: DailyTotalsV1,
  archive: AllTimeArchiveV1 | null,
  sessions: readonly AllTimeSessionInput[],
  enabledAgents: readonly AgentKind[],
  now = Date.now(),
  timeZone?: string
): { ready: boolean; shrunk: string[]; totals: DailyTotalsV1 } {
  const today = startOfLocalDayMs(now)
  const keepFrom = today - DAILY_TOTALS_KEEP_DAYS * DAY_MS
  const scanned = sumByDay(sessions, keepFrom, today)

  const freezeFromKey = toLocalDateKey(archive?.frozenBeforeMs ?? 0)
  const freezeToKey = toLocalDateKey(computeFreezeBoundaryMs(now))
  const keepFromKey = toLocalDateKey(keepFrom)
  const days = { ...scanned }
  const shrunk: string[] = []
  for (const [dateKey, recorded] of Object.entries(prev.timeZone === timeZone ? prev.days : {})) {
    if (dateKey < keepFromKey) continue
    const merged = { ...days[dateKey] }
    for (const agent of ALL_AGENTS) {
      const before = recorded[agent]
      const current = merged[agent] ?? 0
      if (!before || before <= current) continue
      const dropped = current < before * (1 - DAILY_DROP_TOLERANCE)
      if (dropped && dateKey >= freezeFromKey && dateKey < freezeToKey && enabledAgents.includes(agent)) {
        shrunk.push(`${dateKey} ${agent}`)
      }
      merged[agent] = before
    }
    days[dateKey] = merged
  }

  const heldSinceMs = shrunk.length > 0 ? (prev.heldSinceMs ?? now) : null
  const ready = heldSinceMs === null || now - heldSinceMs >= MAX_FREEZE_HOLD_DAYS * DAY_MS
  return { ready, shrunk, totals: { version: 1, days, heldSinceMs: ready ? null : heldSinceMs, ...(timeZone ? { timeZone } : {}) } }
}

/** Two slots used in alternate weeks, so one copy is always at least a week older than the other. */
export function archiveBackupSlot(now = Date.now()): { key: string; week: number } {
  const week = Math.floor(startOfLocalDayMs(now) / (7 * DAY_MS))
  return { key: `${ALL_TIME_ARCHIVE_STORAGE_KEY}.backup${week % 2}`, week }
}

function buildRecentRollupEntries(
  sessions: readonly AllTimeSessionInput[],
  minTimestampMs: number,
  pricing: PricingEngine
): AllTimeArchiveEntry[] {
  const entryMap = new Map<string, AllTimeArchiveEntry>()
  const seenSessionsPerKey = new Map<string, Set<string>>()

  for (const s of sessions) {
    const agent = s.state.agent
    const sessionKey = `${agent}:${s.state.sessionId}`
    for (const turn of s.state.turnsByKey.values()) {
      const ts = turn.timestampMs
      if (!Number.isFinite(ts) || ts <= 0 || ts < minTimestampMs) continue

      const modelLabel = turn.model || s.state.model || s.fallbackModelLabel
      const monthKey = toLocalMonthKey(ts)
      const est = pricing.estimateCost(agent, modelLabel, turn, turn.costUsd)
      const costUnavailable = est.costUnavailable === true
      const turnCost = costUnavailable ? 0 : est.costUsd

      const row: AllTimeArchiveEntry = {
        monthKey,
        agent,
        providerLabel: providerLabelForAgent(agent, modelLabel),
        modelLabel,
        projectKey: s.projectKey,
        projectLabel: s.projectLabel,
        botKey: s.botKey,
        botLabel: s.botLabel,
        botIsManual: s.botIsManual,
        provenance: s.provenance,
        input: turn.input,
        output: turn.output,
        reasoning: turn.reasoning,
        cacheRead: turn.cacheRead,
        cacheWrite: turn.cacheWrite,
        total: turn.total,
        costUsd: turnCost,
        hasPriced: !costUnavailable && turn.total > 0,
        hasUnpriced: costUnavailable && turn.total > 0,
        sessionCount: 0,
        genOut: turn.tps !== null && turn.durationSec !== null && turn.tps > 0 ? turn.output + turn.reasoning : 0,
        durSec: turn.tps !== null && turn.durationSec !== null && turn.tps > 0 ? turn.durationSec : 0,
        peakTps: turn.tps !== null && turn.tps > 0 ? turn.tps : 0
      }

      const key = entryCompositeKey(row)
      let seen = seenSessionsPerKey.get(key)
      if (!seen) {
        seen = new Set<string>()
        seenSessionsPerKey.set(key, seen)
      }
      if (!seen.has(sessionKey)) {
        seen.add(sessionKey)
        row.sessionCount = 1
      }

      const existing = entryMap.get(key)
      if (existing) mergeArchiveEntry(existing, row)
      else entryMap.set(key, row)
    }
  }

  return [...entryMap.values()]
}

function buildMonthBucketsForEntries(entries: readonly AllTimeArchiveEntry[], now: number): TimeBucket[] {
  const nowDate = new Date(now)
  const currentMonthStart = new Date(nowDate.getFullYear(), nowDate.getMonth(), 1)
  const currentMonthEnd = new Date(nowDate.getFullYear(), nowDate.getMonth() + 1, 1)

  let earliestMs = Number.POSITIVE_INFINITY
  for (const e of entries) {
    if (e.total <= 0) continue
    const ms = monthKeyToStartMs(e.monthKey)
    if (ms > 0 && ms < earliestMs) earliestMs = ms
  }

  if (!Number.isFinite(earliestMs)) {
    const mm = String(currentMonthStart.getMonth() + 1).padStart(2, '0')
    const yy = String(currentMonthStart.getFullYear()).slice(-2)
    return [
      {
        key: `${currentMonthStart.getFullYear()}-${mm}`,
        label: `${yy}/${mm}`,
        startMs: currentMonthStart.getTime(),
        endMs: currentMonthEnd.getTime(),
        totalTokens: 0,
        costUsd: 0,
        byAgent: { claude: 0, codex: 0, antigravity: 0, gemini: 0 }
      }
    ]
  }

  const earliestDate = new Date(earliestMs)
  const earliestMonthStart = new Date(earliestDate.getFullYear(), earliestDate.getMonth(), 1)
  const totalMonths =
    (currentMonthStart.getFullYear() - earliestMonthStart.getFullYear()) * 12 +
    (currentMonthStart.getMonth() - earliestMonthStart.getMonth()) +
    1

  const buckets: TimeBucket[] = []
  if (totalMonths <= MAX_MONTH_BUCKETS) {
    for (let i = 0; i < totalMonths; i++) {
      const start = new Date(earliestMonthStart.getFullYear(), earliestMonthStart.getMonth() + i, 1)
      const end = new Date(start.getFullYear(), start.getMonth() + 1, 1)
      const mm = String(start.getMonth() + 1).padStart(2, '0')
      const yy = String(start.getFullYear()).slice(-2)
      buckets.push({
        key: `${start.getFullYear()}-${mm}`,
        label: `${yy}/${mm}`,
        startMs: start.getTime(),
        endMs: end.getTime(),
        totalTokens: 0,
        costUsd: 0,
        byAgent: { claude: 0, codex: 0, antigravity: 0, gemini: 0 }
      })
    }
    return buckets
  }

  const recentCount = MAX_MONTH_BUCKETS - 1
  const firstRecentStart = new Date(
    currentMonthStart.getFullYear(),
    currentMonthStart.getMonth() - (recentCount - 1),
    1
  )
  const mm0 = String(earliestMonthStart.getMonth() + 1).padStart(2, '0')
  const yy0 = String(earliestMonthStart.getFullYear()).slice(-2)
  buckets.push({
    key: `before-${firstRecentStart.getFullYear()}-${String(firstRecentStart.getMonth() + 1).padStart(2, '0')}`,
    label: `≤${yy0}/${mm0}`,
    startMs: earliestMonthStart.getTime(),
    endMs: firstRecentStart.getTime(),
    totalTokens: 0,
    costUsd: 0,
    byAgent: { claude: 0, codex: 0, antigravity: 0, gemini: 0 }
  })
  for (let i = 0; i < recentCount; i++) {
    const start = new Date(firstRecentStart.getFullYear(), firstRecentStart.getMonth() + i, 1)
    const end = new Date(start.getFullYear(), start.getMonth() + 1, 1)
    const mm = String(start.getMonth() + 1).padStart(2, '0')
    const yy = String(start.getFullYear()).slice(-2)
    buckets.push({
      key: `${start.getFullYear()}-${mm}`,
      label: `${yy}/${mm}`,
      startMs: start.getTime(),
      endMs: end.getTime(),
      totalTokens: 0,
      costUsd: 0,
      byAgent: { claude: 0, codex: 0, antigravity: 0, gemini: 0 }
    })
  }
  return buckets
}

interface ProvAcc {
  orcaTokens: number
  orcaCost: number
  orcaSessions: number
  extTokens: number
  extCost: number
  extSessions: number
  cliTokens: number
  cliCost: number
  cliSessions: number
}

function emptyProvAcc(): ProvAcc {
  return {
    orcaTokens: 0,
    orcaCost: 0,
    orcaSessions: 0,
    extTokens: 0,
    extCost: 0,
    extSessions: 0,
    cliTokens: 0,
    cliCost: 0,
    cliSessions: 0
  }
}

function addProv(acc: ProvAcc, e: AllTimeArchiveEntry): void {
  if (e.provenance === 'external') {
    acc.extTokens += e.total
    acc.extCost += e.costUsd
    acc.extSessions += e.sessionCount
  } else if (e.provenance === 'cli') {
    acc.cliTokens += e.total
    acc.cliCost += e.costUsd
    acc.cliSessions += e.sessionCount
  } else {
    acc.orcaTokens += e.total
    acc.orcaCost += e.costUsd
    acc.orcaSessions += e.sessionCount
  }
}

function finalizeProv(acc: ProvAcc): ProvenanceSummary {
  return {
    orca: { tokens: acc.orcaTokens, costUsd: +acc.orcaCost.toFixed(6), sessionCount: acc.orcaSessions },
    external: { tokens: acc.extTokens, costUsd: +acc.extCost.toFixed(6), sessionCount: acc.extSessions },
    cli: { tokens: acc.cliTokens, costUsd: +acc.cliCost.toFixed(6), sessionCount: acc.cliSessions },
    clients: []
  }
}

function aggregateRollupEntries(
  entries: readonly AllTimeArchiveEntry[],
  enabledAgents: readonly AgentKind[],
  now: number,
  includeProvenance = true
): PeriodSummary {
  const enabledSet = new Set(enabledAgents)
  const filtered = entries.filter((e) => enabledSet.has(e.agent) && e.total > 0)
  const buckets = buildMonthBucketsForEntries(filtered, now)
  const bucketCostFlags = buckets.map(() => ({ hasPriced: false, hasUnpriced: false }))

  const totalTokens = emptyTokenBreakdown()
  let totalHasPriced = false
  let totalHasUnpriced = false
  let totalGenOut = 0
  let totalDurSec = 0
  let totalPeakTps = 0
  const totalProv = emptyProvAcc()

  type GroupAcc = {
    tokens: TokenBreakdown
    hasPriced: boolean
    hasUnpriced: boolean
    genOut: number
    durSec: number
    peakTps: number
    sessionCount: number
    prov: ProvAcc
  }
  const makeGroup = (): GroupAcc => ({
    tokens: emptyTokenBreakdown(),
    hasPriced: false,
    hasUnpriced: false,
    genOut: 0,
    durSec: 0,
    peakTps: 0,
    sessionCount: 0,
    prov: emptyProvAcc()
  })
  const addToGroup = (g: GroupAcc, e: AllTimeArchiveEntry): void => {
    g.tokens.input += e.input
    g.tokens.output += e.output
    g.tokens.reasoning += e.reasoning
    g.tokens.cacheRead += e.cacheRead
    g.tokens.cacheWrite += e.cacheWrite
    g.tokens.total += e.total
    g.tokens.costUsd += e.costUsd
    if (e.hasPriced) g.hasPriced = true
    if (e.hasUnpriced) g.hasUnpriced = true
    g.genOut += e.genOut
    g.durSec += e.durSec
    if (e.peakTps > g.peakTps) g.peakTps = e.peakTps
    g.sessionCount += e.sessionCount
    if (includeProvenance) addProv(g.prov, e)
  }

  const perAgent = new Map<AgentKind, GroupAcc>()
  for (const agent of enabledAgents) {
    perAgent.set(agent, makeGroup())
  }
  const perModel = new Map<string, GroupAcc & { agent: AgentKind; modelLabel: string; providerLabel: string }>()
  const perProject = new Map<string, GroupAcc & { label: string }>()
  const perBot = new Map<string, GroupAcc & { label: string; isManual: boolean }>()

  for (const e of filtered) {
    totalTokens.input += e.input
    totalTokens.output += e.output
    totalTokens.reasoning += e.reasoning
    totalTokens.cacheRead += e.cacheRead
    totalTokens.cacheWrite += e.cacheWrite
    totalTokens.total += e.total
    totalTokens.costUsd += e.costUsd
    if (e.hasPriced) totalHasPriced = true
    if (e.hasUnpriced) totalHasUnpriced = true
    totalGenOut += e.genOut
    totalDurSec += e.durSec
    if (e.peakTps > totalPeakTps) totalPeakTps = e.peakTps
    if (includeProvenance) addProv(totalProv, e)

    const ag = perAgent.get(e.agent)
    if (ag) addToGroup(ag, e)

    const modelLabel = baseModelLabel(e.agent, e.modelLabel)
    const mKey = `${e.agent}::${modelLabel}`
    let mGroup = perModel.get(mKey)
    if (!mGroup) {
      mGroup = { ...makeGroup(), agent: e.agent, modelLabel, providerLabel: e.providerLabel }
      perModel.set(mKey, mGroup)
    }
    addToGroup(mGroup, e)

    let pGroup = perProject.get(e.projectKey)
    if (!pGroup) {
      pGroup = { ...makeGroup(), label: e.projectLabel }
      perProject.set(e.projectKey, pGroup)
    }
    addToGroup(pGroup, e)

    let bGroup = perBot.get(e.botKey)
    if (!bGroup) {
      bGroup = { ...makeGroup(), label: e.botLabel, isManual: e.botIsManual }
      perBot.set(e.botKey, bGroup)
    }
    addToGroup(bGroup, e)

    const entryMs = monthKeyToStartMs(e.monthKey)
    for (let i = 0; i < buckets.length; i++) {
      const b = buckets[i]
      if (entryMs >= b.startMs && entryMs < b.endMs) {
        b.totalTokens += e.total
        b.costUsd = +(b.costUsd + e.costUsd).toFixed(6)
        b.byAgent[e.agent] += e.total
        if (e.hasPriced) bucketCostFlags[i].hasPriced = true
        if (e.hasUnpriced) bucketCostFlags[i].hasUnpriced = true
        break
      }
    }
  }

  totalTokens.costUsd = +totalTokens.costUsd.toFixed(6)
  applyCostAvailabilityFlags(totalTokens, totalHasPriced, totalHasUnpriced)
  for (let i = 0; i < buckets.length; i++) {
    applyCostAvailabilityFlags(buckets[i], bucketCostFlags[i].hasPriced, bucketCostFlags[i].hasUnpriced)
  }

  const topModels = new Map<AgentKind, { label: string; tokens: number }>()
  for (const { agent, modelLabel, tokens } of perModel.values()) {
    if (tokens.total > (topModels.get(agent)?.tokens ?? -1)) {
      topModels.set(agent, { label: modelLabel, tokens: tokens.total })
    }
  }

  const byAgent: AgentSummaryRow[] = enabledAgents
    .map((agent) => {
      const g = perAgent.get(agent)!
      g.tokens.costUsd = +g.tokens.costUsd.toFixed(6)
      applyCostAvailabilityFlags(g.tokens, g.hasPriced, g.hasUnpriced)
      const avgTps = g.durSec > 0 ? +(g.genOut / g.durSec).toFixed(1) : 0
      const sharePercent = totalTokens.total > 0 ? +((g.tokens.total / totalTokens.total) * 100).toFixed(1) : 0
      const topModel = topModels.get(agent)?.label ?? ''
      return {
        agent,
        providerLabel: providerLabelForAgent(agent, topModel),
        sharePercent,
        tokens: g.tokens,
        tps: { liveTps: avgTps, avgTps, peakTps: +g.peakTps.toFixed(1) },
        topModel: topModel || agent,
        ...(includeProvenance ? { provenance: finalizeProv(g.prov) } : {})
      }
    })
    .sort((a, b) => b.tokens.total - a.tokens.total)

  const sortedModels = [...perModel.values()].sort(
    (a, b) => b.tokens.costUsd - a.tokens.costUsd || b.tokens.total - a.tokens.total
  )
  const byModel: ModelSummaryRow[] = sortedModels.slice(0, MAX_MODEL_ROWS).map((g) => {
    g.tokens.costUsd = +g.tokens.costUsd.toFixed(6)
    applyCostAvailabilityFlags(g.tokens, g.hasPriced, g.hasUnpriced)
    const avgTps = g.durSec > 0 ? +(g.genOut / g.durSec).toFixed(1) : 0
    return {
      modelLabel: g.modelLabel,
      providerLabel: g.providerLabel,
      agent: g.agent,
      sharePercent: totalTokens.total > 0 ? +((g.tokens.total / totalTokens.total) * 100).toFixed(1) : 0,
      tokens: g.tokens,
      tps: { liveTps: avgTps, avgTps, peakTps: +g.peakTps.toFixed(1) },
      ...(includeProvenance ? { provenance: finalizeProv(g.prov) } : {})
    }
  })

  const sortedProjects = [...perProject.entries()].sort(
    ([, a], [, b]) => b.tokens.costUsd - a.tokens.costUsd || b.tokens.total - a.tokens.total
  )
  const byProject: ProjectSummaryRow[] = sortedProjects.slice(0, MAX_PROJECT_ROWS).map(([projectKey, g]) => {
    g.tokens.costUsd = +g.tokens.costUsd.toFixed(6)
    applyCostAvailabilityFlags(g.tokens, g.hasPriced, g.hasUnpriced)
    return {
      projectKey,
      label: g.label,
      sharePercent: totalTokens.total > 0 ? +((g.tokens.total / totalTokens.total) * 100).toFixed(1) : 0,
      tokens: g.tokens,
      sessionCount: g.sessionCount,
      ...(includeProvenance ? { provenance: finalizeProv(g.prov) } : {})
    }
  })

  const sortedBots = [...perBot.entries()].sort(
    ([, a], [, b]) => b.tokens.costUsd - a.tokens.costUsd || b.tokens.total - a.tokens.total
  )
  const byBot: BotSummaryRow[] = sortedBots.slice(0, MAX_BOT_ROWS).map(([botKey, g]) => {
    g.tokens.costUsd = +g.tokens.costUsd.toFixed(6)
    applyCostAvailabilityFlags(g.tokens, g.hasPriced, g.hasUnpriced)
    return {
      botKey,
      label: g.label,
      isManual: g.isManual,
      sharePercent: totalTokens.total > 0 ? +((g.tokens.total / totalTokens.total) * 100).toFixed(1) : 0,
      tokens: g.tokens,
      sessionCount: g.sessionCount,
      ...(includeProvenance ? { provenance: finalizeProv(g.prov) } : {})
    }
  })

  const avgTps = totalDurSec > 0 ? +(totalGenOut / totalDurSec).toFixed(1) : 0
  return {
    tokens: totalTokens,
    tps: { liveTps: avgTps, avgTps, peakTps: +totalPeakTps.toFixed(1) },
    previousTotalTokens: null,
    deltaPercent: null,
    buckets,
    byAgent,
    byModel,
    byProject,
    byBot,
    ...(includeProvenance ? { provenance: finalizeProv(totalProv) } : {})
  }
}

export function buildAllTimeStatsPayload(params: {
  archive: AllTimeArchiveV1
  recentSessions: readonly AllTimeSessionInput[]
  pricing: PricingEngine
  enabledAgents?: readonly AgentKind[]
  focusedProjectKey?: string | null
  now?: number
}): AllTimeStatsPayload {
  const now = params.now ?? Date.now()
  const enabledAgents = params.enabledAgents ?? ALL_AGENTS
  const boundary = params.archive.frozenBeforeMs

  const recentEntries = buildRecentRollupEntries(params.recentSessions, boundary, params.pricing)
  const allEntries = [...params.archive.entries, ...recentEntries]

  const worktreeProjectKey = params.focusedProjectKey?.trim().toLowerCase() || null
  const worktreeFrozen = worktreeProjectKey
    ? params.archive.entries.filter((e) => e.projectKey === worktreeProjectKey)
    : []
  const worktreeRecent = buildRecentRollupEntries(
    params.recentSessions.filter((s) => s.inWorktree),
    boundary,
    params.pricing
  )
  const worktreeEntries = [...worktreeFrozen, ...worktreeRecent]

  const hasNonOrca = allEntries.some((e) => e.provenance !== 'orca')
  const archiveMeta: AllTimeArchiveMeta = {
    frozenBeforeMs: params.archive.frozenBeforeMs,
    lastFrozenAt: params.archive.lastFrozenAt,
    lastFreezeDateKey: params.archive.lastFreezeDateKey,
    frozenEntryCount: params.archive.entries.length,
    archiveBytes: Buffer.byteLength(JSON.stringify(params.archive), 'utf8')
  }

  return {
    generatedAt: now,
    all: aggregateRollupEntries(allEntries, enabledAgents, now, true),
    worktree: aggregateRollupEntries(worktreeEntries, enabledAgents, now, true),
    ...(hasNonOrca
      ? {
          bySource: {
            orca: {
              all: aggregateRollupEntries(
                allEntries.filter((e) => e.provenance === 'orca'),
                enabledAgents,
                now,
                false
              ),
              worktree: aggregateRollupEntries(
                worktreeEntries.filter((e) => e.provenance === 'orca'),
                enabledAgents,
                now,
                false
              )
            },
            external: {
              all: aggregateRollupEntries(
                allEntries.filter((e) => e.provenance !== 'orca'),
                enabledAgents,
                now,
                false
              ),
              worktree: aggregateRollupEntries(
                worktreeEntries.filter((e) => e.provenance !== 'orca'),
                enabledAgents,
                now,
                false
              )
            }
          }
        }
      : {}),
    archive: archiveMeta
  }
}
