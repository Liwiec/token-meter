import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { normalizeReasoningLevel } from './journal'
import type {
  AgentKind,
  BackgroundTaskInfo,
  ProvenanceBucket,
  ProvenanceClient
} from './protocol'

export interface ParsedTurnUsage {
  turnKey: string
  timestampMs: number
  /** Non-cached input tokens */
  input: number
  /** Non-reasoning output tokens */
  output: number
  /** Reasoning output tokens */
  reasoning: number
  cacheRead: number
  cacheWrite: number
  /** Total tokens for display */
  total: number
  /** Inference duration in seconds, or null if unknown / out of bounds */
  durationSec: number | null
  /** Computed generation TPS ((output + reasoning) / durationSec), or null */
  tps: number | null
  model: string | null
  explicitCostUsd: number | null
  /** Aggregated turn count represented by this entry when compacted (>1); defaults to 1 */
  turnCount?: number
}

export type TranscriptEventState = 'working' | 'waiting' | 'done'

export interface SpawnedSubagentMeta {
  name?: string
  role?: string
  description?: string
}

export type TranscriptDirKind =
  | 'orca-managed'
  | 'agy-ide'
  | 'agy-cli'
  | 'codex-shared'
  | 'claude-home'
  | 'gemini-cli'
  | 'unknown'

export interface SessionProvenanceSignals {
  originator?: string | null
  source?: string | null
  entrypoint?: string | null
  promptSource?: string | null
  turnOrigin?: string | null
  orcaMarker?: boolean
  sourceDirKind?: TranscriptDirKind
}

export interface ResolvedSessionProvenance {
  bucket: ProvenanceBucket
  client: ProvenanceClient
  clientLabel?: string
}

export interface SessionTranscriptState {
  sessionId: string
  agent: AgentKind
  filePath: string
  offsetBytes: number
  lastSizeBytes: number
  lastMtimeMs: number
  cwd: string | null
  cwdIsHeuristic?: boolean
  cliCustomTitle: string | null
  titleHint: string | null
  isInternalHelper: boolean
  /** True when turns were hydrated from compacted summary buckets rather than raw per-turn keys */
  isCompacted?: boolean
  isSubagent: boolean
  parentSessionId: string | null
  parentMessageUuid: string | null
  subagentId: string | null
  subagentName: string | null
  subagentRole: string | null
  /** Parent Claude session map: spawned child `agentId` -> `{ name?, role?, description? }` from Task/Agent calls */
  spawnedSubagentsByAgentId?: Record<string, SpawnedSubagentMeta>
  messageUuids: string[]
  reasoningLevels: string[]
  latestModel: string | null
  createdAtMs: number
  updatedAtMs: number
  /** Authoritative turn state inferred from the latest transcript step (`working` | `waiting` | `done`) */
  lastEventState: TranscriptEventState | null
  turnsByKey: Map<string, ParsedTurnUsage>
  // Incremental parser cursor state across byte-offset reads
  lastInferenceStartMs: number | null
  turnStartMs: Map<string, number>
  lastCodexCumulativeTotal: number | null
  agStepCreatedMs: Map<number, number>
  maxAgStepIndex: number
  /** Active background tasks (keyed by task ID, bounded to 32) parsed from transcript events */
  activeBackgroundTasks?: Map<string, BackgroundTaskInfo>
  /** Antigravity step_index -> background task ID mapping for step-level status transitions */
  agBgTaskIdByStep?: Map<number, string>
  /** Recent Antigravity run_command labels used as fallback when Task Description is absent */
  agRecentRunCommandLabels?: string[]
  claudePendingSubagentCalls?: Map<string, SpawnedSubagentMeta>
  claudePendingSubagentByAssistantUuid?: Map<string, SpawnedSubagentMeta[]>
  /** Immutable client/origin signals parsed from transcript headers & directory root */
  provenanceSignals?: SessionProvenanceSignals
  /** True once observed running inside an Orca terminal (`agents.list` with non-null `terminalId`) */
  orcaObserved?: boolean
  /** Optional last-resolved provenance snapshot */
  provenance?: ResolvedSessionProvenance
}

export function createEmptySessionState(
  sessionId: string,
  agent: AgentKind,
  filePath: string
): SessionTranscriptState {
  return {
    sessionId,
    agent,
    filePath,
    offsetBytes: 0,
    lastSizeBytes: 0,
    lastMtimeMs: 0,
    cwd: null,
    cwdIsHeuristic: false,
    cliCustomTitle: null,
    titleHint: null,
    isInternalHelper: false,
    isCompacted: false,
    isSubagent: false,
    parentSessionId: null,
    parentMessageUuid: null,
    subagentId: null,
    subagentName: null,
    subagentRole: null,
    messageUuids: [],
    reasoningLevels: [],
    latestModel: null,
    createdAtMs: 0,
    updatedAtMs: 0,
    lastEventState: null,
    turnsByKey: new Map(),
    lastInferenceStartMs: null,
    turnStartMs: new Map(),
    lastCodexCumulativeTotal: null,
    agStepCreatedMs: new Map(),
    maxAgStepIndex: -1
  }
}

const STREAM_WINDOW_BYTES = 2 * 1024 * 1024 // 2 MiB read window
const MAX_SINGLE_LINE_BYTES = 16 * 1024 * 1024 // Skip pathological >16 MiB base64 lines without OOM
const MAX_SYNC_ZSTD_BYTES = 16 * 1024 * 1024 // Sync zstd decompression cap; larger files stream asynchronously
const ZSTD_LINE_BATCH_SIZE = 256

function pushLinesFromChunkBuffer(
  chunk: Buffer,
  carry: { chunks: Buffer[]; bytes: number; dropping: boolean },
  outLines: string[]
): void {
  let sliceStart = 0
  for (let i = 0; i < chunk.length; i++) {
    if (chunk[i] === 0x0a) {
      if (!carry.dropping) {
        const tail = chunk.subarray(sliceStart, i)
        const fullLine =
          carry.chunks.length === 0
            ? tail.toString('utf8')
            : Buffer.concat([...carry.chunks, tail], carry.bytes + tail.length).toString('utf8')
        const trimmed = fullLine.trim()
        if (trimmed) outLines.push(trimmed)
      }
      carry.chunks = []
      carry.bytes = 0
      carry.dropping = false
      sliceStart = i + 1
    }
  }
  if (sliceStart < chunk.length && !carry.dropping) {
    const rem = chunk.subarray(sliceStart)
    if (carry.bytes + rem.length > MAX_SINGLE_LINE_BYTES) {
      carry.chunks = []
      carry.bytes = 0
      carry.dropping = true
    } else {
      carry.chunks.push(Buffer.from(rem))
      carry.bytes += rem.length
    }
  }
}

function flushRemainingCarryLine(
  carry: { chunks: Buffer[]; bytes: number; dropping: boolean },
  outLines: string[]
): void {
  if (!carry.dropping && carry.chunks.length > 0) {
    const fullLine = Buffer.concat(carry.chunks, carry.bytes).toString('utf8').trim()
    if (fullLine) outLines.push(fullLine)
  }
  carry.chunks = []
  carry.bytes = 0
  carry.dropping = false
}

/**
 * Synchronously reads and decompresses a `.jsonl.zst` transcript up to `MAX_SYNC_ZSTD_BYTES`
 * compressed bytes. Larger archives should use `streamZstdJsonlFile`.
 */
export function readCompleteZstdJsonlFile(filePath: string): {
  lines: string[]
  fileSize: number
  mtimeMs: number
  skippedLarge: boolean
} {
  const stat = fs.statSync(filePath)
  const fileSize = stat.size
  const mtimeMs = stat.mtimeMs
  if (!stat.isFile() || fileSize <= 0) {
    return { lines: [], fileSize: 0, mtimeMs, skippedLarge: false }
  }
  if (fileSize > MAX_SYNC_ZSTD_BYTES || typeof zlib.zstdDecompressSync !== 'function') {
    return { lines: [], fileSize, mtimeMs, skippedLarge: fileSize > MAX_SYNC_ZSTD_BYTES }
  }
  const compressed = fs.readFileSync(filePath)
  const decompressed = zlib.zstdDecompressSync(compressed)
  const lines: string[] = []
  const carry = { chunks: [] as Buffer[], bytes: 0, dropping: false }
  pushLinesFromChunkBuffer(decompressed, carry, lines)
  flushRemainingCarryLine(carry, lines)
  return { lines, fileSize, mtimeMs, skippedLarge: false }
}

/**
 * Streams a `.jsonl.zst` transcript through `zlib.createZstdDecompress()` in bounded chunks so
 * multi-hundred-MB compressed archives never spike V8 heap or block the event loop.
 */
