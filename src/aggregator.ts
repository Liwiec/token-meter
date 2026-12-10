import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  inferAgentFromTerminalTitle,
  isGenericTerminalTabLabel,
  type JournalIndex
} from './journal'
import { isUncPath, resolveBotEntryForPath } from './orca-cli'
import type {
  ParsedTurnUsage,
  SessionProvenanceSignals,
  SessionTranscriptState,
  SpawnedSubagentMeta
} from './parsers'
import { type PricingEngine, providerLabelForAgent } from './pricing'
import {
  type AgentKind,
  type AgentRunState,
  type AgentSummaryRow,
  applyCostAvailabilityFlags,
  type BackgroundTaskInfo,
  type BotSummaryRow,
  type DashboardSnapshot,
  type LiveAgentCard,
  mergeCostAvailabilityState,
  type ModelSummaryRow,
  type OrcaLiveAgentInfo,
  type PeriodSummary,
  type ProjectSummaryRow,
  type ProvenanceBucket,
  type ProvenanceBucketMetrics,
  type ProvenanceClient,
  type ProvenanceClientBreakdownEntry,
  type ProvenanceSummary,
  type TimeBucket,
  type TokenBreakdown,
  type TpsStats,
  type WorktreeSessionItem
} from './protocol'
import { inferSourceDirKind } from './scanner'

export { type OrcaLiveAgentInfo }

export const ALL_AGENTS: readonly AgentKind[] = ['claude', 'codex', 'antigravity', 'gemini']

const DEFAULT_MODEL_DISPLAY: Record<AgentKind, string> = {
  claude: 'claude-sonnet-4-6',
  codex: 'gpt-6.1-sol',
  antigravity: 'gemini-3-pro',
  gemini: 'gemini-2.5-pro'
}

export interface KnownOrcaWorkspace {
  id: string
  project: string
  name: string
  path: string
  branch: string | null
}

export interface WorkspaceRuntimeContext {
  focusedId?: string | null
  focusedProject?: string | null
  focusedName: string | null
  focusedBranch: string | null
  focusedPath: string | null
  knownWorkspaces?: KnownOrcaWorkspace[]
  liveAgents: OrcaLiveAgentInfo[]
  /** Cached local workspace path -> Orcabot name (or null manual sentinel) mapping populated asynchronously. */
  botByWorkspacePath?: ReadonlyMap<string, string | null>
  /** Agents switched off in the plugin settings. */
  disabledAgents?: ReadonlySet<AgentKind>
  /** Optional home directory override (defaults to TOKEN_PULSE_HOME_DIR or os.homedir()). */
  homeDir?: string
  /** Optional Orca app data directories for Antigravity managed-dir provenance detection. */
  orcaAppDirs?: readonly string[]
}

