import type {} from 'orca'

export type AgentKind = 'claude' | 'codex' | 'antigravity' | 'gemini'

export type PeriodTab = 'day' | 'week' | 'month' | 'all'

export type DashboardTab = 'live' | 'sessions' | PeriodTab | 'quotas'

export type ViewTab = DashboardTab

export type ScopeMode = 'all' | 'worktree'

export type SessionsSortMode = 'newest' | 'cost'

export type SourceFilterMode = 'all' | 'orca' | 'external'

export type ProvenanceBucket = 'orca' | 'external' | 'cli'

export type ProvenanceClient =
  | 'orca'
  | 'codex-app'
  | 'vscode'
  | 'agy-ide'
  | 'external-cli'
  | 'external-other'
  | 'cli'

export interface CostAvailabilityFlags {
  /** True when all token-bearing turns in this bucket used models without a known pricing rate. */
  costUnavailable?: boolean
  /** True when some (but not all) token-bearing turns lacked pricing rates; `costUsd` reflects priced turns only. */
  hasUnpricedCost?: boolean
}

export function applyCostAvailabilityFlags<T extends CostAvailabilityFlags>(
  target: T,
  hasPriced: boolean,
  hasUnpriced: boolean
): T {
  if (hasUnpriced && !hasPriced) {
    target.costUnavailable = true
    delete target.hasUnpricedCost
  } else if (hasUnpriced && hasPriced) {
    delete target.costUnavailable
    target.hasUnpricedCost = true
  } else {
    delete target.costUnavailable
    delete target.hasUnpricedCost
  }
  return target
}

export function mergeCostAvailabilityState(
  items: ReadonlyArray<CostAvailabilityFlags & { totalTokens: number }>
): CostAvailabilityFlags {
  let hasPriced = false
  let hasUnpriced = false
  for (const item of items) {
    if (item.costUnavailable || item.hasUnpricedCost) {
      hasUnpriced = true
    }
    if (item.totalTokens > 0 && !item.costUnavailable) {
      hasPriced = true
    }
  }
  return applyCostAvailabilityFlags({}, hasPriced, hasUnpriced)
}

export interface ProvenanceBucketMetrics extends CostAvailabilityFlags {
  tokens: number
  costUsd: number
  sessionCount: number
}

export interface ProvenanceClientBreakdownEntry extends CostAvailabilityFlags {
  client: ProvenanceClient
  bucket: ProvenanceBucket
  label: string
  tokens: number
  costUsd: number
  sessionCount: number
}

export interface ProvenanceSummary {
  orca: ProvenanceBucketMetrics
  external: ProvenanceBucketMetrics
  cli: ProvenanceBucketMetrics
  clients?: ProvenanceClientBreakdownEntry[]
}

export type StatsBreakdownMode = 'agent' | 'model' | 'project' | 'bot'

export type AgentRunState = 'working' | 'waiting' | 'blocked' | 'done'

export interface BackgroundTaskInfo {
  id: string
  label: string
  startedAt: number
}

export interface TokenBreakdown extends CostAvailabilityFlags {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
  total: number
  costUsd: number
}

export interface TpsStats {
  liveTps: number
  avgTps: number
  peakTps: number
}

export interface OrcaLiveAgentInfo {
  terminalId: string | null
  sessionId?: string | null
  workspaceId?: string
  tabId?: string | null
  title: string | null
  agent: string | null
  state: AgentRunState
  stateStartedAt: number
  workspacePath?: string | null
}

