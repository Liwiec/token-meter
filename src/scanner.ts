import crypto from 'node:crypto'
import fs, { type Dirent, type Stats } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  defaultOrcaAppDataDirs,
  inferAgentFromTerminalTitle,
  type JournalIndex,
  readOrcaJournalIndex
} from './journal'
import {
  applyAntigravityLines,
  applyClaudeLines,
  applyCodexLines,
  applyImportedUsageLines,
  cleanProvenanceToken,
  cleanSubagentLabel,
  createEmptySessionState,
  parseGeminiSessionJson,
  readCompleteJsonlChunk,
  readCompleteZstdJsonlFile,
  readImportLedgerAgentHint,
  streamZstdJsonlFile,
  type SessionProvenanceSignals,
  type SessionTranscriptState,
  type SpawnedSubagentMeta,
  type TranscriptDirKind
} from './parsers'
import type { AgentKind, OrcaLiveAgentInfo } from './protocol'

export interface ScannerOptions {
  homeDir?: string
  orcaAppDirs?: string[]
  /** Lookback horizon in days; defaults to 65 days (covers Month + previous-month comparison) */
  lookbackDays?: number
}

export interface DiscoveredFile {
  agent: AgentKind
  filePath: string
  sessionIdHint: string
  mtimeMs: number
  sizeBytes: number
  isImportLedger?: boolean
}

export const HISTORICAL_CACHE_STORAGE_KEY = 'historicalSessions.v7'
export const LEGACY_HISTORICAL_CACHE_STORAGE_KEY = 'historicalSessions.v6'

const MAX_HISTORICAL_CACHE_FILES = 2500
const MAX_HISTORICAL_SKIP_FILES = 3000
const MAX_OBSERVED_ORCA_KEYS = 500
const MAX_OBSERVED_ORCA_BYTES = 16 * 1024
/** Orca host enforces a 256 KiB (262,144-byte) UTF-8 JSON limit per `orca.storage.set` value. */
export const ORCA_STORAGE_VALUE_MAX_BYTES = 262_144
/** Keep historicalSessions.v7 safely below Orca's 256 KiB single-key UTF-8 limit (16 KiB headroom). */
export const MAX_HISTORICAL_CACHE_BYTES = 240 * 1024
const RECENT_FULL_DETAIL_BUDGET_BYTES = 96 * 1024
const MAX_SINGLE_FULL_ENTRY_BYTES = 24 * 1024
const FULL_TURN_RETENTION_DAYS = 7
const FULL_TITLE_ARCHIVE_COUNT = 120
const DEFAULT_YIELD_BUDGET_MS = 20
const DEFAULT_MAX_BYTES_PER_SLICE = 4 * 1024 * 1024
const DEFAULT_PROGRESS_INTERVAL_MS = 1500

export interface CachedTurnSummary {
  k: string
  ts: number
  in: number
  out: number
  rs?: number
  cr?: number
  cw?: number
  tot: number
  dur?: number | null
  tps?: number | null
  m?: string | null
  cost?: number | null
  /** Aggregated turn count when compacted (>1) */
  n?: number
}

export interface CachedProvenanceSignals {
  orig?: string
  src?: string
  ep?: string
  om?: 1
}

export interface CachedFileSummary {
  sessionId: string
  agent: AgentKind
  filePath?: string
  sizeBytes: number
  mtimeMs: number
  cwd?: string | null
  cliCustomTitle?: string | null
  titleHint?: string | null
  isInternalHelper?: boolean
  compacted?: boolean
  isSubagent?: boolean
  parentSessionId?: string | null
  parentMessageUuid?: string | null
  subagentId?: string | null
  subagentName?: string | null
  subagentRole?: string | null
  subagentMetaMtimeMs?: number | null
  subagentMetaSize?: number | null
  spawnedSubagentsByAgentId?: Record<string, SpawnedSubagentMeta>
  messageUuids?: string[]
  reasoningLevels?: string[]
  latestModel?: string | null
  createdAtMs?: number
  updatedAtMs: number
  lastEventState?: 'working' | 'waiting' | 'done' | null
  prov?: CachedProvenanceSignals
  orcaObs?: 1
  turns: CachedTurnSummary[]
}

/** Compact skip marker for archived empty or internal-helper files: [mtimeMs, sizeBytes, agent, isInternalHelper] */
export type CachedSkippedEntry = [number, number, AgentKind, 0 | 1]

export interface HistoricalCachePayload {
  files: Record<string, CachedFileSummary>
  skipped?: Record<string, CachedSkippedEntry>
  /** Session keys (`<agent>:<sessionId>`) observed running inside an Orca terminal. */
  observedOrca?: string[]
}

export interface ScanAsyncOptions {
  forceFullDiscovery?: boolean
  reuseDiscovery?: boolean
  now?: number
  minMtimeMs?: number
  sortNewestFirst?: boolean
  shouldStop?: () => boolean
  yieldBudgetMs?: number
  maxBytesPerSlice?: number
  onProgress?: (info: { processedFiles: number; totalFiles: number }) => void | Promise<void>
  progressIntervalMs?: number
}

interface SkippedFileMarker {
  mtimeMs: number
  sizeBytes: number
  agent: AgentKind
  isInternalHelper: boolean
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

function resolveCanonicalPathCached(
  filePath: string,
  dirRealpathCache: Map<string, string | null>
): string {
  if (!path.isAbsolute(filePath)) return filePath
  const dir = path.dirname(filePath)
  let realDir = dirRealpathCache.get(dir)
  if (realDir === undefined) {
    try {
      realDir = fs.realpathSync.native(dir)
    } catch {
      realDir = null
    }
    dirRealpathCache.set(dir, realDir)
  }
  return realDir ? path.join(realDir, path.basename(filePath)) : filePath
}

function isAgentKind(value: unknown): value is AgentKind {
  return value === 'claude' || value === 'codex' || value === 'antigravity' || value === 'gemini'
}

function mapScannerAgentKind(raw: string | null | undefined): AgentKind | null {
  switch (raw?.trim().toLowerCase()) {
    case 'claude': case 'claude-code': case 'claude code': return 'claude'
    case 'codex': case 'openai-codex': case 'openai codex': return 'codex'
    case 'antigravity': case 'agy': return 'antigravity'
    case 'gemini': case 'gemini-cli': case 'gemini cli': return 'gemini'
    default: return null
  }
}

function normalizePathForPrefix(p: string): string {
  const trimmed = p.trim().replace(/[\\/]+$/, '')
  if (!trimmed) return ''
  try {
    return fs.realpathSync.native(trimmed).replace(/\\/g, '/')
  } catch {
    return path.resolve(trimmed).replace(/\\/g, '/')
  }
}

function pathMatchesPrefix(target: string, prefix: string): boolean {
  if (!target || !prefix) return false
  const caseInsensitive =
    process.platform === 'win32' ||
    /^[a-z]:\//i.test(target) ||
    /^[a-z]:\//i.test(prefix)
  const t = caseInsensitive ? target.toLowerCase() : target
  const p = caseInsensitive ? prefix.toLowerCase() : prefix
  return t === p || t.startsWith(p + '/')
}

/**
 * Classifies the transcript directory root without ever treating Codex shared/hardlinked
 * directories (`codex-runtime-home`, `codex-accounts`) as Orca-owned.
 */
export function inferSourceDirKind(
  agent: AgentKind,
  filePath: string,
  homeDir?: string,
  orcaAppDirs?: readonly string[]
): TranscriptDirKind {
  if (agent === 'codex') return 'codex-shared'
  if (agent === 'claude') return 'claude-home'
  if (agent === 'gemini') return 'gemini-cli'
  if (agent === 'antigravity') {
    const rawFile = filePath.replace(/\\/g, '/').replace(/\/+$/, '')
    const normFile = normalizePathForPrefix(filePath)
    const fileCandidates = normFile && normFile !== rawFile ? [normFile, rawFile] : [rawFile]
    const normFileLower = (normFile || rawFile).toLowerCase()
    if (orcaAppDirs) {
      for (const od of orcaAppDirs) {
        const normOd = normalizePathForPrefix(od)
        const rawOd = od.replace(/\\/g, '/').replace(/\/+$/, '')
        for (const fc of fileCandidates) {
          if ((normOd && pathMatchesPrefix(fc, normOd)) || (rawOd && pathMatchesPrefix(fc, rawOd))) {
            return 'orca-managed'
          }
        }
      }
    }
    if (
      normFileLower.includes('/antigravity-chat/') ||
      normFileLower.includes('/antigravity-accounts/') ||
      /\/agy-sessions\/[^/]+\/brain(?:\/|$)/.test(normFileLower) ||
      /\/antigravity-cli\/sessions\/[^/]+\/brain(?:\/|$)/.test(normFileLower)
    ) {
      return 'orca-managed'
    }
    if (homeDir) {
      const normHome = normalizePathForPrefix(homeDir)
      const rawHome = homeDir.replace(/\\/g, '/').replace(/\/+$/, '')
      const homes = normHome && normHome !== rawHome ? [normHome, rawHome] : [rawHome]
      for (const h of homes) {
        if (!h) continue
        for (const fc of fileCandidates) {
          if (pathMatchesPrefix(fc, `${h}/.gemini/antigravity/brain`)) return 'agy-ide'
          if (pathMatchesPrefix(fc, `${h}/.gemini/antigravity-cli/brain`)) return 'agy-cli'
        }
      }
    }
    if (normFileLower.includes('/.gemini/antigravity-cli/brain/')) return 'agy-cli'
    if (normFileLower.includes('/.gemini/antigravity/brain/')) return 'agy-ide'
  }
  return 'unknown'
}

function serializeProvenanceSignals(
  signals: SessionProvenanceSignals | undefined
): CachedProvenanceSignals | undefined {
  if (!signals) return undefined
  const out: CachedProvenanceSignals = {}
  const orig = cleanProvenanceToken(signals.originator)
  const src = cleanProvenanceToken(signals.source)
  const ep = cleanProvenanceToken(signals.entrypoint)
  if (orig) out.orig = orig
  if (src) out.src = src
  if (ep) out.ep = ep
  if (signals.orcaMarker) out.om = 1
  return Object.keys(out).length > 0 ? out : undefined
}

function hydrateProvenanceSignals(
  raw: CachedProvenanceSignals | undefined,
  agent: AgentKind,
  filePath: string,
  homeDir: string,
  orcaAppDirs: readonly string[]
): SessionProvenanceSignals {
  const signals: SessionProvenanceSignals = {}
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const orig = cleanProvenanceToken(raw.orig)
    const src = cleanProvenanceToken(raw.src)
    const ep = cleanProvenanceToken(raw.ep)
    if (orig) signals.originator = orig
    if (src) signals.source = src
    if (ep) signals.entrypoint = ep
    if (raw.om === 1) signals.orcaMarker = true
  }
  signals.sourceDirKind = inferSourceDirKind(agent, filePath, homeDir, orcaAppDirs)
  return signals
}

function hasExplicitExternalOriginSignal(st: SessionTranscriptState): boolean {
  const sig = st.provenanceSignals
  if (!sig) return false
  if (sig.source === 'relay-import') return true
  if (st.agent === 'antigravity' && sig.sourceDirKind === 'agy-ide') return true
  if (st.agent === 'codex') {
    const orig = (sig.originator || '').trim().toLowerCase()
    const src = (sig.source || '').trim().toLowerCase()
    if (
      orig &&
      orig !== 'orca_desktop' &&
      orig !== 'codex-tui' &&
      orig !== 'codex_tui' &&
      orig !== 'codex_exec' &&
      orig !== 'codex-exec' &&
      orig !== 'codex_cli_rs' &&
      orig !== 'codex'
    ) {
      return true
    }
    if (orig !== 'orca_desktop' && src === 'vscode') return true
  }
  if (st.agent === 'claude') {
    const ep = (sig.entrypoint || '').trim().toLowerCase()
    if (ep && ep !== 'cli' && ep !== 'sdk-cli') return true
  }
  return false
}

function jsonUtf8Bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