export async function streamZstdJsonlFile(
  filePath: string,
  onBatch: (lines: string[]) => void,
  shouldStop?: () => boolean
): Promise<{ fileSize: number; mtimeMs: number; lineCount: number; aborted: boolean } | null> {
  if (typeof zlib.createZstdDecompress !== 'function') {
    const sync = readCompleteZstdJsonlFile(filePath)
    if (sync.lines.length > 0) onBatch(sync.lines)
    return { fileSize: sync.fileSize, mtimeMs: sync.mtimeMs, lineCount: sync.lines.length, aborted: false }
  }
  let stat: fs.Stats
  try {
    stat = fs.statSync(filePath)
  } catch {
    return null
  }
  if (!stat.isFile() || stat.size <= 0) {
    return { fileSize: 0, mtimeMs: stat.mtimeMs, lineCount: 0, aborted: false }
  }
  const fileSize = stat.size
  const mtimeMs = stat.mtimeMs

  return new Promise((resolve) => {
    const carry = { chunks: [] as Buffer[], bytes: 0, dropping: false }
    let pending: string[] = []
    let lineCount = 0
    let settled = false
    let aborted = false

    const src = fs.createReadStream(filePath, { highWaterMark: 256 * 1024 })
    const zstd = zlib.createZstdDecompress()

    const finish = (ok: boolean): void => {
      if (settled) return
      settled = true
      if (!ok) {
        resolve(null)
        return
      }
      resolve({ fileSize, mtimeMs, lineCount, aborted })
    }

    const cancel = (): void => {
      aborted = true
      try { src.destroy() } catch { /* ignore */ }
      try { zstd.destroy() } catch { /* ignore */ }
      finish(true)
    }

    src.on('error', () => {
      if (!aborted) finish(false)
    })
    zstd.on('error', () => {
      if (!aborted) finish(false)
    })

    zstd.on('data', (rawChunk: unknown) => {
      if (settled) return
      if (shouldStop?.()) {
        cancel()
        return
      }
      const chunk = rawChunk as Buffer
      pushLinesFromChunkBuffer(chunk, carry, pending)
      if (pending.length >= ZSTD_LINE_BATCH_SIZE) {
        lineCount += pending.length
        const batch = pending
        pending = []
        onBatch(batch)
      }
    })

    zstd.on('end', () => {
      if (settled) return
      if (shouldStop?.()) {
        cancel()
        return
      }
      flushRemainingCarryLine(carry, pending)
      if (pending.length > 0) {
        lineCount += pending.length
        onBatch(pending)
        pending = []
      }
      finish(true)
    })

    src.pipe(zstd)
  })
}

/**
 * Reads newly appended complete UTF-8 lines starting at `fromOffset` up to the last `\n` byte
 * using bounded 2 MiB windows so huge transcript files never cause V8 heap spikes.
 * If the trailing line has no `\n` yet (active streaming write), `nextOffset` stops right before
 * that incomplete line so the next poll reads it whole without JSON parse failures or lost data.
 */
export function readCompleteJsonlChunk(
  filePath: string,
  fromOffset: number,
  maxBytesPerCall?: number
): {
  lines: string[]
  nextOffset: number
  fileSize: number
  mtimeMs: number
  hasMore: boolean
  truncated: boolean
} {
  const fd = fs.openSync(filePath, 'r')
  try {
    const stat = fs.fstatSync(fd)
    const fileSize = stat.size
    const mtimeMs = stat.mtimeMs
    if (!stat.isFile()) {
      return { lines: [], nextOffset: 0, fileSize: 0, mtimeMs, hasMore: false, truncated: false }
    }

    // Handle file truncation or replacement using the live fstat size
    const truncated = fromOffset > fileSize
    const startOffset = truncated || fromOffset < 0 ? 0 : fromOffset
    if (fileSize === startOffset) {
      return { lines: [], nextOffset: startOffset, fileSize, mtimeMs, hasMore: false, truncated }
    }

    const byteBudget =
      typeof maxBytesPerCall === 'number' && Number.isFinite(maxBytesPerCall) && maxBytesPerCall > 0
        ? Math.floor(maxBytesPerCall)
        : null

    const windowCap =
      byteBudget !== null ? Math.min(STREAM_WINDOW_BYTES, Math.max(4096, byteBudget)) : STREAM_WINDOW_BYTES
    const windowBuf = Buffer.allocUnsafe(Math.min(windowCap, fileSize - startOffset))
    const lines: string[] = []
    let cursor = startOffset
    let lineStartOffset = startOffset
    let carryChunks: Buffer[] = []
    let carryBytes = 0
    let droppingOversizedLine = false
    let stopEarly = false

    while (cursor < fileSize) {
      const toRead = Math.min(windowBuf.length, fileSize - cursor)
      const bytesRead = fs.readSync(fd, windowBuf, 0, toRead, cursor)
      if (bytesRead <= 0) break

      let sliceStart = 0
      for (let i = 0; i < bytesRead; i++) {
        if (windowBuf[i] === 0x0a) {
          if (!droppingOversizedLine) {
            const tail = windowBuf.subarray(sliceStart, i)
            const fullLine =
              carryChunks.length === 0
                ? tail.toString('utf8')
                : Buffer.concat([...carryChunks, tail], carryBytes + tail.length).toString('utf8')
            const trimmed = fullLine.trim()
            if (trimmed) lines.push(trimmed)
          }
          carryChunks = []
          carryBytes = 0
          droppingOversizedLine = false
          sliceStart = i + 1
          lineStartOffset = cursor + sliceStart
          if (byteBudget !== null && lineStartOffset - startOffset >= byteBudget) {
            stopEarly = true
            break
          }
        }
      }

      if (stopEarly) break

      if (sliceStart < bytesRead) {
        const rem = windowBuf.subarray(sliceStart, bytesRead)
        if (!droppingOversizedLine) {
          if (carryBytes + rem.length > MAX_SINGLE_LINE_BYTES) {
            carryChunks = []
            carryBytes = 0
            droppingOversizedLine = true
          } else {
            carryChunks.push(Buffer.from(rem))
            carryBytes += rem.length
          }
        }
      }

      cursor += bytesRead
    }

    return {
      lines,
      nextOffset: lineStartOffset,
      fileSize,
      mtimeMs,
      hasMore: stopEarly && lineStartOffset < fileSize,
      truncated
    }
  } finally {
    fs.closeSync(fd)
  }
}

function parseIsoMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw > 1e12 ? raw : raw * 1000
  }
  if (typeof raw === 'string' && raw.trim()) {
    const ms = Date.parse(raw)
    if (Number.isFinite(ms) && ms > 0) return ms
  }
  return null
}

const MAX_REALISTIC_TPS = 450

function computeValidDurationAndTps(
  startMs: number | null,
  endMs: number,
  generatedTokens: number,
  minDurationSec = 0.2
): { durationSec: number | null; tps: number | null } {
  if (!startMs || endMs <= startMs || generatedTokens <= 0) {
    return { durationSec: null, tps: null }
  }
  const deltaSec = (endMs - startMs) / 1000
  // Filter sub-threshold metadata/quantization noise and >10min idle gaps
  if (deltaSec < minDurationSec || deltaSec > 600) {
    return { durationSec: null, tps: null }
  }
  const tps = generatedTokens / deltaSec
  if (!Number.isFinite(tps) || tps <= 0 || tps > MAX_REALISTIC_TPS) {
    return { durationSec: null, tps: null }
  }
  return { durationSec: deltaSec, tps }
}

function sanitizePromptPreview(raw: string): string | null {
  let s = raw
  // Unwrap Antigravity <USER_REQUEST>...</USER_REQUEST>
  const match = s.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i)
  if (match) {
    s = match[1]
  }
  // If this is an Orca handover continuation prompt, surface the original session title
  if (s.includes('Continue work from the prior Orca session')) {
    const sessMatch = s.match(/Session:\s*([^\r\n]+)/)
    if (sessMatch?.[1]?.trim()) {
      s = sessMatch[1].trim()
    }
  }
  // Strip XML-like system tags
  s = s.replace(/<[^>]+>/g, ' ')
  s = s.replace(/\s+/g, ' ').trim()
  if (!s) return null
  return s.length > 88 ? `${s.slice(0, 85)}…` : s
}

function extractMessageText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const parts: string[] = []
    for (const part of content) {
      if (typeof part === 'string') {
        parts.push(part)
      } else if (part && typeof part === 'object') {
        const text =
          (part as { text?: unknown; input_text?: unknown }).text ??
          (part as { input_text?: unknown }).input_text
        if (typeof text === 'string') parts.push(text)
      }
    }
    return parts.join(' ')
  }
  return ''
}

function isInternalHelperPromptText(text: string): boolean {
  if (!text) return false
  return (
    text.includes("Name this chat from the user's first request.") ||
    text.includes('You are generating a single git commit message.') ||
    text.includes('Return only the commit message text.')
  )
}

export function hasOrcaPromptMarker(text: string): boolean {
  if (!text) return false
  return (
    text.includes('[Orca:') ||
    text.includes('ORCA_SESSION_ID:') ||
    text.includes('Your Orca session ID is:') ||
    text.includes('You are working inside Orca, a multi-agent IDE.') ||
    text.includes('Continue work from the prior Orca session') ||
    text.includes('<orca_handoff>') ||
    text.includes('/Applications/Orca.app/Contents/Resources/native-chat-visuals/') ||
    text.includes('Orca can show a chart, diagram, table, report or mockup inline in this chat')
  )
}