export interface LiveAgentCard {
  id: string
  /** Stable session identity (`<agent>:<sessionId>` or terminal ID) for 1s live drill-down */
  sessionKey: string
  /** Parent session identity when this card represents a nested subagent. */
  parentSessionKey?: string | null
  /** Orca terminal to focus when this card represents a terminal-backed agent. */
  terminalId: string | null
  agent: AgentKind
  providerLabel: string
  modelLabel: string
  /** Observed reasoning levels in chronological order; empty means the source did not record one. */
  reasoningLevels?: string[]
  state: AgentRunState
  title: string
  projectName: string | null
  workspaceName: string
  workspacePath: string | null
  /** Orcabot owner name for the local workspace, when attributed via `orca worktree ps`. */
  botName?: string | null
  /** Coarse usage source provenance bucket (`orca` | `external` | `cli`). */
  provenanceBucket?: ProvenanceBucket
  /** Specific usage source provenance client code. */
  provenanceClient?: ProvenanceClient
  /** Display badge label for non-Orca sessions (`Codex App`, `AGY IDE`, `VS Code`, `External CLI`, `CLI`), or `null` for Orca. */
  provenanceLabel?: string | null
  updatedAt: number
  tps: TpsStats
  sparkline: number[]
  /** 60 one-second buckets (`[t-59s .. t]`) of output+reasoning token velocity (`tok/s`) */
  outSeries: number[]
  /** 60 one-second buckets (`[t-59s .. t]`) of input+cache token velocity (`tok/s`) */
  inSeries: number[]
  /** Integer Unix second corresponding to the last element (`index 59`) of `outSeries`/`inSeries` */
  seriesEndSec?: number
  /** Current 1s output token velocity (`tok/s`) */
  liveOutRate: number
  /** Current 1s input token velocity (`tok/s`) */
  liveInRate: number
  /** Active background tasks (e.g. async shell commands) currently running for this session. */
  backgroundTasks?: BackgroundTaskInfo[]
  tokens: TokenBreakdown
}

export interface WorktreeSessionItem {
  sessionId: string
  agent: AgentKind
  providerLabel: string
  modelLabel: string
  reasoningLevels?: string[]
  title: string
  projectName: string | null
  workspaceName: string
  workspacePath: string | null
  /** Orcabot owner name for the local workspace, when attributed via `orca worktree ps`. */
  botName?: string | null
  /** Coarse usage source provenance bucket (`orca` | `external` | `cli`). */
  provenanceBucket?: ProvenanceBucket
  /** Specific usage source provenance client code. */
  provenanceClient?: ProvenanceClient
  /** Display badge label for non-Orca sessions (`Codex App`, `AGY IDE`, `VS Code`, `External CLI`, `CLI`), or `null` for Orca. */
  provenanceLabel?: string | null
  updatedAt: number
  createdAt: number
  active: boolean
  tps: TpsStats
  tokens: TokenBreakdown
}

export interface TimeBucket extends CostAvailabilityFlags {
  key: string
  label: string
  startMs: number
  endMs: number
  totalTokens: number
  costUsd: number
  byAgent: Record<AgentKind, number>
  /** Tokens per 3 hours of the local day, from midnight. Only the 30-day view has it. */
  slots?: number[]
}

export interface AgentSummaryRow {
  agent: AgentKind
  providerLabel: string
  sharePercent: number
  tokens: TokenBreakdown
  tps: TpsStats
  topModel: string
  provenance?: ProvenanceSummary
}

export interface ModelSummaryRow {
  modelLabel: string
  providerLabel: string
  agent: AgentKind
  sharePercent: number
  tokens: TokenBreakdown
  tps: TpsStats
  provenance?: ProvenanceSummary
}

export interface ProjectSummaryRow {
  projectKey: string
  label: string
  sharePercent: number
  tokens: TokenBreakdown
  sessionCount: number
  provenance?: ProvenanceSummary
}

export interface BotSummaryRow {
  botKey: string
  label: string
  isManual: boolean
  sharePercent: number
  tokens: TokenBreakdown
  sessionCount: number
  provenance?: ProvenanceSummary
}

export interface PeriodSummary {
  tokens: TokenBreakdown
  tps: TpsStats
  previousTotalTokens: number | null
  deltaPercent: number | null
  buckets: TimeBucket[]
  byAgent: AgentSummaryRow[]
  byModel?: ModelSummaryRow[]
  byProject?: ProjectSummaryRow[]
  byBot?: BotSummaryRow[]
  provenance?: ProvenanceSummary
}

export interface ScopedPeriodsSnapshot {
  all: {
    day: PeriodSummary
    week: PeriodSummary
    month: PeriodSummary
  }
  worktree: {
    day: PeriodSummary
    week: PeriodSummary
    month: PeriodSummary
  }
}

export interface AllTimeArchiveMeta {
  frozenBeforeMs: number
  lastFrozenAt: number
  lastFreezeDateKey: string
  frozenEntryCount: number
  archiveBytes: number
}