function enforceHistoricalCacheByteLimit(
  payload: HistoricalCachePayload,
  maxBytes: number
): void {
  if (jsonUtf8Bytes(payload) <= maxBytes) return
  // 1. Trim oldest skipped markers first (they are inserted newest-first)
  if (payload.skipped) {
    const skipKeys = Object.keys(payload.skipped)
    while (skipKeys.length > 0 && jsonUtf8Bytes(payload) > maxBytes) {
      const oldest = skipKeys.pop()!
      delete payload.skipped[oldest]
    }
    if (Object.keys(payload.skipped).length === 0) {
      delete payload.skipped
    }
  }
  // 2. Trim oldest archived files next (inserted newest-first)
  if (jsonUtf8Bytes(payload) > maxBytes) {
    const fileKeys = Object.keys(payload.files)
    while (fileKeys.length > 0 && jsonUtf8Bytes(payload) > maxBytes) {
      const oldest = fileKeys.pop()!
      delete payload.files[oldest]
    }
  }
  // 3. Last resort: trim oldest observedOrca entries
  if (payload.observedOrca && jsonUtf8Bytes(payload) > maxBytes) {
    while (payload.observedOrca.length > 0 && jsonUtf8Bytes(payload) > maxBytes) {
      payload.observedOrca.pop()
    }
    if (payload.observedOrca.length === 0) {
      delete payload.observedOrca
    }
  }
}

function compactTurnForCache(
  t: {
    k: string
    ts: number
    in: number
    out: number
    rs: number
    cr: number
    cw: number
    tot: number
    dur: number | null
    tps: number | null
    m: string | null
    cost: number | null
    n?: number
  },
  defaultModel: string | null
): CachedTurnSummary {
  const out: CachedTurnSummary = {
    k: t.k,
    ts: t.ts,
    in: t.in,
    out: t.out,
    tot: t.tot
  }
  if (t.rs) out.rs = t.rs
  if (t.cr) out.cr = t.cr
  if (t.cw) out.cw = t.cw
  if (t.dur !== null) out.dur = t.dur
  if (t.tps !== null) out.tps = t.tps
  if (t.m !== defaultModel) out.m = t.m
  if (t.cost !== null) out.cost = t.cost
  if (t.n !== undefined && t.n > 1) out.n = t.n
  return out
}

function buildCompactedTurnsForCache(
  st: SessionTranscriptState,
  granularity: 'hour' | '30m' = 'hour'
): CachedTurnSummary[] {
  const bucketMap = new Map<
    string,
    {
      k: string
      ts: number
      in: number
      out: number
      rs: number
      cr: number
      cw: number
      tot: number
      dur: number | null
      tps: number | null
      m: string | null
      cost: number | null
      n: number
    }
  >()
  let bucketIdx = 0
  const keyPrefix = granularity === '30m' ? 's' : 'h'
  const slotMs = granularity === '30m' ? 1_800_000 : 3_600_000
  for (const t of st.turnsByKey.values()) {
    const timeSlotKey = String(Math.floor(t.timestampMs / slotMs))
    const hasCost = t.explicitCostUsd !== null && t.explicitCostUsd > 0 ? 1 : 0
    const hasDur = t.durationSec !== null && t.tps !== null && t.tps > 0 ? 1 : 0
    const bucketKey = `${timeSlotKey}:${t.model || ''}:${hasCost}:${hasDur}`
    const weight = t.turnCount && t.turnCount > 0 ? t.turnCount : 1
    const prev = bucketMap.get(bucketKey)
    if (!prev) {
      bucketMap.set(bucketKey, {
        k: `${keyPrefix}${bucketIdx++}`,
        ts: t.timestampMs,
        in: t.input,
        out: t.output,
        rs: t.reasoning,
        cr: t.cacheRead,
        cw: t.cacheWrite,
        tot: t.total,
        dur: hasDur ? t.durationSec : null,
        tps: hasDur ? t.tps : null,
        m: t.model,
        cost: hasCost ? t.explicitCostUsd : null,
        n: weight
      })
    } else {
      prev.in += t.input
      prev.out += t.output
      prev.rs += t.reasoning
      prev.cr += t.cacheRead
      prev.cw += t.cacheWrite
      prev.tot += t.total
      prev.n += weight
      if (t.timestampMs > prev.ts) prev.ts = t.timestampMs
      if (hasDur && t.durationSec !== null && t.tps !== null) {
        prev.dur = (prev.dur ?? 0) + t.durationSec
        // Preserve exact peakTps while aggregator computes weighted avgTps from (out + rs) / dur
        prev.tps = Math.max(prev.tps ?? 0, t.tps)
      }
      if (hasCost && t.explicitCostUsd !== null) {
        prev.cost = (prev.cost ?? 0) + t.explicitCostUsd
      }
    }
  }
  return Array.from(bucketMap.values()).map((t) => compactTurnForCache(t, st.latestModel))
}

function buildCachedFileSummary(
  filePath: string,
  st: SessionTranscriptState,
  keepFullDetail: boolean,
  keepSessionMeta: boolean,
  subagentMetaByFile: Map<string, SubagentMetaStamp | null>,
  compactionGranularity: 'hour' | '30m' = 'hour'
): CachedFileSummary {
  const serializedTurns = keepFullDetail
    ? Array.from(st.turnsByKey.values()).map((t) =>
        compactTurnForCache(
          {
            k: t.turnKey,
            ts: t.timestampMs,
            in: t.input,
            out: t.output,
            rs: t.reasoning,
            cr: t.cacheRead,
            cw: t.cacheWrite,
            tot: t.total,
            dur: t.durationSec,
            tps: t.tps,
            m: t.model,
            cost: t.explicitCostUsd,
            n: t.turnCount
          },
          st.latestModel
        )
      )
    : buildCompactedTurnsForCache(st, compactionGranularity)

  const metaStamp =
    st.agent === 'claude' && st.isSubagent ? subagentMetaByFile.get(filePath) : undefined
  const resolvedCwd = st.cwdIsHeuristic ? null : st.cwd
  const summary: CachedFileSummary = {
    sessionId: st.sessionId,
    agent: st.agent,
    sizeBytes: st.lastSizeBytes,
    mtimeMs: st.lastMtimeMs,
    updatedAtMs: st.updatedAtMs,
    turns: serializedTurns
  }
  if (!keepFullDetail || st.isCompacted) summary.compacted = true
  if (resolvedCwd) summary.cwd = resolvedCwd
  if (st.latestModel) summary.latestModel = st.latestModel
  if (keepSessionMeta) {
    if (st.titleHint) summary.titleHint = st.titleHint
    if (st.cliCustomTitle) summary.cliCustomTitle = st.cliCustomTitle
    if (st.createdAtMs !== st.updatedAtMs) summary.createdAtMs = st.createdAtMs
    if (st.reasoningLevels.length > 0) summary.reasoningLevels = st.reasoningLevels
  }
  if (st.isSubagent) summary.isSubagent = true
  if (st.parentSessionId) summary.parentSessionId = st.parentSessionId
  if (st.parentMessageUuid) summary.parentMessageUuid = st.parentMessageUuid
  if (st.subagentId) summary.subagentId = st.subagentId
  if (st.subagentName) summary.subagentName = st.subagentName
  if (st.subagentRole) summary.subagentRole = st.subagentRole
  const serializedProv = serializeProvenanceSignals(st.provenanceSignals)
  if (serializedProv) summary.prov = serializedProv
  if (st.orcaObserved) summary.orcaObs = 1
  if (metaStamp !== undefined) {
    summary.subagentMetaMtimeMs = metaStamp ? metaStamp.mtimeMs : null
    summary.subagentMetaSize = metaStamp ? metaStamp.size : null
  }
  if (keepFullDetail) {
    if (st.spawnedSubagentsByAgentId && Object.keys(st.spawnedSubagentsByAgentId).length > 0) {
      summary.spawnedSubagentsByAgentId = st.spawnedSubagentsByAgentId
    }
    if (st.messageUuids.length > 0) summary.messageUuids = st.messageUuids
    if (st.lastEventState) summary.lastEventState = st.lastEventState
  }
  return summary
}

function safeReaddir(dirPath: string): Dirent[] {
  try {
    return fs.readdirSync(dirPath, { withFileTypes: true })
  } catch {
    return []
  }
}

function safeStat(filePath: string): Stats | null {
  try {
    return fs.statSync(filePath)
  } catch {
    return null
  }
}

function canonicalInodeOrRealpath(targetPath: string, st?: Stats | null): string | null {
  const stat = st ?? safeStat(targetPath)
  if (!stat) return null
  if (stat.dev || stat.ino) {
    return `${stat.dev}:${stat.ino}`
  }
  try {
    return fs.realpathSync.native(targetPath)
  } catch {
    return path.resolve(targetPath)
  }
}

function uniqueExistingDirs(candidates: Iterable<string>): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const dir of candidates) {
    const st = safeStat(dir)
    if (!st) continue
    const key = canonicalInodeOrRealpath(dir, st)
    if (!key || seen.has(key)) continue
    seen.add(key)
    try {
      result.push(fs.realpathSync.native(dir))
    } catch {
      result.push(dir)
    }
  }
  return result
}

function walkMatchingFiles(
  rootDir: string,
  maxDepth: number,
  matcher: (fullPath: string, entry: Dirent) => boolean,
  skipDirNames: Set<string>,
  cutoffMs: number,
  out: Array<{ filePath: string; mtimeMs: number; sizeBytes: number; stat: Stats }>
): void {
  const stack: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }]
  while (stack.length > 0) {
    const current = stack.pop()!
    const entries = safeReaddir(current.dir)
    for (const entry of entries) {
      const fullPath = path.join(current.dir, entry.name)
      if (entry.isDirectory()) {
        if (current.depth < maxDepth && !skipDirNames.has(entry.name)) {
          stack.push({ dir: fullPath, depth: current.depth + 1 })
        }
      } else if (entry.isFile() && matcher(fullPath, entry)) {
        const st = safeStat(fullPath)
        if (!st || st.size <= 0) continue
        if (st.mtimeMs >= cutoffMs) {
          out.push({ filePath: fullPath, mtimeMs: st.mtimeMs, sizeBytes: st.size, stat: st })
        }
      }
    }
  }
}

async function walkMatchingFilesAsync(
  rootDir: string,
  maxDepth: number,
  matcher: (fullPath: string, entry: Dirent) => boolean,
  skipDirNames: Set<string>,
  cutoffMs: number,
  out: Array<{ filePath: string; mtimeMs: number; sizeBytes: number; stat: Stats }>,
  yieldState: { lastYieldMs: number; budgetMs: number; shouldStop?: () => boolean }
): Promise<boolean> {
  const stack: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }]
  while (stack.length > 0) {
    if (yieldState.shouldStop?.()) return false
    const current = stack.pop()!
    const entries = safeReaddir(current.dir)
    for (let i = 0; i < entries.length; i++) {
      if ((i & 31) === 31 && performance.now() - yieldState.lastYieldMs >= yieldState.budgetMs) {
        await yieldToEventLoop()
        yieldState.lastYieldMs = performance.now()
        if (yieldState.shouldStop?.()) return false
      }
      const entry = entries[i]
      const fullPath = path.join(current.dir, entry.name)
      if (entry.isDirectory()) {
        if (current.depth < maxDepth && !skipDirNames.has(entry.name)) {
          stack.push({ dir: fullPath, depth: current.depth + 1 })
        }
      } else if (entry.isFile() && matcher(fullPath, entry)) {
        const st = safeStat(fullPath)
        if (!st || st.size <= 0) continue
        if (st.mtimeMs >= cutoffMs) {
          out.push({ filePath: fullPath, mtimeMs: st.mtimeMs, sizeBytes: st.size, stat: st })
        }
      }
    }
    if (performance.now() - yieldState.lastYieldMs >= yieldState.budgetMs) {
      await yieldToEventLoop()
      yieldState.lastYieldMs = performance.now()
      if (yieldState.shouldStop?.()) return false
    }
  }
  return true
}

const MAX_SUBAGENT_META_BYTES = 64 * 1024

interface SubagentMetaStamp {
  mtimeMs: number
  size: number
}