export function cleanProvenanceToken(raw: unknown, maxLen = 128): string | undefined {
  if (typeof raw !== 'string') return undefined
  const cleaned = raw.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!cleaned) return undefined
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned
}

function ensureProvenanceSignals(state: SessionTranscriptState): SessionProvenanceSignals {
  if (!state.provenanceSignals) state.provenanceSignals = {}
  return state.provenanceSignals
}

function touchTimestamps(state: SessionTranscriptState, tsMs: number | null): void {
  if (!tsMs) return
  if (state.createdAtMs === 0 || tsMs < state.createdAtMs) {
    state.createdAtMs = tsMs
  }
  if (tsMs > state.updatedAtMs) {
    state.updatedAtMs = tsMs
  }
}

function recordReasoningLevel(state: SessionTranscriptState, raw: unknown): void {
  const level = normalizeReasoningLevel(raw)
  if (!level) return
  const existingIdx = state.reasoningLevels.indexOf(level)
  if (existingIdx !== -1) {
    if (existingIdx === state.reasoningLevels.length - 1) return
    state.reasoningLevels.splice(existingIdx, 1)
  }
  state.reasoningLevels.push(level)
}

function recordReasoningLevelFromObject(state: SessionTranscriptState, obj: Record<string, unknown>): void {
  const nestedReasoning = obj.reasoning && typeof obj.reasoning === 'object'
    ? (obj.reasoning as Record<string, unknown>)
    : null
  const threadSettings = obj.thread_settings && typeof obj.thread_settings === 'object'
    ? (obj.thread_settings as Record<string, unknown>)
    : null
  recordReasoningLevel(
    state,
    obj.reasoning_effort ??
      obj.effort ??
      obj.thinking_level ??
      obj.thinkingLevel ??
      nestedReasoning?.effort ??
      threadSettings?.reasoning_effort
  )
}

const RAW_UUID_PATTERN =
  /^\{?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}?$|^[0-9a-f]{32}$/i

function cleanNonEmptyString(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return trimmed ? trimmed : undefined
}

/**
 * Normalizes a subagent name or role label, discarding empty strings and raw UUID-like values.
 */
export function cleanSubagentLabel(raw: unknown): string | null {
  const cleaned = cleanNonEmptyString(raw)
  if (!cleaned || RAW_UUID_PATTERN.test(cleaned)) return null
  return cleaned
}

function setBoundedMapEntry<K, V>(map: Map<K, V>, key: K, value: V, maxEntries = 512): void {
  if (!map.has(key) && map.size >= maxEntries) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(key, value)
}

function deriveCodexSubagentRole(rawRole: unknown, rawPath: unknown): string | null {
  const role = cleanSubagentLabel(rawRole)
  if (role && role.toLowerCase() !== 'default') {
    return role
  }
  const rawPathStr = cleanNonEmptyString(rawPath)
  if (rawPathStr) {
    const normalized = rawPathStr.replace(/\\/g, '/').replace(/\/+$/, '')
    if (normalized && normalized !== '/root' && normalized !== 'root') {
      const base = path.posix.basename(normalized).trim()
      if (base && base !== '.' && base !== '..' && base !== '/' && !RAW_UUID_PATTERN.test(base)) {
        return base
      }
    }
  }
  return null
}

function recordClaudeSpawnedToolUses(
  state: SessionTranscriptState,
  assistantUuid: string,
  content: unknown
): void {
  if (!Array.isArray(content)) return
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    const b = block as { type?: unknown; id?: unknown; name?: unknown; input?: unknown }
    if (b.type !== 'tool_use') continue
    const toolName = String(b.name || '')
    if (toolName !== 'Task' && toolName !== 'Agent') continue

    const input = b.input && typeof b.input === 'object'
      ? (b.input as Record<string, unknown>)
      : {}
    const meta: SpawnedSubagentMeta = {}
    const name = cleanSubagentLabel(input.name)
    const role = cleanSubagentLabel(input.subagent_type ?? input.subagentType)
    const description = cleanNonEmptyString(input.description)
    if (name) meta.name = name
    if (role) meta.role = role
    if (description) meta.description = description

    const toolUseId = cleanNonEmptyString(b.id)
    if (toolUseId) {
      state.claudePendingSubagentCalls ??= new Map()
      setBoundedMapEntry(state.claudePendingSubagentCalls, toolUseId, meta)
    }
    if (assistantUuid) {
      state.claudePendingSubagentByAssistantUuid ??= new Map()
      const list = state.claudePendingSubagentByAssistantUuid.get(assistantUuid) ?? []
      list.push(meta)
      setBoundedMapEntry(state.claudePendingSubagentByAssistantUuid, assistantUuid, list)
    }
  }
}

function recordClaudeToolUseResult(
  state: SessionTranscriptState,
  obj: Record<string, unknown>,
  msgContent: unknown
): void {
  const rawTur = obj.toolUseResult
  if (!rawTur || typeof rawTur !== 'object' || Array.isArray(rawTur)) return
  const tur = rawTur as Record<string, unknown>
  const agentId = cleanNonEmptyString(tur.agentId ?? tur.agent_id)
  if (!agentId) return

  let toolUseId: string | undefined
  if (Array.isArray(msgContent)) {
    for (const block of msgContent) {
      if (!block || typeof block !== 'object') continue
      const b = block as { type?: unknown; tool_use_id?: unknown }
      const candidate = cleanNonEmptyString(b.tool_use_id)
      if (!candidate) continue
      if (b.type === 'tool_result' && state.claudePendingSubagentCalls?.has(candidate)) {
        toolUseId = candidate
        break
      }
      if (!toolUseId) toolUseId = candidate
    }
  }
  if (!toolUseId) {
    toolUseId = cleanNonEmptyString(
      obj.toolUseID ?? obj.tool_use_id ?? tur.toolUseId ?? tur.tool_use_id
    )
  }

  let callMeta: SpawnedSubagentMeta | undefined
  if (toolUseId && state.claudePendingSubagentCalls?.has(toolUseId)) {
    callMeta = state.claudePendingSubagentCalls.get(toolUseId)
    state.claudePendingSubagentCalls.delete(toolUseId)
  } else {
    const sourceAssistantUuid = cleanNonEmptyString(obj.sourceToolAssistantUUID)
    const pendingList = sourceAssistantUuid
      ? state.claudePendingSubagentByAssistantUuid?.get(sourceAssistantUuid)
      : undefined
    if (pendingList && pendingList.length > 0) {
      callMeta = pendingList.shift()
      if (pendingList.length === 0 && sourceAssistantUuid) {
        state.claudePendingSubagentByAssistantUuid?.delete(sourceAssistantUuid)
      }
    }
  }

  const name = callMeta?.name ?? cleanSubagentLabel(tur.name) ?? undefined
  const role =
    callMeta?.role ??
    cleanSubagentLabel(tur.subagent_type ?? tur.subagentType ?? tur.agentType) ??
    undefined
  const description = callMeta?.description ?? cleanNonEmptyString(tur.description)

  state.spawnedSubagentsByAgentId ??= {}
  const merged: SpawnedSubagentMeta = {
    ...(state.spawnedSubagentsByAgentId[agentId] ?? {})
  }
  if (name) merged.name = name
  if (role) merged.role = role
  if (description) merged.description = description
  state.spawnedSubagentsByAgentId[agentId] = merged
}

/**
 * Parses lines from a Claude Code `~/.claude/projects/.../*.jsonl` session transcript.
 */
