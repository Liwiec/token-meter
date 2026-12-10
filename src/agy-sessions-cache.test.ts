import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { assert, describe, test } from 'orca/testing'
import {
  clearAntigravitySummaryDbCache,
  getAntigravitySummaryDbCacheStats,
  readOrcaJournalIndex,
  setAntigravitySummaryDbCacheLimitsForTests
} from './journal'
import { applyAntigravityLines, createEmptySessionState } from './parsers'
import {
  inferSourceDirKind,
  MAX_HISTORICAL_CACHE_BYTES,
  ORCA_STORAGE_VALUE_MAX_BYTES,
  TranscriptScanner
} from './scanner'
import { createHistoricalCachePersister } from './worker'

const ORCA_STORAGE_VALUE_LIMIT_BYTES = 262_144

type TestSqliteHandle = {
  exec(sql: string): void
  prepare(sql: string): { run(...args: unknown[]): void }
  close(): void
}

function openWritableTestSqlite(dbPath: string): TestSqliteHandle {
  const req = createRequire(import.meta.url)
  const sqliteMod = req('node:sqlite') as {
    Database?: new (p: string) => TestSqliteHandle
    DatabaseSync?: new (p: string) => TestSqliteHandle
  }
  const Ctor = sqliteMod.Database ?? sqliteMod.DatabaseSync
  if (!Ctor) throw new Error('node:sqlite constructor unavailable')
  return new Ctor(dbPath)
}

function writeSummaryDb(
  dbPath: string,
  rows: Array<{
    conversation_id: string
    title: string
    agent_name?: string | null
    workspace_uris?: string
    last_modified_time: string
    parent_conversation_id?: string
    nesting_depth?: number
  }>
): void {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  const db = openWritableTestSqlite(dbPath)
  try {
    db.exec(
      'CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, agent_name TEXT, workspace_uris TEXT, last_modified_time TEXT, parent_conversation_id TEXT, nesting_depth INTEGER)'
    )
    const stmt = db.prepare(
      'INSERT OR REPLACE INTO conversation_summaries (conversation_id, title, agent_name, workspace_uris, last_modified_time, parent_conversation_id, nesting_depth) VALUES (?, ?, ?, ?, ?, ?, ?)'
    )
    for (const r of rows) {
      stmt.run(
        r.conversation_id,
        r.title,
        r.agent_name ?? null,
        r.workspace_uris ?? '[]',
        r.last_modified_time,
        r.parent_conversation_id ?? '',
        r.nesting_depth ?? 0
      )
    }
  } finally {
    db.close()
  }
}

function writeAgTranscript(
  filePath: string,
  options: {
    tsIso: string
    model?: string
    inputTokens: number
    outputTokens: number
    cacheReadTokens?: number
    userPrompt?: string
  }
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const lines = [
    JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: options.tsIso,
      content: options.userPrompt ?? 'Inspect token pulse status'
    }),
    JSON.stringify({
      step_index: 2,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: options.tsIso,
      model: options.model ?? 'gemini-4-neon-high',
      input_tokens: options.inputTokens,
      cache_read_tokens: options.cacheReadTokens ?? 0,
      output_tokens: options.outputTokens
    })
  ]
  fs.writeFileSync(filePath, lines.join('\n') + '\n', 'utf8')
}