function readClaudeSubagentMeta(
  metaPath: string,
  prevStamp: SubagentMetaStamp | null | undefined
): {
  changedStamp: boolean
  stamp: SubagentMetaStamp | null
  role: string | null
  name: string | null
} {
  let st: Stats
  try {
    st = fs.statSync(metaPath)
  } catch {
    return {
      changedStamp: prevStamp !== null,
      stamp: null,
      role: null,
      name: null
    }
  }
  if (!st.isFile()) {
    return {
      changedStamp: prevStamp !== null,
      stamp: null,
      role: null,
      name: null
    }
  }

  const nextStamp: SubagentMetaStamp = { mtimeMs: st.mtimeMs, size: st.size }
  if (
    prevStamp &&
    prevStamp.mtimeMs === nextStamp.mtimeMs &&
    prevStamp.size === nextStamp.size
  ) {
    return {
      changedStamp: false,
      stamp: prevStamp,
      role: null,
      name: null
    }
  }

  if (st.size <= 0 || st.size > MAX_SUBAGENT_META_BYTES) {
    return {
      changedStamp: true,
      stamp: nextStamp,
      role: null,
      name: null
    }
  }

  try {
    const raw = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return {
        changedStamp: true,
        stamp: nextStamp,
        role: null,
        name: null
      }
    }
    const obj = raw as Record<string, unknown>
    return {
      changedStamp: true,
      stamp: nextStamp,
      role: cleanSubagentLabel(obj.agentType ?? obj.subagent_type ?? obj.subagentType),
      name: cleanSubagentLabel(obj.name ?? obj.agentName)
    }
  } catch {
    return {
      changedStamp: true,
      stamp: nextStamp,
      role: null,
      name: null
    }
  }
}

function applyClaudeSubagentFileHints(
  state: SessionTranscriptState,
  subagentMetaByFile?: Map<string, SubagentMetaStamp | null>
): boolean {
  const normalized = state.filePath.replace(/\\/g, '/')
  if (!normalized.includes('/subagents/')) return false

  state.isSubagent = true
  if (state.agent !== 'claude') return false

  const subMatch = normalized.match(/(?:^|\/)(?:([^/]+)\/)?subagents\/(agent-([^/]+))\.jsonl$/)
  if (!subMatch) return false

  const parentDir = subMatch[1]
  const canonicalSessionId = subMatch[2]
  const agentId = subMatch[3]

  if (!state.sessionId && canonicalSessionId) {
    state.sessionId = canonicalSessionId
  }
  if (agentId && !state.subagentId) {
    state.subagentId = agentId
  }
  if (parentDir && parentDir !== 'projects' && !state.parentSessionId) {
    state.parentSessionId = parentDir
  }

  const metaPath = state.filePath.replace(/\.jsonl$/i, '.meta.json')
  const prevStamp = subagentMetaByFile?.get(state.filePath)
  const meta = readClaudeSubagentMeta(metaPath, prevStamp)
  if (!meta.changedStamp) return false

  subagentMetaByFile?.set(state.filePath, meta.stamp)
  const prevRole = state.subagentRole
  const prevName = state.subagentName
  state.subagentRole = meta.role
  state.subagentName = meta.name
  return prevRole !== state.subagentRole || prevName !== state.subagentName
}

function applyParsedTranscriptLines(
  disc: DiscoveredFile,
  state: SessionTranscriptState,
  lines: string[]
): void {
  if (lines.length === 0) return
  if (disc.isImportLedger) {
    applyImportedUsageLines(state, lines)
    return
  }
  switch (disc.agent) {
    case 'claude':
      applyClaudeLines(state, lines)
      break
    case 'codex':
      applyCodexLines(state, lines)
      break
    case 'antigravity':
    case 'gemini':
      applyAntigravityLines(state, lines)
      break
  }
}

function ingestJsonlTranscript(
  statesByFile: Map<string, SessionTranscriptState>,
  disc: DiscoveredFile,
  existing: SessionTranscriptState | undefined,
  subagentMetaByFile?: Map<string, SubagentMetaStamp | null>,
  maxBytesPerCall?: number,
  provenanceContext?: {
    homeDir: string
    orcaAppDirs: readonly string[]
    observedOrcaKeys: ReadonlySet<string>
  }
): { state: SessionTranscriptState; chunkMtimeMs: number; hasMore: boolean; changed: boolean } | null {
  const liveStat = safeStat(disc.filePath)
  if (!liveStat || !liveStat.isFile()) return null

  const prevOffset = existing?.offsetBytes ?? -1
  const prevSize = existing?.lastSizeBytes ?? -1
  const prevMtime = existing?.lastMtimeMs ?? -1
  const prevOrcaObserved = Boolean(existing?.orcaObserved)

  const applyDirAndObservation = (st: SessionTranscriptState): void => {
    const dirKind = inferSourceDirKind(
      st.agent,
      st.filePath,
      provenanceContext?.homeDir,
      provenanceContext?.orcaAppDirs
    )
    if (!st.provenanceSignals) {
      st.provenanceSignals = { sourceDirKind: dirKind }
    } else if (!st.provenanceSignals.sourceDirKind) {
      st.provenanceSignals.sourceDirKind = dirKind
    }
    if (
      !disc.isImportLedger &&
      (prevOrcaObserved ||
        provenanceContext?.observedOrcaKeys.has(`${st.agent}:${st.sessionId}`))
    ) {
      st.orcaObserved = true
    }
  }

  const resetState = (): SessionTranscriptState => {
    const fresh = createEmptySessionState(disc.sessionIdHint, disc.agent, disc.filePath)
    subagentMetaByFile?.delete(disc.filePath)
    applyClaudeSubagentFileHints(fresh, subagentMetaByFile)
    applyDirAndObservation(fresh)
    statesByFile.set(disc.filePath, fresh)
    return fresh
  }

  if (disc.filePath.endsWith('.zst')) {
    try {
      const zst = readCompleteZstdJsonlFile(disc.filePath)
      if (zst.skippedLarge) {
        return null
      }
      const state = resetState()
      state.lastMtimeMs = zst.mtimeMs
      applyParsedTranscriptLines(disc, state, zst.lines)
      state.offsetBytes = zst.fileSize
      state.lastSizeBytes = zst.fileSize
      disc.sizeBytes = zst.fileSize
      disc.mtimeMs = zst.mtimeMs
      if (state.updatedAtMs === 0) state.updatedAtMs = zst.mtimeMs
      if (state.createdAtMs === 0) state.createdAtMs = zst.mtimeMs
      applyDirAndObservation(state)
      return { state, chunkMtimeMs: zst.mtimeMs, hasMore: false, changed: true }
    } catch {
      return null
    }
  }

  let state = existing
  // If a hydrated compacted session grew/changed on disk (e.g. `claude --resume` / `codex resume`),
  // re-parse from byte 0 so real per-turn keys and cumulative counters are restored without double-counting.
  const compactedChanged =
    Boolean(state?.isCompacted) &&
    (liveStat.size !== state!.lastSizeBytes || Math.abs(liveStat.mtimeMs - state!.lastMtimeMs) >= 1)
  if (!state || compactedChanged || liveStat.size < state.offsetBytes) {
    state = resetState()
  } else if (state.agent === 'claude' && state.isSubagent) {
    applyClaudeSubagentFileHints(state, subagentMetaByFile)
  }

  try {
    const chunk = readCompleteJsonlChunk(disc.filePath, state.offsetBytes, maxBytesPerCall)
    if (chunk.truncated) {
      // File shrank between safeStat and fstatSync; reset cleanly before applying lines read from offset 0
      state = resetState()
    }
    state.lastMtimeMs = chunk.mtimeMs
    applyParsedTranscriptLines(disc, state, chunk.lines)
    state.offsetBytes = chunk.nextOffset
    state.lastSizeBytes = chunk.fileSize
    disc.sizeBytes = chunk.fileSize
    disc.mtimeMs = chunk.mtimeMs
    if (state.updatedAtMs === 0) state.updatedAtMs = chunk.mtimeMs
    if (state.createdAtMs === 0) state.createdAtMs = chunk.mtimeMs
    applyDirAndObservation(state)
    const changed =
      !existing ||
      compactedChanged ||
      chunk.truncated ||
      chunk.lines.length > 0 ||
      state.offsetBytes !== prevOffset ||
      state.lastSizeBytes !== prevSize ||
      Math.abs(state.lastMtimeMs - prevMtime) >= 1
    return { state, chunkMtimeMs: chunk.mtimeMs, hasMore: chunk.hasMore, changed }
  } catch {
    // Ignore deleted or transient unreadable file mid-scan
    return null
  }
}

async function ingestZstdJsonlTranscriptAsync(
  statesByFile: Map<string, SessionTranscriptState>,
  disc: DiscoveredFile,
  existing: SessionTranscriptState | undefined,
  subagentMetaByFile?: Map<string, SubagentMetaStamp | null>,
  provenanceContext?: {
    homeDir: string
    orcaAppDirs: readonly string[]
    observedOrcaKeys: ReadonlySet<string>
  },
  shouldStop?: () => boolean
): Promise<{ state: SessionTranscriptState; chunkMtimeMs: number; hasMore: boolean; changed: boolean } | null> {
  const liveStat = safeStat(disc.filePath)
  if (!liveStat || !liveStat.isFile()) return null

  const prevOrcaObserved = Boolean(existing?.orcaObserved)
  const fresh = createEmptySessionState(disc.sessionIdHint, disc.agent, disc.filePath)
  subagentMetaByFile?.delete(disc.filePath)
  applyClaudeSubagentFileHints(fresh, subagentMetaByFile)

  const applyDirAndObservation = (st: SessionTranscriptState): void => {
    const dirKind = inferSourceDirKind(
      st.agent,
      st.filePath,
      provenanceContext?.homeDir,
      provenanceContext?.orcaAppDirs
    )
    if (!st.provenanceSignals) {
      st.provenanceSignals = { sourceDirKind: dirKind }
    } else if (!st.provenanceSignals.sourceDirKind) {
      st.provenanceSignals.sourceDirKind = dirKind
    }
    if (
      !disc.isImportLedger &&
      (prevOrcaObserved ||
        provenanceContext?.observedOrcaKeys.has(`${st.agent}:${st.sessionId}`))
    ) {
      st.orcaObserved = true
    }
  }

  applyDirAndObservation(fresh)

  const result = await streamZstdJsonlFile(
    disc.filePath,
    (lines) => {
      applyParsedTranscriptLines(disc, fresh, lines)
    },
    shouldStop
  )
  if (!result || result.aborted) return null

  fresh.lastMtimeMs = result.mtimeMs
  fresh.offsetBytes = result.fileSize
  fresh.lastSizeBytes = result.fileSize
  disc.sizeBytes = result.fileSize
  disc.mtimeMs = result.mtimeMs
  if (fresh.updatedAtMs === 0) fresh.updatedAtMs = result.mtimeMs
  if (fresh.createdAtMs === 0) fresh.createdAtMs = result.mtimeMs
  applyDirAndObservation(fresh)
  statesByFile.set(disc.filePath, fresh)
  return { state: fresh, chunkMtimeMs: result.mtimeMs, hasMore: false, changed: true }
}

function extractCodexUuidFromFilename(filePath: string): string {
  const base = path.basename(filePath).replace(/\.jsonl(?:\.zst)?$/i, '')
  const uuidMatch = base.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i)
  return uuidMatch ? uuidMatch[1] : base
}

function registerPathHashes(map: Map<string, string>, projPath: string): void {
  const trimmed = projPath.trim().replace(/[\\/]+$/, '')
  if (!trimmed) return
  const sha = crypto.createHash('sha256').update(trimmed).digest('hex')
  map.set(sha, trimmed)
  try {
    const real = fs.realpathSync.native(trimmed)
    if (real !== trimmed) {
      const realSha = crypto.createHash('sha256').update(real).digest('hex')
      map.set(realSha, real)
    }
  } catch {
    // Ignore missing path
  }
}