export interface AllTimeStatsPayload {
  generatedAt: number
  all: PeriodSummary
  worktree: PeriodSummary
  bySource?: {
    orca: { all: PeriodSummary; worktree: PeriodSummary }
    external: { all: PeriodSummary; worktree: PeriodSummary }
  }
  archive: AllTimeArchiveMeta
}

export interface PricingStatus {
  source: 'online' | 'cache' | 'builtin'
  syncedAt: number | null
  modelCount: number
  lastError: string | null
}

export type QuotaProviderKind = 'codex' | 'antigravity' | 'claude'

export type QuotaProviderStatus = 'ok' | 'unavailable' | 'error' | 'loading'

export interface QuotaWindow {
  /** Percentage of quota used (0-100) */
  usedPercent: number
  /** Window duration in minutes (e.g. 300 for 5h, 10080 for 7d) */
  windowMinutes: number
  /** Epoch ms when this window resets, or null if unknown */
  resetsAt: number | null
  /** Human-readable reset description (e.g. "Wed 3:53 PM"), or null */
  resetDescription: string | null
}

export interface QuotaPool {
  /** Stable slug id (e.g. "gemini-models", "claude-and-gpt-models") */
  id: string
  /** Pool display name (e.g. "Gemini Models", "Claude and GPT models") */
  label: string
  /** 5-hour window, or null if not available */
  session: QuotaWindow | null
  /** 7-day weekly window, or null if not available */
  weekly: QuotaWindow | null
}

export interface QuotaResetCredits {
  availableCount: number
  totalEarnedCount: number
  nextExpiresAt: number | null
}

export interface QuotaAccountSummary {
  id: string | null
  email: string | null
  label: string | null
  authKind: string | null
  active: boolean
  status: QuotaProviderStatus
  session: QuotaWindow | null
  weekly: QuotaWindow | null
  pools: QuotaPool[]
  error: string | null
}

export interface LocalQuotaUsageWindow extends CostAvailabilityFlags {
  totalTokens: number
  inputTokens: number
  outputTokens: number
  reasoningTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  costUsd: number
  turnCount: number
  sessionCount: number
  rateLimitHits: number | null
}

export interface LocalActivityBucket extends CostAvailabilityFlags {
  startMs: number
  totalTokens: number
  costUsd: number
  turnCount: number
}

export interface LocalDailyBucket extends CostAvailabilityFlags {
  dayKey: string
  totalTokens: number
  costUsd: number
  turnCount: number
  isToday: boolean
}

export interface LocalModelMixEntry {
  model: string
  totalTokens: number
  pct: number
  isOther?: boolean
}

export interface QuotaProviderSnapshot {
  provider: QuotaProviderKind
  label: string
  status: QuotaProviderStatus
  error: string | null
  accountEmail: string | null
  authKind: string | null
  session: QuotaWindow | null
  weekly: QuotaWindow | null
  pools: QuotaPool[]
  resetCredits: QuotaResetCredits | null
  accounts: QuotaAccountSummary[]
  updatedAt: number | null
  /** Whether Orca supplied official quota windows or model pools for this provider. */
  officialQuotaAvailable?: boolean
  local: {
    window5h: LocalQuotaUsageWindow
    window7d: LocalQuotaUsageWindow
    activity5h?: LocalActivityBucket[]
    daily7d?: LocalDailyBucket[]
    modelMix7d?: LocalModelMixEntry[]
    cacheHitRate7d?: number | null
  }
}

export const DEFAULT_QUOTA_ALERT_PERCENT = 85

export type QuotaSeverity = 'normal' | 'warn' | 'crit'

/**
 * Resolves unified quota warning and critical thresholds from the `quotaAlertPercent` setting.
 * Returns `null` when alerts are disabled (`<= 0`).
 */
export function resolveQuotaAlertThresholds(
  alertPercent: number | null | undefined = DEFAULT_QUOTA_ALERT_PERCENT
): { warn: number; crit: number } | null {
  const raw =
    typeof alertPercent === 'number' && Number.isFinite(alertPercent)
      ? Math.round(alertPercent)
      : DEFAULT_QUOTA_ALERT_PERCENT
  if (raw <= 0) return null
  const clamped = Math.min(100, raw)
  const warn = clamped
  const crit = clamped >= 95 ? clamped : Math.min(95, Math.max(clamped + 10, 90))
  return { warn, crit }
}