export function applyClaudeLines(state: SessionTranscriptState, lines: string[]): void {
  for (const line of lines) {
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }

    const tsMs = parseIsoMs(obj.timestamp)
    touchTimestamps(state, tsMs)

    const uuid = typeof obj.uuid === 'string' ? obj.uuid.trim() : ''
    if (uuid && !state.messageUuids.includes(uuid) && state.messageUuids.length < 512) {
      state.messageUuids.push(uuid)
    }
    if (obj.isSidechain === true) {
      state.isSubagent = true
      const parentUuid = typeof obj.parentUuid === 'string' ? obj.parentUuid.trim() : ''
      if (parentUuid) state.parentMessageUuid = parentUuid
    }
    const lineAgentId = cleanNonEmptyString(obj.agentId)
    if (lineAgentId && !state.subagentId) {
      state.subagentId = lineAgentId
    }
    if (state.isSubagent && !state.parentSessionId) {
      const lineSessionId = cleanNonEmptyString(obj.sessionId)
      if (lineSessionId && lineSessionId !== state.sessionId) {
        state.parentSessionId = lineSessionId
      }
    }

    if (typeof obj.cwd === 'string' && obj.cwd.trim()) {
      state.cwd = obj.cwd.trim()
    }
    if (typeof obj.customTitle === 'string' && obj.customTitle.trim()) {
      const renamed = obj.customTitle.trim()
      state.cliCustomTitle = renamed
      state.titleHint = renamed
    }

    const lineEntrypoint = cleanProvenanceToken(obj.entrypoint)
    if (lineEntrypoint && !state.provenanceSignals?.entrypoint) {
      ensureProvenanceSignals(state).entrypoint = lineEntrypoint
    }
    const lineOriginator = cleanProvenanceToken(obj.originator)
    if (lineOriginator && !state.provenanceSignals?.originator) {
      ensureProvenanceSignals(state).originator = lineOriginator
    }
    const lineSource = cleanProvenanceToken(obj.source)
    if (lineSource && !state.provenanceSignals?.source) {
      ensureProvenanceSignals(state).source = lineSource
    }
    if (
      !state.provenanceSignals?.orcaMarker &&
      obj.type === 'queue-operation' &&
      typeof obj.content === 'string' &&
      hasOrcaPromptMarker(obj.content)
    ) {
      ensureProvenanceSignals(state).orcaMarker = true
    }

    const entryType = obj.type
    if (entryType === 'api-request') {
      const params = obj.params as
        | { model?: unknown; output_config?: { effort?: unknown }; effort?: unknown }
        | undefined
      if (typeof params?.model === 'string' && params.model !== '<synthetic>') {
        state.latestModel = params.model
      }
      recordReasoningLevel(state, params?.output_config?.effort ?? params?.effort)
      if (tsMs) {
        state.lastInferenceStartMs = tsMs
      }
      state.lastEventState = 'working'
      continue
    }

    if (entryType === 'user') {
      if (tsMs) {
        state.lastInferenceStartMs = tsMs
      }
      const msg = obj.message as { content?: unknown } | undefined
      recordClaudeToolUseResult(state, obj, msg?.content)
      const rawText = extractMessageText(msg?.content)
      if (!state.provenanceSignals?.orcaMarker && hasOrcaPromptMarker(rawText)) {
        ensureProvenanceSignals(state).orcaMarker = true
      }
      if (state.turnsByKey.size === 0 && isInternalHelperPromptText(rawText)) {
        state.isInternalHelper = true
      }
      if (!state.titleHint && rawText) {
        const preview = sanitizePromptPreview(rawText)
        if (preview) state.titleHint = preview
      }
      state.lastEventState = 'working'
      continue
    }

    if (entryType === 'assistant') {
      const msg = obj.message as {
        id?: unknown
        model?: unknown
        stop_reason?: unknown
        content?: unknown
        usage?: Record<string, unknown>
      } | null
      if (!msg || typeof msg !== 'object') continue

      const model = typeof msg.model === 'string' ? msg.model : null
      if (model === '<synthetic>') continue
      if (model) state.latestModel = model
      recordReasoningLevel(state, model?.match(/\(([^)]+)\)\s*$/)?.[1])
      recordClaudeSpawnedToolUses(state, uuid, msg.content)

      const stopReason = typeof msg.stop_reason === 'string' ? msg.stop_reason : null
      if (stopReason === 'end_turn' || stopReason === 'stop_sequence' || stopReason === 'max_tokens') {
        state.lastEventState = 'done'
      } else {
        const blocks = Array.isArray(msg.content) ? msg.content : []
        const hasInteractiveQuestion = blocks.some((b) => {
          if (!b || typeof b !== 'object') return false
          const name = String((b as { name?: unknown }).name || '')
          return name === 'AskUserQuestion' || name === 'ExitPlanMode'
        })
        state.lastEventState = hasInteractiveQuestion ? 'waiting' : 'working'
      }

      const usage = msg.usage
      if (!usage || typeof usage !== 'object') continue

      const input = Math.max(0, Number(usage.input_tokens) || 0)
      const output = Math.max(0, Number(usage.output_tokens) || 0)
      const cacheRead = Math.max(0, Number(usage.cache_read_input_tokens) || 0)
      const cacheWrite = Math.max(0, Number(usage.cache_creation_input_tokens) || 0)
      const total = input + output + cacheRead + cacheWrite
      if (total <= 0) continue

      const endMs = tsMs ?? (state.updatedAtMs || Date.now())
      const turnKey =
        typeof msg.id === 'string' && msg.id
          ? msg.id
          : typeof obj.uuid === 'string' && obj.uuid
            ? obj.uuid
            : `claude-${state.turnsByKey.size}-${endMs}`

      // Persist the original request start timestamp per `turnKey` across multi-poll streaming chunks
      let inferredStartMs = state.turnStartMs.get(turnKey) ?? null
      if (inferredStartMs === null && state.lastInferenceStartMs !== null) {
        inferredStartMs = state.lastInferenceStartMs
        if (state.turnStartMs.size >= 64) {
          const oldestKey = state.turnStartMs.keys().next().value
          if (oldestKey !== undefined) state.turnStartMs.delete(oldestKey)
        }
        state.turnStartMs.set(turnKey, inferredStartMs)
      }

      const { durationSec, tps } = computeValidDurationAndTps(inferredStartMs, endMs, output)
      const explicitCost =
        typeof obj.costUSD === 'number' && obj.costUSD > 0 ? obj.costUSD : null

      state.turnsByKey.set(turnKey, {
        turnKey,
        timestampMs: endMs,
        input,
        output,
        reasoning: 0,
        cacheRead,
        cacheWrite,
        total,
        durationSec,
        tps,
        model: model || state.latestModel,
        explicitCostUsd: explicitCost
      })

      // Next tool loop starts from this completion unless overridden by a user/api-request event
      state.lastInferenceStartMs = endMs
    }
  }
}

/**
 * Parses lines from a Codex `~/.codex/sessions/.../*.jsonl` rollout transcript.
 */