function buildGeminiProjectHashLookup(
  geminiRoot: string,
  knownWorkspacePaths: Iterable<string>
): Map<string, string> {
  const map = new Map<string, string>()

  for (const wp of knownWorkspacePaths) {
    registerPathHashes(map, wp)
  }

  const projJson = path.join(geminiRoot, 'projects.json')
  try {
    if (fs.existsSync(projJson)) {
      const raw = JSON.parse(fs.readFileSync(projJson, 'utf8')) as {
        projects?: Record<string, string>
      }
      if (raw && typeof raw.projects === 'object' && raw.projects) {
        for (const [projPath, nameOrId] of Object.entries(raw.projects)) {
          registerPathHashes(map, projPath)
          if (typeof nameOrId === 'string' && nameOrId.trim()) {
            map.set(nameOrId.trim(), projPath)
          }
        }
      }
    }
  } catch {
    // Ignore malformed projects.json
  }

  // Gemini CLI also writes `.project_root` inside `~/.gemini/tmp/<folder>/`
  const geminiTmp = path.join(geminiRoot, 'tmp')
  for (const ent of safeReaddir(geminiTmp)) {
    if (!ent.isDirectory()) continue
    const markerPath = path.join(geminiTmp, ent.name, '.project_root')
    try {
      if (fs.existsSync(markerPath)) {
        const rootDir = fs.readFileSync(markerPath, 'utf8').trim()
        if (rootDir) {
          map.set(ent.name, rootDir)
          registerPathHashes(map, rootDir)
        }
      }
    } catch {
      // Ignore unreadable marker
    }
  }

  return map
}

export class TranscriptScanner {
  private readonly homeDir: string
  private readonly orcaAppDirs: string[]
  private readonly lookbackDays: number

  private statesByFile = new Map<string, SessionTranscriptState>()
  private subagentMetaByFile = new Map<string, SubagentMetaStamp | null>()
  private skippedFiles = new Map<string, SkippedFileMarker>()
  private incompleteFiles = new Set<string>()
  private journalIndex: JournalIndex = {
    byNativeId: new Map(),
    accountHomes: new Map()
  }
  private knownWorkspacePaths = new Set<string>()
  private lastJournalRefreshMs = 0
  private lastFullDiscoveryMs = 0
  private cachedDiscovered: DiscoveredFile[] = []
  private hasCompletedDiscovery = false
  private asyncScansInFlight = 0
  private scannerGeneration = 0
  private geminiProjectMap = new Map<string, string>()
  private dirtyHistoricalCache = false
  private disabledAgents = new Set<AgentKind>()
  private observedOrcaSessionKeys = new Set<string>()

  constructor(options: ScannerOptions = {}) {
    this.homeDir = options.homeDir ?? (process.env.TOKEN_PULSE_HOME_DIR || os.homedir())
    this.orcaAppDirs = options.orcaAppDirs ?? defaultOrcaAppDataDirs(this.homeDir)
    this.lookbackDays = options.lookbackDays ?? 65
  }

  getHomeDir(): string {
    return this.homeDir
  }

  getOrcaAppDirs(): readonly string[] {
    return this.orcaAppDirs
  }

  private getProvenanceContext() {
    return {
      homeDir: this.homeDir,
      orcaAppDirs: this.orcaAppDirs,
      observedOrcaKeys: this.observedOrcaSessionKeys
    }
  }

  private rememberObservedOrcaKey(key: string): boolean {
    if (this.observedOrcaSessionKeys.has(key)) {
      // Refresh recency for LRU ordering without re-dirtying cache
      this.observedOrcaSessionKeys.delete(key)
      this.observedOrcaSessionKeys.add(key)
      return false
    }
    if (this.observedOrcaSessionKeys.size >= MAX_OBSERVED_ORCA_KEYS) {
      const oldest = this.observedOrcaSessionKeys.values().next().value
      if (oldest !== undefined) this.observedOrcaSessionKeys.delete(oldest)
    }
    this.observedOrcaSessionKeys.add(key)
    return true
  }

  /**
   * Records runtime Orca terminal observations from `agents.list` (non-null `terminalId`)
   * in memory and marks the historical cache dirty so sessions remain `'orca'` after the
   * terminal closes and the plugin reloads.
   */
  recordObservedOrcaAgents(liveAgents: readonly OrcaLiveAgentInfo[], now = Date.now()): boolean {
    let changed = false
    for (const la of liveAgents) {
      if (!la.terminalId || !la.terminalId.trim()) continue
      const kind = la.agent ? mapScannerAgentKind(la.agent) : inferAgentFromTerminalTitle(la.title)
      if (!kind || this.disabledAgents.has(kind)) continue

      const sid = typeof la.sessionId === 'string' ? la.sessionId.trim() : ''
      if (sid) {
        const key = `${kind}:${sid}`
        if (this.rememberObservedOrcaKey(key)) changed = true
        for (const st of this.statesByFile.values()) {
          if (st.agent === kind && st.sessionId === sid && !st.orcaObserved) {
            st.orcaObserved = true
            changed = true
          }
        }
        continue
      }

      // Workspace + agent fallback only for active (non-done) terminals that have not reported a sessionId yet.
      if (la.state !== 'done' && la.workspacePath) {
        const normWs = normalizePathForPrefix(la.workspacePath)
        if (!normWs) continue
        const candidates: SessionTranscriptState[] = []
        for (const st of this.statesByFile.values()) {
          if (st.agent !== kind || st.isSubagent || st.isInternalHelper) continue
          if (hasExplicitExternalOriginSignal(st)) continue
          if (!st.cwd) continue
          const normCwd = normalizePathForPrefix(st.cwd)
          if (!pathMatchesPrefix(normCwd, normWs)) continue
          const touchMs = Math.max(st.updatedAtMs, st.lastMtimeMs)
          const hasStartedAt = typeof la.stateStartedAt === 'number' && la.stateStartedAt > 0
          const matchesWindow = hasStartedAt
            ? touchMs >= la.stateStartedAt - 60_000 && now - touchMs <= 15 * 60_000
            : now - touchMs <= 15 * 60_000
          if (matchesWindow) {
            candidates.push(st)
          }
        }
        if (candidates.length === 1) {
          const hit = candidates[0]
          const key = `${hit.agent}:${hit.sessionId}`
          if (this.rememberObservedOrcaKey(key)) changed = true
          if (!hit.orcaObserved) {
            hit.orcaObserved = true
            changed = true
          }
        }
      }
    }
    if (changed) {
      this.dirtyHistoricalCache = true
    }
    return changed
  }

  setKnownWorkspacePaths(paths: Iterable<string>): void {
    this.knownWorkspacePaths.clear()
    for (const p of paths) {
      if (p && p.trim()) this.knownWorkspacePaths.add(p.trim())
    }
  }

  hydrateHistoricalCache(raw: unknown): void {
    if (!raw || typeof raw !== 'object') return
    const payload = raw as {
      files?: Record<string, CachedFileSummary>
      skipped?: Record<string, CachedSkippedEntry>
      observedOrca?: unknown
    }
    const items = payload.files
    const skippedItems = payload.skipped
    const observedOrcaItems = Array.isArray(payload.observedOrca) ? payload.observedOrca : null
    if (
      (!items || typeof items !== 'object') &&
      (!skippedItems || typeof skippedItems !== 'object') &&
      !observedOrcaItems
    ) {
      return
    }

    const cutoffMs = Date.now() - this.lookbackDays * 86_400_000
    const dirRealpathCache = new Map<string, string | null>()
    const seenHydratedPaths = new Set<string>()

    if (items && typeof items === 'object') {
      for (const [rawFilePath, item] of Object.entries(items)) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue
        if (typeof item.sessionId !== 'string' || !item.sessionId.trim()) continue
        if (!isAgentKind(item.agent)) continue
        if (
          typeof item.updatedAtMs !== 'number' ||
          !Number.isFinite(item.updatedAtMs) ||
          item.updatedAtMs < cutoffMs
        ) {
          continue
        }
        if (
          typeof item.mtimeMs !== 'number' ||
          !Number.isFinite(item.mtimeMs) ||
          typeof item.sizeBytes !== 'number' ||
          !Number.isFinite(item.sizeBytes) ||
          item.sizeBytes < 0
        ) {
          continue
        }
        if (this.disabledAgents.has(item.agent)) {
          this.dirtyHistoricalCache = true
          continue
        }
        // Up to 0.6.1 a day's turns were merged into one, which lost their hours: read those files again.
        if (Array.isArray(item.turns) && item.turns.some((t) => /^d\d+$/.test(t?.k))) {
          this.dirtyHistoricalCache = true
          continue
        }
        const filePath = resolveCanonicalPathCached(rawFilePath, dirRealpathCache)
        if (seenHydratedPaths.has(filePath)) continue
        seenHydratedPaths.add(filePath)

        // Older caches can carry the parent's ID in a Codex child's summary.
        const sessionId =
          item.agent === 'codex' && item.isSubagent && item.sessionId === item.parentSessionId
            ? extractCodexUuidFromFilename(filePath)
            : item.sessionId
        const st = createEmptySessionState(sessionId, item.agent, filePath)
        st.offsetBytes = item.sizeBytes
        st.lastSizeBytes = item.sizeBytes
        st.lastMtimeMs = item.mtimeMs
        st.cwd = typeof item.cwd === 'string' ? item.cwd : null
        st.cliCustomTitle = typeof item.cliCustomTitle === 'string' ? item.cliCustomTitle : null
        st.titleHint = typeof item.titleHint === 'string' ? item.titleHint : null
        st.isInternalHelper = Boolean(item.isInternalHelper)
        st.isSubagent = Boolean(item.isSubagent)
        st.parentSessionId = typeof item.parentSessionId === 'string' ? item.parentSessionId : null
        st.parentMessageUuid =
          typeof item.parentMessageUuid === 'string' ? item.parentMessageUuid : null
        st.subagentId =
          typeof item.subagentId === 'string' && item.subagentId.trim() ? item.subagentId.trim() : null
        st.subagentName = cleanSubagentLabel(item.subagentName)
        st.subagentRole = cleanSubagentLabel(item.subagentRole)
        st.provenanceSignals = hydrateProvenanceSignals(
          item.prov,
          item.agent,
          filePath,
          this.homeDir,
          this.orcaAppDirs
        )
        if (item.orcaObs === 1) {
          st.orcaObserved = true
        }
        if (st.agent === 'claude' && st.isSubagent) {
          if (item.subagentMetaMtimeMs === null) {
            this.subagentMetaByFile.set(filePath, null)
          } else if (typeof item.subagentMetaMtimeMs === 'number' && Number.isFinite(item.subagentMetaMtimeMs)) {
            this.subagentMetaByFile.set(filePath, {
              mtimeMs: item.subagentMetaMtimeMs,
              size:
                typeof item.subagentMetaSize === 'number' && Number.isFinite(item.subagentMetaSize)
                  ? item.subagentMetaSize
                  : -1
            })
          } else {
            this.subagentMetaByFile.delete(filePath)
          }
        }
        if (
          item.spawnedSubagentsByAgentId &&
          typeof item.spawnedSubagentsByAgentId === 'object' &&
          !Array.isArray(item.spawnedSubagentsByAgentId)
        ) {
          st.spawnedSubagentsByAgentId = item.spawnedSubagentsByAgentId
        }
        st.messageUuids = Array.isArray(item.messageUuids)
          ? item.messageUuids.filter((uuid): uuid is string => typeof uuid === 'string')
          : []
        st.reasoningLevels = Array.isArray(item.reasoningLevels)
          ? item.reasoningLevels.filter((level): level is string => typeof level === 'string')
          : []
        st.latestModel = typeof item.latestModel === 'string' ? item.latestModel : null
        st.createdAtMs =
          typeof item.createdAtMs === 'number' && Number.isFinite(item.createdAtMs)
            ? item.createdAtMs
            : item.updatedAtMs
        st.updatedAtMs = item.updatedAtMs
        st.lastEventState =
          item.lastEventState === 'working' ||
          item.lastEventState === 'waiting' ||
          item.lastEventState === 'done'
            ? item.lastEventState
            : null
        let sawSyntheticKey = false
        if (Array.isArray(item.turns)) {
          for (const t of item.turns) {
            if (!t || typeof t !== 'object' || Array.isArray(t)) continue
            if (
              typeof t.k !== 'string' ||
              typeof t.ts !== 'number' ||
              !Number.isFinite(t.ts) ||
              typeof t.in !== 'number' ||
              !Number.isFinite(t.in) ||
              typeof t.out !== 'number' ||
              !Number.isFinite(t.out) ||
              typeof t.tot !== 'number' ||
              !Number.isFinite(t.tot)
            ) {
              continue
            }
            if (/^(?:[dsh]\d+$|d-|hr-)/.test(t.k)) sawSyntheticKey = true
            const turnCount =
              typeof t.n === 'number' && Number.isFinite(t.n) && t.n > 1 ? Math.round(t.n) : undefined
            st.turnsByKey.set(t.k, {
              turnKey: t.k,
              timestampMs: t.ts,
              input: t.in,
              output: t.out,
              reasoning: typeof t.rs === 'number' && Number.isFinite(t.rs) ? t.rs : 0,
              cacheRead: typeof t.cr === 'number' && Number.isFinite(t.cr) ? t.cr : 0,
              cacheWrite: typeof t.cw === 'number' && Number.isFinite(t.cw) ? t.cw : 0,
              total: t.tot,
              durationSec: typeof t.dur === 'number' && Number.isFinite(t.dur) ? t.dur : null,
              tps: typeof t.tps === 'number' && Number.isFinite(t.tps) ? t.tps : null,
              model:
                t.m !== undefined
                  ? typeof t.m === 'string'
                    ? t.m
                    : null
                  : st.latestModel,
              explicitCostUsd: typeof t.cost === 'number' && Number.isFinite(t.cost) ? t.cost : null,
              ...(turnCount ? { turnCount } : {})
            })
          }
        }
        st.isCompacted = Boolean(item.compacted) || sawSyntheticKey
        this.statesByFile.set(filePath, st)
      }
    }