/**
 * Classifies a quota usage percentage using the same threshold rules across both
 * the status bar alert indicator and the Quotas dashboard gauges.
 */
export function classifyQuotaSeverity(
  usedPercent: number,
  alertPercent: number | null | undefined = DEFAULT_QUOTA_ALERT_PERCENT
): QuotaSeverity {
  const pct = Number.isFinite(usedPercent) ? usedPercent : 0
  const thresholds = resolveQuotaAlertThresholds(alertPercent)
  if (!thresholds) return 'normal'
  if (pct >= thresholds.crit) return 'crit'
  if (pct >= thresholds.warn) return 'warn'
  return 'normal'
}

export interface QuotasSnapshot {
  /** `disabled`: every quota provider is switched off in the plugin settings. */
  source: 'live' | 'cache' | 'loading' | 'error' | 'disabled'
  syncedAt: number | null
  refreshing: boolean
  lastError: string | null
  /** Active `quotaAlertPercent` setting (`0` = off, `1..100` = warn threshold). */
  alertPercent?: number
  providers: QuotaProviderSnapshot[]
}

export interface WorkspaceFocusInfo {
  id: string | null
  project: string | null
  name: string | null
  branch: string | null
  path: string | null
}

export interface HostOption {
  id: string
  name: string
}

export type RemoteHostErrorCode = 'unreachable' | 'not-installed' | 'no-data'

/** Which machine the panel shows; present once this Orca has a paired server to choose from. */
export interface HostViewState {
  seq: number
  /** Paired Orca server id, or null for this machine. */
  selectedId: string | null
  options: HostOption[]
  status: 'local' | 'connecting' | 'ok' | 'error'
  errorCode: RemoteHostErrorCode | null
  errorDetail: string | null
  /** When the shown remote data arrived, or null while there is none. */
  fetchedAt: number | null
}

export interface DashboardSnapshot {
  generatedAt: number
  /** Time zone the usage is counted in when it is not the system one. */
  timeZone?: string
  host?: HostViewState
  workspace: WorkspaceFocusInfo
  pricing: PricingStatus
  quotas?: QuotasSnapshot
  /** Agents switched off in the plugin settings; the panel drops any open detail of them. */
  disabledAgents?: AgentKind[]
  live: {
    tokens: TokenBreakdown
    tps: TpsStats
    agents: LiveAgentCard[]
    subagents: LiveAgentCard[]
  }
  sessions: WorktreeSessionItem[]
  /** Cross-workspace recent & highest-cost conversations across enabled agents. */
  sessionsAll?: WorktreeSessionItem[]
  periods: ScopedPeriodsSnapshot
  /** Pre-filtered period summaries by usage source (`orca` vs `external` = External & CLI). */
  periodsBySource?: {
    orca: ScopedPeriodsSnapshot
    external: ScopedPeriodsSnapshot
  }
}

export interface LiveAgentPollResult {
  generatedAt: number
  agent: LiveAgentCard | null
}

declare module 'orca' {
  interface PluginRequests {
    'dashboard.get': {
      input: { forceScan?: boolean; locale?: string }
      output: DashboardSnapshot
    }
    'agent.livePoll': {
      input: { sessionKey: string }
      output: LiveAgentPollResult
    }
    'session.focus': {
      input: { terminalId: string }
      output: { focused: boolean }
    }
    'pricing.refresh': {
      input: Record<string, never>
      output: PricingStatus
    }
    'quotas.refresh': {
      input: Record<string, never>
      output: QuotasSnapshot
    }
    'stats.allTime': {
      input: { forceFreeze?: boolean }
      output: AllTimeStatsPayload
    }
    'host.select': {
      input: { hostId: string | null }
      output: DashboardSnapshot
    }
    'view.set': {
      input: { tab?: ViewTab; scope?: ScopeMode; locale?: string; liveAgentKey?: string | null }
      output: {
        tab: ViewTab
        scope: ScopeMode
        locale: string | null
        liveAgentKey: string | null
      }
    }
  }

  interface PluginPanelEvents {
    'dashboard.updated': DashboardSnapshot
    'view.changed': {
      tab?: ViewTab
      scope?: ScopeMode
      locale?: string | null
      liveAgentKey?: string | null
    }
  }
}