export function applyCodexLines(state: SessionTranscriptState, lines: string[]): void {
  for (const line of lines) {
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }

    const topType = obj.type
    const payload = (obj.payload && typeof obj.payload === 'object'
      ? obj.payload
      : {}) as Record<string, unknown>
    const metaId = topType === 'session_meta'
      ? cleanNonEmptyString(payload.id) ?? cleanNonEmptyString(payload.session_id)
      : undefined
    // Forked rollouts can include the parent's session header after their own.
    if (metaId && state.isSubagent && metaId === state.parentSessionId) continue

    const tsMs = parseIsoMs(obj.timestamp)
    touchTimestamps(state, tsMs)
    recordReasoningLevelFromObject(state, obj)
    recordReasoningLevelFromObject(state, payload)

    if (topType === 'session_meta') {
      if (typeof payload.cwd === 'string' && payload.cwd.trim()) {
        state.cwd = payload.cwd.trim()
      }
      if (metaId) state.sessionId = metaId
      const rawOriginator = cleanProvenanceToken(payload.originator)
      if (rawOriginator && !state.provenanceSignals?.originator) {
        ensureProvenanceSignals(state).originator = rawOriginator
      }
      const rawPromptSource = cleanProvenanceToken(payload.prompt_source ?? payload.promptSource)
      if (rawPromptSource && !state.provenanceSignals?.promptSource) {
        ensureProvenanceSignals(state).promptSource = rawPromptSource
      }
      const rawTurnOrigin = cleanProvenanceToken(payload.turn_origin ?? payload.turnOrigin)
      if (rawTurnOrigin && !state.provenanceSignals?.turnOrigin) {
        ensureProvenanceSignals(state).turnOrigin = rawTurnOrigin
      }
      const source = payload.source as
        | { kind?: unknown; subagent?: unknown }
        | string
        | undefined
      const sourceKind =
        typeof source === 'string'
          ? source
          : source && typeof source === 'object' && typeof source.kind === 'string'
            ? source.kind
            : ''
      const rawSource =
        cleanProvenanceToken(sourceKind) ??
        (source && typeof source === 'object' && 'subagent' in source && Boolean(source.subagent)
          ? 'subagent'
          : undefined)
      if (rawSource && !state.provenanceSignals?.source) {
        ensureProvenanceSignals(state).source = rawSource
      }
      const subagent = source && typeof source === 'object' ? source.subagent : null
      const subagentRecord =
        subagent && typeof subagent === 'object' ? (subagent as Record<string, unknown>) : null
      const threadSpawn =
        subagentRecord?.thread_spawn && typeof subagentRecord.thread_spawn === 'object'
          ? (subagentRecord.thread_spawn as Record<string, unknown>)
          : null

      if (sourceKind === 'memory_consolidation' || sourceKind === 'guardian_review') {
        state.isInternalHelper = true
      } else if (
        sourceKind === 'subagent' ||
        (source && typeof source === 'object' && 'subagent' in source && Boolean(source.subagent))
      ) {
        state.isSubagent = true
        if (subagentRecord) {
          const parentId =
            subagentRecord.parent_thread_id ??
            subagentRecord.parent_id ??
            subagentRecord.parentThreadId ??
            subagentRecord.parentId ??
            threadSpawn?.parent_thread_id ??
            threadSpawn?.parent_id ??
            threadSpawn?.parentThreadId ??
            threadSpawn?.parentId
          if (typeof parentId === 'string' && parentId.trim()) {
            state.parentSessionId = parentId.trim()
          }
        }
      }
      if (!state.isInternalHelper) {
        const subagentName =
          cleanSubagentLabel(payload.agent_nickname) ??
          cleanSubagentLabel(threadSpawn?.agent_nickname) ??
          cleanSubagentLabel(subagentRecord?.agent_nickname)
        if (subagentName) state.subagentName = subagentName

        const rawRole = [
          cleanSubagentLabel(payload.agent_role),
          cleanSubagentLabel(threadSpawn?.agent_role),
          cleanSubagentLabel(subagentRecord?.agent_role)
        ].find((r) => r && r.toLowerCase() !== 'default')
        const rawPath =
          cleanNonEmptyString(payload.agent_path) ??
          cleanNonEmptyString(threadSpawn?.agent_path) ??
          cleanNonEmptyString(subagentRecord?.agent_path)
        const subagentRole = deriveCodexSubagentRole(rawRole, rawPath)
        if (subagentRole) state.subagentRole = subagentRole
      }
      continue
    }

    if (topType === 'turn_context') {
      if (typeof payload.cwd === 'string' && payload.cwd.trim()) {
        state.cwd = payload.cwd.trim()
      }
      if (typeof payload.model === 'string' && payload.model.trim()) {
        state.latestModel = payload.model.trim()
      }
      if (tsMs) state.lastInferenceStartMs = tsMs
      continue
    }

    if (topType === 'response_item') {
      if (payload.type === 'message' && payload.role === 'user') {
        const text = extractMessageText(payload.content)
        if (!state.provenanceSignals?.orcaMarker && hasOrcaPromptMarker(text)) {
          ensureProvenanceSignals(state).orcaMarker = true
        }
        if (state.turnsByKey.size === 0 && isInternalHelperPromptText(text)) {
          state.isInternalHelper = true
        }
        // Skip system/developer injected instructions
        if (
          !state.titleHint &&
          text &&
          !text.startsWith('# AGENTS.md') &&
          !text.startsWith('<environment_context>')
        ) {
          const preview = sanitizePromptPreview(text)
          if (preview) state.titleHint = preview
        }
        state.lastEventState = 'working'
      } else if (payload.type === 'message' && payload.role === 'assistant') {
        if (payload.phase === 'final_answer') {
          state.lastEventState = 'done'
        }
      } else if (payload.type === 'function_call') {
        const fnName = String(payload.name || '')
        state.lastEventState = fnName === 'request_user_input' ? 'waiting' : 'working'
      } else if (payload.type === 'function_call_output') {
        if (tsMs) state.lastInferenceStartMs = tsMs
        state.lastEventState = 'working'
      }
      continue
    }

    if (topType === 'event_msg') {
      const evType = payload.type
      if (evType === 'task_complete' || evType === 'turn_aborted') {
        state.lastEventState = 'done'
        continue
      }
      if (evType === 'agent_message' && payload.phase === 'final_answer') {
        state.lastEventState = 'done'
        continue
      }
      if (evType === 'task_started' || evType === 'user_message') {
        if (tsMs) state.lastInferenceStartMs = tsMs
        if (evType === 'user_message' && typeof payload.message === 'string') {
          if (!state.provenanceSignals?.orcaMarker && hasOrcaPromptMarker(payload.message)) {
            ensureProvenanceSignals(state).orcaMarker = true
          }
          if (state.turnsByKey.size === 0 && isInternalHelperPromptText(payload.message)) {
            state.isInternalHelper = true
          }
          if (!state.titleHint) {
            const preview = sanitizePromptPreview(payload.message)
            if (preview) state.titleHint = preview
          }
        }
        state.lastEventState = 'working'
        continue
      }

      if (evType === 'token_count') {
        const info = payload.info as Record<string, unknown> | null
        if (!info || typeof info !== 'object') continue

        const totalUsage = info.total_token_usage as Record<string, unknown> | undefined
        const cumulativeTotal = Number(totalUsage?.total_tokens)
        if (Number.isFinite(cumulativeTotal) && cumulativeTotal > 0) {
          // Deduplicate consecutive identical token_count heartbeats
          if (state.lastCodexCumulativeTotal === cumulativeTotal) {
            continue
          }
          state.lastCodexCumulativeTotal = cumulativeTotal
        }

        const last = info.last_token_usage as Record<string, unknown> | undefined
        if (!last || typeof last !== 'object') continue

        const rawInput = Math.max(0, Number(last.input_tokens) || 0)
        const cacheRead = Math.max(0, Number(last.cached_input_tokens) || 0)
        const cacheWrite = Math.max(0, Number(last.cache_write_input_tokens) || 0)
        // In OpenAI / Codex `input_tokens` includes `cached_input_tokens`! Subtract so we never double-count tokens or cost!
        const uncachedInput = Math.max(0, rawInput - cacheRead)

        const rawOutput = Math.max(0, Number(last.output_tokens) || 0)
        const reasoning = Math.max(0, Number(last.reasoning_output_tokens) || 0)
        const includesReasoning = info.last_usage_includes_reasoning !== false
        const nonReasoningOutput = includesReasoning ? Math.max(0, rawOutput - reasoning) : rawOutput
        const generatedOut = nonReasoningOutput + reasoning

        const total = uncachedInput + cacheRead + cacheWrite + generatedOut
        if (total <= 0) continue

        const endMs = tsMs ?? (state.updatedAtMs || Date.now())
        const { durationSec, tps } = computeValidDurationAndTps(
          state.lastInferenceStartMs,
          endMs,
          generatedOut
        )

        const turnKey = `codex-${Number.isFinite(cumulativeTotal) ? cumulativeTotal : `${state.turnsByKey.size}-${endMs}`}`
        state.turnsByKey.set(turnKey, {
          turnKey,
          timestampMs: endMs,
          input: uncachedInput,
          output: nonReasoningOutput,
          reasoning,
          cacheRead,
          cacheWrite,
          total,
          durationSec,
          tps,
          model: state.latestModel,
          explicitCostUsd: null
        })

        state.lastInferenceStartMs = endMs
      }
    }
  }
}

const MAX_ACTIVE_BACKGROUND_TASKS = 32
const MAX_BACKGROUND_TASK_LABEL_LEN = 160
const MAX_BACKGROUND_TASK_LABEL_RAW_LEN = 4096