export function emptyTokenBreakdown(): TokenBreakdown {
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

export function emptyTpsStats(): TpsStats {
  return {
    liveTps: 0,
    avgTps: 0,
    peakTps: 0
  }
}

export function stripGitRefPrefix(branch: string | null | undefined): string | null {
  if (!branch) return null
  const trimmed = branch.trim()
  if (!trimmed) return null
  return trimmed.replace(/^refs\/heads\//, '')
}

const realpathCache = new Map<string, string>()

export function normalizeFsPath(p: string | null | undefined): string | null {
  if (!p) return null
  const rawTrimmed = p.trim()
  if (!rawTrimmed) return null
  if (/^[a-zA-Z]:[\\/]+$/.test(rawTrimmed)) {
    return `${rawTrimmed.slice(0, 2)}${rawTrimmed.includes('\\') ? '\\' : '/'}`
  }
  if (isUncPath(rawTrimmed)) {
    return rawTrimmed.replace(/[\\/]+$/, '') || rawTrimmed
  }
  const trimmed = rawTrimmed === '/' ? '/' : rawTrimmed.replace(/[\\/]+$/, '')
  if (!trimmed) return null
  const cached = realpathCache.get(trimmed)
  if (cached) return cached
  let resolved: string
  try {
    resolved = fs.realpathSync.native(trimmed)
  } catch {
    try {
      resolved = fs.realpathSync(trimmed)
    } catch {
      resolved = path.resolve(trimmed)
    }
  }
  if (realpathCache.size > 2000) realpathCache.clear()
  realpathCache.set(trimmed, resolved)
  return resolved
}

export function isSameOrChildWorktreePath(
  sessionPath: string | null | undefined,
  worktreePath: string | null | undefined
): boolean {
  const sNorm = normalizeFsPath(sessionPath)
  const wNorm = normalizeFsPath(worktreePath)
  if (!sNorm || !wNorm) return false
  if (sNorm === wNorm) return true
  return sNorm.startsWith(wNorm + path.sep)
}

function resolveWorkspaceBotEntry(
  workspacePath: string | null | undefined,
  botByWorkspacePath: ReadonlyMap<string, string | null> | undefined
): { matched: boolean; botName: string | null } {
  if (!workspacePath || !botByWorkspacePath || botByWorkspacePath.size === 0) {
    return { matched: false, botName: null }
  }
  const direct = resolveBotEntryForPath(workspacePath, botByWorkspacePath)
  if (direct.matched) return direct
  if (isUncPath(workspacePath)) return { matched: false, botName: null }
  const real = normalizeFsPath(workspacePath)
  if (real && real !== workspacePath) {
    return resolveBotEntryForPath(real, botByWorkspacePath)
  }
  return { matched: false, botName: null }
}

function resolveWorkspaceBotName(
  workspacePath: string | null | undefined,
  botByWorkspacePath: ReadonlyMap<string, string | null> | undefined
): string | null {
  return resolveWorkspaceBotEntry(workspacePath, botByWorkspacePath).botName
}

interface SessionBotLookupNode {
  workspacePath: string | null
  parentSessionKey: string | null
}

function buildSessionBotLookup(
  sessions: Iterable<EnrichedSession> | undefined,
  liveAgents: readonly OrcaLiveAgentInfo[]
): Map<string, SessionBotLookupNode> {
  const lookup = new Map<string, SessionBotLookupNode>()
  if (sessions) {
    for (const s of sessions) {
      const key = `${s.state.agent}:${s.state.sessionId}`
      lookup.set(key, {
        workspacePath: s.workspacePath,
        parentSessionKey: parentSessionKey(s.state.agent, s.state.parentSessionId)
      })
    }
  }
  for (const la of liveAgents) {
    const key = liveSessionKey(la)
    if (!key) continue
    const prev = lookup.get(key)
    if (!prev) {
      lookup.set(key, { workspacePath: la.workspacePath ?? null, parentSessionKey: null })
    } else if (!prev.workspacePath && la.workspacePath) {
      lookup.set(key, { ...prev, workspacePath: la.workspacePath })
    }
  }
  return lookup
}

function resolveSessionBotName(
  sessionKey: string,
  directPath: string | null | undefined,
  initialParentKey: string | null | undefined,
  botByWorkspacePath: ReadonlyMap<string, string | null> | undefined,
  lookup: ReadonlyMap<string, SessionBotLookupNode>
): string | null {
  if (!botByWorkspacePath || botByWorkspacePath.size === 0) return null
  const direct = resolveWorkspaceBotEntry(directPath, botByWorkspacePath)
  if (direct.matched) return direct.botName
  const visited = new Set<string>([sessionKey])
  let curParent = initialParentKey ?? null
  while (curParent && !visited.has(curParent)) {
    visited.add(curParent)
    const parentNode = lookup.get(curParent)
    if (!parentNode) break
    const inherited = resolveWorkspaceBotEntry(parentNode.workspacePath, botByWorkspacePath)
    if (inherited.matched) return inherited.botName
    curParent = parentNode.parentSessionKey
  }
  return null
}

export interface ResolvedProvenance {
  bucket: ProvenanceBucket
  client: ProvenanceClient
  label: string
}

function sanitizeClientLabel(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const cleaned = raw.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!cleaned) return null
  return cleaned.length > 32 ? `${cleaned.slice(0, 31)}…` : cleaned
}

function isPathUnderRoot(normPath: string, normRoot: string | null): boolean {
  if (!normRoot) return false
  if (normPath === normRoot) return true
  return normPath.startsWith(normRoot + path.sep)
}

function isOrcaExclusiveWorkspacePath(
  workspacePath: string | null | undefined,
  homeNorm: string | null
): boolean {
  const norm = normalizeFsPath(workspacePath)
  if (!norm) return false
  if (homeNorm) {
    const botsRoot = normalizeFsPath(path.join(homeNorm, '.orca', 'bots'))
    const dotOrcaWorkspaces = normalizeFsPath(path.join(homeNorm, '.orca', 'workspaces'))
    const orcaWorkspaces = normalizeFsPath(path.join(homeNorm, 'orca', 'workspaces'))
    if (
      isPathUnderRoot(norm, botsRoot) ||
      isPathUnderRoot(norm, dotOrcaWorkspaces) ||
      isPathUnderRoot(norm, orcaWorkspaces)
    ) {
      return true
    }
  }
  const segments = norm.split(/[\\/]+/).filter(Boolean)
  const dotOrcaIdx = segments.indexOf('.orca')
  if (dotOrcaIdx >= 0) {
    const child = segments[dotOrcaIdx + 1]
    if (child === 'bots' || child === 'workspaces') return true
  }
  return false
}

function isUnderDotOrca(
  workspacePath: string | null | undefined,
  homeNorm: string | null
): boolean {
  const norm = normalizeFsPath(workspacePath)
  if (!norm) return false
  if (homeNorm) {
    const dotOrcaRoot = normalizeFsPath(path.join(homeNorm, '.orca'))
    if (isPathUnderRoot(norm, dotOrcaRoot)) return true
  }
  const segments = norm.split(/[\\/]+/).filter(Boolean)
  return segments.includes('.orca')
}

function isInRegisteredWorkspace(
  workspacePath: string | null | undefined,
  indexedWorkspaces: readonly IndexedWorkspace[]
): boolean {
  const norm = normalizeFsPath(workspacePath)
  if (!norm) return false
  for (const w of indexedWorkspaces) {
    if (norm === w.normPath || norm.startsWith(w.normPath + path.sep)) {
      return true
    }
  }
  return false
}

function isExplicitExternalGuiProvenance(prov: ResolvedProvenance | undefined): boolean {
  if (!prov || prov.bucket !== 'external') return false
  return (
    prov.client === 'codex-app' ||
    prov.client === 'vscode' ||
    prov.client === 'agy-ide' ||
    prov.client === 'external-other'
  )
}

export function resolveSessionProvenance(params: {
  state: SessionTranscriptState
  workspacePath: string | null
  botName: string | null
  liveAgent?: OrcaLiveAgentInfo
  indexedWorkspaces: readonly IndexedWorkspace[]
  homeDir?: string
  orcaAppDirs?: readonly string[]
  parentProvenance?: ResolvedProvenance
}): ResolvedProvenance {
  const {
    state,
    workspacePath,
    botName,
    liveAgent,
    indexedWorkspaces,
    homeDir,
    orcaAppDirs,
    parentProvenance
  } = params
  const effectiveHome = homeDir || process.env.TOKEN_PULSE_HOME_DIR || os.homedir()
  const homeNorm = normalizeFsPath(effectiveHome)
  const signals = state.provenanceSignals
  const isOrcaObserved = Boolean(state.orcaObserved || liveAgent?.terminalId)
  const hasDirectOrcaSignal = isOrcaObserved || Boolean(signals?.orcaMarker)
  const parentIsExternalGui = isExplicitExternalGuiProvenance(parentProvenance)

  if (signals?.source?.trim().toLowerCase() === 'relay-import') {
    return {
      bucket: 'external',
      client: 'external-other',
      label: sanitizeClientLabel(signals.originator) || 'External'
    }
  }

  if (state.agent === 'codex') {
    const orig = signals?.originator?.trim() || ''
    const origLower = orig.toLowerCase()
    const src = signals?.source?.trim().toLowerCase() || ''

    if (origLower === 'orca_desktop') {
      return { bucket: 'orca', client: 'orca', label: 'Orca' }
    }
    if (
      origLower === 'codex desktop' ||
      origLower === 'codex_desktop' ||
      origLower === 'codex app'
    ) {
      return { bucket: 'external', client: 'codex-app', label: 'Codex App' }
    }
    if (origLower === 'codex_vscode' || origLower.includes('vscode')) {
      return { bucket: 'external', client: 'vscode', label: 'VS Code' }
    }

    const isCliOriginator =
      !orig ||
      origLower === 'codex-tui' ||
      origLower === 'codex_tui' ||
      origLower === 'codex_exec' ||
      origLower === 'codex-exec' ||
      origLower === 'codex_cli_rs' ||
      origLower === 'codex'
    if (!isCliOriginator) {
      return {
        bucket: 'external',
        client: 'external-other',
        label: sanitizeClientLabel(orig) || 'External'
      }
    }

    if (src === 'vscode') {
      return { bucket: 'external', client: 'vscode', label: 'VS Code' }
    }

    if (hasDirectOrcaSignal) {
      return { bucket: 'orca', client: 'orca', label: 'Orca' }
    }
    if (parentIsExternalGui && parentProvenance) {
      return parentProvenance
    }
    if (botName != null || isOrcaExclusiveWorkspacePath(workspacePath, homeNorm)) {
      return { bucket: 'orca', client: 'orca', label: 'Orca' }
    }
    if (
      parentProvenance &&
      (parentProvenance.bucket === 'orca' || parentProvenance.bucket === 'external')
    ) {
      return parentProvenance
    }
    if (
      workspacePath &&
      !isInRegisteredWorkspace(workspacePath, indexedWorkspaces) &&
      !isUnderDotOrca(workspacePath, homeNorm)
    ) {
      return { bucket: 'external', client: 'external-cli', label: 'External CLI' }
    }
    return { bucket: 'cli', client: 'cli', label: 'CLI' }
  }

  if (state.agent === 'antigravity') {
    const dirKind =
      signals?.sourceDirKind && signals.sourceDirKind !== 'unknown'
        ? signals.sourceDirKind
        : inferSourceDirKind('antigravity', state.filePath, effectiveHome, orcaAppDirs)

    if (dirKind === 'orca-managed') {
      return { bucket: 'orca', client: 'orca', label: 'Orca' }
    }
    if (dirKind === 'agy-ide') {
      return { bucket: 'external', client: 'agy-ide', label: 'AGY IDE' }
    }
    if (hasDirectOrcaSignal) {
      return { bucket: 'orca', client: 'orca', label: 'Orca' }
    }
    if (parentIsExternalGui && parentProvenance) {
      return parentProvenance
    }
    if (botName != null || isOrcaExclusiveWorkspacePath(workspacePath, homeNorm)) {
      return { bucket: 'orca', client: 'orca', label: 'Orca' }
    }
    if (
      parentProvenance &&
      (parentProvenance.bucket === 'orca' || parentProvenance.bucket === 'external')
    ) {
      return parentProvenance
    }
    if (
      workspacePath &&
      !isInRegisteredWorkspace(workspacePath, indexedWorkspaces) &&
      !isUnderDotOrca(workspacePath, homeNorm)
    ) {
      return { bucket: 'external', client: 'external-cli', label: 'External CLI' }
    }
    return { bucket: 'cli', client: 'cli', label: 'CLI' }
  }

  if (state.agent === 'claude') {
    const ep = signals?.entrypoint?.trim() || ''
    const epLower = ep.toLowerCase()
    if (epLower && epLower !== 'cli' && epLower !== 'sdk-cli') {
      if (epLower.includes('vscode')) {
        return { bucket: 'external', client: 'vscode', label: 'VS Code' }
      }
      return {
        bucket: 'external',
        client: 'external-other',
        label: sanitizeClientLabel(ep) || 'External'
      }
    }
    if (hasDirectOrcaSignal) {
      return { bucket: 'orca', client: 'orca', label: 'Orca' }
    }
    if (parentIsExternalGui && parentProvenance) {
      return parentProvenance
    }
    if (botName != null || isOrcaExclusiveWorkspacePath(workspacePath, homeNorm)) {
      return { bucket: 'orca', client: 'orca', label: 'Orca' }
    }
    if (
      parentProvenance &&
      (parentProvenance.bucket === 'orca' || parentProvenance.bucket === 'external')
    ) {
      return parentProvenance
    }
    if (
      workspacePath &&
      !isInRegisteredWorkspace(workspacePath, indexedWorkspaces) &&
      !isUnderDotOrca(workspacePath, homeNorm)
    ) {
      return { bucket: 'external', client: 'external-cli', label: 'External CLI' }
    }
    return { bucket: 'cli', client: 'cli', label: 'CLI' }
  }

  // Gemini CLI
  if (hasDirectOrcaSignal) {
    return { bucket: 'orca', client: 'orca', label: 'Orca' }
  }
  if (parentIsExternalGui && parentProvenance) {
    return parentProvenance
  }
  if (botName != null || isOrcaExclusiveWorkspacePath(workspacePath, homeNorm)) {
    return { bucket: 'orca', client: 'orca', label: 'Orca' }
  }
  if (
    parentProvenance &&
    (parentProvenance.bucket === 'orca' || parentProvenance.bucket === 'external')
  ) {
    return parentProvenance
  }
  if (
    workspacePath &&
    !isInRegisteredWorkspace(workspacePath, indexedWorkspaces) &&
    !isUnderDotOrca(workspacePath, homeNorm)
  ) {
    return { bucket: 'external', client: 'external-cli', label: 'External CLI' }
  }
  return { bucket: 'cli', client: 'cli', label: 'CLI' }
}

interface ProvenanceSlot {
  tokens: number
  costUsd: number
  sessionIds: Set<string>
  hasPriced: boolean
  hasUnpriced: boolean
}

interface ProvenanceAccumulator {
  orca: ProvenanceSlot
  external: ProvenanceSlot
  cli: ProvenanceSlot
  clients: Map<
    string,
    ProvenanceSlot & {
      client: ProvenanceClient
      bucket: ProvenanceBucket
      label: string
    }
  >
}

function createProvenanceAccumulator(): ProvenanceAccumulator {
  return {
    orca: { tokens: 0, costUsd: 0, sessionIds: new Set(), hasPriced: false, hasUnpriced: false },
    external: { tokens: 0, costUsd: 0, sessionIds: new Set(), hasPriced: false, hasUnpriced: false },
    cli: { tokens: 0, costUsd: 0, sessionIds: new Set(), hasPriced: false, hasUnpriced: false },
    clients: new Map()
  }
}

function addToProvenanceAccumulator(
  acc: ProvenanceAccumulator,
  prov: ResolvedProvenance,
  tokens: number,
  costUsd: number,
  sessionKey: string,
  costUnavailable = false
): void {
  const bucketSlot = acc[prov.bucket]
  bucketSlot.tokens += tokens
  bucketSlot.costUsd += costUsd
  bucketSlot.sessionIds.add(sessionKey)
  if (costUnavailable) bucketSlot.hasUnpriced = true
  else if (tokens > 0) bucketSlot.hasPriced = true

  const clientKey = `${prov.client}:${prov.label}`
  let clientSlot = acc.clients.get(clientKey)
  if (!clientSlot) {
    clientSlot = {
      client: prov.client,
      bucket: prov.bucket,
      label: prov.label,
      tokens: 0,
      costUsd: 0,
      sessionIds: new Set(),
      hasPriced: false,
      hasUnpriced: false
    }
    acc.clients.set(clientKey, clientSlot)
  }
  clientSlot.tokens += tokens
  clientSlot.costUsd += costUsd
  clientSlot.sessionIds.add(sessionKey)
  if (costUnavailable) clientSlot.hasUnpriced = true
  else if (tokens > 0) clientSlot.hasPriced = true
}

export function emptyProvenanceSummary(): ProvenanceSummary {
  return {
    orca: { tokens: 0, costUsd: 0, sessionCount: 0 },
    external: { tokens: 0, costUsd: 0, sessionCount: 0 },
    cli: { tokens: 0, costUsd: 0, sessionCount: 0 },
    clients: []
  }
}

const MAX_PROVENANCE_CLIENTS = 8
const MAX_PROJECT_ROWS = 12
const MAX_BOT_ROWS = 20
const MAX_MODEL_ROWS = 20
const MAX_SESSIONS_LIST = 40

function mergeProvenanceAccumulators(
  target: ProvenanceAccumulator,
  src: ProvenanceAccumulator
): void {
  for (const bucket of ['orca', 'external', 'cli'] as const) {
    target[bucket].tokens += src[bucket].tokens
    target[bucket].costUsd += src[bucket].costUsd
    target[bucket].hasPriced = target[bucket].hasPriced || src[bucket].hasPriced
    target[bucket].hasUnpriced = target[bucket].hasUnpriced || src[bucket].hasUnpriced
    for (const sid of src[bucket].sessionIds) target[bucket].sessionIds.add(sid)
  }
  for (const [key, entry] of src.clients.entries()) {
    let slot = target.clients.get(key)
    if (!slot) {
      slot = {
        client: entry.client,
        bucket: entry.bucket,
        label: entry.label,
        tokens: 0,
        costUsd: 0,
        sessionIds: new Set(),
        hasPriced: false,
        hasUnpriced: false
      }
      target.clients.set(key, slot)
    }
    slot.tokens += entry.tokens
    slot.costUsd += entry.costUsd
    slot.hasPriced = slot.hasPriced || entry.hasPriced
    slot.hasUnpriced = slot.hasUnpriced || entry.hasUnpriced
    for (const sid of entry.sessionIds) slot.sessionIds.add(sid)
  }
}

function finalizeProvenanceSummary(
  acc: ProvenanceAccumulator,
  expectedTotalCostUsd: number
): ProvenanceSummary {
  const targetCost = +expectedTotalCostUsd.toFixed(6)
  const costs: Record<ProvenanceBucket, number> = {
    orca: +acc.orca.costUsd.toFixed(6),
    external: +acc.external.costUsd.toFixed(6),
    cli: +acc.cli.costUsd.toFixed(6)
  }
  const bucketDiff = +(targetCost - (costs.orca + costs.external + costs.cli)).toFixed(6)
  if (bucketDiff !== 0) {
    const buckets: ProvenanceBucket[] = ['orca', 'external', 'cli']
    let largest: ProvenanceBucket | null = null
    for (const b of buckets) {
      if (acc[b].tokens > 0 && (!largest || acc[b].costUsd > acc[largest].costUsd)) {
        largest = b
      }
    }
    if (largest) {
      costs[largest] = Math.max(0, +(costs[largest] + bucketDiff).toFixed(6))
    }
  }

  const sortedRaw = Array.from(acc.clients.values())
    .filter((c) => c.tokens > 0)
    .sort((a, b) => b.costUsd - a.costUsd || b.tokens - a.tokens || a.label.localeCompare(b.label))

  const clients: ProvenanceClientBreakdownEntry[] = sortedRaw
    .slice(0, MAX_PROVENANCE_CLIENTS)
    .map((c) =>
      applyCostAvailabilityFlags<ProvenanceClientBreakdownEntry>(
        {
          client: c.client,
          bucket: c.bucket,
          label: c.label,
          tokens: c.tokens,
          costUsd: +c.costUsd.toFixed(6),
          sessionCount: c.sessionIds.size
        },
        c.hasPriced,
        c.hasUnpriced
      )
    )

  if (sortedRaw.length > MAX_PROVENANCE_CLIENTS) {
    const remainder = sortedRaw.slice(MAX_PROVENANCE_CLIENTS)
    let remTokens = 0
    let remCost = 0
    let remHasPriced = false
    let remHasUnpriced = false
    const remSessions = new Set<string>()
    for (const r of remainder) {
      remTokens += r.tokens
      remCost += r.costUsd
      if (r.hasPriced) remHasPriced = true
      if (r.hasUnpriced) remHasUnpriced = true
      for (const sid of r.sessionIds) remSessions.add(sid)
    }
    clients.push(
      applyCostAvailabilityFlags<ProvenanceClientBreakdownEntry>(
        {
          client: 'external-other',
          bucket: remainder[0].bucket,
          label: 'Other',
          tokens: remTokens,
          costUsd: +remCost.toFixed(6),
          sessionCount: remSessions.size
        },
        remHasPriced,
        remHasUnpriced
      )
    )
  }

  if (clients.length > 0) {
    const clientCostSum = clients.reduce((sum, c) => sum + c.costUsd, 0)
    const clientDiff = +(targetCost - clientCostSum).toFixed(6)
    if (clientDiff !== 0) {
      clients[0].costUsd = Math.max(0, +(clients[0].costUsd + clientDiff).toFixed(6))
    }
  }

  return {
    orca: applyCostAvailabilityFlags<ProvenanceBucketMetrics>(
      {
        tokens: acc.orca.tokens,
        costUsd: costs.orca,
        sessionCount: acc.orca.sessionIds.size
      },
      acc.orca.hasPriced,
      acc.orca.hasUnpriced
    ),
    external: applyCostAvailabilityFlags<ProvenanceBucketMetrics>(
      {
        tokens: acc.external.tokens,
        costUsd: costs.external,
        sessionCount: acc.external.sessionIds.size
      },
      acc.external.hasPriced,
      acc.external.hasUnpriced
    ),
    cli: applyCostAvailabilityFlags<ProvenanceBucketMetrics>(
      {
        tokens: acc.cli.tokens,
        costUsd: costs.cli,
        sessionCount: acc.cli.sessionIds.size
      },
      acc.cli.hasPriced,
      acc.cli.hasUnpriced
    ),
    clients
  }
}

function mergeProvenanceSignals(
  primary: SessionProvenanceSignals | undefined,
  secondary: SessionProvenanceSignals | undefined
): SessionProvenanceSignals | undefined {
  if (!primary && !secondary) return undefined
  const merged: SessionProvenanceSignals = {}
  const orig = primary?.originator || secondary?.originator
  if (orig) merged.originator = orig
  const src = primary?.source || secondary?.source
  if (src) merged.source = src
  const ep = primary?.entrypoint || secondary?.entrypoint
  if (ep) merged.entrypoint = ep
  const ps = primary?.promptSource || secondary?.promptSource
  if (ps) merged.promptSource = ps
  const to = primary?.turnOrigin || secondary?.turnOrigin
  if (to) merged.turnOrigin = to
  if (primary?.orcaMarker || secondary?.orcaMarker) merged.orcaMarker = true
  const primaryDir = primary?.sourceDirKind && primary.sourceDirKind !== 'unknown' ? primary.sourceDirKind : undefined
  const secondaryDir = secondary?.sourceDirKind && secondary.sourceDirKind !== 'unknown' ? secondary.sourceDirKind : undefined
  const dirKind = primaryDir ?? secondaryDir ?? primary?.sourceDirKind ?? secondary?.sourceDirKind
  if (dirKind) merged.sourceDirKind = dirKind
  return Object.keys(merged).length > 0 ? merged : undefined
}

interface EnrichedSession {
  state: SessionTranscriptState
  mergedOrcaObserved?: boolean
  mergedProvenanceSignals?: SessionProvenanceSignals
  isSubagent: boolean
  title: string
  projectName: string | null
  workspacePath: string | null
  workspaceName: string
  botName: string | null
  provenance: ResolvedProvenance
  modelLabel: string
  reasoningLevels: string[]
  providerLabel: string
  tokens: TokenBreakdown
  tps: TpsStats
  sparkline: number[]
  maxTurnTimestampMs: number
}

export function mapOrcaAgentKind(raw: string | null | undefined): AgentKind | null {
  switch (raw?.trim().toLowerCase()) {
    case 'claude': case 'claude-code': case 'claude code': return 'claude'
    case 'codex': case 'openai-codex': case 'openai codex': return 'codex'
    case 'antigravity': case 'agy': return 'antigravity'
    case 'gemini': case 'gemini-cli': case 'gemini cli': return 'gemini'
    default: return null
  }
}

function parentSessionKey(agent: AgentKind, parentId: string | null): string | null {
  const value = parentId?.trim() ?? ''
  if (!value) return null
  return value.includes(':') ? value : `${agent}:${value}`
}

function computeTurnSummary(
  agent: AgentKind,
  turns: Iterable<ParsedTurnUsage>,
  pricing: PricingEngine,
  fallbackModel: string | null
): {
  tokens: TokenBreakdown
  tps: TpsStats
  sparkline: number[]
  topModel: string
  maxTurnTimestampMs: number
} {
  const tokens = emptyTokenBreakdown()
  let hasPriced = false
  let hasUnpriced = false
  let weightedGenTokens = 0
  let weightedDurSec = 0
  let peakTps = 0
  let latestTps = 0
  let latestTs = 0
  let maxTurnTimestampMs = -Infinity
  const sparkPoints: Array<{ ts: number; tps: number }> = []
  const modelCounts = new Map<string, number>()

  for (const t of turns) {
    if (Number.isFinite(t.timestampMs) && t.timestampMs > maxTurnTimestampMs) {
      maxTurnTimestampMs = t.timestampMs
    }
    tokens.input += t.input
    tokens.output += t.output
    tokens.reasoning += t.reasoning
    tokens.cacheRead += t.cacheRead
    tokens.cacheWrite += t.cacheWrite
    tokens.total += t.total

    const turnModel = t.model || fallbackModel
    if (turnModel) {
      modelCounts.set(turnModel, (modelCounts.get(turnModel) ?? 0) + t.total)
    }

    const est = pricing.estimateCost(
      agent,
      turnModel,
      {
        input: t.input,
        output: t.output,
        reasoning: t.reasoning,
        cacheRead: t.cacheRead,
        cacheWrite: t.cacheWrite
      },
      t.explicitCostUsd
    )
    tokens.costUsd += est.costUsd
    if (est.costUnavailable) {
      hasUnpriced = true
    } else if (t.total > 0) {
      hasPriced = true
    }

    if (t.tps !== null && t.durationSec !== null && t.tps > 0) {
      weightedGenTokens += t.output + t.reasoning
      weightedDurSec += t.durationSec
      if (t.tps > peakTps) peakTps = t.tps
      if (t.timestampMs >= latestTs) {
        latestTs = t.timestampMs
        latestTps = t.tps
      }
      sparkPoints.push({ ts: t.timestampMs, tps: t.tps })
    }
  }

  sparkPoints.sort((a, b) => a.ts - b.ts)
  const sparkline = sparkPoints.slice(-16).map((p) => +p.tps.toFixed(1))

  const avgTps = weightedDurSec > 0 ? +(weightedGenTokens / weightedDurSec).toFixed(1) : 0
  let topModel = fallbackModel || DEFAULT_MODEL_DISPLAY[agent]
  let bestCount = -1
  for (const [m, cnt] of modelCounts.entries()) {
    if (cnt > bestCount) {
      bestCount = cnt
      topModel = m
    }
  }

  const finalTokens = applyCostAvailabilityFlags(
    {
      ...tokens,
      costUsd: +tokens.costUsd.toFixed(6)
    },
    hasPriced,
    hasUnpriced
  )

  return {
    tokens: finalTokens,
    tps: {
      liveTps: +(latestTps || avgTps).toFixed(1),
      avgTps,
      peakTps: +peakTps.toFixed(1)
    },
    sparkline,
    topModel,
    maxTurnTimestampMs
  }
}

interface IndexedWorkspace extends KnownOrcaWorkspace {
  normPath: string
}

function indexKnownWorkspaces(known: KnownOrcaWorkspace[]): IndexedWorkspace[] {
  const seen = new Set<string>()
  const out: IndexedWorkspace[] = []
  for (const w of known) {
    const normPath = normalizeFsPath(w.path)
    if (!normPath || seen.has(normPath)) continue
    seen.add(normPath)
    out.push({
      ...w,
      project: w.project?.trim() || path.basename(normPath),
      name: w.name?.trim() || path.basename(normPath),
      branch: stripGitRefPrefix(w.branch),
      normPath
    })
  }
  out.sort((a, b) => b.normPath.length - a.normPath.length)
  return out
}

function resolveProjectAndWorktree(
  sessionPath: string | null,
  indexedWorkspaces: IndexedWorkspace[],
  homeNorm: string | null
): { projectName: string | null; workspaceName: string } {
  if (!sessionPath) {
    return { projectName: null, workspaceName: 'local' }
  }
  const sNorm = normalizeFsPath(sessionPath)
  if (sNorm) {
    for (const w of indexedWorkspaces) {
      if (sNorm === w.normPath || sNorm.startsWith(w.normPath + path.sep)) {
        return {
          projectName: w.project,
          workspaceName: w.name
        }
      }
    }
  }

  const base = path.basename(sNorm || sessionPath) || 'local'
  const parentDir = path.dirname(sNorm || sessionPath)
  const parentBase = path.basename(parentDir)
  const ignoredParents = new Set(['', '/', 'Users', 'home', 'var', 'tmp', 'private'])
  const isHomeDir = homeNorm && parentDir === homeNorm
  const projectName =
    !isHomeDir && parentBase && !ignoredParents.has(parentBase) ? parentBase : null

  return { projectName, workspaceName: base }
}

interface SpawnedSubagentIndex {
  byParentAndAgentId: Map<string, Map<string, SpawnedSubagentMeta>>
  fallbackByAgentId: Map<string, { updatedAtMs: number; meta: SpawnedSubagentMeta }>
}

/**
 * Indexes parent `Task`/`Agent` subagent spawn metadata by `(agent:parentSessionId, agentId)`
 * and maintains an `agent:agentId` fallback map for child transcripts missing `parentSessionId`.
 */
function indexSpawnedSubagents(sessions: Iterable<SessionTranscriptState>): SpawnedSubagentIndex {
  const byParentAndAgentId = new Map<string, Map<string, SpawnedSubagentMeta>>()
  const fallbackByAgentId = new Map<string, { updatedAtMs: number; meta: SpawnedSubagentMeta }>()

  for (const st of sessions) {
    if (st.isInternalHelper || !st.spawnedSubagentsByAgentId) continue
    const entries = Object.entries(st.spawnedSubagentsByAgentId)
    if (entries.length === 0) continue

    const pKey = `${st.agent}:${st.sessionId}`
    let byAgentId = byParentAndAgentId.get(pKey)
    if (!byAgentId) {
      byAgentId = new Map<string, SpawnedSubagentMeta>()
      byParentAndAgentId.set(pKey, byAgentId)
    }

    for (const [rawAgentId, meta] of entries) {
      const agentId = rawAgentId.trim()
      if (!agentId || !meta) continue
      const prev = byAgentId.get(agentId)
      const merged: SpawnedSubagentMeta = prev
        ? {
            name: meta.name ?? prev.name,
            role: meta.role ?? prev.role,
            description: meta.description ?? prev.description
          }
        : meta
      byAgentId.set(agentId, merged)

      const fallbackKey = `${st.agent}:${agentId}`
      const existingFallback = fallbackByAgentId.get(fallbackKey)
      if (!existingFallback || st.updatedAtMs >= existingFallback.updatedAtMs) {
        fallbackByAgentId.set(fallbackKey, { updatedAtMs: st.updatedAtMs, meta: merged })
      }
    }
  }

  return { byParentAndAgentId, fallbackByAgentId }
}

function lookupSpawnedSubagentMeta(
  st: SessionTranscriptState,
  index: SpawnedSubagentIndex
): SpawnedSubagentMeta | undefined {
  const rawSubagentId = st.subagentId?.trim() || null
  const strippedSessionId = st.sessionId.startsWith('agent-')
    ? st.sessionId.slice('agent-'.length).trim()
    : null
  const candidates = [rawSubagentId, strippedSessionId, st.sessionId.trim()].filter(
    (v, idx, arr): v is string => Boolean(v) && arr.indexOf(v) === idx
  )
  if (candidates.length === 0) return undefined

  const pKey = parentSessionKey(st.agent, st.parentSessionId)
  if (pKey) {
    const byAgentId = index.byParentAndAgentId.get(pKey)
    if (!byAgentId) return undefined
    for (const agentId of candidates) {
      const hit = byAgentId.get(agentId)
      if (hit) return hit
    }
    return undefined
  }

  for (const agentId of candidates) {
    const hit = index.fallbackByAgentId.get(`${st.agent}:${agentId}`)
    if (hit) return hit.meta
  }
  return undefined
}

function formatSpawnedSubagentTitle(meta: SpawnedSubagentMeta | undefined): string | null {
  if (!meta) return null
  const description = meta.description?.trim() || null
  const rawRole = meta.role?.trim() || null
  const role = rawRole && rawRole.toLowerCase() !== 'default' ? rawRole : null
  const name = meta.name?.trim() || null

  if (description) {
    return role && !description.toLowerCase().startsWith(role.toLowerCase())
      ? `${role}: ${description}`
      : description
  }
  return name || role || null
}

function formatLocalSubagentTitle(st: SessionTranscriptState): string | null {
  const rawRole = st.subagentRole?.trim() || null
  const role = rawRole && rawRole.toLowerCase() !== 'default' ? rawRole : null
  const name = st.subagentName?.trim() || null
  if (role && name && role.toLowerCase() !== name.toLowerCase()) {
    return `${role} · ${name}`
  }
  return role || name || null
}

function enrichSessions(
  sessions: SessionTranscriptState[],
  journal: JournalIndex,
  pricing: PricingEngine,
  indexedWorkspaces: IndexedWorkspace[],
  liveBySessionKey: Map<string, OrcaLiveAgentInfo>,
  parentContextSessions: Iterable<SessionTranscriptState> = sessions,
  runtimeContext?: {
    botByWorkspacePath?: ReadonlyMap<string, string | null>
    liveAgents?: readonly OrcaLiveAgentInfo[]
    homeDir?: string
    orcaAppDirs?: readonly string[]
  }
): EnrichedSession[] {
  const effectiveHome = runtimeContext?.homeDir || process.env.TOKEN_PULSE_HOME_DIR || os.homedir()
  const homeNorm = normalizeFsPath(effectiveHome)
  const spawnedSubagentIndex = indexSpawnedSubagents(parentContextSessions)

  // Deduplicate by `${agent}:${sessionId}` so archived or multi-home copies never double-count.
  // Compare total tokens first (then lastSizeBytes / turnsByKey.size / updatedAtMs) so compacted
  // >7d archives (which have 1 summary turn per day) are never beaten by smaller partial copies.
  const sessionTokenTotal = (st: SessionTranscriptState): number => {
    let total = 0
    for (const t of st.turnsByKey.values()) total += t.total
    return total
  }
  const dedupedStates = new Map<
    string,
    {
      state: SessionTranscriptState
      totalTokens: number
      mergedOrcaObserved: boolean
      mergedSignals: SessionProvenanceSignals | undefined
    }
  >()
  for (const st of sessions) {
    if (st.isInternalHelper) continue
    const key = `${st.agent}:${st.sessionId}`
    const totalTokens = sessionTokenTotal(st)
    const prev = dedupedStates.get(key)
    const stWins =
      !prev ||
      totalTokens > prev.totalTokens ||
      (totalTokens === prev.totalTokens &&
        (st.lastSizeBytes > prev.state.lastSizeBytes ||
          (st.lastSizeBytes === prev.state.lastSizeBytes &&
            (st.turnsByKey.size > prev.state.turnsByKey.size ||
              (st.turnsByKey.size === prev.state.turnsByKey.size && st.updatedAtMs > prev.state.updatedAtMs)))))

    if (!prev) {
      dedupedStates.set(key, {
        state: st,
        totalTokens,
        mergedOrcaObserved: Boolean(st.orcaObserved),
        mergedSignals: st.provenanceSignals ? { ...st.provenanceSignals } : undefined
      })
    } else if (stWins) {
      dedupedStates.set(key, {
        state: st,
        totalTokens,
        mergedOrcaObserved: Boolean(st.orcaObserved || prev.mergedOrcaObserved),
        mergedSignals: mergeProvenanceSignals(st.provenanceSignals, prev.mergedSignals)
      })
    } else {
      prev.mergedOrcaObserved = Boolean(prev.mergedOrcaObserved || st.orcaObserved)
      prev.mergedSignals = mergeProvenanceSignals(prev.mergedSignals, st.provenanceSignals)
    }
  }

  const out: EnrichedSession[] = []

  for (const { state: st, mergedOrcaObserved, mergedSignals } of dedupedStates.values()) {
    const jMeta = sessionMetadata(journal, st)
    const liveAgent = liveBySessionKey.get(`${st.agent}:${st.sessionId}`)
    const workspacePath = liveAgent?.workspacePath || jMeta?.workspacePath || st.cwd || null
    const { projectName, workspaceName } = resolveProjectAndWorktree(
      workspacePath,
      indexedWorkspaces,
      homeNorm
    )
    const fallbackModel =
      jMeta?.model ||
      st.latestModel ||
      journal.cliConfiguredModels?.[st.agent] ||
      DEFAULT_MODEL_DISPLAY[st.agent]
    const summary = computeTurnSummary(st.agent, st.turnsByKey.values(), pricing, fallbackModel)

    if (summary.tokens.total <= 0 && !jMeta) continue

    const agSummary =
      st.agent === 'antigravity' ? journal.antigravitySummaries?.get(st.sessionId) : undefined
    const agSummaryTitle = agSummary?.title ?? null
    const agSubagentName = agSummary?.agentName?.trim() || null

    const isSubagent = Boolean(st.isSubagent || agSummary?.isSubagent)
    const hostTitle = (title: string | null | undefined) => {
      const label = title?.trim().toLowerCase()
      const prefix = st.sessionId.slice(0, 8).toLowerCase()
      return label === `${st.agent} ${prefix}` || label === `${st.agent} · ${prefix}` ? null : title
    }
    const baseTitle = hostTitle(liveAgentTitle(liveAgent)) || st.cliCustomTitle || hostTitle(jMeta?.title)
    const fallbackIdTitle = `${providerLabelForAgent(st.agent, summary.topModel)} · ${st.sessionId.slice(0, 8)}`
    const title = isSubagent
      ? baseTitle ||
        agSummaryTitle ||
        agSubagentName ||
        formatSpawnedSubagentTitle(lookupSpawnedSubagentMeta(st, spawnedSubagentIndex)) ||
        formatLocalSubagentTitle(st) ||
        st.titleHint ||
        fallbackIdTitle
      : baseTitle ||
        agSummaryTitle ||
        st.titleHint ||
        fallbackIdTitle

    // Prefer Orca's journal model when present, otherwise use the session's latest active model
    // so mid-session `/model` switches are reflected immediately instead of sticking to an earlier
    // higher-token model (`summary.topModel`).
    const modelLabel = jMeta?.model || st.latestModel || summary.topModel || fallbackModel
    const providerLabel = providerLabelForAgent(st.agent, modelLabel)

    out.push({
      state: st,
      mergedOrcaObserved,
      mergedProvenanceSignals: mergedSignals,
      isSubagent,
      title,
      projectName,
      workspacePath,
      workspaceName,
      botName: null,
      provenance: { bucket: 'cli', client: 'cli', label: 'CLI' },
      modelLabel,
      reasoningLevels: st.reasoningLevels,
      providerLabel,
      tokens: summary.tokens,
      tps: summary.tps,
      sparkline: summary.sparkline,
      maxTurnTimestampMs: summary.maxTurnTimestampMs
    })
  }

  // Resolve botName (with parent inheritance) and honest 3-state provenance (memoized recursion with cycle guard)
  const botLookup = buildSessionBotLookup(out, runtimeContext?.liveAgents ?? [])
  for (const s of out) {
    const sKey = `${s.state.agent}:${s.state.sessionId}`
    const pKey = parentSessionKey(s.state.agent, s.state.parentSessionId)
    s.botName = resolveSessionBotName(
      sKey,
      s.workspacePath,
      pKey,
      runtimeContext?.botByWorkspacePath,
      botLookup
    )
  }

  const sessionByKey = new Map<string, EnrichedSession>(
    out.map((s) => [`${s.state.agent}:${s.state.sessionId}`, s])
  )
  const provenanceByKey = new Map<string, ResolvedProvenance>()
  const visiting = new Set<string>()
  const resolveRecursive = (s: EnrichedSession): ResolvedProvenance => {
    const sKey = `${s.state.agent}:${s.state.sessionId}`
    const cached = provenanceByKey.get(sKey)
    if (cached) return cached

    visiting.add(sKey)
    let parentProv: ResolvedProvenance | undefined
    const pKey = parentSessionKey(s.state.agent, s.state.parentSessionId)
    if (pKey && !visiting.has(pKey)) {
      const parentSession = sessionByKey.get(pKey)
      if (parentSession) {
        parentProv = resolveRecursive(parentSession)
      }
    }
    visiting.delete(sKey)

    const liveAgent = liveBySessionKey.get(sKey)
    const stateOverlay: SessionTranscriptState =
      s.mergedOrcaObserved !== Boolean(s.state.orcaObserved) ||
      s.mergedProvenanceSignals !== s.state.provenanceSignals
        ? {
            ...s.state,
            orcaObserved: s.mergedOrcaObserved,
            provenanceSignals: s.mergedProvenanceSignals
          }
        : s.state

    const resolved = resolveSessionProvenance({
      state: stateOverlay,
      workspacePath: s.workspacePath,
      botName: s.botName,
      liveAgent,
      indexedWorkspaces,
      homeDir: effectiveHome,
      orcaAppDirs: runtimeContext?.orcaAppDirs,
      parentProvenance: parentProv
    })
    s.provenance = resolved
    s.state.provenance = {
      bucket: resolved.bucket,
      client: resolved.client,
      ...(resolved.bucket === 'orca' ? {} : { clientLabel: resolved.label })
    }
    provenanceByKey.set(sKey, resolved)
    return resolved
  }

  for (const s of out) {
    resolveRecursive(s)
  }

  return out
}

function startOfLocalDay(ms: number): Date {
  const d = new Date(ms)
  d.setHours(0, 0, 0, 0)
  return d
}

function buildDayBuckets(now: number): TimeBucket[] {
  const dayStart = startOfLocalDay(now)
  const buckets: TimeBucket[] = []
  for (let h = 0; h < 24; h++) {
    const start = new Date(dayStart)
    start.setHours(h, 0, 0, 0)
    const end = new Date(dayStart)
    end.setHours(h + 1, 0, 0, 0)
    buckets.push({
      key: `h-${h}`,
      label: `${String(h).padStart(2, '0')}:00`,
      startMs: start.getTime(),
      endMs: end.getTime(),
      totalTokens: 0,
      costUsd: 0,
      byAgent: { claude: 0, codex: 0, antigravity: 0, gemini: 0 }
    })
  }
  return buckets
}

function buildMultiDayBuckets(now: number, days: number): TimeBucket[] {
  const todayStart = startOfLocalDay(now)
  const buckets: TimeBucket[] = []
  for (let offset = days - 1; offset >= 0; offset--) {
    const start = new Date(todayStart)
    start.setDate(start.getDate() - offset)
    const end = new Date(start)
    end.setDate(end.getDate() + 1)
    const mm = String(start.getMonth() + 1).padStart(2, '0')
    const dd = String(start.getDate()).padStart(2, '0')
    buckets.push({
      key: `${start.getFullYear()}-${mm}-${dd}`,
      label: `${mm}/${dd}`,
      startMs: start.getTime(),
      endMs: end.getTime(),
      totalTokens: 0,
      costUsd: 0,
      byAgent: { claude: 0, codex: 0, antigravity: 0, gemini: 0 }
    })
  }
  return buckets
}

function buildAllTimeBuckets(sessions: EnrichedSession[], now: number): TimeBucket[] {
  const MAX_MONTH_BUCKETS = 24
  const nowDate = new Date(now)
  const currentMonthStart = new Date(nowDate.getFullYear(), nowDate.getMonth(), 1)
  const currentMonthEnd = new Date(nowDate.getFullYear(), nowDate.getMonth() + 1, 1)

  let minTs = Number.POSITIVE_INFINITY
  for (const s of sessions) {
    for (const turn of s.state.turnsByKey.values()) {
      const ts = turn.timestampMs
      if (Number.isFinite(ts) && ts > 0 && ts <= currentMonthEnd.getTime() && ts < minTs) {
        minTs = ts
      }
    }
  }

  if (!Number.isFinite(minTs)) {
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

  const earliestDate = new Date(minTs)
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

function aggregatePeriod(
  enriched: EnrichedSession[],
  buckets: TimeBucket[],
  prevStartMs: number,
  prevEndMs: number,
  pricing: PricingEngine,
  agents: readonly AgentKind[] = ALL_AGENTS,
  omitZeroAgents = false,
  includeProvenance = true,
  precomputedFallbackModel?: Readonly<Record<AgentKind, string>>
): PeriodSummary {
  if (buckets.length === 0) {
    return {
      tokens: emptyTokenBreakdown(),
      tps: emptyTpsStats(),
      previousTotalTokens: null,
      deltaPercent: null,
      buckets: [],
      byAgent: [],
      byModel: [],
      byProject: [],
      byBot: [],
      ...(includeProvenance ? { provenance: emptyProvenanceSummary() } : {})
    }
  }

  const rangeStartMs = buckets[0].startMs
  const rangeEndMs = buckets[buckets.length - 1].endMs

  const totalTokens = emptyTokenBreakdown()
  let totalHasPriced = false
  let totalHasUnpriced = false
  let prevTotalTokens = 0
  const bucketCostFlags = buckets.map(() => ({ hasPriced: false, hasUnpriced: false }))

  let totalGenOut = 0
  let totalDurSec = 0
  let peakTps = 0
  let latestTps = 0
  let latestTs = 0

  const periodProv = createProvenanceAccumulator()
  const perAgentProv: Record<AgentKind, ProvenanceAccumulator> = {
    claude: createProvenanceAccumulator(),
    codex: createProvenanceAccumulator(),
    antigravity: createProvenanceAccumulator(),
    gemini: createProvenanceAccumulator()
  }
  const perAgentTurns: Record<AgentKind, ParsedTurnUsage[]> = {
    claude: [],
    codex: [],
    antigravity: [],
    gemini: []
  }
  const perAgentFallbackModel: Record<AgentKind, string> = precomputedFallbackModel
    ? { ...precomputedFallbackModel }
    : { ...DEFAULT_MODEL_DISPLAY }
  const perModelMap = new Map<
    string,
    { agent: AgentKind; modelLabel: string; turns: ParsedTurnUsage[]; prov: ProvenanceAccumulator }
  >()
  const perProjectMap = new Map<
    string,
    {
      label: string
      tokens: TokenBreakdown
      hasPriced: boolean
      hasUnpriced: boolean
      sessionIds: Set<string>
      prov: ProvenanceAccumulator
    }
  >()
  const perBotMap = new Map<
    string,
    {
      label: string
      isManual: boolean
      tokens: TokenBreakdown
      hasPriced: boolean
      hasUnpriced: boolean
      sessionIds: Set<string>
      prov: ProvenanceAccumulator
    }
  >()

  for (const session of enriched) {
    const agent = session.state.agent
    const sessionKey = `${agent}:${session.state.sessionId}`
    if (!precomputedFallbackModel && session.modelLabel) {
      perAgentFallbackModel[agent] = session.modelLabel
    }
    const projectLabel =
      session.projectName && session.workspaceName && session.projectName !== session.workspaceName
        ? `${session.projectName} / ${session.workspaceName}`
        : session.projectName || session.workspaceName || 'Global'
    const projectKey = projectLabel.toLowerCase()
    const cleanBotName = session.botName?.trim() || null
    const botIsManual = !cleanBotName
    const botKey = botIsManual ? '__manual__' : cleanBotName.toLowerCase()
    const botLabel = cleanBotName ?? 'Manual workspace'

    for (const turn of session.state.turnsByKey.values()) {
      const ts = turn.timestampMs
      if (ts >= prevStartMs && ts < prevEndMs) {
        prevTotalTokens += turn.total
      }
      if (ts < rangeStartMs || ts >= rangeEndMs) {
        continue
      }

      const resolvedTurnModel = turn.model || session.modelLabel
      const turnEst = pricing.estimateCost(
        agent,
        resolvedTurnModel,
        {
          input: turn.input,
          output: turn.output,
          reasoning: turn.reasoning,
          cacheRead: turn.cacheRead,
          cacheWrite: turn.cacheWrite
        },
        turn.explicitCostUsd
      )
      const turnCost = turnEst.costUsd
      const turnCostUnavailable = turnEst.costUnavailable

      totalTokens.input += turn.input
      totalTokens.output += turn.output
      totalTokens.reasoning += turn.reasoning
      totalTokens.cacheRead += turn.cacheRead
      totalTokens.cacheWrite += turn.cacheWrite
      totalTokens.total += turn.total
      totalTokens.costUsd += turnCost
      if (turnCostUnavailable) totalHasUnpriced = true
      else if (turn.total > 0) totalHasPriced = true

      addToProvenanceAccumulator(
        periodProv,
        session.provenance,
        turn.total,
        turnCost,
        sessionKey,
        turnCostUnavailable
      )
      addToProvenanceAccumulator(
        perAgentProv[agent],
        session.provenance,
        turn.total,
        turnCost,
        sessionKey,
        turnCostUnavailable
      )

      const resolvedTurn = turn.model ? turn : { ...turn, model: resolvedTurnModel }
      perAgentTurns[agent].push(resolvedTurn)

      const modelKey = `${agent}::${resolvedTurnModel.toLowerCase()}`
      let modelBucket = perModelMap.get(modelKey)
      if (!modelBucket) {
        modelBucket = {
          agent,
          modelLabel: resolvedTurnModel,
          turns: [],
          prov: createProvenanceAccumulator()
        }
        perModelMap.set(modelKey, modelBucket)
      }
      modelBucket.turns.push(resolvedTurn)
      addToProvenanceAccumulator(
        modelBucket.prov,
        session.provenance,
        turn.total,
        turnCost,
        sessionKey,
        turnCostUnavailable
      )

      let projBucket = perProjectMap.get(projectKey)
      if (!projBucket) {
        projBucket = {
          label: projectLabel,
          tokens: emptyTokenBreakdown(),
          hasPriced: false,
          hasUnpriced: false,
          sessionIds: new Set(),
          prov: createProvenanceAccumulator()
        }
        perProjectMap.set(projectKey, projBucket)
      }
      projBucket.tokens.input += turn.input
      projBucket.tokens.output += turn.output
      projBucket.tokens.reasoning += turn.reasoning
      projBucket.tokens.cacheRead += turn.cacheRead
      projBucket.tokens.cacheWrite += turn.cacheWrite
      projBucket.tokens.total += turn.total
      projBucket.tokens.costUsd += turnCost
      if (turnCostUnavailable) projBucket.hasUnpriced = true
      else if (turn.total > 0) projBucket.hasPriced = true
      projBucket.sessionIds.add(session.state.sessionId)
      addToProvenanceAccumulator(
        projBucket.prov,
        session.provenance,
        turn.total,
        turnCost,
        sessionKey,
        turnCostUnavailable
      )

      let botBucket = perBotMap.get(botKey)
      if (!botBucket) {
        botBucket = {
          label: botLabel,
          isManual: botIsManual,
          tokens: emptyTokenBreakdown(),
          hasPriced: false,
          hasUnpriced: false,
          sessionIds: new Set(),
          prov: createProvenanceAccumulator()
        }
        perBotMap.set(botKey, botBucket)
      }
      botBucket.tokens.input += turn.input
      botBucket.tokens.output += turn.output
      botBucket.tokens.reasoning += turn.reasoning
      botBucket.tokens.cacheRead += turn.cacheRead
      botBucket.tokens.cacheWrite += turn.cacheWrite
      botBucket.tokens.total += turn.total
      botBucket.tokens.costUsd += turnCost
      if (turnCostUnavailable) botBucket.hasUnpriced = true
      else if (turn.total > 0) botBucket.hasPriced = true
      botBucket.sessionIds.add(sessionKey)
      addToProvenanceAccumulator(
        botBucket.prov,
        session.provenance,
        turn.total,
        turnCost,
        sessionKey,
        turnCostUnavailable
      )

      if (turn.tps !== null && turn.durationSec !== null && turn.tps > 0) {
        totalGenOut += turn.output + turn.reasoning
        totalDurSec += turn.durationSec
        if (turn.tps > peakTps) peakTps = turn.tps
        if (ts >= latestTs) {
          latestTs = ts
          latestTps = turn.tps
        }
      }

      for (let i = 0; i < buckets.length; i++) {
        const b = buckets[i]
        if (ts >= b.startMs && ts < b.endMs) {
          b.totalTokens += turn.total
          b.costUsd = +(b.costUsd + turnCost).toFixed(6)
          b.byAgent[agent] += turn.total
          if (turnCostUnavailable) bucketCostFlags[i].hasUnpriced = true
          else if (turn.total > 0) bucketCostFlags[i].hasPriced = true
          break
        }
      }
    }
  }

  totalTokens.costUsd = +totalTokens.costUsd.toFixed(6)
  applyCostAvailabilityFlags(totalTokens, totalHasPriced, totalHasUnpriced)
  for (let i = 0; i < buckets.length; i++) {
    applyCostAvailabilityFlags(buckets[i], bucketCostFlags[i].hasPriced, bucketCostFlags[i].hasUnpriced)
  }
  const avgTps = totalDurSec > 0 ? +(totalGenOut / totalDurSec).toFixed(1) : 0

  const byAgent: AgentSummaryRow[] = agents
    .map((agent) => {
      const sub = computeTurnSummary(agent, perAgentTurns[agent], pricing, perAgentFallbackModel[agent])
      const sharePercent =
        totalTokens.total > 0 ? +((sub.tokens.total / totalTokens.total) * 100).toFixed(1) : 0
      return {
        agent,
        providerLabel: providerLabelForAgent(agent, sub.topModel),
        sharePercent,
        tokens: sub.tokens,
        tps: sub.tps,
        topModel: sub.topModel,
        ...(includeProvenance
          ? { provenance: finalizeProvenanceSummary(perAgentProv[agent], sub.tokens.costUsd) }
          : {})
      }
    })
    .filter((row) => !omitZeroAgents || row.tokens.total > 0)
    .sort((a, b) => b.tokens.total - a.tokens.total)

  const sortedModelEntries = Array.from(perModelMap.values())
    .map((entry) => ({
      entry,
      sub: computeTurnSummary(entry.agent, entry.turns, pricing, entry.modelLabel)
    }))
    .filter((item) => item.sub.tokens.total > 0)
    .sort(
      (a, b) =>
        b.sub.tokens.costUsd - a.sub.tokens.costUsd || b.sub.tokens.total - a.sub.tokens.total
    )

  const byModel: ModelSummaryRow[] = sortedModelEntries
    .slice(0, MAX_MODEL_ROWS)
    .map(({ entry, sub }) => {
      const sharePercent =
        totalTokens.total > 0 ? +((sub.tokens.total / totalTokens.total) * 100).toFixed(1) : 0
      return {
        modelLabel: entry.modelLabel,
        providerLabel: providerLabelForAgent(entry.agent, entry.modelLabel),
        agent: entry.agent,
        sharePercent,
        tokens: sub.tokens,
        tps: sub.tps,
        ...(includeProvenance
          ? { provenance: finalizeProvenanceSummary(entry.prov, sub.tokens.costUsd) }
          : {})
      }
    })

  if (sortedModelEntries.length > MAX_MODEL_ROWS) {
    const remainder = sortedModelEntries.slice(MAX_MODEL_ROWS)
    const otherTokens = emptyTokenBreakdown()
    const otherProv = createProvenanceAccumulator()
    let otherPeakTps = 0
    let weightedTpsNum = 0
    let weightedTpsDen = 0
    for (const { entry, sub } of remainder) {
      otherTokens.input += sub.tokens.input
      otherTokens.output += sub.tokens.output
      otherTokens.reasoning += sub.tokens.reasoning
      otherTokens.cacheRead += sub.tokens.cacheRead
      otherTokens.cacheWrite += sub.tokens.cacheWrite
      otherTokens.total += sub.tokens.total
      otherTokens.costUsd += sub.tokens.costUsd
      if (sub.tps.peakTps > otherPeakTps) otherPeakTps = sub.tps.peakTps
      const genOut = sub.tokens.output + sub.tokens.reasoning
      if (sub.tps.avgTps > 0 && genOut > 0) {
        weightedTpsNum += sub.tps.avgTps * genOut
        weightedTpsDen += genOut
      }
      if (includeProvenance) mergeProvenanceAccumulators(otherProv, entry.prov)
    }
    otherTokens.costUsd = +otherTokens.costUsd.toFixed(6)
    Object.assign(
      otherTokens,
      mergeCostAvailabilityState(
        remainder.map(({ sub }) => ({
          totalTokens: sub.tokens.total,
          costUnavailable: sub.tokens.costUnavailable,
          hasUnpricedCost: sub.tokens.hasUnpricedCost
        }))
      )
    )
    const otherAvgTps = weightedTpsDen > 0 ? +(weightedTpsNum / weightedTpsDen).toFixed(1) : 0
    const sharePercent =
      totalTokens.total > 0 ? +((otherTokens.total / totalTokens.total) * 100).toFixed(1) : 0
    byModel.push({
      modelLabel: `Other (+${remainder.length})`,
      providerLabel: 'Other',
      agent: remainder[0].entry.agent,
      sharePercent,
      tokens: otherTokens,
      tps: {
        liveTps: otherAvgTps,
        avgTps: otherAvgTps,
        peakTps: +otherPeakTps.toFixed(1)
      },
      ...(includeProvenance
        ? { provenance: finalizeProvenanceSummary(otherProv, otherTokens.costUsd) }
        : {})
    })
  }

  const sortedProjectEntries = Array.from(perProjectMap.entries())
    .filter(([, entry]) => entry.tokens.total > 0)
    .sort(
      ([, a], [, b]) =>
        b.tokens.costUsd - a.tokens.costUsd || b.tokens.total - a.tokens.total
    )

  const byProject: ProjectSummaryRow[] = sortedProjectEntries
    .slice(0, MAX_PROJECT_ROWS)
    .map(([projectKey, entry]) => {
      entry.tokens.costUsd = +entry.tokens.costUsd.toFixed(6)
      applyCostAvailabilityFlags(entry.tokens, entry.hasPriced, entry.hasUnpriced)
      const sharePercent =
        totalTokens.total > 0 ? +((entry.tokens.total / totalTokens.total) * 100).toFixed(1) : 0
      return {
        projectKey,
        label: entry.label,
        sharePercent,
        tokens: entry.tokens,
        sessionCount: entry.sessionIds.size,
        ...(includeProvenance
          ? { provenance: finalizeProvenanceSummary(entry.prov, entry.tokens.costUsd) }
          : {})
      }
    })

  if (sortedProjectEntries.length > MAX_PROJECT_ROWS) {
    const remainder = sortedProjectEntries.slice(MAX_PROJECT_ROWS)
    const otherTokens = emptyTokenBreakdown()
    let otherHasPriced = false
    let otherHasUnpriced = false
    const otherSessionIds = new Set<string>()
    const otherProv = createProvenanceAccumulator()
    for (const [, entry] of remainder) {
      otherTokens.input += entry.tokens.input
      otherTokens.output += entry.tokens.output
      otherTokens.reasoning += entry.tokens.reasoning
      otherTokens.cacheRead += entry.tokens.cacheRead
      otherTokens.cacheWrite += entry.tokens.cacheWrite
      otherTokens.total += entry.tokens.total
      otherTokens.costUsd += entry.tokens.costUsd
      if (entry.hasPriced) otherHasPriced = true
      if (entry.hasUnpriced) otherHasUnpriced = true
      for (const sid of entry.sessionIds) otherSessionIds.add(sid)
      if (includeProvenance) mergeProvenanceAccumulators(otherProv, entry.prov)
    }
    otherTokens.costUsd = +otherTokens.costUsd.toFixed(6)
    applyCostAvailabilityFlags(otherTokens, otherHasPriced, otherHasUnpriced)
    const sharePercent =
      totalTokens.total > 0 ? +((otherTokens.total / totalTokens.total) * 100).toFixed(1) : 0
    byProject.push({
      projectKey: '__other__',
      label: `Other (+${remainder.length})`,
      sharePercent,
      tokens: otherTokens,
      sessionCount: otherSessionIds.size,
      ...(includeProvenance
        ? { provenance: finalizeProvenanceSummary(otherProv, otherTokens.costUsd) }
        : {})
    })
  }

  const sortedBotEntries = Array.from(perBotMap.entries())
    .filter(([, entry]) => entry.tokens.total > 0)
    .sort(
      ([, a], [, b]) =>
        b.tokens.costUsd - a.tokens.costUsd ||
        b.tokens.total - a.tokens.total ||
        Number(a.isManual) - Number(b.isManual) ||
        a.label.localeCompare(b.label)
    )

  const byBot: BotSummaryRow[] = sortedBotEntries
    .slice(0, MAX_BOT_ROWS)
    .map(([botKey, entry]) => {
      entry.tokens.costUsd = +entry.tokens.costUsd.toFixed(6)
      applyCostAvailabilityFlags(entry.tokens, entry.hasPriced, entry.hasUnpriced)
      const sharePercent =
        totalTokens.total > 0 ? +((entry.tokens.total / totalTokens.total) * 100).toFixed(1) : 0
      return {
        botKey,
        label: entry.label,
        isManual: entry.isManual,
        sharePercent,
        tokens: entry.tokens,
        sessionCount: entry.sessionIds.size,
        ...(includeProvenance
          ? { provenance: finalizeProvenanceSummary(entry.prov, entry.tokens.costUsd) }
          : {})
      }
    })

  if (sortedBotEntries.length > MAX_BOT_ROWS) {
    const remainder = sortedBotEntries.slice(MAX_BOT_ROWS)
    const otherTokens = emptyTokenBreakdown()
    let otherHasPriced = false
    let otherHasUnpriced = false
    const otherSessionIds = new Set<string>()
    const otherProv = createProvenanceAccumulator()
    for (const [, entry] of remainder) {
      otherTokens.input += entry.tokens.input
      otherTokens.output += entry.tokens.output
      otherTokens.reasoning += entry.tokens.reasoning
      otherTokens.cacheRead += entry.tokens.cacheRead
      otherTokens.cacheWrite += entry.tokens.cacheWrite
      otherTokens.total += entry.tokens.total
      otherTokens.costUsd += entry.tokens.costUsd
      if (entry.hasPriced) otherHasPriced = true
      if (entry.hasUnpriced) otherHasUnpriced = true
      for (const sid of entry.sessionIds) otherSessionIds.add(sid)
      if (includeProvenance) mergeProvenanceAccumulators(otherProv, entry.prov)
    }
    otherTokens.costUsd = +otherTokens.costUsd.toFixed(6)
    applyCostAvailabilityFlags(otherTokens, otherHasPriced, otherHasUnpriced)
    const sharePercent =
      totalTokens.total > 0 ? +((otherTokens.total / totalTokens.total) * 100).toFixed(1) : 0
    byBot.push({
      botKey: '__other__',
      label: `Other (+${remainder.length})`,
      isManual: false,
      sharePercent,
      tokens: otherTokens,
      sessionCount: otherSessionIds.size,
      ...(includeProvenance
        ? { provenance: finalizeProvenanceSummary(otherProv, otherTokens.costUsd) }
        : {})
    })
  }

  const deltaPercent =
    prevTotalTokens > 0
      ? +(((totalTokens.total - prevTotalTokens) / prevTotalTokens) * 100).toFixed(1)
      : null

  return {
    tokens: totalTokens,
    tps: {
      liveTps: +(latestTps || avgTps).toFixed(1),
      avgTps,
      peakTps: +peakTps.toFixed(1)
    },
    previousTotalTokens: prevTotalTokens > 0 ? prevTotalTokens : null,
    deltaPercent,
    buckets: omitZeroAgents && totalTokens.total === 0 ? [] : buckets,
    byAgent,
    byModel,
    byProject,
    byBot,
    ...(includeProvenance
      ? { provenance: finalizeProvenanceSummary(periodProv, totalTokens.costUsd) }
      : {})
  }
}

export function buildDashboardSnapshot(
  rawSessions: SessionTranscriptState[],
  journal: JournalIndex,
  pricing: PricingEngine,
  runtime: WorkspaceRuntimeContext,
  now = Date.now()
): DashboardSnapshot {
  runtime = withoutDisabledLiveAgents(runtime)
  const disabledAgents = runtime.disabledAgents
  const enabledAgents = ALL_AGENTS.filter((a) => !disabledAgents?.has(a))
  const indexedWorkspaces = indexKnownWorkspaces(runtime.knownWorkspaces ?? [])
  const liveBySessionKey = indexLiveAgents(runtime.liveAgents)
  const enrichedAll = enrichSessions(
    rawSessions,
    journal,
    pricing,
    indexedWorkspaces,
    liveBySessionKey,
    rawSessions,
    {
      botByWorkspacePath: runtime.botByWorkspacePath,
      liveAgents: runtime.liveAgents,
      homeDir: runtime.homeDir,
      orcaAppDirs: runtime.orcaAppDirs
    }
  )
  const userSessions = enrichedAll.filter((s) => !s.isSubagent)

  const focusedPathNorm = normalizeFsPath(runtime.focusedPath)
  const matchedFocusedWs =
    (runtime.focusedId
      ? indexedWorkspaces.find((w) => w.id === runtime.focusedId)
      : undefined) ??
    (focusedPathNorm
      ? indexedWorkspaces.find(
          (w) => focusedPathNorm === w.normPath || focusedPathNorm.startsWith(w.normPath + path.sep)
        )
      : undefined)

  const effectivePathNorm = matchedFocusedWs?.normPath ?? focusedPathNorm
  const effectiveProject =
    matchedFocusedWs?.project ||
    runtime.focusedProject ||
    (effectivePathNorm
      ? resolveProjectAndWorktree(effectivePathNorm, indexedWorkspaces, null).projectName
      : null)

  const effectiveName =
    matchedFocusedWs?.name ??
    runtime.focusedName ??
    (effectivePathNorm ? path.basename(effectivePathNorm) : null)

  const effectiveBranch = stripGitRefPrefix(matchedFocusedWs?.branch ?? runtime.focusedBranch)

  const worktreeAllSessions = effectivePathNorm
    ? enrichedAll.filter((s) => isSameOrChildWorktreePath(s.workspacePath, effectivePathNorm))
    : runtime.focusedId ? [] : enrichedAll
  const worktreeUserSessions = worktreeAllSessions.filter((s) => !s.isSubagent)

  const activeParents = buildActiveParentIndex(enrichedAll, now)

  const toSessionItem = (s: EnrichedSession): WorktreeSessionItem => {
    const sKey = `${s.state.agent}:${s.state.sessionId}`
    const matchedPty = liveBySessionKey.get(sKey)
    let runState = resolveSessionRunState(
      s.state,
      matchedPty?.state ?? null,
      now,
      matchedPty?.stateStartedAt ?? 0
    )
    if (
      runState === 'done' &&
      hasActiveChildInIndex(activeParents, s.state.agent, s.state.sessionId)
    ) {
      runState = 'waiting'
    }
    const active = runState === 'working' || runState === 'waiting' || runState === 'blocked'
    return {
      sessionId: s.state.sessionId,
      agent: s.state.agent,
      providerLabel: s.providerLabel,
      modelLabel: s.modelLabel,
      reasoningLevels: s.reasoningLevels,
      title: s.title,
      projectName: s.projectName,
      workspaceName: s.workspaceName,
      workspacePath: s.workspacePath,
      botName: s.botName ?? resolveWorkspaceBotName(s.workspacePath, runtime.botByWorkspacePath),
      provenanceBucket: s.provenance.bucket,
      provenanceClient: s.provenance.client,
      provenanceLabel: s.provenance.bucket === 'orca' ? null : s.provenance.label,
      updatedAt: s.state.updatedAtMs,
      createdAt: s.state.createdAtMs,
      active,
      tps: s.tps,
      tokens: s.tokens
    }
  }

  const selectDualAxisSessions = (
    sessions: readonly EnrichedSession[],
    limit: number
  ): EnrichedSession[] => {
    const newest = [...sessions]
      .sort((a, b) => b.state.updatedAtMs - a.state.updatedAtMs)
      .slice(0, limit)
    const highestCost = [...sessions]
      .sort(
        (a, b) =>
          b.tokens.costUsd - a.tokens.costUsd ||
          b.tokens.total - a.tokens.total ||
          b.state.updatedAtMs - a.state.updatedAtMs
      )
      .slice(0, limit)
    const deduped = new Map<string, EnrichedSession>()
    for (const s of [...newest, ...highestCost]) {
      const key = `${s.state.agent}:${s.state.sessionId}`
      if (!deduped.has(key)) deduped.set(key, s)
    }
    return Array.from(deduped.values()).sort((a, b) => b.state.updatedAtMs - a.state.updatedAtMs)
  }

  const enabledWorktreeUserSessions = disabledAgents?.size
    ? worktreeUserSessions.filter((s) => !disabledAgents.has(s.state.agent))
    : worktreeUserSessions
  const sessionsList: WorktreeSessionItem[] = selectDualAxisSessions(
    enabledWorktreeUserSessions,
    MAX_SESSIONS_LIST
  ).map(toSessionItem)

  const enabledUserSessions = disabledAgents?.size
    ? userSessions.filter((s) => !disabledAgents.has(s.state.agent))
    : userSessions
  const sessionsAllList: WorktreeSessionItem[] = selectDualAxisSessions(
    enabledUserSessions,
    MAX_SESSIONS_LIST
  ).map(toSessionItem)

  // Route each exact host match to its transcript's group.
  const subagentSessions = enrichedAll.filter((s) => s.isSubagent)
  const childKeys = new Set<string>(subagentSessions.map((s) => `${s.state.agent}:${s.state.sessionId}`))
  const childAgents = runtime.liveAgents.filter((a) => childKeys.has(liveSessionKey(a) ?? ''))
  const mainAgents = runtime.liveAgents.filter((a) => !childKeys.has(liveSessionKey(a) ?? ''))
  const allMainCards = buildLiveAgentCards({
    userSessions,
    journal,
    runtime: { ...runtime, liveAgents: mainAgents },
    effectivePathNorm,
    now,
    allSessions: enrichedAll,
    activeParents,
    indexedWorkspaces
  })
  const recentCutoffMs = now - LIVE_RECENT_MS
  const allSubagentCards = buildLiveAgentCards({
    userSessions: subagentSessions.filter((s) =>
      liveBySessionKey.has(`${s.state.agent}:${s.state.sessionId}`) ||
      Math.max(s.state.updatedAtMs, s.state.lastMtimeMs) >= recentCutoffMs ||
      !effectivePathNorm || isSameOrChildWorktreePath(s.workspacePath, effectivePathNorm)
    ),
    journal,
    runtime: { ...runtime, liveAgents: childAgents },
    effectivePathNorm,
    now,
    allSessions: enrichedAll,
    activeParents,
    indexedWorkspaces
  })

  // Keep the recent lists compact, but always show each producer and its parent chain.
  const allCards = [...allMainCards, ...allSubagentCards]
  const byKey = new Map(allCards.map((card) => [card.sessionKey, card]))
  const visible = new Set<LiveAgentCard>()
  const recentChildren = allSubagentCards.filter((card) =>
    card.state !== 'done' || !effectivePathNorm || isSameOrChildWorktreePath(card.workspacePath, effectivePathNorm)
  )
  for (const seed of [
    ...allMainCards.slice(0, 12),
    ...recentChildren.slice(0, 12),
    ...allCards.filter((card) => card.liveOutRate > 0 || (card.backgroundTasks?.length ?? 0) > 0)
  ]) {
    let card: LiveAgentCard | undefined = seed
    while (card && !visible.has(card)) {
      visible.add(card)
      card = card.parentSessionKey ? byKey.get(card.parentSessionKey) : undefined
    }
  }
  const liveCards = allMainCards.filter((card) => visible.has(card))
  const subagentCards = allSubagentCards.filter((card) => visible.has(card))
  const liveTpsSum = [...visible].reduce((sum, card) => sum + card.liveOutRate, 0)

  const liveTokens = emptyTokenBreakdown()
  let maxPeakTps = 0
  let fallbackAvgSum = 0
  let fallbackAvgCount = 0

  for (const c of liveCards) {
    liveTokens.input += c.tokens.input
    liveTokens.output += c.tokens.output
    liveTokens.reasoning += c.tokens.reasoning
    liveTokens.cacheRead += c.tokens.cacheRead
    liveTokens.cacheWrite += c.tokens.cacheWrite
    liveTokens.total += c.tokens.total
    liveTokens.costUsd += c.tokens.costUsd

    if (c.tps.peakTps > maxPeakTps) maxPeakTps = c.tps.peakTps
    if (c.tps.avgTps > 0) {
      fallbackAvgSum += c.tps.avgTps
      fallbackAvgCount++
    }
  }
  liveTokens.costUsd = +liveTokens.costUsd.toFixed(6)
  Object.assign(
    liveTokens,
    mergeCostAvailabilityState(
      liveCards.map((c) => ({
        totalTokens: c.tokens.total,
        costUnavailable: c.tokens.costUnavailable,
        hasUnpricedCost: c.tokens.hasUnpricedCost
      }))
    )
  )

  const avgAcrossLive = fallbackAvgCount > 0 ? +(fallbackAvgSum / fallbackAvgCount).toFixed(1) : 0

  // 3. Day / Week / Month periods for both 'all' and 'worktree' scopes
  const todayStart = startOfLocalDay(now).getTime()
  const yesterdayStart = todayStart - 86_400_000

  const buildScopePeriods = (
    scopeSessions: EnrichedSession[],
    omitZeroAgents = false,
    includeProvenance = true
  ) => {
    const dayBuckets = buildDayBuckets(now)
    const weekBuckets = buildMultiDayBuckets(now, 7)
    const monthBuckets = buildMultiDayBuckets(now, 30)
    const allBuckets = buildAllTimeBuckets(scopeSessions, now)

    const weekStart = weekBuckets[0].startMs
    const prevWeekStart = weekStart - 7 * 86_400_000
    const monthStart = monthBuckets[0].startMs
    const prevMonthStart = monthStart - 30 * 86_400_000

    const dayLowerBound = Math.min(yesterdayStart, dayBuckets[0].startMs)
    const weekLowerBound = Math.min(prevWeekStart, weekStart)
    const monthLowerBound = Math.min(prevMonthStart, monthStart)

    const scopeFallbackModel: Record<AgentKind, string> = { ...DEFAULT_MODEL_DISPLAY }
    const daySessions: EnrichedSession[] = []
    const weekSessions: EnrichedSession[] = []
    const monthSessions: EnrichedSession[] = []

    for (const s of scopeSessions) {
      if (s.modelLabel) {
        scopeFallbackModel[s.state.agent] = s.modelLabel
      }
      const maxTs = s.maxTurnTimestampMs
      if (maxTs >= monthLowerBound) {
        monthSessions.push(s)
        if (maxTs >= weekLowerBound) {
          weekSessions.push(s)
          if (maxTs >= dayLowerBound) {
            daySessions.push(s)
          }
        }
      }
    }

    return {
      day: aggregatePeriod(
        daySessions,
        dayBuckets,
        yesterdayStart,
        todayStart,
        pricing,
        enabledAgents,
        omitZeroAgents,
        includeProvenance,
        scopeFallbackModel
      ),
      week: aggregatePeriod(
        weekSessions,
        weekBuckets,
        prevWeekStart,
        weekStart,
        pricing,
        enabledAgents,
        omitZeroAgents,
        includeProvenance,
        scopeFallbackModel
      ),
      month: aggregatePeriod(
        monthSessions,
        monthBuckets,
        prevMonthStart,
        monthStart,
        pricing,
        enabledAgents,
        omitZeroAgents,
        includeProvenance,
        scopeFallbackModel
      ),
      all: aggregatePeriod(
        scopeSessions,
        allBuckets,
        0,
        0,
        pricing,
        enabledAgents,
        omitZeroAgents,
        includeProvenance,
        scopeFallbackModel
      )
    }
  }

  const filterBySource = (
    scopeSessions: EnrichedSession[],
    source: 'orca' | 'external'
  ): EnrichedSession[] =>
    scopeSessions.filter((s) =>
      source === 'orca'
        ? s.provenance.bucket === 'orca'
        : s.provenance.bucket === 'external' || s.provenance.bucket === 'cli'
    )

  const hasNonOrcaSessions = enrichedAll.some((s) => s.provenance.bucket !== 'orca')

  return {
    generatedAt: now,
    workspace: {
      id: matchedFocusedWs?.id ?? runtime.focusedId ?? null,
      project: effectiveProject,
      name: effectiveName,
      branch: effectiveBranch,
      path: effectivePathNorm ?? runtime.focusedPath
    },
    pricing: pricing.getStatus(),
    live: {
      tokens: liveTokens,
      tps: {
        liveTps: +liveTpsSum.toFixed(1),
        avgTps: avgAcrossLive,
        peakTps: +maxPeakTps.toFixed(1)
      },
      agents: liveCards,
      subagents: subagentCards
    },
    sessions: sessionsList,
    sessionsAll: sessionsAllList,
    periods: {
      all: buildScopePeriods(enrichedAll),
      worktree: buildScopePeriods(worktreeAllSessions)
    },
    ...(hasNonOrcaSessions
      ? {
          periodsBySource: {
            orca: {
              all: buildScopePeriods(filterBySource(enrichedAll, 'orca'), true, false),
              worktree: buildScopePeriods(filterBySource(worktreeAllSessions, 'orca'), true, false)
            },
            external: {
              all: buildScopePeriods(filterBySource(enrichedAll, 'external'), true, true),
              worktree: buildScopePeriods(filterBySource(worktreeAllSessions, 'external'), true, true)
            }
          }
        }
      : {})
  }
}

export const LIVE_SERIES_SECONDS = 60
const LIVE_RATE_WINDOW_SECONDS = 8
const LIVE_RECENT_MS = 15 * 60_000
const BACKGROUND_TASK_ORPHAN_MAX_AGE_MS = 30 * 60_000
const STALE_WORKING_SILENCE_TIMEOUT_MS = 5 * 60_000

export function getActiveBackgroundTasks(
  st: SessionTranscriptState,
  ptyState: AgentRunState | null,
  now: number,
  ptyStateStartedAt = 0
): BackgroundTaskInfo[] {
  if (!st.activeBackgroundTasks || st.activeBackgroundTasks.size === 0) return []
  const tasks = Array.from(st.activeBackgroundTasks.values())
  let latestStartedAt = 0
  for (const t of tasks) {
    if (t.startedAt > latestStartedAt) latestStartedAt = t.startedAt
  }
  if (ptyState === 'done' && ptyStateStartedAt > 0 && ptyStateStartedAt >= latestStartedAt) {
    return []
  }
  const lastTouchMs = Math.max(st.updatedAtMs || 0, st.lastMtimeMs || 0)
  const filtered =
    ptyState === null
      ? tasks.filter(
          (t) =>
            now - t.startedAt <= BACKGROUND_TASK_ORPHAN_MAX_AGE_MS &&
            now - lastTouchMs <= BACKGROUND_TASK_ORPHAN_MAX_AGE_MS
        )
      : tasks
  if (filtered.length === 0) return []
  return filtered
    .map((t) => ({ id: t.id, label: t.label, startedAt: t.startedAt }))
    .sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id))
}

export function resolveSessionRunState(
  st: SessionTranscriptState,
  ptyState: AgentRunState | null,
  now: number,
  ptyStateStartedAt = 0
): AgentRunState {
  if (ptyState === 'blocked') return 'blocked'
  const lastTouchMs = Math.max(st.updatedAtMs || 0, st.lastMtimeMs || 0)
  if ((ptyState === 'done' || ptyState === 'waiting') && ptyStateStartedAt >= st.updatedAtMs) return ptyState
  const activeBgTasks = getActiveBackgroundTasks(st, ptyState, now, ptyStateStartedAt)
  const hasActiveBgTasks = activeBgTasks.length > 0

  if (ptyState === 'working') {
    // If transcript explicitly finished (`done`) after `ptyStateStartedAt` (or has had no writes for >45s), it is already done
    // unless active background tasks are still running in this session.
    if (
      !hasActiveBgTasks &&
      st.lastEventState === 'done' &&
      ((ptyStateStartedAt > 0 && st.updatedAtMs >= ptyStateStartedAt + 500) ||
        (now - lastTouchMs > 45_000 &&
          (ptyStateStartedAt <= 0 || ptyStateStartedAt <= st.updatedAtMs + 2_000)))
    ) {
      return 'done'
    }
    if (st.lastEventState === 'waiting') {
      return 'waiting'
    }
    // Conservative 5-minute silence guard for stuck ptyState=working (e.g. a session interrupted
    // mid-turn before writing a terminal transcript event such as turn_aborted / task_complete).
    if (
      !hasActiveBgTasks &&
      lastTouchMs > 0 &&
      now - lastTouchMs > STALE_WORKING_SILENCE_TIMEOUT_MS &&
      (ptyStateStartedAt <= 0 || now - ptyStateStartedAt > STALE_WORKING_SILENCE_TIMEOUT_MS)
    ) {
      return 'done'
    }
    return 'working'
  }
  if (
    st.lastEventState === 'waiting' &&
    ptyState !== 'done' &&
    now - lastTouchMs <= 30 * 60_000
  ) {
    return 'waiting'
  }
  if (hasActiveBgTasks && ptyState !== 'done') {
    return 'working'
  }
  if (st.lastEventState === 'done') {
    return 'done'
  }
  if (ptyState === 'waiting' && (st.lastEventState === null || st.turnsByKey.size === 0)) {
    return 'waiting'
  }
  if (st.lastEventState === 'working' && now - lastTouchMs <= 90_000) {
    return 'working'
  }
  return 'done'
}

interface ActiveParentIndex {
  qualifiedKeys: Set<string>
  rawIds: Set<string>
}

function buildActiveParentIndex(
  allSessions: Iterable<EnrichedSession> | undefined,
  now: number
): ActiveParentIndex {
  const qualifiedKeys = new Set<string>()
  const rawIds = new Set<string>()
  if (!allSessions) return { qualifiedKeys, rawIds }
  for (const sub of allSessions) {
    if (!sub.isSubagent) continue
    const rawParent = sub.state.parentSessionId?.trim() ?? ''
    if (!rawParent) continue
    const subState = resolveSessionRunState(sub.state, null, now)
    if (subState !== 'working' && subState !== 'waiting') continue
    rawIds.add(rawParent)
    qualifiedKeys.add(rawParent)
    const normParent = parentSessionKey(sub.state.agent, rawParent)
    if (normParent) qualifiedKeys.add(normParent)
  }
  return { qualifiedKeys, rawIds }
}

function hasActiveChildInIndex(
  activeParents: ActiveParentIndex,
  parentAgent: AgentKind,
  parentSessionId: string
): boolean {
  return (
    activeParents.qualifiedKeys.has(`${parentAgent}:${parentSessionId}`) ||
    activeParents.rawIds.has(parentSessionId)
  )
}

function sessionMetadata(journal: JournalIndex, state: SessionTranscriptState) {
  const meta = journal.byNativeId.get(`${state.agent}:${state.sessionId}`) ??
    journal.byNativeId.get(state.sessionId)
  return meta?.provider === state.agent ? meta : undefined
}

/** Drops live terminals of agents switched off in the settings (same identification as the rest of the module). */
export function withoutDisabledLiveAgents(runtime: WorkspaceRuntimeContext): WorkspaceRuntimeContext {
  const disabled = runtime.disabledAgents
  if (!disabled || disabled.size === 0) return runtime
  return {
    ...runtime,
    liveAgents: runtime.liveAgents.filter((a) => {
      const kind = liveAgentKind(a)
      return !(kind && disabled.has(kind))
    })
  }
}

export function liveAgentKind(agent: OrcaLiveAgentInfo): AgentKind | null {
  return agent.agent ? mapOrcaAgentKind(agent.agent) : inferAgentFromTerminalTitle(agent.title)
}

function liveAgentTitle(agent: OrcaLiveAgentInfo | undefined): string | null {
  return agent?.title && !isGenericTerminalTabLabel(agent.title) ? agent.title.trim() : null
}

function liveSessionKey(agent: OrcaLiveAgentInfo, kind = liveAgentKind(agent)): string | null {
  return kind && agent.sessionId ? `${kind}:${agent.sessionId}` : null
}

function indexLiveAgents(agents: OrcaLiveAgentInfo[]): Map<string, OrcaLiveAgentInfo> {
  const byKey = new Map<string, OrcaLiveAgentInfo>()
  for (const agent of agents) {
    const key = liveSessionKey(agent)
    if (!key) continue
    const previous = byKey.get(key)
    if (!previous || agent.stateStartedAt > previous.stateStartedAt ||
        (agent.stateStartedAt === previous.stateStartedAt && !previous.terminalId && agent.terminalId)) {
      byKey.set(key, agent)
    }
  }
  return byKey
}

export function compute60sIoSeries(
  turns: Iterable<ParsedTurnUsage>,
  isWorking: boolean,
  now: number
): {
  outSeries: number[]
  inSeries: number[]
  seriesEndSec: number
  liveOutRate: number
  liveInRate: number
} {
  const outRaw = new Float64Array(LIVE_SERIES_SECONDS)
  const inRaw = new Float64Array(LIVE_SERIES_SECONDS)
  const safeNow = Number.isFinite(now) && now > 0 ? now : Date.now()
  const endSec = Math.floor(safeNow / 1000)
  const startSec = endSec - (LIVE_SERIES_SECONDS - 1)

  const addGaussianBell = (
    arr: Float64Array,
    centerSec: number,
    sigmaSec: number,
    totalTokens: number
  ): void => {
    if (!(totalTokens > 0) || !Number.isFinite(totalTokens)) return
    const sigma = Math.max(0.85, sigmaSec)
    const radius = Math.ceil(sigma * 3.8)
    const firstSec = Math.floor(centerSec) - radius
    const lastSec = Math.ceil(centerSec) + radius
    if (lastSec < startSec || firstSec > endSec) return

    const count = lastSec - firstSec + 1
    const weights = new Float64Array(count)
    let weightSum = 0
    const invTwoVar = 0.5 / (sigma * sigma)
    for (let k = 0; k < count; k++) {
      const secMid = firstSec + k + 0.5
      const d = secMid - centerSec
      const w = Math.exp(-d * d * invTwoVar)
      weights[k] = w
      weightSum += w
    }
    if (!(weightSum > 0)) return

    const scale = totalTokens / weightSum
    const clipStart = Math.max(startSec, firstSec)
    const clipEnd = Math.min(endSec, lastSec)
    for (let s = clipStart; s <= clipEnd; s++) {
      arr[s - startSec] += weights[s - firstSec] * scale
    }
  }

  const addSmoothStreamWave = (
    arr: Float64Array,
    spanStartMs: number,
    spanEndMs: number,
    totalTokens: number
  ): void => {
    if (!(totalTokens > 0) || !Number.isFinite(totalTokens)) return
    const sMs = Math.min(spanStartMs, spanEndMs)
    const eMs = Math.max(sMs + 400, Math.max(spanStartMs, spanEndMs))
    const durSec = (eMs - sMs) / 1000
    const startS = sMs / 1000
    const endS = eMs / 1000

    // Short turns (< 2.8s): single silky Gaussian bell peak
    if (durSec <= 2.8) {
      const center = (startS + endS) * 0.5
      const sigma = Math.max(1.05, durSec * 0.48)
      addGaussianBell(arr, center, sigma, totalTokens)
      return
    }

    // Longer streaming turns: world-time-invariant overlapping Gaussian wavelets
    // Eliminates flat-topped square-wave plateaus while conserving 100% of tokens
    const numPulses = Math.max(2, Math.min(48, Math.round(durSec / 1.75)))
    const margin = Math.min(1.15, durSec * 0.2)
    const innerSpan = Math.max(0.2, durSec - margin * 2)
    const step = numPulses > 1 ? innerSpan / (numPulses - 1) : 0
    const sigma = Math.max(1.15, Math.min(1.75, Math.max(step * 0.88, 1.15)))
    const radius = Math.ceil(sigma * 3.6)

    const firstSec = Math.floor(startS) - radius
    const lastSec = Math.ceil(endS) + radius
    if (lastSec < startSec || firstSec > endSec) return

    const phase = (Math.abs(Math.floor(sMs / 100)) % 628) / 100
    const centers = new Float64Array(numPulses)
    const amps = new Float64Array(numPulses)
    for (let m = 0; m < numPulses; m++) {
      centers[m] = startS + margin + (numPulses > 1 ? m * step : innerSpan * 0.5)
      const arch = Math.pow(Math.sin((Math.PI * (m + 0.75)) / (numPulses + 0.5)), 0.58)
      const cadence = 1 + 0.19 * Math.sin(m * 2.13 + phase) + 0.1 * Math.cos(m * 3.37 - phase)
      amps[m] = Math.max(0.2, arch * cadence)
    }

    const count = lastSec - firstSec + 1
    const weights = new Float64Array(count)
    const invTwoVar = 0.5 / (sigma * sigma)
    let weightSum = 0

    for (let k = 0; k < count; k++) {
      const secMid = firstSec + k + 0.5
      let w = 0
      for (let m = 0; m < numPulses; m++) {
        const d = secMid - centers[m]
        if (Math.abs(d) <= sigma * 3.8) {
          w += amps[m] * Math.exp(-d * d * invTwoVar)
        }
      }
      weights[k] = w
      weightSum += w
    }
    if (!(weightSum > 0)) return

    const scale = totalTokens / weightSum
    const clipStart = Math.max(startSec, firstSec)
    const clipEnd = Math.min(endSec, lastSec)
    for (let s = clipStart; s <= clipEnd; s++) {
      arr[s - startSec] += weights[s - firstSec] * scale
    }
  }

  const sampleStartMs = safeNow - LIVE_RATE_WINDOW_SECONDS * 1000
  let outRate = 0
  let inRate = 0
  const relevanceCutoffMs = (startSec - 6) * 1000
  for (const turn of turns) {
    const turnEndMs = turn.timestampMs
    if (!Number.isFinite(turnEndMs) || turnEndMs < relevanceCutoffMs || turnEndMs > safeNow) continue
    const durMs =
      turn.durationSec !== null && Number.isFinite(turn.durationSec) && turn.durationSec > 0
        ? turn.durationSec * 1000
        : 1200
    const turnStartMs = turnEndMs - Math.min(120_000, Math.max(400, durMs))

    const outTokens = Math.max(0, (turn.output || 0) + (turn.reasoning || 0))
    if (outTokens > 0) {
      addSmoothStreamWave(outRaw, turnStartMs, turnEndMs, outTokens)
    }

    const inTokens = Math.max(
      0,
      (turn.input || 0) + (turn.cacheRead || 0) + (turn.cacheWrite || 0)
    )
    if (inTokens > 0) {
      addSmoothStreamWave(inRaw, turnStartMs, turnEndMs, inTokens)
    }

    if (isWorking && turnEndMs > sampleStartMs) {
      const fraction = Math.min(1, (turnEndMs - sampleStartMs) / durMs)
      outRate += outTokens * fraction / LIVE_RATE_WINDOW_SECONDS
      inRate += inTokens * fraction / LIVE_RATE_WINDOW_SECONDS
    }
  }

  const outSeries = Array.from(outRaw, (v) =>
    +(Number.isFinite(v) && v > 0.04 ? v : 0).toFixed(1)
  )
  const inSeries = Array.from(inRaw, (v) =>
    +(Number.isFinite(v) && v > 0.04 ? v : 0).toFixed(1)
  )

  return {
    outSeries,
    inSeries,
    seriesEndSec: endSec,
    liveOutRate: +outRate.toFixed(1),
    liveInRate: +inRate.toFixed(1)
  }
}

const STATE_SORT_WEIGHT: Record<AgentRunState, number> = {
  working: 0,
  blocked: 1,
  waiting: 2,
  done: 3
}

function liveCardTps(tps: TpsStats, liveOutRate: number): TpsStats {
  return { ...tps, liveTps: liveOutRate, peakTps: Math.max(tps.peakTps, liveOutRate) }
}

function buildLiveAgentCards(params: {
  userSessions: EnrichedSession[]
  journal: JournalIndex
  runtime: WorkspaceRuntimeContext
  effectivePathNorm: string | null
  now: number
  allSessions?: EnrichedSession[]
  activeParents?: ActiveParentIndex
  indexedWorkspaces?: IndexedWorkspace[]
}): LiveAgentCard[] {
  const {
    userSessions,
    journal,
    runtime,
    effectivePathNorm,
    now,
    allSessions,
    activeParents,
    indexedWorkspaces: preIndexedWorkspaces
  } = params
  const recentLiveCutoffMs = now - LIVE_RECENT_MS
  const claimedSessionKeys = new Set<string>()
  const cards: LiveAgentCard[] = []

  const activeParentIndex = activeParents ?? buildActiveParentIndex(allSessions, now)
  const indexedWorkspaces = preIndexedWorkspaces ?? indexKnownWorkspaces(runtime.knownWorkspaces ?? [])
  const homeNorm = normalizeFsPath(os.homedir())
  const liveByKey = indexLiveAgents(runtime.liveAgents)
  const sessionsByKey = new Map<string, EnrichedSession>()
  if (liveByKey.size > 0) {
    for (const session of userSessions) {
      const key = `${session.state.agent}:${session.state.sessionId}`
      if (liveByKey.has(key)) sessionsByKey.set(key, session)
    }
  }
  const hasBotMap = Boolean(runtime.botByWorkspacePath && runtime.botByWorkspacePath.size > 0)
  const sessionBotLookup = hasBotMap
    ? buildSessionBotLookup(allSessions ?? userSessions, runtime.liveAgents)
    : new Map<string, SessionBotLookupNode>()

  for (const la of runtime.liveAgents) {
    const mappedKind = liveAgentKind(la)
    if (!mappedKind) continue
    const publicKey = liveSessionKey(la, mappedKind)
    if (publicKey && liveByKey.get(publicKey) !== la) continue
    if (la.state === 'done' && la.stateStartedAt > 0 && la.stateStartedAt < recentLiveCutoffMs) continue

    const termWsPath = la.workspacePath ?? null
    const matchedSession = publicKey ? sessionsByKey.get(publicKey) : undefined
    const publicTitle = liveAgentTitle(la)

    if (matchedSession) {
      const sKey = `${matchedSession.state.agent}:${matchedSession.state.sessionId}`
      if (claimedSessionKeys.has(sKey)) continue
      claimedSessionKeys.add(sKey)
      let resolvedState = resolveSessionRunState(
        matchedSession.state,
        la.state,
        now,
        la.stateStartedAt || 0
      )
      const activeBgTasks = getActiveBackgroundTasks(
        matchedSession.state,
        la.state,
        now,
        la.stateStartedAt || 0
      )
      const isWorking = resolvedState === 'working'
      if (
        hasActiveChildInIndex(
          activeParentIndex,
          matchedSession.state.agent,
          matchedSession.state.sessionId
        )
      ) {
        resolvedState = 'waiting'
      }
      const io = compute60sIoSeries(
        matchedSession.state.turnsByKey.values(),
        isWorking,
        now
      )
      const backgroundTasks =
        resolvedState !== 'done' && activeBgTasks.length > 0 ? activeBgTasks : undefined
      const matchedParentKey = parentSessionKey(
        matchedSession.state.agent,
        matchedSession.state.parentSessionId
      )
      cards.push({
        id: la.terminalId || sKey,
        sessionKey: sKey,
        parentSessionKey: matchedParentKey,
        terminalId: la.terminalId,
        agent: matchedSession.state.agent,
        providerLabel: matchedSession.providerLabel,
        modelLabel: matchedSession.modelLabel,
        reasoningLevels: matchedSession.reasoningLevels,
        state: resolvedState,
        title: matchedSession.title,
        projectName: matchedSession.projectName,
        workspaceName: matchedSession.workspaceName,
        workspacePath: matchedSession.workspacePath,
        botName: resolveSessionBotName(
          sKey,
          matchedSession.workspacePath ?? termWsPath,
          matchedParentKey,
          runtime.botByWorkspacePath,
          sessionBotLookup
        ),
        provenanceBucket: matchedSession.provenance.bucket,
        provenanceClient: matchedSession.provenance.client,
        provenanceLabel:
          matchedSession.provenance.bucket === 'orca' ? null : matchedSession.provenance.label,
        updatedAt: Math.max(matchedSession.state.updatedAtMs, la.stateStartedAt || 0),
        tps: liveCardTps(matchedSession.tps, io.liveOutRate),
        sparkline: matchedSession.sparkline,
        outSeries: io.outSeries,
        inSeries: io.inSeries,
        seriesEndSec: io.seriesEndSec,
        liveOutRate: io.liveOutRate,
        liveInRate: io.liveInRate,
        ...(backgroundTasks ? { backgroundTasks } : {}),
        tokens: matchedSession.tokens
      })
    } else if (la.state !== 'done' && (publicKey || la.terminalId)) {
      const fallbackModel =
        journal.cliConfiguredModels?.[mappedKind] || DEFAULT_MODEL_DISPLAY[mappedKind]
      const resolvedWs = resolveProjectAndWorktree(
        termWsPath,
        indexedWorkspaces,
        homeNorm
      )
      const fallbackKey = publicKey ?? `terminal:${la.terminalId}`
      if (claimedSessionKeys.has(fallbackKey)) continue
      claimedSessionKeys.add(fallbackKey)
      const io = compute60sIoSeries([], false, now)
      const zeroTurnTitle = publicTitle || la.title?.trim() || `${mappedKind} session`
      cards.push({
        id: la.terminalId || fallbackKey,
        sessionKey: fallbackKey,
        parentSessionKey: null,
        terminalId: la.terminalId,
        agent: mappedKind,
        providerLabel: providerLabelForAgent(mappedKind, fallbackModel),
        modelLabel: fallbackModel,
        reasoningLevels: [],
        state: la.state,
        title: zeroTurnTitle,
        projectName: resolvedWs.projectName,
        workspaceName: resolvedWs.workspaceName,
        workspacePath: termWsPath,
        botName: resolveWorkspaceBotName(termWsPath, runtime.botByWorkspacePath),
        provenanceBucket: 'orca',
        provenanceClient: 'orca',
        provenanceLabel: null,
        updatedAt: la.stateStartedAt || now,
        tps: emptyTpsStats(),
        sparkline: [],
        outSeries: io.outSeries,
        inSeries: io.inSeries,
        seriesEndSec: io.seriesEndSec,
        liveOutRate: io.liveOutRate,
        liveInRate: io.liveInRate,
        tokens: emptyTokenBreakdown()
      })
    }
  }

  const recentCandidates: Array<{
    session: EnrichedSession
    sKey: string
    hasActiveChild: boolean
    activeBgTasks: BackgroundTaskInfo[]
  }> = []
  for (const s of userSessions) {
    const sKey = `${s.state.agent}:${s.state.sessionId}`
    if (claimedSessionKeys.has(sKey)) continue
    if (s.tokens.total <= 0) continue
    const hasActiveChild = hasActiveChildInIndex(
      activeParentIndex,
      s.state.agent,
      s.state.sessionId
    )
    const isRecent = s.state.updatedAtMs >= recentLiveCutoffMs
    const hasRawBgTasks = Boolean(s.state.activeBackgroundTasks && s.state.activeBackgroundTasks.size > 0)
    if (!isRecent && !hasActiveChild && !hasRawBgTasks) continue
    const activeBgTasks = hasRawBgTasks ? getActiveBackgroundTasks(s.state, null, now) : []
    if (!hasActiveChild && activeBgTasks.length === 0 && !isRecent) continue
    recentCandidates.push({ session: s, sKey, hasActiveChild, activeBgTasks })
  }
  recentCandidates.sort((a, b) => b.session.state.updatedAtMs - a.session.state.updatedAtMs)

  for (const { session: s, sKey, hasActiveChild, activeBgTasks } of recentCandidates) {
    if (claimedSessionKeys.has(sKey)) continue

    claimedSessionKeys.add(sKey)
    let state = resolveSessionRunState(s.state, null, now)
    const isWorking = state === 'working'
    if (hasActiveChild) {
      state = 'waiting'
    }
    const io = compute60sIoSeries(s.state.turnsByKey.values(), isWorking, now)
    const backgroundTasks = state !== 'done' && activeBgTasks.length > 0 ? activeBgTasks : undefined
    const cardParentKey = parentSessionKey(s.state.agent, s.state.parentSessionId)
    cards.push({
      id: sKey,
      sessionKey: sKey,
      parentSessionKey: cardParentKey,
      terminalId: null,
      agent: s.state.agent,
      providerLabel: s.providerLabel,
      modelLabel: s.modelLabel,
      reasoningLevels: s.reasoningLevels,
      state,
      title: s.title,
      projectName: s.projectName,
      workspaceName: s.workspaceName,
      workspacePath: s.workspacePath,
      botName: resolveSessionBotName(
        sKey,
        s.workspacePath,
        cardParentKey,
        runtime.botByWorkspacePath,
        sessionBotLookup
      ),
      provenanceBucket: s.provenance.bucket,
      provenanceClient: s.provenance.client,
      provenanceLabel: s.provenance.bucket === 'orca' ? null : s.provenance.label,
      updatedAt: s.state.updatedAtMs,
      tps: liveCardTps(s.tps, io.liveOutRate),
      sparkline: s.sparkline,
      outSeries: io.outSeries,
      inSeries: io.inSeries,
      seriesEndSec: io.seriesEndSec,
      liveOutRate: io.liveOutRate,
      liveInRate: io.liveInRate,
      ...(backgroundTasks ? { backgroundTasks } : {}),
      tokens: s.tokens
    })
  }

  cards.sort((a, b) => {
    const sw = STATE_SORT_WEIGHT[a.state] - STATE_SORT_WEIGHT[b.state]
    if (sw !== 0) return sw
    const aFocused =
      effectivePathNorm && a.workspacePath
        ? isSameOrChildWorktreePath(a.workspacePath, effectivePathNorm)
        : false
    const bFocused =
      effectivePathNorm && b.workspacePath
        ? isSameOrChildWorktreePath(b.workspacePath, effectivePathNorm)
        : false
    if (aFocused !== bFocused) return aFocused ? -1 : 1
    return b.updatedAt - a.updatedAt
  })

  return cards
}

export function pollSingleLiveAgent(
  sessionKey: string,
  rawSessions: SessionTranscriptState[],
  journal: JournalIndex,
  pricing: PricingEngine,
  runtime: WorkspaceRuntimeContext,
  now = Date.now()
): LiveAgentCard | null {
  if (!sessionKey || typeof sessionKey !== 'string') return null
  runtime = withoutDisabledLiveAgents(runtime)
  const recentCutoff = now - 6 * 3600_000
  const rawByKey = new Map<string, SessionTranscriptState[]>()
  for (const st of rawSessions) {
    const k = `${st.agent}:${st.sessionId}`
    const list = rawByKey.get(k)
    if (list) list.push(st)
    else rawByKey.set(k, [st])
  }
  const hotSet = new Set<SessionTranscriptState>()
  const queue: SessionTranscriptState[] = []
  for (const st of rawSessions) {
    if (
      st.updatedAtMs >= recentCutoff ||
      `${st.agent}:${st.sessionId}` === sessionKey ||
      st.sessionId === sessionKey
    ) {
      hotSet.add(st)
      queue.push(st)
    }
  }
  // Walk ancestor parentSessionId chains (with cycle guard) so subagent provenance inheritance
  // matches full dashboard snapshots even when the parent session was last updated >6h ago.
  const visitedParentKeys = new Set<string>()
  while (queue.length > 0) {
    const cur = queue.pop()!
    const pKey = parentSessionKey(cur.agent, cur.parentSessionId)
    if (!pKey || visitedParentKeys.has(pKey)) continue
    visitedParentKeys.add(pKey)
    const parents = rawByKey.get(pKey)
    if (!parents) continue
    for (const parent of parents) {
      if (!hotSet.has(parent)) {
        hotSet.add(parent)
        queue.push(parent)
      }
    }
  }
  const hotRaw = Array.from(hotSet)
  const indexedWorkspaces = indexKnownWorkspaces(runtime.knownWorkspaces ?? [])
  const enrichedAll = enrichSessions(
    hotRaw,
    journal,
    pricing,
    indexedWorkspaces,
    indexLiveAgents(runtime.liveAgents),
    rawSessions,
    {
      botByWorkspacePath: runtime.botByWorkspacePath,
      liveAgents: runtime.liveAgents,
      homeDir: runtime.homeDir,
      orcaAppDirs: runtime.orcaAppDirs
    }
  )
  const focusedPathNorm = normalizeFsPath(runtime.focusedPath)
  const activeParents = buildActiveParentIndex(enrichedAll, now)
  const liveCards = buildLiveAgentCards({
    userSessions: enrichedAll,
    journal,
    runtime,
    effectivePathNorm: focusedPathNorm,
    now,
    allSessions: enrichedAll,
    activeParents,
    indexedWorkspaces
  })

  const terminalLookupId = sessionKey.startsWith('terminal:')
    ? sessionKey.slice('terminal:'.length)
    : null
  const hit = liveCards.find(
    (c) =>
      c.sessionKey === sessionKey ||
      c.id === sessionKey ||
      (terminalLookupId !== null && c.id === terminalLookupId)
  )
  if (hit) return hit

  // Fallback if user keeps an agent detail view open after 15m idle cutoff
  const fallback = enrichedAll.find(
    (s) => `${s.state.agent}:${s.state.sessionId}` === sessionKey || s.state.sessionId === sessionKey
  )
  if (!fallback) return null

  let state = resolveSessionRunState(fallback.state, null, now)
  const activeBgTasks = getActiveBackgroundTasks(fallback.state, null, now)
  const isWorking = state === 'working'
  if (
    hasActiveChildInIndex(
      activeParents,
      fallback.state.agent,
      fallback.state.sessionId
    )
  ) {
    state = 'waiting'
  }
  const io = compute60sIoSeries(
    fallback.state.turnsByKey.values(),
    isWorking,
    now
  )
  const backgroundTasks = state !== 'done' && activeBgTasks.length > 0 ? activeBgTasks : undefined
  const sKey = `${fallback.state.agent}:${fallback.state.sessionId}`
  const fallbackParentKey = parentSessionKey(fallback.state.agent, fallback.state.parentSessionId)
  const fallbackBotLookup = buildSessionBotLookup(enrichedAll, runtime.liveAgents)
  return {
    id: sKey,
    sessionKey: sKey,
    parentSessionKey: fallbackParentKey,
    terminalId: null,
    agent: fallback.state.agent,
    providerLabel: fallback.providerLabel,
    modelLabel: fallback.modelLabel,
    reasoningLevels: fallback.reasoningLevels,
    state,
    title: fallback.title,
    projectName: fallback.projectName,
    workspaceName: fallback.workspaceName,
    workspacePath: fallback.workspacePath,
    botName: resolveSessionBotName(
      sKey,
      fallback.workspacePath,
      fallbackParentKey,
      runtime.botByWorkspacePath,
      fallbackBotLookup
    ),
    provenanceBucket: fallback.provenance.bucket,
    provenanceClient: fallback.provenance.client,
    provenanceLabel: fallback.provenance.bucket === 'orca' ? null : fallback.provenance.label,
    updatedAt: fallback.state.updatedAtMs,
    tps: liveCardTps(fallback.tps, io.liveOutRate),
    sparkline: fallback.sparkline,
    outSeries: io.outSeries,
    inSeries: io.inSeries,
    seriesEndSec: io.seriesEndSec,
    liveOutRate: io.liveOutRate,
    liveInRate: io.liveInRate,
    ...(backgroundTasks ? { backgroundTasks } : {}),
    tokens: fallback.tokens
  }
}