describe('P0: Orca 1.4.296 agy-sessions discovery, provenance, journal & label sanitization', () => {
  test('TranscriptScanner discovers agy-sessions and cross-drive fallback transcripts, classifies as orca-managed, and aggregates tokens', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-agy-sessions-scan-'))
    try {
      const homeDir = path.join(tmpRoot, 'home')
      const orcaDir = path.join(tmpRoot, 'orca')
      const now = Date.now()
      const tsIso = new Date(now - 5_000).toISOString()

      // 1. Primary Orca 1.4.296 per-session slot: <orcaDir>/agy-sessions/<hash>/brain/<convId>/.system_generated/logs/transcript.jsonl
      const primaryTranscript = path.join(
        orcaDir,
        'agy-sessions',
        '367b3d963e502fa056cbf9ca1211ba1d',
        'brain',
        '3f3fbe8a-929c-4e35-bdf5-118f81f44ab5',
        '.system_generated',
        'logs',
        'transcript.jsonl'
      )
      writeAgTranscript(primaryTranscript, {
        tsIso,
        inputTokens: 40_000,
        outputTokens: 1_200,
        cacheReadTokens: 120_000
      })

      // 2. Cross-drive fallback slot: <homeDir>/.gemini/antigravity-cli/sessions/<hash>/brain/<convId>/.system_generated/logs/transcript.jsonl
      const fallbackTranscript = path.join(
        homeDir,
        '.gemini',
        'antigravity-cli',
        'sessions',
        'aece05ea3e46408681000a4f4a615ce7',
        'brain',
        'eac09e2e-300e-4cf7-9570-c6433ae83486',
        '.system_generated',
        'logs',
        'transcript.jsonl'
      )
      writeAgTranscript(fallbackTranscript, {
        tsIso,
        inputTokens: 20_000,
        outputTokens: 800,
        cacheReadTokens: 50_000
      })

      // Stray non-directory file inside agy-sessions must be ignored safely
      fs.writeFileSync(path.join(orcaDir, 'agy-sessions', '.DS_Store'), 'junk', 'utf8')

      const scanner = new TranscriptScanner({ homeDir, orcaAppDirs: [orcaDir] })
      const sessions = scanner.scan({ forceFullDiscovery: true, now })

      const primary = sessions.find(
        (s) => s.sessionId === '3f3fbe8a-929c-4e35-bdf5-118f81f44ab5'
      )
      const fallback = sessions.find(
        (s) => s.sessionId === 'eac09e2e-300e-4cf7-9570-c6433ae83486'
      )

      assert.ok(primary, 'Expected primary agy-sessions transcript to be discovered')
      assert.ok(fallback, 'Expected cross-drive sessions fallback transcript to be discovered')
      assert.equal(primary!.provenanceSignals?.sourceDirKind, 'orca-managed')
      assert.equal(fallback!.provenanceSignals?.sourceDirKind, 'orca-managed')

      const primaryTurn = Array.from(primary!.turnsByKey.values())[0]
      assert.equal(primaryTurn.input, 40_000)
      assert.equal(primaryTurn.output, 1_200)
      assert.equal(primaryTurn.cacheRead, 120_000)

      const fallbackTurn = Array.from(fallback!.turnsByKey.values())[0]
      assert.equal(fallbackTurn.input, 20_000)
      assert.equal(fallbackTurn.output, 800)
      assert.equal(fallbackTurn.cacheRead, 50_000)

      // When antigravity is disabled, agy-sessions slots must NOT be scanned
      const disabledScanner = new TranscriptScanner({ homeDir, orcaAppDirs: [orcaDir] })
      disabledScanner.setDisabledAgents(new Set(['antigravity']))
      assert.equal(disabledScanner.scan({ forceFullDiscovery: true, now }).length, 0)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('inferSourceDirKind classifies /agy-sessions/ and /antigravity-cli/sessions/<slot>/brain/ as orca-managed without orcaAppDirs and avoids false positives', () => {
    assert.equal(
      inferSourceDirKind(
        'antigravity',
        '/Users/alice/Library/Application Support/orca/agy-sessions/367b3d96/brain/3f3f/.system_generated/logs/transcript.jsonl'
      ),
      'orca-managed'
    )
    assert.equal(
      inferSourceDirKind(
        'antigravity',
        'C:\\Users\\alice\\AppData\\Roaming\\orca\\agy-sessions\\367b3d96\\brain\\3f3f\\.system_generated\\logs\\transcript.jsonl'
      ),
      'orca-managed'
    )
    assert.equal(
      inferSourceDirKind(
        'antigravity',
        '/Users/alice/.gemini/antigravity-cli/sessions/367b3d96/brain/3f3f/.system_generated/logs/transcript.jsonl',
        '/Users/alice'
      ),
      'orca-managed'
    )
    // Regular external CLI and IDE directories must remain agy-cli / agy-ide
    assert.equal(
      inferSourceDirKind(
        'antigravity',
        '/Users/alice/.gemini/antigravity-cli/brain/3f3f/.system_generated/logs/transcript.jsonl',
        '/Users/alice'
      ),
      'agy-cli'
    )
    assert.equal(
      inferSourceDirKind(
        'antigravity',
        '/Users/alice/.gemini/antigravity/brain/3f3f/.system_generated/logs/transcript.jsonl',
        '/Users/alice'
      ),
      'agy-ide'
    )
    // Unrelated external path containing "sessions" or "agy-sessions" without /<slot>/brain/ must NOT be misclassified
    assert.equal(
      inferSourceDirKind(
        'antigravity',
        '/Users/alice/projects/sessions/abc/brain/3f3f/transcript.jsonl',
        '/Users/alice'
      ),
      'unknown'
    )
    assert.equal(
      inferSourceDirKind(
        'antigravity',
        '/Users/alice/projects/agy-sessions/notes/transcript.jsonl',
        '/Users/alice'
      ),
      'unknown'
    )
    assert.equal(
      inferSourceDirKind(
        'antigravity',
        '/Users/alice/notes/agy-sessions/transcript.jsonl',
        '/Users/alice'
      ),
      'unknown'
    )
  })

  test('readOrcaJournalIndex reads agy-sessions conversation_summaries.db and picks newest last_modified_time across slots', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-agy-journal-merge-'))
    try {
      const homeDir = path.join(tmpRoot, 'home')
      const orcaDir = path.join(tmpRoot, 'orca')
      const now = Date.UTC(2026, 11, 8, 3, 40, 0)
      const wsPath = path.join(tmpRoot, 'workspaces', 'token-pulse')
      fs.mkdirSync(wsPath, { recursive: true })

      // Slot A (sorted earlier lexicographically): has NEWER title for conv-1 and OLDER inherited row for conv-2
      writeSummaryDb(
        path.join(orcaDir, 'agy-sessions', 'aaaa1111', 'conversation_summaries.db'),
        [
          {
            conversation_id: 'conv-1',
            title: 'Token Pulse Plugin Investigation',
            workspace_uris: JSON.stringify([`file://${wsPath}`]),
            last_modified_time: new Date(now).toISOString()
          },
          {
            conversation_id: 'conv-2',
            title: 'Stale Inherited Title',
            workspace_uris: JSON.stringify(['file:///stale/path']),
            last_modified_time: new Date(now - 3600_000).toISOString()
          }
        ]
      )

      // Slot B (sorted later lexicographically): has OLDER inherited row for conv-1 and NEWER title for conv-2
      writeSummaryDb(
        path.join(orcaDir, 'agy-sessions', 'zzzz9999', 'conversation_summaries.db'),
        [
          {
            conversation_id: 'conv-1',
            title: 'Old Inherited Slot Title',
            workspace_uris: JSON.stringify(['file:///old/path']),
            last_modified_time: new Date(now - 60_000).toISOString()
          },
          {
            conversation_id: 'conv-2',
            title: 'Fresh Slot B Title',
            workspace_uris: JSON.stringify([`file://${wsPath}`]),
            last_modified_time: new Date(now + 10_000).toISOString()
          }
        ]
      )

      const journal = readOrcaJournalIndex([orcaDir], homeDir, [wsPath])
      const s1 = journal.antigravitySummaries?.get('conv-1')
      const s2 = journal.antigravitySummaries?.get('conv-2')

      assert.ok(s1, 'Expected conv-1 from agy-sessions conversation_summaries.db')
      assert.equal(s1!.title, 'Token Pulse Plugin Investigation')
      assert.equal(s1!.workspacePath, wsPath)

      assert.ok(s2, 'Expected conv-2 from agy-sessions conversation_summaries.db')
      assert.equal(s2!.title, 'Fresh Slot B Title')
      assert.equal(s2!.workspacePath, wsPath)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('readOrcaJournalIndex caches conversation_summaries.db by mtimeMs + size, invalidates on update, and prunes deleted slots', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-agy-journal-cache-'))
    clearAntigravitySummaryDbCache()
    try {
      const homeDir = path.join(tmpRoot, 'home')
      const orcaDir = path.join(tmpRoot, 'orca')
      const now = Date.UTC(2026, 11, 8, 3, 50, 0)

      const slotADir = path.join(orcaDir, 'agy-sessions', 'slot-a')
      const slotBDir = path.join(orcaDir, 'agy-sessions', 'slot-b')
      const dbA = path.join(slotADir, 'conversation_summaries.db')
      const dbB = path.join(slotBDir, 'conversation_summaries.db')

      writeSummaryDb(dbA, [
        {
          conversation_id: 'conv-a',
          title: 'Initial Title A',
          last_modified_time: new Date(now).toISOString()
        }
      ])
      writeSummaryDb(dbB, [
        {
          conversation_id: 'conv-b',
          title: 'Initial Title B',
          last_modified_time: new Date(now).toISOString()
        }
      ])

      // 1st read: both DBs are cold misses
      const j1 = readOrcaJournalIndex([orcaDir], homeDir)
      assert.equal(j1.antigravitySummaries?.get('conv-a')?.title, 'Initial Title A')
      assert.equal(j1.antigravitySummaries?.get('conv-b')?.title, 'Initial Title B')
      assert.deepEqual(getAntigravitySummaryDbCacheStats(), { entries: 2, hits: 0, misses: 2 })

      // 2nd read with unchanged files: 2 cache hits, 0 new SQLite opens
      const j2 = readOrcaJournalIndex([orcaDir], homeDir)
      assert.equal(j2.antigravitySummaries?.get('conv-a')?.title, 'Initial Title A')
      assert.deepEqual(getAntigravitySummaryDbCacheStats(), { entries: 2, hits: 2, misses: 2 })

      // Update slot A DB (changes size/mtimeMs): 1 miss (slot A) + 1 hit (slot B)
      writeSummaryDb(dbA, [
        {
          conversation_id: 'conv-a',
          title: 'Updated Title A After Turn Two',
          last_modified_time: new Date(now + 10_000).toISOString()
        }
      ])
      const bumpedSec = Math.floor(Date.now() / 1000) + 5
      ;(fs as unknown as { utimesSync(p: string, a: number, m: number): void }).utimesSync(
        dbA,
        bumpedSec,
        bumpedSec
      )
      const j3 = readOrcaJournalIndex([orcaDir], homeDir)
      assert.equal(j3.antigravitySummaries?.get('conv-a')?.title, 'Updated Title A After Turn Two')
      assert.deepEqual(getAntigravitySummaryDbCacheStats(), { entries: 2, hits: 3, misses: 3 })

      // Remove slot B completely: cache must prune deleted slot B and keep slot A hit
      fs.rmSync(slotBDir, { recursive: true, force: true })
      const j4 = readOrcaJournalIndex([orcaDir], homeDir)
      assert.equal(j4.antigravitySummaries?.get('conv-a')?.title, 'Updated Title A After Turn Two')
      assert.equal(j4.antigravitySummaries?.has('conv-b'), false)
      assert.deepEqual(getAntigravitySummaryDbCacheStats(), { entries: 1, hits: 4, misses: 3 })
    } finally {
      clearAntigravitySummaryDbCache()
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('readOrcaJournalIndex scales cache above base limit, prevents >hard-limit sequential-scan thrashing, and prunes deleted slots before reads', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-agy-journal-lru-'))
    clearAntigravitySummaryDbCache()
    setAntigravitySummaryDbCacheLimitsForTests({ base: 3, hard: 5 })
    const setMtime = (p: string, sec: number) =>
      (fs as unknown as { utimesSync(f: string, a: number, m: number): void }).utimesSync(p, sec, sec)
    try {
      const homeDir = path.join(tmpRoot, 'home')
      const orcaDir = path.join(tmpRoot, 'orca')
      const now = Date.UTC(2026, 11, 8, 4, 10, 0)
      const baseSec = Math.floor(now / 1000)

      const createSlot = (name: string, convId: string, title: string, mtimeSec: number) => {
        const slotDir = path.join(orcaDir, 'agy-sessions', name)
        const dbPath = path.join(slotDir, 'conversation_summaries.db')
        writeSummaryDb(dbPath, [
          { conversation_id: convId, title, last_modified_time: new Date(mtimeSec * 1000).toISOString() }
        ])
        setMtime(dbPath, mtimeSec)
        return { slotDir, dbPath }
      }

      // Phase A: 4 active slots (base=3 < 4 <= hard=5) -> dynamic limit scales to 4, 100% cache hit on round 2
      const s0 = createSlot('slot-0', 'c0', 'Title 0', baseSec + 10)
      const s1 = createSlot('slot-1', 'c1', 'Title 1', baseSec + 20)
      createSlot('slot-2', 'c2', 'Title 2', baseSec + 30)
      createSlot('slot-3', 'c3', 'Title 3', baseSec + 40)

      readOrcaJournalIndex([orcaDir], homeDir)
      assert.deepEqual(getAntigravitySummaryDbCacheStats(), { entries: 4, hits: 0, misses: 4 })
      readOrcaJournalIndex([orcaDir], homeDir)
      assert.deepEqual(getAntigravitySummaryDbCacheStats(), { entries: 4, hits: 4, misses: 4 })

      // Phase B: 7 active slots (> hard=5) -> newest 5 stay pinned, round 2 hits 5/7 instead of 0% thrashing
      createSlot('slot-4', 'c4', 'Title 4', baseSec + 50)
      createSlot('slot-5', 'c5', 'Title 5', baseSec + 60)
      createSlot('slot-6', 'c6', 'Title 6', baseSec + 70)

      readOrcaJournalIndex([orcaDir], homeDir)
      const afterB1 = getAntigravitySummaryDbCacheStats()
      assert.equal(afterB1.entries, 5)
      const hitsBeforeB2 = afterB1.hits
      const missesBeforeB2 = afterB1.misses

      readOrcaJournalIndex([orcaDir], homeDir)
      const afterB2 = getAntigravitySummaryDbCacheStats()
      assert.equal(afterB2.entries, 5)
      assert.equal(afterB2.hits - hitsBeforeB2, 5, '5 newest slots must remain cached with 0 thrashing')
      assert.equal(afterB2.misses - missesBeforeB2, 2, 'Only 2 overflow oldest slots should miss')

      // Phase C: delete 2 old/cached slots + add 1 brand new slot; pre-loop prune frees space without evicting survivors
      fs.rmSync(s0.slotDir, { recursive: true, force: true })
      fs.rmSync(s1.slotDir, { recursive: true, force: true })
      const s7 = createSlot('slot-7', 'c7', 'Title 7', baseSec + 80)
      const hitsBeforeC1 = afterB2.hits
      const jC = readOrcaJournalIndex([orcaDir], homeDir)
      assert.equal(jC.antigravitySummaries?.get('c7')?.title, 'Title 7')
      const afterC1 = getAntigravitySummaryDbCacheStats()
      assert.equal(afterC1.entries, 5)
      assert.equal(afterC1.hits - hitsBeforeC1, 5, 'All 5 surviving cached slots must hit after pre-loop prune')
      assert.ok(fs.existsSync(s7.dbPath))
    } finally {
      setAntigravitySummaryDbCacheLimitsForTests(null)
      clearAntigravitySummaryDbCache()
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('readOrcaJournalIndex uses SQLite -shm 96B WalIndexHdr to invalidate WAL reuse and skips caching torn headers', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-agy-journal-shm-'))
    clearAntigravitySummaryDbCache()
    const setMtime = (p: string, sec: number) =>
      (fs as unknown as { utimesSync(f: string, a: number, m: number): void }).utimesSync(p, sec, sec)
    let writerDb: TestSqliteHandle | null = null
    try {
      const homeDir = path.join(tmpRoot, 'home')
      const orcaDir = path.join(tmpRoot, 'orca')
      const now = Date.UTC(2026, 11, 8, 4, 20, 0)
      const pinnedSec = Math.floor(now / 1000)

      // Part A: Real SQLite WAL DB — cache hits when unchanged, invalidates when -shm 48B WalIndexHdr changes
      // even if db & -wal keep identical (mtimeMs, size) (WAL checkpoint/frame reuse).
      const walSlotDir = path.join(orcaDir, 'agy-sessions', 'wal-slot')
      fs.mkdirSync(walSlotDir, { recursive: true })
      const dbPath = path.join(walSlotDir, 'conversation_summaries.db')
      const walPath = `${dbPath}-wal`
      const shmPath = `${dbPath}-shm`

      writerDb = openWritableTestSqlite(dbPath)
      writerDb.exec(
        'PRAGMA journal_mode = WAL; ' +
          'CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT, last_modified_time TEXT);'
      )
      const upsert = writerDb.prepare(
        'INSERT OR REPLACE INTO conversation_summaries (conversation_id, title, workspace_uris, last_modified_time) VALUES (?, ?, ?, ?)'
      )
      upsert.run('wal-conv', 'WAL Title v1', '[]', new Date(now).toISOString())
      // Checkpoint then write once so WAL has a steady single-frame size we can reuse
      writerDb.exec('PRAGMA wal_checkpoint(TRUNCATE);')
      upsert.run('wal-conv', 'WAL Title v1', '[]', new Date(now + 1000).toISOString())
      const walSizeBefore = fs.statSync(walPath).size
      const dbSizeBefore = fs.statSync(dbPath).size
      setMtime(dbPath, pinnedSec)
      setMtime(walPath, pinnedSec)

      const j1 = readOrcaJournalIndex([orcaDir], homeDir)
      assert.equal(j1.antigravitySummaries?.get('wal-conv')?.title, 'WAL Title v1')
      assert.deepEqual(getAntigravitySummaryDbCacheStats(), { entries: 1, hits: 0, misses: 1 })

      const j2 = readOrcaJournalIndex([orcaDir], homeDir)
      assert.equal(j2.antigravitySummaries?.get('wal-conv')?.title, 'WAL Title v1')
      assert.deepEqual(getAntigravitySummaryDbCacheStats(), { entries: 1, hits: 1, misses: 1 })

      // Checkpoint (PASSIVE) and overwrite the same row so WAL reuses frame 1 with identical file size;
      // pin db & -wal mtime back to pinnedSec so ONLY -shm WalIndexHdr distinguishes the new commit!
      writerDb.exec('PRAGMA wal_checkpoint(PASSIVE);')
      upsert.run('wal-conv', 'WAL Title v2', '[]', new Date(now + 2000).toISOString())
      assert.equal(fs.statSync(dbPath).size, dbSizeBefore)
      assert.equal(fs.statSync(walPath).size, walSizeBefore)
      setMtime(dbPath, pinnedSec)
      setMtime(walPath, pinnedSec)
      assert.ok(fs.existsSync(shmPath), 'Expected live SQLite -shm file in WAL mode')

      const j3 = readOrcaJournalIndex([orcaDir], homeDir)
      assert.equal(j3.antigravitySummaries?.get('wal-conv')?.title, 'WAL Title v2')
      assert.deepEqual(
        getAntigravitySummaryDbCacheStats(),
        { entries: 1, hits: 1, misses: 2 },
        'Changed -shm WalIndexHdr must invalidate cache even when db and -wal mtime/size are unchanged'
      )

      // Part B: Torn -shm header (copy 1 !== copy 2) -> returns freshly queried data WITHOUT writing to cache
      writerDb.close()
      writerDb = null
      clearAntigravitySummaryDbCache()

      const tornSlotDir = path.join(orcaDir, 'agy-sessions', 'torn-slot')
      const tornDbPath = path.join(tornSlotDir, 'conversation_summaries.db')
      writeSummaryDb(tornDbPath, [
        { conversation_id: 'torn-conv', title: 'Torn Live Title', last_modified_time: new Date(now).toISOString() }
      ])
      const tornBytes = new Uint8Array(96)
      tornBytes.fill(0x11, 0, 48)
      tornBytes.fill(0x22, 48, 96)
      fs.writeFileSync(`${tornDbPath}-shm`, Buffer.from(tornBytes) as unknown as string)

      // Remove wal-slot so only torn-slot is scanned
      fs.rmSync(walSlotDir, { recursive: true, force: true })

      const jTorn = readOrcaJournalIndex([orcaDir], homeDir)
      assert.equal(jTorn.antigravitySummaries?.get('torn-conv')?.title, 'Torn Live Title')
      assert.deepEqual(
        getAntigravitySummaryDbCacheStats(),
        { entries: 0, hits: 0, misses: 1 },
        'Torn -shm WalIndexHdr must return rows without populating cache'
      )

      // Once torn -shm is removed (or stabilized), next read populates cache and subsequent read hits
      fs.rmSync(`${tornDbPath}-shm`, { force: true })
      readOrcaJournalIndex([orcaDir], homeDir)
      assert.deepEqual(getAntigravitySummaryDbCacheStats(), { entries: 1, hits: 0, misses: 2 })
      readOrcaJournalIndex([orcaDir], homeDir)
      assert.deepEqual(getAntigravitySummaryDbCacheStats(), { entries: 1, hits: 1, misses: 2 })
    } finally {
      try {
        writerDb?.close()
      } catch {
        // Ignore close error
      }
      clearAntigravitySummaryDbCache()
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('applyAntigravityLines sanitizes agy-sessions and cross-drive sessions scratch paths and stays O(n) on hostile ReDoS input', () => {
    const state = createEmptySessionState(
      'bg-sanitize-1',
      'antigravity',
      '/Users/alice/Library/Application Support/orca/agy-sessions/367b3d96/brain/bg-sanitize-1/.system_generated/logs/transcript.jsonl'
    )
    const now = Date.UTC(2026, 11, 8, 3, 45, 0)
    const hostileA = `${'/Users/a'.repeat(5000)}/x`
    const hostileB = `${'/Users/a'.repeat(5000)}/agy-sessions/x`
    const t0 = performance.now()
    applyAntigravityLines(state, [
      JSON.stringify({
        step_index: 5,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: new Date(now).toISOString(),
        content:
          'Tool is running as a background task with task id: ag-bg/cmd-1\n' +
          'Task Description: python3 "/Users/alice/Library/Application Support/orca/agy-sessions/367b3d96/brain/bg-sanitize-1/scratch/probe.py" --flag'
      }),
      JSON.stringify({
        step_index: 6,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: new Date(now + 1000).toISOString(),
        content:
          'Tool is running as a background task with task id: ag-bg/cmd-2\n' +
          'Task Description: bash /Users/alice/.gemini/antigravity-cli/sessions/aece05ea/brain/bg-sanitize-1/scratch/check.sh'
      }),
      JSON.stringify({
        step_index: 7,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: new Date(now + 2000).toISOString(),
        content:
          'Tool is running as a background task with task id: ag-bg/cmd-3\n' +
          'Task Description: node /home/bob/.config/orca/agy-sessions/deadbeef/brain/bg-sanitize-1/scratch/worker.mjs'
      }),
      JSON.stringify({
        step_index: 8,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: new Date(now + 3000).toISOString(),
        content: `Tool is running as a background task with task id: ag-bg/redos-1\nTask Description: ${hostileA}`
      }),
      JSON.stringify({
        step_index: 9,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: new Date(now + 4000).toISOString(),
        content: `Tool is running as a background task with task id: ag-bg/redos-2\nTask Description: ${hostileB}`
      })
    ])
    const elapsedMs = performance.now() - t0

    const t1 = state.activeBackgroundTasks?.get('ag-bg/cmd-1')
    const t2 = state.activeBackgroundTasks?.get('ag-bg/cmd-2')
    const t3 = state.activeBackgroundTasks?.get('ag-bg/cmd-3')
    const tR1 = state.activeBackgroundTasks?.get('ag-bg/redos-1')
    const tR2 = state.activeBackgroundTasks?.get('ag-bg/redos-2')
    assert.ok(t1, 'Expected background task ag-bg/cmd-1')
    assert.ok(t2, 'Expected background task ag-bg/cmd-2')
    assert.ok(t3, 'Expected background task ag-bg/cmd-3')
    assert.ok(tR1 && tR1.label.length <= 160)
    assert.ok(tR2 && tR2.label.length <= 160)
    assert.ok(elapsedMs < 200, `Expected linear-time ReDoS-safe label formatting (<200ms), took ${elapsedMs.toFixed(1)}ms`)
    assert.equal(t1!.label, 'python3 "scratch/probe.py" --flag')
    assert.equal(t2!.label, 'bash scratch/check.sh')
    assert.equal(t3!.label, 'node scratch/worker.mjs')
  })
})

describe('P1: historicalSessions.v7 UTF-8 byte cap strictly below Orca 256 KiB host limit', () => {
  test('MAX_HISTORICAL_CACHE_BYTES is strictly below 262,144 bytes and Chinese UTF-8 titles never exceed cap', () => {
    assert.equal(ORCA_STORAGE_VALUE_MAX_BYTES, ORCA_STORAGE_VALUE_LIMIT_BYTES)
    assert.ok(
      MAX_HISTORICAL_CACHE_BYTES < ORCA_STORAGE_VALUE_LIMIT_BYTES,
      `MAX_HISTORICAL_CACHE_BYTES (${MAX_HISTORICAL_CACHE_BYTES}) must be < ${ORCA_STORAGE_VALUE_LIMIT_BYTES}`
    )

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-hist-utf8-cap-'))
    try {
      const homeDir = path.join(tmpRoot, 'home')
      const now = Date.UTC(2026, 11, 8, 4, 0, 0)
      const archivedTs = now - 2 * 86_400_000

      // Populate 450 archived sessions with multi-byte UTF-8 Chinese titles & paths (> 300 KiB raw)
      const files: Record<string, any> = {}
      for (let i = 0; i < 450; i++) {
        const fp = `/Users/测试用户/项目工作区/历史会话记录_${String(i).padStart(4, '0')}_中文路径验证.jsonl`
        files[fp] = {
          sessionId: `cn-session-${i}`,
          agent: 'antigravity',
          sizeBytes: 12_345,
          mtimeMs: archivedTs - i * 60_000,
          updatedAtMs: archivedTs - i * 60_000,
          cwd: '/Users/测试用户/项目工作区/令牌脉冲监控插件',
          titleHint: `排查本机令牌脉冲插件状态异常与历史缓存超限问题_${i}_中文标题三字节测试`,
          latestModel: 'gemini-4-neon-high',
          orcaObs: 1,
          turns: Array.from({ length: 6 }, (_, j) => ({
            k: `ag-step-${j * 2}`,
            ts: archivedTs - i * 60_000 - j * 5_000,
            in: 20_000 + j,
            out: 600 + j,
            cr: 80_000,
            tot: 100_600 + 2 * j,
            dur: 4,
            tps: 150
          }))
        }
      }

      const scanner = new TranscriptScanner({ homeDir, orcaAppDirs: [] })
      scanner.hydrateHistoricalCache({
        files,
        observedOrca: ['antigravity:live-today-1', 'codex:live-today-2']
      })
      scanner.markHistoricalCacheDirty()

      const payload = scanner.consumeHistoricalCacheSnapshot(now)
      assert.ok(payload, 'Expected non-null historical cache payload')
      const actualUtf8Bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8')
      assert.ok(
        actualUtf8Bytes <= MAX_HISTORICAL_CACHE_BYTES,
        `Serialized UTF-8 bytes (${actualUtf8Bytes}) exceeded MAX_HISTORICAL_CACHE_BYTES (${MAX_HISTORICAL_CACHE_BYTES})`
      )
      assert.ok(
        actualUtf8Bytes < ORCA_STORAGE_VALUE_LIMIT_BYTES,
        `Serialized UTF-8 bytes (${actualUtf8Bytes}) must stay strictly below Orca 256 KiB limit (${ORCA_STORAGE_VALUE_LIMIT_BYTES})`
      )
      // Must preserve observedOrca and substantial number of newest archived files
      assert.ok(payload!.observedOrca?.includes('antigravity:live-today-1'))
      assert.ok(Object.keys(payload!.files).length >= 50, 'Expected newest archived files preserved under cap')
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('createHistoricalCachePersister applies exponential backoff on transient failures, logs sanitized errors, and resets on recovery', async () => {
    let clock = 1_000_000
    let dirty = true
    let writeCalls = 0
    let failRemaining = 2
    let legacyCleaned = 0
    const logs: string[] = []
    const payload = { files: { '/a.jsonl': { sessionId: 's1', turns: [] } } }

    const persister = createHistoricalCachePersister({
      hasDirty: () => dirty,
      consumeSnapshot: () => {
        if (!dirty) return null
        dirty = false
        return payload
      },
      markDirty: () => {
        dirty = true
      },
      writeStorage: async () => {
        writeCalls++
        if (failRemaining > 0) {
          failRemaining--
          throw new Error('EIO: temporary write error at /Users/alice/secret-path')
        }
      },
      cleanupLegacy: () => {
        legacyCleaned++
      },
      log: (msg) => logs.push(msg),
      now: () => clock,
      minIntervalMs: 30_000,
      baseBackoffMs: 60_000,
      maxBackoffMs: 30 * 60_000,
      maxIdenticalFailures: 3
    })

    // Attempt 1 fails -> backoff 60s, logs sanitized error with byte size
    assert.equal(await persister.flush(), false)
    assert.equal(writeCalls, 1)
    assert.equal(dirty, true)
    assert.equal(logs.length, 1)
    assert.ok(logs[0].includes('historicalSessions.v7 persist failed'))
    assert.ok(logs[0].includes('B, attempt 1, retry in 60s'))
    assert.ok(!logs[0].includes('/Users/alice'), 'Home path must be sanitized in error log')
    assert.ok(logs[0].includes('<home>'))

    // At +35s (inside 60s backoff window): must NOT retry
    clock += 35_000
    assert.equal(await persister.flush(), false)
    assert.equal(writeCalls, 1)

    // At +60s total: Attempt 2 fails -> backoff doubles to 120s, log rate-limited (same msg)
    clock += 25_000
    assert.equal(await persister.flush(), false)
    assert.equal(writeCalls, 2)
    assert.equal(persister.getState().consecutiveFailures, 2)
    assert.equal(persister.getState().backoffUntilMs, clock + 120_000)
    assert.equal(logs.length, 1, 'Identical transient error should not spam logs')

    // At +90s (inside 120s backoff): must NOT retry
    clock += 90_000
    assert.equal(await persister.flush(), false)
    assert.equal(writeCalls, 2)

    // At +120s total: Attempt 3 succeeds -> resets failure state and cleans legacy v6 key
    clock += 30_000
    assert.equal(await persister.flush(), true)
    assert.equal(writeCalls, 3)
    assert.equal(legacyCleaned, 1)
    assert.equal(persister.getState().consecutiveFailures, 0)
    assert.equal(persister.getState().backoffUntilMs, 0)
    assert.equal(persister.getState().trippedPayloadHash, null)
  })

  test('createHistoricalCachePersister immediately trips circuit breaker on host size-limit error and resumes only when payload changes', async () => {
    let clock = 2_000_000
    let dirty = true
    let writeCalls = 0
    let shouldFail = true
    let version = 1
    const logs: string[] = []

    const persister = createHistoricalCachePersister({
      hasDirty: () => dirty,
      consumeSnapshot: () => {
        if (!dirty) return null
        dirty = false
        return { files: { [`/s${version}.jsonl`]: { sessionId: `s${version}`, turns: [] } } }
      },
      markDirty: () => {
        dirty = true
      },
      writeStorage: async () => {
        writeCalls++
        if (shouldFail) throw new Error('value exceeds 262144 bytes')
      },
      log: (msg) => logs.push(msg),
      now: () => clock,
      minIntervalMs: 30_000,
      baseBackoffMs: 60_000
    })

    // First failure is a permanent host limit error -> trips circuit immediately, does NOT re-dirty
    assert.equal(await persister.flush(), false)
    assert.equal(writeCalls, 1)
    assert.equal(dirty, false, 'Permanent limit failure must not re-dirty identical payload')
    assert.ok(persister.getState().trippedPayloadHash !== null)
    assert.equal(logs.length, 1)
    assert.ok(logs[0].includes('circuit open until data changes'))

    // Even if forced later with the exact same payload hash, circuit stays open (0 extra writes)
    clock += 120_000
    dirty = true
    assert.equal(await persister.flush(true), false)
    assert.equal(writeCalls, 1)

    // Once genuinely new scanner data changes the payload hash, flush resumes and succeeds
    version = 2
    shouldFail = false
    dirty = true
    clock += 120_000
    assert.equal(await persister.flush(), true)
    assert.equal(writeCalls, 2)
    assert.equal(persister.getState().trippedPayloadHash, null)
    assert.equal(persister.getState().consecutiveFailures, 0)
  })

  test('createHistoricalCachePersister escalates backoff across changing payloads up to 30m, throttles repeated permanent logs, ignores lock-timeout as transient, and sanitizes C:/Users', async () => {
    let clock = 3_000_000
    let dirty = true
    let version = 1
    let currentErr = 'lock wait exceeds 5000ms at C:/Users/alice/AppData/Roaming/orca/storage.json'
    const logs: string[] = []

    const persister = createHistoricalCachePersister({
      hasDirty: () => dirty,
      consumeSnapshot: () => {
        if (!dirty) return null
        dirty = false
        return { files: { [`/v${version}.jsonl`]: { sessionId: `v${version}`, turns: [] } } }
      },
      markDirty: () => {
        dirty = true
      },
      writeStorage: async () => {
        throw new Error(currentErr)
      },
      log: (msg) => logs.push(msg),
      now: () => clock,
      minIntervalMs: 30_000,
      baseBackoffMs: 60_000,
      maxBackoffMs: 30 * 60_000,
      errorLogIntervalMs: 10 * 60_000
    })

    // Attempt 1: transient "lock wait exceeds 5000ms" must NOT trip permanent circuit breaker, and C:/Users/alice must be sanitized
    assert.equal(await persister.flush(), false)
    assert.equal(dirty, true, 'Transient lock-wait error must remain retryable')
    assert.equal(persister.getState().trippedPayloadHash, null)
    assert.equal(persister.getState().consecutiveFailures, 1)
    assert.equal(persister.getState().identicalPayloadFailures, 1)
    assert.equal(persister.getState().backoffUntilMs, clock + 60_000)
    assert.equal(logs.length, 1)
    assert.ok(!logs[0].includes('C:/Users/alice'), 'Forward-slash Windows home path must be sanitized')
    assert.ok(logs[0].includes('<home>'))

    // Attempts 2..6 with CHANGING payloadHash each time -> consecutiveFailures climbs & backoff reaches 30m cap!
    const expectedBackoffsMs = [120_000, 240_000, 480_000, 960_000, 1_800_000]
    for (let i = 0; i < expectedBackoffsMs.length; i++) {
      version++
      clock = persister.getState().backoffUntilMs
      assert.equal(await persister.flush(), false)
      assert.equal(persister.getState().consecutiveFailures, i + 2)
      assert.equal(persister.getState().identicalPayloadFailures, 1)
      assert.equal(persister.getState().backoffUntilMs, clock + expectedBackoffsMs[i])
      assert.equal(persister.getState().trippedPayloadHash, null)
    }

    // Logs must be throttled by 10m window across those 6 attempts (only 1 at t=0, 1 after >=10m, 1 after next >=10m)
    assert.ok(logs.length <= 3, `Expected <=3 rate-limited logs across 30m escalation, got ${logs.length}`)

    // Now switch to permanent error with changing payloads inside 10m -> logs once on error change, then throttled!
    const logsBeforePerm = logs.length
    currentErr = 'storage exceeds 5242880 bytes'
    version++
    clock = persister.getState().backoffUntilMs
    dirty = true
    assert.equal(await persister.flush(), false)
    assert.ok(persister.getState().trippedPayloadHash !== null)
    assert.equal(logs.length, logsBeforePerm + 1, 'First permanent error logs once')

    // Second different payload hitting the SAME permanent error within 10m (via force) must be log-throttled
    version++
    clock += 60_000
    dirty = true
    assert.equal(await persister.flush(true), false)
    assert.equal(logs.length, logsBeforePerm + 1, 'Repeated identical permanent error within 10m must be throttled')
  })
})