function formatBackgroundTaskLabel(
  raw: string | null | undefined,
  fallbackTaskId: string
): string {
  let label = typeof raw === 'string' ? raw.slice(0, MAX_BACKGROUND_TASK_LABEL_RAW_LEN) : ''
  label = label.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (
    (label.startsWith('"') && label.endsWith('"')) ||
    (label.startsWith("'") && label.endsWith("'"))
  ) {
    label = label.slice(1, -1).trim()
  }
  if (label.includes('agy-sessions')) {
    label = label.replace(
      /(?:\/Users\/[^/\s"'`]+(?:\/Library\/Application Support)?|\/home\/[^/\s"'`]+|[A-Za-z]:[\\/]Users[\\/][^\\/\s"'`]+(?:[\\/]AppData[\\/](?:Roaming|Local))?)(?:[\\/][^\\/\s"'`]+){0,8}[\\/]agy-sessions[\\/][^\\/\s"'`]+[\\/]brain[\\/][^\\/\s"'`]+[\\/]scratch[\\/]/g,
      'scratch/'
    )
  }
  if (label.includes('antigravity-cli')) {
    label = label.replace(
      /(?:\/Users\/[^/\s"'`]+|\/home\/[^/\s"'`]+|[A-Za-z]:[\\/]Users[\\/][^\\/\s"'`]+)[\\/]\.gemini[\\/]antigravity-cli[\\/](?:sessions[\\/][^\\/\s"'`]+[\\/])?brain[\\/][^\\/\s"'`]+[\\/]scratch[\\/]/g,
      'scratch/'
    )
  }
  if (!label) {
    const slashIdx = fallbackTaskId.lastIndexOf('/')
    label = slashIdx >= 0 ? fallbackTaskId.slice(slashIdx + 1) : fallbackTaskId
  }
  if (label.length > MAX_BACKGROUND_TASK_LABEL_LEN) {
    return `${label.slice(0, MAX_BACKGROUND_TASK_LABEL_LEN - 1)}…`
  }
  return label
}

function extractAntigravityTaskDescription(content: string): string | null {
  const lines = content.split(/\r?\n/)
  const startIdx = lines.findIndex((l) => /^Task Description:\s*/i.test(l))
  if (startIdx === -1) return null
  const parts: string[] = [lines[startIdx].replace(/^Task Description:\s*/i, '').trim()]
  for (let i = startIdx + 1; i < Math.min(lines.length, startIdx + 4); i++) {
    const next = lines[i].trim()
    if (
      !next ||
      /^Task logs are available at:/i.test(next) ||
      /^Log output:/i.test(next) ||
      /^YOU MUST TAKE/i.test(next)
    ) {
      break
    }
    parts.push(next)
  }
  const joined = parts.filter(Boolean).join(' ')
  return joined || null
}

function isRecurringCronTaskDescription(desc: string | null): boolean {
  return Boolean(desc && /^Cron:/i.test(desc.trim()))
}

function deleteAntigravityBackgroundTask(state: SessionTranscriptState, taskId: string): void {
  const trimmed = taskId.trim()
  if (!trimmed) return
  state.activeBackgroundTasks?.delete(trimmed)
  if (state.agBgTaskIdByStep) {
    for (const [stepIdx, mappedId] of state.agBgTaskIdByStep.entries()) {
      if (mappedId === trimmed) state.agBgTaskIdByStep.delete(stepIdx)
    }
  }
}

function recordAntigravityRunCommandLabels(
  state: SessionTranscriptState,
  toolCalls: unknown[]
): void {
  for (const tc of toolCalls) {
    if (!tc || typeof tc !== 'object') continue
    const call = tc as { name?: unknown; args?: unknown }
    const name = String(call.name || '')
    if (name !== 'run_command' && !name.endsWith(':run_command')) continue
    const args =
      call.args && typeof call.args === 'object'
        ? (call.args as Record<string, unknown>)
        : null
    const rawLabel =
      cleanNonEmptyString(args?.CommandLine) ?? cleanNonEmptyString(args?.toolSummary)
    if (!rawLabel) continue
    state.agRecentRunCommandLabels ??= []
    if (state.agRecentRunCommandLabels.length >= 8) {
      state.agRecentRunCommandLabels.shift()
    }
    state.agRecentRunCommandLabels.push(rawLabel)
  }
}

function minDurationForAntigravity(startMs: number | null, endMs: number): number {
  if (!startMs) return 0.2
  // Antigravity ISO timestamps are quantized to whole seconds; require >= 2s span when quantized
  // so a 1.05s response crossing a second boundary cannot round to 1.0s and inflate TPS 2x.
  return startMs % 1000 === 0 && endMs % 1000 === 0 ? 2.0 : 0.2
}

/**
 * Parses lines from an Antigravity `.system_generated/logs/transcript.jsonl` file.
 * Note: In Antigravity transcripts, `PLANNER_RESPONSE.created_at` is the step START timestamp
 * (1-second precision) and lines may flush out of `step_index` order (e.g. `step_index + 1` tool
 * call written just before `step_index` `PLANNER_RESPONSE`). We reconcile duration & completion
 * `timestampMs` against the earliest subsequent step (`step_index > k`) or live file flush `mtimeMs`.
 */
export function applyAntigravityLines(state: SessionTranscriptState, lines: string[]): void {
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx]
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }

    const tsMs = parseIsoMs(obj.created_at)
    touchTimestamps(state, tsMs)
    recordReasoningLevelFromObject(state, obj)

    const hasNumericIdx = typeof obj.step_index === 'number' && Number.isFinite(obj.step_index)
    const stepIndex = hasNumericIdx ? (obj.step_index as number) : state.turnsByKey.size
    const stepType = String(obj.type || '')
    const stepStatus = String(obj.status || '')

    if (stepType === 'PLANNER_RESPONSE' && Array.isArray(obj.tool_calls)) {
      recordAntigravityRunCommandLabels(state, obj.tool_calls)
    }

    if (stepIndex >= state.maxAgStepIndex) {
      state.maxAgStepIndex = stepIndex
      if (stepType === 'USER_INPUT') {
        state.lastEventState = 'working'
      } else if (stepType === 'ERROR_MESSAGE' && stepStatus === 'DONE') {
        state.lastEventState = 'done'
      } else if (stepType === 'PLANNER_RESPONSE') {
        const toolCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : []
        const hasAskQuestion = toolCalls.some((tc) => {
          if (!tc || typeof tc !== 'object') return false
          const name = String((tc as { name?: unknown }).name || '')
          return name === 'ask_question' || name.endsWith(':ask_question')
        })
        if (hasAskQuestion) {
          state.lastEventState = 'waiting'
        } else if (
          toolCalls.length === 0 &&
          (stepStatus === 'DONE' || stepStatus === 'ERROR' || stepStatus === 'CANCELED')
        ) {
          state.lastEventState = 'done'
        } else {
          state.lastEventState = 'working'
        }
      } else {
        state.lastEventState = 'working'
      }
    }

    if (hasNumericIdx && tsMs) {
      if (state.agStepCreatedMs.size > 512) {
        const oldestIdx = state.agStepCreatedMs.keys().next().value
        if (oldestIdx !== undefined) state.agStepCreatedMs.delete(oldestIdx)
      }
      state.agStepCreatedMs.set(stepIndex, tsMs)
      // Backfill any preceding PLANNER_RESPONSE turn whose completion timestamp just arrived
      for (let prevIdx = stepIndex - 1; prevIdx >= Math.max(0, stepIndex - 6); prevIdx--) {
        const prevTurn = state.turnsByKey.get(`ag-step-${prevIdx}`)
        const prevStartMs = state.agStepCreatedMs.get(prevIdx) ?? prevTurn?.timestampMs ?? null
        if (prevTurn && prevStartMs !== null && tsMs > prevStartMs) {
          if (prevTurn.tps === null) {
            const genOut = prevTurn.output + prevTurn.reasoning
            const minDur = minDurationForAntigravity(prevStartMs, tsMs)
            const { durationSec, tps } = computeValidDurationAndTps(
              prevStartMs,
              tsMs,
              genOut,
              minDur
            )
            if (durationSec !== null && tps !== null) {
              prevTurn.durationSec = durationSec
              prevTurn.tps = tps
            }
          }
          if (tsMs > prevTurn.timestampMs) {
            prevTurn.timestampMs = tsMs
          }
          break
        }
      }
    }

    if (hasNumericIdx && state.agBgTaskIdByStep?.has(stepIndex) && stepStatus !== 'RUNNING') {
      const mappedId = state.agBgTaskIdByStep.get(stepIndex)
      if (mappedId) deleteAntigravityBackgroundTask(state, mappedId)
    }

    if (stepType === 'GENERIC') {
      const content = typeof obj.content === 'string' ? obj.content : ''
      if (stepStatus === 'RUNNING') {
        const launchMatch = content.match(
          /Tool is running as a background task with task id:\s*([^\s\r\n]+)/i
        )
        if (launchMatch?.[1]) {
          const taskId = launchMatch[1].trim()
          const rawDesc = extractAntigravityTaskDescription(content)
          if (!isRecurringCronTaskDescription(rawDesc)) {
            const fallbackLabel = !rawDesc ? state.agRecentRunCommandLabels?.shift() ?? null : null
            const label = formatBackgroundTaskLabel(rawDesc ?? fallbackLabel, taskId)
            const startedAt = tsMs ?? (state.updatedAtMs || Date.now())
            state.activeBackgroundTasks ??= new Map()
            setBoundedMapEntry(
              state.activeBackgroundTasks,
              taskId,
              { id: taskId, label, startedAt },
              MAX_ACTIVE_BACKGROUND_TASKS
            )
            if (hasNumericIdx) {
              state.agBgTaskIdByStep ??= new Map()
              setBoundedMapEntry(state.agBgTaskIdByStep, stepIndex, taskId, 64)
            }
          }
        }
      } else if (state.activeBackgroundTasks?.size && content) {
        for (const m of content.matchAll(
          /Task:\s*([^\s\r\n]+)[\s\S]{0,120}?Status:\s*(DONE|COMPLETED|ERROR|FAILED|CANCELED|CANCELLED|KILLED|STOPPED)\b/gi
        )) {
          deleteAntigravityBackgroundTask(state, m[1])
        }
        for (const m of content.matchAll(
          /(?:Killed|Canceled|Cancelled|Stopped|Terminated)\s+task(?:\s+id)?[:\s"]+([^\s"',;.\r\n]+)/gi
        )) {
          deleteAntigravityBackgroundTask(state, m[1])
        }
      }
    } else if (stepType === 'SYSTEM_MESSAGE') {
      const content = typeof obj.content === 'string' ? obj.content : ''
      if (!state.provenanceSignals?.orcaMarker && hasOrcaPromptMarker(content)) {
        ensureProvenanceSignals(state).orcaMarker = true
      }
      if (
        /All\s+your\s+(?:subagents\s+and\s+)?background\s+tasks\s+have\s+been\s+(?:stopped|cancel(?:ed|led)|terminated)/i.test(
          content
        )
      ) {
        state.activeBackgroundTasks?.clear()
        state.agBgTaskIdByStep?.clear()
      } else if (state.activeBackgroundTasks?.size && content) {
        for (const m of content.matchAll(
          /Task id\s+"([^"]+)"\s+(?:finished|was cancel(?:ed|led)|cancel(?:ed|led)|failed|stopped|killed|terminated|completed|exited)/gi
        )) {
          deleteAntigravityBackgroundTask(state, m[1])
        }
        for (const m of content.matchAll(
          /task id:\s*([^\s"',;\r\n]+)[^\r\n]{0,120}\b(?:finished|cancel(?:ed|led)|failed|stopped|killed|terminated|completed|exited)\b/gi
        )) {
          if (!/\bstill running\b/i.test(m[0])) {
            deleteAntigravityBackgroundTask(state, m[1])
          }
        }
        const senderMatch = content.match(/\bsender=([^\s\r\n]+)/)
        const senderId = senderMatch?.[1]?.trim()
        if (senderId && state.activeBackgroundTasks.has(senderId)) {
          const tracked = state.activeBackgroundTasks.get(senderId)!
          const bodyIdx = content.indexOf('content=')
          const body = bodyIdx !== -1 ? content.slice(bodyIdx + 'content='.length) : content
          const isStillRunning = /\bstill running\b/i.test(body)
          const isTerminalBody =
            /\b(?:finished|completed|cancel(?:ed|led)|failed|stopped|killed|terminated|exited)\b/i.test(
              body
            )
          const isOneShotTimerFired = /^Timer:/i.test(tracked.label) && !isStillRunning
          if ((!isStillRunning && isTerminalBody) || isOneShotTimerFired) {
            deleteAntigravityBackgroundTask(state, senderId)
          }
        }
      }
    }

    if (stepType === 'USER_INPUT') {
      if (tsMs) state.lastInferenceStartMs = tsMs
      const content = typeof obj.content === 'string' ? obj.content : ''
      const agPromptSource = cleanProvenanceToken(obj.prompt_source ?? obj.promptSource ?? obj.source)
      if (agPromptSource && !state.provenanceSignals?.promptSource) {
        ensureProvenanceSignals(state).promptSource = agPromptSource
      }
      const agTurnOrigin = cleanProvenanceToken(obj.turn_origin ?? obj.turnOrigin)
      if (agTurnOrigin && !state.provenanceSignals?.turnOrigin) {
        ensureProvenanceSignals(state).turnOrigin = agTurnOrigin
      }
      if (!state.provenanceSignals?.orcaMarker && hasOrcaPromptMarker(content)) {
        ensureProvenanceSignals(state).orcaMarker = true
      }
      if (stepIndex === 0 && isInternalHelperPromptText(content)) {
        state.isInternalHelper = true
      }
      if (!state.titleHint && content) {
        const preview = sanitizePromptPreview(content)
        if (preview) state.titleHint = preview
      }
      // Extract workspace hint if present in system metadata or Orca handover header
      if (!state.cwd) {
        const cwdMatch =
          content.match(/Command Working Directory:\s*([^\r\n]+)/) ||
          content.match(/Original working directory:\s*([^\r\n]+)/) ||
          content.match(/Active Workspaces:\s*\r?\n-\s*([^\r\n]+)/)
        if (cwdMatch?.[1]?.trim()) {
          state.cwd = cwdMatch[1].trim()
        }
      }
      continue
    }

    if (stepType === 'PLANNER_RESPONSE') {
      const input = Math.max(0, Number(obj.input_tokens) || 0)
      const cacheRead = Math.max(0, Number(obj.cache_read_tokens) || 0)
      const cacheWrite = Math.max(0, Number(obj.cache_write_tokens) || 0)
      const output = Math.max(0, Number(obj.output_tokens) || 0)
      const reasoning = Math.max(0, Number(obj.thoughts_tokens ?? obj.reasoning_tokens) || 0)
      const total = input + cacheRead + cacheWrite + output + reasoning
      if (total <= 0) continue

      if (typeof obj.model === 'string' && obj.model.trim()) {
        const agModel = obj.model.trim()
        state.latestModel = agModel
        const suffixLevel = agModel.match(/-(minimal|low|medium|high|xhigh|max)$/i)?.[1]
        if (suffixLevel) recordReasoningLevel(state, suffixLevel)
      }
      recordReasoningLevelFromObject(state, obj)

      const startOrTurnMs = tsMs ?? (state.updatedAtMs || Date.now())
      const generatedOut = output + reasoning

      // 1) Prefer completion timestamp from earliest subsequent step (`step_index > stepIndex`)
      let nextStepMs: number | null = null
      if (hasNumericIdx) {
        for (let nextIdx = stepIndex + 1; nextIdx <= stepIndex + 8; nextIdx++) {
          const cand = state.agStepCreatedMs.get(nextIdx)
          if (cand && cand > startOrTurnMs) {
            nextStepMs = cand
            break
          }
        }
      }

      // 2) If this is the trailing step on disk (`lineIdx === lines.length - 1`) and `lastMtimeMs`
      // reflects the actual file flush time of this completed step, use it as completion timestamp!
      const isTrailingStep = lineIdx === lines.length - 1 && stepIndex >= state.maxAgStepIndex
      const liveFlushEndMs =
        nextStepMs === null &&
        isTrailingStep &&
        state.lastMtimeMs > startOrTurnMs &&
        state.lastMtimeMs - startOrTurnMs <= 180_000
          ? Math.round(state.lastMtimeMs)
          : null

      const effectiveEndMs = nextStepMs ?? liveFlushEndMs
      let durationSec: number | null = null
      let tps: number | null = null
      if (effectiveEndMs !== null) {
        const minDur = minDurationForAntigravity(startOrTurnMs, effectiveEndMs)
        const computed = computeValidDurationAndTps(
          startOrTurnMs,
          effectiveEndMs,
          generatedOut,
          minDur
        )
        durationSec = computed.durationSec
        tps = computed.tps
      } else {
        const minDur = minDurationForAntigravity(state.lastInferenceStartMs, startOrTurnMs)
        const computed = computeValidDurationAndTps(
          state.lastInferenceStartMs,
          startOrTurnMs,
          generatedOut,
          minDur
        )
        durationSec = computed.durationSec
        tps = computed.tps
      }

      const completionTimestampMs = effectiveEndMs ?? startOrTurnMs
      touchTimestamps(state, completionTimestampMs)

      const turnKey = `ag-step-${stepIndex}`
      state.turnsByKey.set(turnKey, {
        turnKey,
        timestampMs: completionTimestampMs,
        input,
        output,
        reasoning,
        cacheRead,
        cacheWrite,
        total,
        durationSec,
        tps,
        model: state.latestModel,
        explicitCostUsd: null
      })

      state.lastInferenceStartMs = completionTimestampMs
      continue
    }

    // Tool execution completions mark the start of the next planner inference turn
    if (tsMs) {
      state.lastInferenceStartMs = tsMs
    }
  }
}