    if (skippedItems && typeof skippedItems === 'object') {
      for (const [rawFilePath, entry] of Object.entries(skippedItems)) {
        if (!Array.isArray(entry) || entry.length < 3) continue
        const [mtimeMs, sizeBytes, agent, isHelperFlag] = entry
        if (
          typeof mtimeMs !== 'number' ||
          !Number.isFinite(mtimeMs) ||
          typeof sizeBytes !== 'number' ||
          !Number.isFinite(sizeBytes) ||
          sizeBytes < 0 ||
          !isAgentKind(agent) ||
          mtimeMs < cutoffMs
        ) {
          continue
        }
        if (this.disabledAgents.has(agent)) {
          this.dirtyHistoricalCache = true
          continue
        }
        const filePath = resolveCanonicalPathCached(rawFilePath, dirRealpathCache)
        if (seenHydratedPaths.has(filePath)) continue
        seenHydratedPaths.add(filePath)
        this.skippedFiles.set(filePath, {
          mtimeMs,
          sizeBytes,
          agent,
          isInternalHelper: isHelperFlag === 1
        })
      }
    }

    // Hydrate `observedOrca` LAST (iterating oldest-to-newest from the newest-first array)
    // so archived files never evict today's unarchived terminal observations and LRU order is preserved.
    if (observedOrcaItems) {
      const hydratedObserved = new Set<string>()
      for (let i = observedOrcaItems.length - 1; i >= 0; i--) {
        const rawKey = observedOrcaItems[i]
        if (typeof rawKey !== 'string') continue
        const trimmed = rawKey.trim()
        const colonIdx = trimmed.indexOf(':')
        if (colonIdx <= 0 || colonIdx >= trimmed.length - 1) continue
        const agentPrefix = trimmed.slice(0, colonIdx)
        if (!isAgentKind(agentPrefix)) continue
        if (this.disabledAgents.has(agentPrefix)) {
          this.dirtyHistoricalCache = true
          continue
        }
        this.rememberObservedOrcaKey(trimmed)
        hydratedObserved.add(trimmed)
      }
      if (hydratedObserved.size > 0) {
        for (const st of this.statesByFile.values()) {
          if (!st.orcaObserved && hydratedObserved.has(`${st.agent}:${st.sessionId}`)) {
            st.orcaObserved = true
          }
        }
      }
    }
  }

  hasDirtyHistoricalCache(): boolean {
    return this.dirtyHistoricalCache
  }

  markHistoricalCacheDirty(): void {
    this.dirtyHistoricalCache = true
  }

  consumeHistoricalCacheSnapshot(now = Date.now()): HistoricalCachePayload | null {
    if (!this.dirtyHistoricalCache) return null
    this.dirtyHistoricalCache = false

    const todayStart = new Date(now)
    todayStart.setHours(0, 0, 0, 0)
    const archiveBeforeMs = todayStart.getTime()
    const fullTurnCutoffMs = archiveBeforeMs - FULL_TURN_RETENTION_DAYS * 86_400_000

    const files: Record<string, CachedFileSummary> = {}
    const candidates = Array.from(this.statesByFile.entries())
      .filter(
        ([filePath, st]) =>
          !this.incompleteFiles.has(filePath) &&
          !this.disabledAgents.has(st.agent) &&
          st.lastMtimeMs < archiveBeforeMs &&
          st.turnsByKey.size > 0 &&
          !st.isInternalHelper
      )
      .sort((a, b) => b[1].updatedAtMs - a[1].updatedAtMs)
      .slice(0, MAX_HISTORICAL_CACHE_FILES)

    // Exact serialized JSON size accounting: {"files":{}} = 12 bytes
    let usedBytes = 12
    let recentFullBytes = 0
    let addedFiles = 0
    let nonSubagentMetaCount = 0

    // Reserve `observedOrca` FIRST (newest-first, bounded to <=16 KiB) so today's terminal observations
    // are never starved by historical files or skip markers under the 240 KiB single-key cap.
    let reservedObservedList: string[] = []
    if (this.observedOrcaSessionKeys.size > 0) {
      const obsWrapperBytes = 18 // ,"observedOrca":[]
      let obsBytes = 0
      const newestFirst = Array.from(this.observedOrcaSessionKeys).reverse()
      for (const key of newestFirst) {
        const colonIdx = key.indexOf(':')
        const agentPrefix = colonIdx > 0 ? key.slice(0, colonIdx) : ''
        if (!isAgentKind(agentPrefix) || this.disabledAgents.has(agentPrefix)) continue
        const entryBytes = (reservedObservedList.length === 0 ? obsWrapperBytes : 1) + jsonUtf8Bytes(key)
        if (
          obsBytes + entryBytes > MAX_OBSERVED_ORCA_BYTES ||
          usedBytes + obsBytes + entryBytes > MAX_HISTORICAL_CACHE_BYTES
        ) {
          break
        }
        obsBytes += entryBytes
        reservedObservedList.push(key)
      }
      usedBytes += obsBytes
    }

    const archivedObservedKeys = new Set<string>()
    for (const [filePath, st] of candidates) {
      const wantsFullDetail = st.lastMtimeMs >= fullTurnCutoffMs
      const keepSessionMeta =
        wantsFullDetail || (!st.isSubagent && nonSubagentMetaCount < FULL_TITLE_ARCHIVE_COUNT)
      const keyBytes = jsonUtf8Bytes(filePath) + 1 + (addedFiles > 0 ? 1 : 0)

      let summary: CachedFileSummary
      let entryBytes: number

      if (wantsFullDetail) {
        const fullSummary = buildCachedFileSummary(
          filePath,
          st,
          true,
          keepSessionMeta,
          this.subagentMetaByFile
        )
        const fullBytes = keyBytes + jsonUtf8Bytes(fullSummary)
        if (
          fullBytes <= MAX_SINGLE_FULL_ENTRY_BYTES &&
          recentFullBytes + fullBytes <= RECENT_FULL_DETAIL_BUDGET_BYTES &&
          usedBytes + fullBytes <= MAX_HISTORICAL_CACHE_BYTES
        ) {
          summary = fullSummary
          entryBytes = fullBytes
          recentFullBytes += fullBytes
        } else {
          // Downgrade oversized <=7d entry using 30-minute slot compaction (preserving window5h,
          // activity5h, window7d boundaries, and exact turnCount via `n`) so one huge session
          // never blows Orca's 256 KiB per-key storage cap or starves >7d archives.
          summary = buildCachedFileSummary(
            filePath,
            st,
            false,
            keepSessionMeta,
            this.subagentMetaByFile,
            '30m'
          )
          entryBytes = keyBytes + jsonUtf8Bytes(summary)
        }
      } else {
        summary = buildCachedFileSummary(
          filePath,
          st,
          false,
          keepSessionMeta,
          this.subagentMetaByFile
        )
        entryBytes = keyBytes + jsonUtf8Bytes(summary)
      }

      if (usedBytes + entryBytes > MAX_HISTORICAL_CACHE_BYTES) {
        // Use continue instead of break so smaller >7d entries still fit remaining space
        continue
      }
      usedBytes += entryBytes
      files[filePath] = summary
      if (summary.orcaObs === 1) {
        archivedObservedKeys.add(`${st.agent}:${st.sessionId}`)
      }
      addedFiles++
      if (!st.isSubagent && keepSessionMeta) {
        nonSubagentMetaCount++
      }
    }

    const outPayload: HistoricalCachePayload = { files }

    const skipEntries = Array.from(this.skippedFiles.entries())
      .filter(
        ([filePath, marker]) =>
          !files[filePath] &&
          !this.incompleteFiles.has(filePath) &&
          !this.disabledAgents.has(marker.agent) &&
          marker.mtimeMs < archiveBeforeMs
      )
      .sort((a, b) => b[1].mtimeMs - a[1].mtimeMs)
      .slice(0, MAX_HISTORICAL_SKIP_FILES)

    if (skipEntries.length > 0) {
      const skipped: Record<string, CachedSkippedEntry> = {}
      let addedSkips = 0
      // Wrapper overhead when adding first skipped key: ,"skipped":{} = 13 bytes
      const skippedWrapperBytes = 13
      for (const [filePath, marker] of skipEntries) {
        const tuple: CachedSkippedEntry = [
          marker.mtimeMs,
          marker.sizeBytes,
          marker.agent,
          marker.isInternalHelper ? 1 : 0
        ]
        const entryBytes =
          (addedSkips === 0 ? skippedWrapperBytes : 1) +
          jsonUtf8Bytes(filePath) +
          1 +
          jsonUtf8Bytes(tuple)
        if (usedBytes + entryBytes > MAX_HISTORICAL_CACHE_BYTES) continue
        usedBytes += entryBytes
        skipped[filePath] = tuple
        addedSkips++
      }
      if (addedSkips > 0) {
        outPayload.skipped = skipped
      }
    }

    if (reservedObservedList.length > 0) {
      // Drop keys already persisted via `orcaObs: 1` in `files` to avoid duplication
      const dedupedObserved = reservedObservedList.filter((key) => !archivedObservedKeys.has(key))
      if (dedupedObserved.length > 0) {
        outPayload.observedOrca = dedupedObserved
      }
    }

    // Final hard UTF-8 byte guard: guarantee serialized value is strictly <= MAX_HISTORICAL_CACHE_BYTES (< 256 KiB).
    enforceHistoricalCacheByteLimit(outPayload, MAX_HISTORICAL_CACHE_BYTES)

    return outPayload
  }

  getJournalIndex(): JournalIndex {
    return this.journalIndex
  }

  refreshJournal(now = Date.now(), minIntervalMs = 800): JournalIndex {
    if (now - this.lastJournalRefreshMs >= minIntervalMs) {
      this.journalIndex = readOrcaJournalIndex(
        this.orcaAppDirs,
        this.homeDir,
        this.knownWorkspacePaths,
        this.disabledAgents
      )
      this.lastJournalRefreshMs = now
    }
    return this.journalIndex
  }

  private applyJournalSessionHints(now: number): void {
    const claudeMessageOwners = new Map<string, string>()
    for (const state of this.statesByFile.values()) {
      if (state.agent !== 'claude') continue
      for (const uuid of state.messageUuids) claudeMessageOwners.set(uuid, state.sessionId)
    }
    for (const state of this.statesByFile.values()) {
      if (state.agent !== 'claude' || !state.parentMessageUuid || state.parentSessionId) continue
      const parentId = claudeMessageOwners.get(state.parentMessageUuid)
      if (parentId && parentId !== state.sessionId) {
        state.parentSessionId = parentId
        state.isSubagent = true
      }
    }

    const summaries = this.journalIndex.antigravitySummaries
    const histByConv = this.journalIndex.antigravityHistoryByConversationId
    const histEntries = this.journalIndex.antigravityHistoryEntries
    if (!summaries?.size && !histByConv?.size && !histEntries?.length) return

    const todayStart = new Date(now)
    todayStart.setHours(0, 0, 0, 0)
    const todayStartMs = todayStart.getTime()

    for (const state of this.statesByFile.values()) {
      if (state.agent !== 'antigravity') continue
      let persistedFieldChanged = false

      const summary = summaries?.get(state.sessionId)
      const explicitHistWs = histByConv?.get(state.sessionId) ?? null
      const authoritativeWs = summary?.workspacePath || explicitHistWs || null

      if (authoritativeWs && (!state.cwd || state.cwdIsHeuristic)) {
        if (state.cwd !== authoritativeWs || state.cwdIsHeuristic) {
          state.cwd = authoritativeWs
          state.cwdIsHeuristic = false
          persistedFieldChanged = true
        }
      } else if (!state.cwd && state.createdAtMs > 0 && histEntries && histEntries.length > 0) {
        const candidates = histEntries.filter(
          (e) =>
            (!e.conversationId || e.conversationId === state.sessionId) &&
            Math.abs(e.timestampMs - state.createdAtMs) <= 15_000
        )
        if (candidates.length > 0) {
          const hintPrefix = state.titleHint ? state.titleHint.slice(0, 24) : ''
          candidates.sort((a, b) => {
            const aMatch =
              hintPrefix &&
              a.displayPreview &&
              (state.titleHint!.startsWith(a.displayPreview.slice(0, 24)) ||
                a.displayPreview.startsWith(hintPrefix))
                ? 1
                : 0
            const bMatch =
              hintPrefix &&
              b.displayPreview &&
              (state.titleHint!.startsWith(b.displayPreview.slice(0, 24)) ||
                b.displayPreview.startsWith(hintPrefix))
                ? 1
                : 0
            if (aMatch !== bMatch) return bMatch - aMatch
            return (
              Math.abs(a.timestampMs - state.createdAtMs) -
              Math.abs(b.timestampMs - state.createdAtMs)
            )
          })
          state.cwd = candidates[0].workspacePath
          state.cwdIsHeuristic = true
        }
      }

      if (summary?.isSubagent && !state.isSubagent) {
        state.isSubagent = true
        persistedFieldChanged = true
      }
      if (summary?.parentConversationId && state.parentSessionId !== summary.parentConversationId) {
        state.parentSessionId = summary.parentConversationId
        persistedFieldChanged = true
      }

      if (
        persistedFieldChanged &&
        state.lastMtimeMs > 0 &&
        state.lastMtimeMs < todayStartMs &&
        state.turnsByKey.size > 0 &&
        !state.isInternalHelper
      ) {
        this.dirtyHistoricalCache = true
      }
    }
  }

  getSessions(): SessionTranscriptState[] {
    return Array.from(this.statesByFile.values()).filter(
      (s) => !s.isInternalHelper && !this.disabledAgents.has(s.agent)
    )
  }

  /** Agents switched off in the plugin settings: they are neither discovered nor reported. */
  setDisabledAgents(agents: Iterable<AgentKind>): void {
    const next = new Set(agents)
    const same = next.size === this.disabledAgents.size && [...next].every((a) => this.disabledAgents.has(a))
    if (same) return
    this.scannerGeneration++
    this.disabledAgents = next
    for (const [filePath, st] of this.statesByFile) {
      if (!next.has(st.agent)) continue
      this.statesByFile.delete(filePath)
      this.subagentMetaByFile.delete(filePath)
      this.incompleteFiles.delete(filePath)
      this.dirtyHistoricalCache = true
    }
    for (const [filePath, marker] of this.skippedFiles) {
      if (!next.has(marker.agent)) continue
      this.skippedFiles.delete(filePath)
      this.dirtyHistoricalCache = true
    }
    for (const key of Array.from(this.observedOrcaSessionKeys)) {
      const colonIdx = key.indexOf(':')
      const agentPrefix = colonIdx > 0 ? key.slice(0, colonIdx) : ''
      if (isAgentKind(agentPrefix) && next.has(agentPrefix)) {
        this.observedOrcaSessionKeys.delete(key)
        this.dirtyHistoricalCache = true
      }
    }
    this.lastJournalRefreshMs = 0
    // Force a fresh discovery so re-enabled agents are picked up immediately, while keeping
    // `hasCompletedDiscovery` monotonic so pollHotFiles never falls back to a blocking sync scan.
    this.cachedDiscovered = []
    this.lastFullDiscoveryMs = 0
  }

  private recordArchivedOutcome(
    filePath: string,
    state: SessionTranscriptState,
    mtimeMs: number,
    todayStartMs: number,
    hasMore: boolean,
    changed = true
  ): void {
    if (hasMore) {
      this.incompleteFiles.add(filePath)
      return
    }
    const wasIncomplete = this.incompleteFiles.delete(filePath)
    if (mtimeMs < todayStartMs) {
      if (state.isInternalHelper || state.turnsByKey.size === 0) {
        const prev = this.skippedFiles.get(filePath)
        const sameMarker =
          prev !== undefined &&
          Math.abs(prev.mtimeMs - state.lastMtimeMs) < 1 &&
          prev.sizeBytes === state.lastSizeBytes &&
          prev.agent === state.agent &&
          prev.isInternalHelper === state.isInternalHelper
        if (!sameMarker || wasIncomplete) {
          this.skippedFiles.set(filePath, {
            mtimeMs: state.lastMtimeMs,
            sizeBytes: state.lastSizeBytes,
            agent: state.agent,
            isInternalHelper: state.isInternalHelper
          })
          this.dirtyHistoricalCache = true
        }
      } else {
        const hadSkip = this.skippedFiles.delete(filePath)
        if (changed || hadSkip || wasIncomplete) {
          this.dirtyHistoricalCache = true
        }
      }
    } else {
      this.skippedFiles.delete(filePath)
    }
  }

  private isUnchangedSkipped(disc: DiscoveredFile): boolean {
    const skip = this.skippedFiles.get(disc.filePath)
    if (!skip) return false
    if (Math.abs(skip.mtimeMs - disc.mtimeMs) < 1 && skip.sizeBytes === disc.sizeBytes) {
      return true
    }
    this.skippedFiles.delete(disc.filePath)
    return false
  }

  private isUnchangedState(
    disc: DiscoveredFile,
    existing: SessionTranscriptState | undefined
  ): existing is SessionTranscriptState {
    return Boolean(
      existing &&
        !this.incompleteFiles.has(disc.filePath) &&
        existing.lastSizeBytes === disc.sizeBytes &&
        Math.abs(existing.lastMtimeMs - disc.mtimeMs) < 1
    )
  }

  private ingestGeminiJsonFile(disc: DiscoveredFile, todayStartMs: number): void {
    try {
      const existing = this.statesByFile.get(disc.filePath)
      const raw = fs.readFileSync(disc.filePath, 'utf8')
      const parsed = parseGeminiSessionJson(disc.filePath, raw, this.geminiProjectMap)
      if (parsed) {
        parsed.offsetBytes = disc.sizeBytes
        parsed.lastSizeBytes = disc.sizeBytes
        parsed.lastMtimeMs = disc.mtimeMs
        const dirKind = inferSourceDirKind('gemini', disc.filePath, this.homeDir, this.orcaAppDirs)
        parsed.provenanceSignals = {
          ...(parsed.provenanceSignals ?? {}),
          sourceDirKind: dirKind
        }
        if (existing?.orcaObserved || this.observedOrcaSessionKeys.has(`gemini:${parsed.sessionId}`)) {
          parsed.orcaObserved = true
        }
        this.statesByFile.set(disc.filePath, parsed)
        this.recordArchivedOutcome(disc.filePath, parsed, disc.mtimeMs, todayStartMs, false)
      }
    } catch {
      // Ignore transient read error while Gemini CLI rewrites session JSON
    }
  }

  private pruneInactiveFiles(activePaths: Set<string>): void {
    for (const filePath of this.statesByFile.keys()) {
      if (!activePaths.has(filePath)) {
        this.statesByFile.delete(filePath)
        this.subagentMetaByFile.delete(filePath)
        this.incompleteFiles.delete(filePath)
      }
    }
    for (const filePath of this.skippedFiles.keys()) {
      if (!activePaths.has(filePath)) {
        this.skippedFiles.delete(filePath)
      }
    }
  }

  private refreshUnchangedSubagentMeta(
    existing: SessionTranscriptState,
    discMtimeMs: number,
    todayStartMs: number
  ): void {
    if (existing.agent !== 'claude' || !existing.isSubagent) return
    const metaChanged = applyClaudeSubagentFileHints(existing, this.subagentMetaByFile)
    if (
      metaChanged &&
      discMtimeMs < todayStartMs &&
      existing.turnsByKey.size > 0 &&
      !existing.isInternalHelper
    ) {
      this.dirtyHistoricalCache = true
    }
  }

  /**
   * Ultra-low-overhead (<1ms) incremental tail for 1-second single-agent live waveform polling:
   * checks files active within the last 6 hours plus the explicitly watched session without walking directories.
   */
  pollHotFiles(
    now = Date.now(),
    targetSessionKey?: string,
    options?: { allowSyncFallback?: boolean }
  ): SessionTranscriptState[] {
    if (this.cachedDiscovered.length === 0) {
      if (
        options?.allowSyncFallback === false ||
        this.hasCompletedDiscovery ||
        this.asyncScansInFlight > 0
      ) {
        return this.getSessions()
      }
      return this.scan({ now })
    }
    const hotCutoff = now - 6 * 3600_000
    const todayStart = new Date(now)
    todayStart.setHours(0, 0, 0, 0)
    const todayStartMs = todayStart.getTime()

    for (const disc of this.cachedDiscovered) {
      if (this.disabledAgents.has(disc.agent)) continue
      const existing = this.statesByFile.get(disc.filePath)
      const isTarget =
        Boolean(targetSessionKey) &&
        (`${disc.agent}:${disc.sessionIdHint}` === targetSessionKey ||
          disc.sessionIdHint === targetSessionKey ||
          (existing !== undefined &&
            (`${existing.agent}:${existing.sessionId}` === targetSessionKey ||
              existing.sessionId === targetSessionKey)))
      if (!isTarget && disc.mtimeMs < hotCutoff) continue
      const st = safeStat(disc.filePath)
      if (!st) continue
      disc.mtimeMs = st.mtimeMs
      disc.sizeBytes = st.size

      if (this.isUnchangedSkipped(disc)) continue
      if (this.isUnchangedState(disc, existing)) {
        this.refreshUnchangedSubagentMeta(existing, disc.mtimeMs, todayStartMs)
        continue
      }

      if (disc.agent === 'gemini' && disc.filePath.endsWith('.json')) {
        this.ingestGeminiJsonFile(disc, todayStartMs)
        continue
      }

      const ingested = ingestJsonlTranscript(
        this.statesByFile,
        disc,
        existing,
        this.subagentMetaByFile,
        undefined,
        this.getProvenanceContext()
      )
      if (ingested) {
        this.recordArchivedOutcome(
          disc.filePath,
          ingested.state,
          ingested.chunkMtimeMs,
          todayStartMs,
          ingested.hasMore,
          ingested.changed
        )
      }
    }
    this.applyJournalSessionHints(now)
    return this.getSessions()
  }

  scan(options: { forceFullDiscovery?: boolean; now?: number } = {}): SessionTranscriptState[] {
    const now = options.now ?? Date.now()
    const cutoffMs = now - this.lookbackDays * 86_400_000

    // Refresh agent-owned metadata and CLI model settings at most every 2s (or on forced scan)
    if (options.forceFullDiscovery || now - this.lastJournalRefreshMs >= 2000) {
      this.journalIndex = readOrcaJournalIndex(
        this.orcaAppDirs,
        this.homeDir,
        this.knownWorkspacePaths,
        this.disabledAgents
      )
      this.lastJournalRefreshMs = now
    }

    const doFullWalk =
      options.forceFullDiscovery ||
      this.cachedDiscovered.length === 0 ||
      now - this.lastFullDiscoveryMs >= 12_000

    if (doFullWalk) {
      this.cachedDiscovered = this.discoverAllFiles(cutoffMs)
      this.hasCompletedDiscovery = true
      this.lastFullDiscoveryMs = now
    } else {
      const hotCutoff = now - 2 * 3600_000
      for (const item of this.cachedDiscovered) {
        if (item.mtimeMs >= hotCutoff) {
          const st = safeStat(item.filePath)
          if (st) {
            item.mtimeMs = st.mtimeMs
            item.sizeBytes = st.size
          }
        }
      }
    }

    const activePaths = new Set<string>()
    const todayStart = new Date(now)
    todayStart.setHours(0, 0, 0, 0)
    const todayStartMs = todayStart.getTime()

    for (const disc of this.cachedDiscovered) {
      if (this.disabledAgents.has(disc.agent)) continue
      activePaths.add(disc.filePath)
      if (this.isUnchangedSkipped(disc)) continue
      const existing = this.statesByFile.get(disc.filePath)

      if (this.isUnchangedState(disc, existing)) {
        this.refreshUnchangedSubagentMeta(existing, disc.mtimeMs, todayStartMs)
        continue
      }

      if (disc.agent === 'gemini' && disc.filePath.endsWith('.json')) {
        this.ingestGeminiJsonFile(disc, todayStartMs)
        continue
      }

      const ingested = ingestJsonlTranscript(
        this.statesByFile,
        disc,
        existing,
        this.subagentMetaByFile,
        undefined,
        this.getProvenanceContext()
      )
      if (ingested) {
        this.recordArchivedOutcome(
          disc.filePath,
          ingested.state,
          ingested.chunkMtimeMs,
          todayStartMs,
          ingested.hasMore,
          ingested.changed
        )
      }
    }

    if (doFullWalk) {
      this.pruneInactiveFiles(activePaths)
    }

    this.applyJournalSessionHints(now)
    return this.getSessions()
  }

  /**
   * Time-sliced async scan that yields to the event loop every `yieldBudgetMs` (default 20ms)
   * and slices large `.jsonl` files by `maxBytesPerSlice` (default 4 MiB) so RPCs and `deactivate()`
   * never stall on multi-GB histories.
   */
  async scanAsync(options: ScanAsyncOptions = {}): Promise<SessionTranscriptState[]> {
    const gen = this.scannerGeneration
    const isStopped = () => Boolean(options.shouldStop?.()) || this.scannerGeneration !== gen
    this.asyncScansInFlight++
    try {
      const now = options.now ?? Date.now()
      const cutoffMs = now - this.lookbackDays * 86_400_000
      const yieldBudgetMs = options.yieldBudgetMs ?? DEFAULT_YIELD_BUDGET_MS
      const maxBytesPerSlice = options.maxBytesPerSlice ?? DEFAULT_MAX_BYTES_PER_SLICE
      const progressIntervalMs = options.progressIntervalMs ?? DEFAULT_PROGRESS_INTERVAL_MS
      const yieldState = { lastYieldMs: performance.now(), budgetMs: yieldBudgetMs, shouldStop: isStopped }

      const maybeYield = async (force = false): Promise<boolean> => {
        if (isStopped()) return true
        if (force || performance.now() - yieldState.lastYieldMs >= yieldBudgetMs) {
          await yieldToEventLoop()
          yieldState.lastYieldMs = performance.now()
          if (isStopped()) return true
        }
        return false
      }

      if (isStopped()) return this.getSessions()

      if (options.forceFullDiscovery || now - this.lastJournalRefreshMs >= 2000) {
        this.journalIndex = readOrcaJournalIndex(
          this.orcaAppDirs,
          this.homeDir,
          this.knownWorkspacePaths,
          this.disabledAgents
        )
        this.lastJournalRefreshMs = now
        if (await maybeYield()) return this.getSessions()
      }

      const doFullWalk =
        !options.reuseDiscovery &&
        (Boolean(options.forceFullDiscovery) ||
          !this.hasCompletedDiscovery ||
          now - this.lastFullDiscoveryMs >= 12_000)

      if (doFullWalk) {
        const discovered = await this.discoverAllFilesAsync(cutoffMs, yieldState)
        if (!discovered || isStopped()) return this.getSessions()
        if (options.sortNewestFirst) {
          discovered.sort((a, b) => b.mtimeMs - a.mtimeMs)
        }
        this.cachedDiscovered = discovered
        this.hasCompletedDiscovery = true
        this.lastFullDiscoveryMs = now
        const activePaths = new Set<string>(discovered.map((d) => d.filePath))
        this.pruneInactiveFiles(activePaths)
      } else if (!options.reuseDiscovery) {
        const hotCutoff = now - 2 * 3600_000
        for (let i = 0; i < this.cachedDiscovered.length; i++) {
          const item = this.cachedDiscovered[i]
          if (item.mtimeMs >= hotCutoff) {
            const st = safeStat(item.filePath)
            if (st) {
              item.mtimeMs = st.mtimeMs
              item.sizeBytes = st.size
            }
          }
          if ((i & 31) === 31 && (await maybeYield())) return this.getSessions()
        }
      }

      // Iterate over a local snapshot so concurrent hot passes cannot mutate the loop array
      const targets = options.sortNewestFirst
        ? [...this.cachedDiscovered].sort((a, b) => b.mtimeMs - a.mtimeMs)
        : [...this.cachedDiscovered]

      const todayStart = new Date(now)
      todayStart.setHours(0, 0, 0, 0)
      const todayStartMs = todayStart.getTime()

      let lastProgressMs = performance.now()
      let processedCount = 0
      let newlyIngestedSinceProgress = 0
      const totalTargets =
        options.minMtimeMs !== undefined
          ? targets.filter((d) => d.mtimeMs >= options.minMtimeMs!).length
          : targets.length

      for (const disc of targets) {
        if (isStopped()) return this.getSessions()
        if (this.disabledAgents.has(disc.agent)) continue
        if (options.minMtimeMs !== undefined && disc.mtimeMs < options.minMtimeMs) continue
        processedCount++

        if (this.isUnchangedSkipped(disc)) {
          if (await maybeYield()) return this.getSessions()
          continue
        }

        let existing = this.statesByFile.get(disc.filePath)
        if (this.isUnchangedState(disc, existing)) {
          this.refreshUnchangedSubagentMeta(existing, disc.mtimeMs, todayStartMs)
          if (await maybeYield()) return this.getSessions()
          continue
        }

        if (disc.agent === 'gemini' && disc.filePath.endsWith('.json')) {
          this.ingestGeminiJsonFile(disc, todayStartMs)
          newlyIngestedSinceProgress++
        } else if (disc.filePath.endsWith('.zst')) {
          const ingested = await ingestZstdJsonlTranscriptAsync(
            this.statesByFile,
            disc,
            existing,
            this.subagentMetaByFile,
            this.getProvenanceContext(),
            isStopped
          )
          if (ingested) {
            this.recordArchivedOutcome(
              disc.filePath,
              ingested.state,
              ingested.chunkMtimeMs,
              todayStartMs,
              ingested.hasMore,
              ingested.changed
            )
            if (ingested.changed) newlyIngestedSinceProgress++
          }
        } else {
          while (true) {
            if (isStopped()) return this.getSessions()
            if (this.disabledAgents.has(disc.agent)) break
            existing = this.statesByFile.get(disc.filePath)
            const ingested = ingestJsonlTranscript(
              this.statesByFile,
              disc,
              existing,
              this.subagentMetaByFile,
              maxBytesPerSlice,
              this.getProvenanceContext()
            )
            if (!ingested) break
            this.recordArchivedOutcome(
              disc.filePath,
              ingested.state,
              ingested.chunkMtimeMs,
              todayStartMs,
              ingested.hasMore,
              ingested.changed
            )
            if (ingested.changed) newlyIngestedSinceProgress++
            if (!ingested.hasMore) break
            // Always yield between multi-MB slices of a large file
            if (await maybeYield(true)) return this.getSessions()
          }
        }

        if (
          options.onProgress &&
          newlyIngestedSinceProgress > 0 &&
          performance.now() - lastProgressMs >= progressIntervalMs
        ) {
          this.applyJournalSessionHints(now)
          lastProgressMs = performance.now()
          newlyIngestedSinceProgress = 0
          await options.onProgress({ processedFiles: processedCount, totalFiles: totalTargets })
          yieldState.lastYieldMs = performance.now()
          if (isStopped()) return this.getSessions()
        } else if (await maybeYield()) {
          return this.getSessions()
        }
      }

      if (isStopped()) return this.getSessions()
      this.applyJournalSessionHints(now)
      return this.getSessions()
    } finally {
      this.asyncScansInFlight--
    }
  }

  private collectDiscoveryRoots(): {
    claudeHomes: string[]
    codexSessionDirs: string[]
    agBrainDirs: string[]
    geminiRoot: string
    geminiTmp: string
    importDirs: string[]
  } {
    const rawClaudeHomes = this.disabledAgents.has('claude')
      ? []
      : [path.join(this.homeDir, '.claude'), ...(this.journalIndex.accountHomes.get('claude') ?? [])]

    const codexOn = !this.disabledAgents.has('codex')
    const rawCodexSessionDirs: string[] = codexOn
      ? [
          path.join(this.homeDir, '.codex', 'sessions'),
          path.join(this.homeDir, '.codex', 'archived_sessions')
        ]
      : []
    for (const h of codexOn ? (this.journalIndex.accountHomes.get('codex') ?? []) : []) {
      rawCodexSessionDirs.push(path.join(h, 'sessions'))
      rawCodexSessionDirs.push(path.join(h, 'archived_sessions'))
    }
    for (const orcaDir of codexOn ? this.orcaAppDirs : []) {
      rawCodexSessionDirs.push(path.join(orcaDir, 'codex-runtime-home', 'home', 'sessions'))
      rawCodexSessionDirs.push(path.join(orcaDir, 'codex-runtime-home', 'home', 'archived_sessions'))
      const accsDir = path.join(orcaDir, 'codex-accounts')
      for (const ent of safeReaddir(accsDir)) {
        if (ent.isDirectory()) {
          for (const home of [path.join(accsDir, ent.name), path.join(accsDir, ent.name, 'home')]) {
            rawCodexSessionDirs.push(path.join(home, 'sessions'))
            rawCodexSessionDirs.push(path.join(home, 'archived_sessions'))
          }
        }
      }
    }

    const agOn = !this.disabledAgents.has('antigravity')
    const pushAgSessionSlotBrains = (sessionsRoot: string): void => {
      for (const slot of safeReaddir(sessionsRoot)) {
        if (slot.isDirectory()) {
          rawAgBrainDirs.push(path.join(sessionsRoot, slot.name, 'brain'))
        }
      }
    }
    const rawAgBrainDirs: string[] = agOn
      ? [
          path.join(this.homeDir, '.gemini', 'antigravity', 'brain'),
          path.join(this.homeDir, '.gemini', 'antigravity-cli', 'brain')
        ]
      : []
    if (agOn) {
      // Cross-drive fallback slots (`<antigravity-cli>/sessions/<hash>/brain`) created by Orca >=1.4.296
      pushAgSessionSlotBrains(path.join(this.homeDir, '.gemini', 'antigravity-cli', 'sessions'))
    }
    for (const orcaDir of agOn ? this.orcaAppDirs : []) {
      // Orca >=1.4.296 per-session isolated Antigravity directories (`<orcaDir>/agy-sessions/<hash>/brain`)
      pushAgSessionSlotBrains(path.join(orcaDir, 'agy-sessions'))
      rawAgBrainDirs.push(path.join(orcaDir, 'antigravity-chat', 'antigravity-acp', 'brain'))
      rawAgBrainDirs.push(path.join(orcaDir, 'antigravity-chat', 'antigravity-cli', 'brain'))
      pushAgSessionSlotBrains(path.join(orcaDir, 'antigravity-chat', 'antigravity-cli', 'sessions'))
      const agAccs = path.join(orcaDir, 'antigravity-accounts')
      for (const ent of safeReaddir(agAccs)) {
        if (ent.isDirectory()) {
          rawAgBrainDirs.push(path.join(agAccs, ent.name, 'brain'))
          rawAgBrainDirs.push(path.join(agAccs, ent.name, 'antigravity-acp', 'brain'))
          rawAgBrainDirs.push(path.join(agAccs, ent.name, 'antigravity-cli', 'brain'))
          pushAgSessionSlotBrains(path.join(agAccs, ent.name, 'antigravity-cli', 'sessions'))
        }
      }
    }

    const geminiRoot = path.join(this.homeDir, '.gemini')
    const envImportDir = process.env.TOKEN_PULSE_IMPORTS_DIR?.trim()
    const rawImportDirs = envImportDir
      ? [envImportDir]
      : [path.join(this.homeDir, '.orca', 'token-pulse-imports')]

    return {
      claudeHomes: uniqueExistingDirs(rawClaudeHomes),
      codexSessionDirs: uniqueExistingDirs(rawCodexSessionDirs),
      agBrainDirs: uniqueExistingDirs(rawAgBrainDirs),
      geminiRoot,
      geminiTmp: path.join(geminiRoot, 'tmp'),
      importDirs: uniqueExistingDirs(rawImportDirs)
    }
  }

  private discoverAllFiles(cutoffMs: number): DiscoveredFile[] {
    const discovered: DiscoveredFile[] = []
    const seenInodes = new Set<string>()
    const dirRealpathCache = new Map<string, string | null>()
    // Do NOT skip `subagents` directories so subagent token spend counts accurately in Day/Week/Month totals
    const skipCommon = new Set(['node_modules', '.git', 'plugins', 'cache', 'backups'])

    const pushUnique = (
      agent: AgentKind,
      filePath: string,
      sessionIdHint: string,
      mtimeMs: number,
      sizeBytes: number,
      stat: Stats,
      isImportLedger = false
    ) => {
      if (this.disabledAgents.has(agent)) return
      const dedupeKey = canonicalInodeOrRealpath(filePath, stat)
      if (!dedupeKey || seenInodes.has(dedupeKey)) return
      seenInodes.add(dedupeKey)
      const canonicalPath = resolveCanonicalPathCached(filePath, dirRealpathCache)
      discovered.push({
        agent,
        filePath: canonicalPath,
        sessionIdHint,
        mtimeMs,
        sizeBytes,
        ...(isImportLedger ? { isImportLedger: true } : {})
      })
    }

    const roots = this.collectDiscoveryRoots()

    // 1. Claude Code (`~/.claude/projects` + custom CLAUDE_CONFIG_DIR)
    for (const ch of roots.claudeHomes) {
      const projDir = path.join(ch, 'projects')
      if (!fs.existsSync(projDir)) continue
      const found: Array<{ filePath: string; mtimeMs: number; sizeBytes: number; stat: Stats }> = []
      walkMatchingFiles(
        projDir,
        4,
        (_fp, ent) => ent.name.endsWith('.jsonl'),
        skipCommon,
        cutoffMs,
        found
      )
      for (const f of found) {
        const st = pushUniqueClaudeOrSubagentHint(f.filePath)
        pushUnique('claude', f.filePath, st.sessionId, f.mtimeMs, f.sizeBytes, f.stat)
      }
    }

    // 2. Codex (`~/.codex/{sessions,archived_sessions}`, Orca `codex-runtime-home/home/{sessions,archived_sessions}`, `codex-accounts/*/{sessions,archived_sessions}`, custom CODEX_HOME)
    for (const sdir of roots.codexSessionDirs) {
      const found: Array<{ filePath: string; mtimeMs: number; sizeBytes: number; stat: Stats }> = []
      walkMatchingFiles(
        sdir,
        5,
        (_fp, ent) => ent.name.endsWith('.jsonl') || ent.name.endsWith('.jsonl.zst'),
        skipCommon,
        cutoffMs,
        found
      )
      for (const f of found) {
        pushUnique(
          'codex',
          f.filePath,
          extractCodexUuidFromFilename(f.filePath),
          f.mtimeMs,
          f.sizeBytes,
          f.stat
        )
      }
    }

    // 3. Antigravity (`<orca>/antigravity-chat/**/brain/<id>/.system_generated/logs/transcript.jsonl` + `~/.gemini/antigravity*/brain`)
    for (const bdir of roots.agBrainDirs) {
      for (const conv of safeReaddir(bdir)) {
        if (!conv.isDirectory()) continue
        const transcriptPath = path.join(
          bdir,
          conv.name,
          '.system_generated',
          'logs',
          'transcript.jsonl'
        )
        const st = safeStat(transcriptPath)
        if (st && st.size > 0 && st.mtimeMs >= cutoffMs) {
          pushUnique('antigravity', transcriptPath, conv.name, st.mtimeMs, st.size, st)
        }
      }
    }

    // 4. Gemini CLI (`~/.gemini/tmp/<projectHash>/chats/session-*.json`)
    if (!this.disabledAgents.has('gemini') && fs.existsSync(roots.geminiTmp)) {
      this.geminiProjectMap = buildGeminiProjectHashLookup(roots.geminiRoot, this.knownWorkspacePaths)
      const found: Array<{ filePath: string; mtimeMs: number; sizeBytes: number; stat: Stats }> = []
      walkMatchingFiles(
        roots.geminiTmp,
        4,
        (fp, ent) =>
          (ent.name.startsWith('session-') && ent.name.endsWith('.json')) ||
          (fp.includes(`${path.sep}chats${path.sep}`) && ent.name.endsWith('.jsonl')),
        skipCommon,
        cutoffMs,
        found
      )
      for (const f of found) {
        pushUnique(
          'gemini',
          f.filePath,
          path.basename(f.filePath, path.extname(f.filePath)),
          f.mtimeMs,
          f.sizeBytes,
          f.stat
        )
      }
    }

    // 5. External backfill ledgers (`~/.orca/token-pulse-imports/*.jsonl`)
    for (const idir of roots.importDirs) {
      const found: Array<{ filePath: string; mtimeMs: number; sizeBytes: number; stat: Stats }> = []
      walkMatchingFiles(
        idir,
        3,
        (_fp, ent) => ent.name.endsWith('.jsonl'),
        skipCommon,
        cutoffMs,
        found
      )
      for (const f of found) {
        const agent = readImportLedgerAgentHint(f.filePath)
        if (!agent) continue
        pushUnique(
          agent,
          f.filePath,
          `import:${path.basename(f.filePath, '.jsonl')}`,
          f.mtimeMs,
          f.sizeBytes,
          f.stat,
          true
        )
      }
    }

    return discovered
  }

  private async discoverAllFilesAsync(
    cutoffMs: number,
    yieldState: { lastYieldMs: number; budgetMs: number; shouldStop?: () => boolean }
  ): Promise<DiscoveredFile[] | null> {
    const discovered: DiscoveredFile[] = []
    const seenInodes = new Set<string>()
    const dirRealpathCache = new Map<string, string | null>()
    const skipCommon = new Set(['node_modules', '.git', 'plugins', 'cache', 'backups'])

    const pushUnique = (
      agent: AgentKind,
      filePath: string,
      sessionIdHint: string,
      mtimeMs: number,
      sizeBytes: number,
      stat: Stats,
      isImportLedger = false
    ) => {
      if (this.disabledAgents.has(agent)) return
      const dedupeKey = canonicalInodeOrRealpath(filePath, stat)
      if (!dedupeKey || seenInodes.has(dedupeKey)) return
      seenInodes.add(dedupeKey)
      const canonicalPath = resolveCanonicalPathCached(filePath, dirRealpathCache)
      discovered.push({
        agent,
        filePath: canonicalPath,
        sessionIdHint,
        mtimeMs,
        sizeBytes,
        ...(isImportLedger ? { isImportLedger: true } : {})
      })
    }

    const roots = this.collectDiscoveryRoots()
    if (yieldState.shouldStop?.()) return null

    // 1. Claude Code
    for (const ch of roots.claudeHomes) {
      const projDir = path.join(ch, 'projects')
      if (!fs.existsSync(projDir)) continue
      const found: Array<{ filePath: string; mtimeMs: number; sizeBytes: number; stat: Stats }> = []
      const ok = await walkMatchingFilesAsync(
        projDir,
        4,
        (_fp, ent) => ent.name.endsWith('.jsonl'),
        skipCommon,
        cutoffMs,
        found,
        yieldState
      )
      if (!ok) return null
      for (const f of found) {
        const st = pushUniqueClaudeOrSubagentHint(f.filePath)
        pushUnique('claude', f.filePath, st.sessionId, f.mtimeMs, f.sizeBytes, f.stat)
      }
    }

    // 2. Codex
    for (const sdir of roots.codexSessionDirs) {
      const found: Array<{ filePath: string; mtimeMs: number; sizeBytes: number; stat: Stats }> = []
      const ok = await walkMatchingFilesAsync(
        sdir,
        5,
        (_fp, ent) => ent.name.endsWith('.jsonl') || ent.name.endsWith('.jsonl.zst'),
        skipCommon,
        cutoffMs,
        found,
        yieldState
      )
      if (!ok) return null
      for (const f of found) {
        pushUnique(
          'codex',
          f.filePath,
          extractCodexUuidFromFilename(f.filePath),
          f.mtimeMs,
          f.sizeBytes,
          f.stat
        )
      }
    }

    // 3. Antigravity
    for (const bdir of roots.agBrainDirs) {
      const convs = safeReaddir(bdir)
      for (let i = 0; i < convs.length; i++) {
        if ((i & 31) === 31 && performance.now() - yieldState.lastYieldMs >= yieldState.budgetMs) {
          await yieldToEventLoop()
          yieldState.lastYieldMs = performance.now()
          if (yieldState.shouldStop?.()) return null
        }
        const conv = convs[i]
        if (!conv.isDirectory()) continue
        const transcriptPath = path.join(
          bdir,
          conv.name,
          '.system_generated',
          'logs',
          'transcript.jsonl'
        )
        const st = safeStat(transcriptPath)
        if (st && st.size > 0 && st.mtimeMs >= cutoffMs) {
          pushUnique('antigravity', transcriptPath, conv.name, st.mtimeMs, st.size, st)
        }
      }
    }

    // 4. Gemini CLI
    if (!this.disabledAgents.has('gemini') && fs.existsSync(roots.geminiTmp)) {
      this.geminiProjectMap = buildGeminiProjectHashLookup(roots.geminiRoot, this.knownWorkspacePaths)
      const found: Array<{ filePath: string; mtimeMs: number; sizeBytes: number; stat: Stats }> = []
      const ok = await walkMatchingFilesAsync(
        roots.geminiTmp,
        4,
        (fp, ent) =>
          (ent.name.startsWith('session-') && ent.name.endsWith('.json')) ||
          (fp.includes(`${path.sep}chats${path.sep}`) && ent.name.endsWith('.jsonl')),
        skipCommon,
        cutoffMs,
        found,
        yieldState
      )
      if (!ok) return null
      for (const f of found) {
        pushUnique(
          'gemini',
          f.filePath,
          path.basename(f.filePath, path.extname(f.filePath)),
          f.mtimeMs,
          f.sizeBytes,
          f.stat
        )
      }
    }

    // 5. External backfill ledgers (`~/.orca/token-pulse-imports/*.jsonl`)
    for (const idir of roots.importDirs) {
      const found: Array<{ filePath: string; mtimeMs: number; sizeBytes: number; stat: Stats }> = []
      const ok = await walkMatchingFilesAsync(
        idir,
        3,
        (_fp, ent) => ent.name.endsWith('.jsonl'),
        skipCommon,
        cutoffMs,
        found,
        yieldState
      )
      if (!ok) return null
      for (const f of found) {
        const agent = readImportLedgerAgentHint(f.filePath)
        if (!agent) continue
        pushUnique(
          agent,
          f.filePath,
          `import:${path.basename(f.filePath, '.jsonl')}`,
          f.mtimeMs,
          f.sizeBytes,
          f.stat,
          true
        )
      }
    }

    return discovered
  }
}

function pushUniqueClaudeOrSubagentHint(filePath: string): { sessionId: string } {
  return { sessionId: path.basename(filePath, '.jsonl') }
}