function extractGeminiFolderKeyFromPath(filePath: string): string | null {
  const normalized = filePath.replace(/\\/g, '/')
  const match = normalized.match(/\/tmp\/([^/]+)\/chats\/[^/]+$/)
  return match?.[1] ?? null
}

/**
 * Parses a Gemini CLI `session-*.json` chat document (`~/.gemini/tmp/<hash>/chats/session-*.json`).
 */
export function parseGeminiSessionJson(
  filePath: string,
  rawJson: string,
  projectPathMap?: Map<string, string>
): SessionTranscriptState | null {
  let doc: Record<string, unknown>
  try {
    doc = JSON.parse(rawJson) as Record<string, unknown>
  } catch {
    return null
  }

  const sessionId =
    typeof doc.sessionId === 'string' && doc.sessionId.trim()
      ? doc.sessionId.trim()
      : path.basename(filePath, path.extname(filePath))

  const state = createEmptySessionState(sessionId, 'gemini', filePath)

  const docOriginator = cleanProvenanceToken(doc.originator)
  if (docOriginator) ensureProvenanceSignals(state).originator = docOriginator
  const docSource = cleanProvenanceToken(doc.source)
  if (docSource) ensureProvenanceSignals(state).source = docSource
  const docEntrypoint = cleanProvenanceToken(doc.entrypoint)
  if (docEntrypoint) ensureProvenanceSignals(state).entrypoint = docEntrypoint

  if (typeof doc.cwd === 'string' && doc.cwd.trim()) {
    state.cwd = doc.cwd.trim()
  } else if (projectPathMap) {
    const hashCandidates = [
      typeof doc.projectHash === 'string' ? doc.projectHash.trim() : null,
      extractGeminiFolderKeyFromPath(filePath)
    ]
    for (const key of hashCandidates) {
      if (key && projectPathMap.has(key)) {
        state.cwd = projectPathMap.get(key) ?? null
        break
      }
    }
  }

  touchTimestamps(state, parseIsoMs(doc.startTime))
  touchTimestamps(state, parseIsoMs(doc.lastUpdated))

  const messages = Array.isArray(doc.messages) ? doc.messages : []
  let lastStartMs: number | null = state.createdAtMs || null

  for (let idx = 0; idx < messages.length; idx++) {
    const msg = messages[idx] as Record<string, unknown> | null
    if (!msg || typeof msg !== 'object') continue

    const tsMs = parseIsoMs(msg.timestamp)
    touchTimestamps(state, tsMs)

    const role = String(msg.type ?? msg.role ?? '').toLowerCase()
    if (role === 'user') {
      if (tsMs) lastStartMs = tsMs
      const rawText = extractMessageText(msg.content)
      if (!state.provenanceSignals?.orcaMarker && hasOrcaPromptMarker(rawText)) {
        ensureProvenanceSignals(state).orcaMarker = true
      }
      if (state.turnsByKey.size === 0 && isInternalHelperPromptText(rawText)) {
        state.isInternalHelper = true
      }
      if (!state.titleHint && rawText) {
        const preview = sanitizePromptPreview(rawText)
        if (preview) state.titleHint = preview
      }
      state.lastEventState = 'working'
      continue
    }

    if (role === 'gemini' || role === 'model' || role === 'assistant') {
      const model = typeof msg.model === 'string' && msg.model.trim() ? msg.model.trim() : null
      if (model) state.latestModel = model
      recordReasoningLevel(state, model?.match(/\(([^)]+)\)\s*$/)?.[1])
      state.lastEventState = 'done'

      const tok = (msg.tokens ?? msg.usageMetadata ?? msg.usage) as
        | Record<string, unknown>
        | undefined
      if (!tok || typeof tok !== 'object') continue

      const rawInput = Math.max(
        0,
        Number(tok.input ?? tok.promptTokenCount ?? tok.input_tokens) || 0
      )
      const cacheRead = Math.max(
        0,
        Number(tok.cached ?? tok.cachedContentTokenCount ?? tok.cache_read_input_tokens) || 0
      )
      const uncachedInput = rawInput >= cacheRead ? rawInput - cacheRead : rawInput
      const output = Math.max(
        0,
        Number(tok.output ?? tok.candidatesTokenCount ?? tok.output_tokens) || 0
      )
      const reasoning = Math.max(0, Number(tok.thoughts ?? tok.thoughtsTokenCount ?? 0) || 0)
      const total = uncachedInput + cacheRead + output + reasoning
      if (total <= 0) continue

      const endMs = tsMs ?? (state.updatedAtMs || Date.now())
      const explicitDurationMs = Number(msg.durationMs)
      let durationSec: number | null = null
      let tps: number | null = null
      if (Number.isFinite(explicitDurationMs) && explicitDurationMs >= 200) {
        const candDur = explicitDurationMs / 1000
        const candTps = (output + reasoning) / candDur
        if (candDur <= 600 && candTps > 0 && candTps <= MAX_REALISTIC_TPS) {
          durationSec = candDur
          tps = candTps
        }
      } else {
        const computed = computeValidDurationAndTps(lastStartMs, endMs, output + reasoning)
        durationSec = computed.durationSec
        tps = computed.tps
      }

      const turnKey = typeof msg.id === 'string' && msg.id ? msg.id : `gemini-${idx}`
      state.turnsByKey.set(turnKey, {
        turnKey,
        timestampMs: endMs,
        input: uncachedInput,
        output,
        reasoning,
        cacheRead,
        cacheWrite: 0,
        total,
        durationSec,
        tps,
        model: model || state.latestModel,
        explicitCostUsd: null
      })

      lastStartMs = endMs
    }
  }

  return state
}

function normalizeImportedAgentKind(raw: unknown): AgentKind | null {
  if (typeof raw !== 'string') return null
  switch (raw.trim().toLowerCase()) {
    case 'claude':
    case 'anthropic':
    case 'claude-code':
      return 'claude'
    case 'codex':
    case 'openai':
    case 'openai-codex':
      return 'codex'
    case 'antigravity':
    case 'agy':
      return 'antigravity'
    case 'gemini':
    case 'google':
    case 'gemini-cli':
      return 'gemini'
    default:
      return null
  }
}

function inferAgentKindFromModelName(model: unknown): AgentKind | null {
  if (typeof model !== 'string') return null
  const m = model.trim().toLowerCase()
  if (!m) return null
  if (m.includes('claude')) return 'claude'
  if (m.includes('gemini')) return 'gemini'
  if (/^(?:gpt|o[1-9]|codex|chatgpt)/.test(m)) return 'codex'
  return null
}

/**
 * Peeks the first non-empty JSON line (or falls back to filename) of a ledger file under
 * `~/.orca/token-pulse-imports/*.jsonl` to classify its target `AgentKind`.
 */
export function readImportLedgerAgentHint(filePath: string): AgentKind | null {
  let fd: number | null = null
  try {
    fd = fs.openSync(filePath, 'r')
    const buf = Buffer.allocUnsafe(4096)
    const n = fs.readSync(fd, buf, 0, buf.length, 0)
    if (n > 0) {
      const text = buf.subarray(0, n).toString('utf8')
      for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim()
        if (!line) continue
        try {
          const obj = JSON.parse(line) as Record<string, unknown>
          const fromField = normalizeImportedAgentKind(obj.agent)
          if (fromField) return fromField
          const fromModel = inferAgentKindFromModelName(obj.model)
          if (fromModel) return fromModel
        } catch {
          // Incomplete first line > 4 KiB or non-JSON; fall through to filename hint
        }
        break
      }
    }
  } catch {
    // Ignore unreadable file
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd)
      } catch {
        // Ignore close error
      }
    }
  }
  const base = path.basename(filePath, '.jsonl').toLowerCase()
  if (base.includes('claude')) return 'claude'
  if (base.includes('codex') || base.includes('openai')) return 'codex'
  if (base.includes('antigravity') || base.includes('agy')) return 'antigravity'
  if (base.includes('gemini')) return 'gemini'
  return null
}

/**
 * Parses lines from an external backfill ledger (`~/.orca/token-pulse-imports/*.jsonl`).
 * Each line records one historical turn or bucketed summary with explicit tokens and optional USD cost.
 */
export function applyImportedUsageLines(state: SessionTranscriptState, lines: string[]): void {
  for (const line of lines) {
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue

    const tsMs = parseIsoMs(obj.timestamp ?? obj.ts)
    if (!tsMs) continue
    touchTimestamps(state, tsMs)

    const sid = cleanNonEmptyString(obj.sessionId)
    if (sid) state.sessionId = sid
    const title = cleanNonEmptyString(obj.title)
    if (title && !state.titleHint) state.titleHint = title
    const cwd = cleanNonEmptyString(obj.cwd)
    if (cwd && !state.cwd) state.cwd = cwd

    const sourceLabel = cleanProvenanceToken(obj.source) ?? 'Relay Import'
    const prov = ensureProvenanceSignals(state)
    if (!prov.originator) prov.originator = sourceLabel
    if (!prov.entrypoint) prov.entrypoint = sourceLabel
    if (!prov.source) prov.source = 'relay-import'

    const model = cleanNonEmptyString(obj.model)
    if (model) state.latestModel = model
    recordReasoningLevel(state, obj.reasoningEffort ?? obj.reasoning_effort)

    const input = Math.max(0, Math.round(Number(obj.input) || 0))
    const output = Math.max(0, Math.round(Number(obj.output) || 0))
    const reasoning = Math.max(0, Math.round(Number(obj.reasoning) || 0))
    const cacheRead = Math.max(0, Math.round(Number(obj.cacheRead) || 0))
    const cacheWrite = Math.max(0, Math.round(Number(obj.cacheWrite) || 0))
    const computedTotal = input + output + reasoning + cacheRead + cacheWrite
    const rawTotal = Math.max(0, Math.round(Number(obj.total) || 0))
    const total = rawTotal > 0 ? rawTotal : computedTotal
    const rawCost = Number(obj.costUsd ?? obj.explicitCostUsd)
    const explicitCostUsd = Number.isFinite(rawCost) && rawCost >= 0 ? rawCost : null
    if (total <= 0 && (!explicitCostUsd || explicitCostUsd <= 0)) continue

    let durationSec: number | null = null
    let tps: number | null = null
    const rawDur = Number(obj.durationSec)
    if (Number.isFinite(rawDur) && rawDur >= 0.2 && rawDur <= 600) {
      const gen = output + reasoning
      if (gen > 0) {
        const candTps = gen / rawDur
        if (Number.isFinite(candTps) && candTps > 0 && candTps <= MAX_REALISTIC_TPS) {
          durationSec = rawDur
          tps = candTps
        }
      }
    }

    const rawTurnCount = Number(obj.turnCount ?? obj.n)
    const turnCount =
      Number.isFinite(rawTurnCount) && rawTurnCount > 1 ? Math.round(rawTurnCount) : undefined

    const turnKey =
      cleanNonEmptyString(obj.turnKey) ??
      `import:${tsMs}:${model || 'unknown'}:${state.turnsByKey.size}`

    state.turnsByKey.set(turnKey, {
      turnKey,
      timestampMs: tsMs,
      input,
      output,
      reasoning,
      cacheRead,
      cacheWrite,
      total,
      durationSec,
      tps,
      model: model || state.latestModel,
      explicitCostUsd,
      ...(turnCount ? { turnCount } : {})
    })
    state.lastEventState = 'done'
  }
}
