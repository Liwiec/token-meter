import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import zlib from 'node:zlib'
import { buildDashboardSnapshot, resolveSessionProvenance } from './aggregator'
import { PricingEngine } from './pricing'
import { TranscriptScanner } from './scanner'

function makeTempHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'token-pulse-backfill-'))
}

function writeZstdJsonl(filePath: string, lines: readonly string[]): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const payload = Buffer.from(lines.join('\n') + '\n', 'utf8')
  const compressed = zlib.zstdCompressSync(payload)
  fs.writeFileSync(filePath, compressed)
}

describe('Codex zstd archives and external backfill ledgers', () => {
  it('discovers and parses Codex .jsonl.zst files from sessions and archived_sessions via scan and scanAsync', async () => {
    const homeDir = makeTempHome()
    try {
      const sessionLines = [
        JSON.stringify({
          timestamp: '2026-07-10T10:00:00.000Z',
          type: 'session_meta',
          payload: {
            id: '019d9431-2eb1-7190-8656-c9193710ff39',
            cwd: '/tmp/proj-a',
            originator: 'codex_cli_rs'
          }
        }),
        JSON.stringify({
          timestamp: '2026-07-10T10:00:01.000Z',
          type: 'turn_context',
          payload: { cwd: '/tmp/proj-a', model: 'gpt-5.6-sol' }
        }),
        JSON.stringify({
          timestamp: '2026-07-10T10:00:05.000Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { total_tokens: 15000 },
              last_token_usage: {
                input_tokens: 14000,
                cached_input_tokens: 10000,
                output_tokens: 1000,
                reasoning_output_tokens: 200,
                total_tokens: 15000
              }
            }
          }
        })
      ]
      const archivedLines = [
        JSON.stringify({
          timestamp: '2026-05-15T08:00:00.000Z',
          type: 'session_meta',
          payload: {
            id: '019e015a-6fb2-7c22-adc2-fa06f04dcb5a',
            cwd: '/tmp/proj-b',
            originator: 'codex_cli_rs'
          }
        }),
        JSON.stringify({
          timestamp: '2026-05-15T08:00:01.000Z',
          type: 'turn_context',
          payload: { cwd: '/tmp/proj-b', model: 'gpt-5.5' }
        }),
        JSON.stringify({
          timestamp: '2026-05-15T08:00:06.000Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { total_tokens: 8000 },
              last_token_usage: {
                input_tokens: 7500,
                cached_input_tokens: 5000,
                output_tokens: 500,
                reasoning_output_tokens: 0,
                total_tokens: 8000
              }
            }
          }
        })
      ]

      const activeZst = path.join(
        homeDir,
        '.codex',
        'sessions',
        '2026',
        '07',
        '10',
        'rollout-2026-07-10T10-00-00-019d9431-2eb1-7190-8656-c9193710ff39.jsonl.zst'
      )
      const archivedZst = path.join(
        homeDir,
        '.codex',
        'archived_sessions',
        'rollout-2026-05-15T08-00-00-019e015a-6fb2-7c22-adc2-fa06f04dcb5a.jsonl.zst'
      )
      writeZstdJsonl(activeZst, sessionLines)
      writeZstdJsonl(archivedZst, archivedLines)

      const now = Date.parse('2026-12-10T12:00:00Z')
      const scannerSync = new TranscriptScanner({ homeDir, orcaAppDirs: [], lookbackDays: 3650 })
      const syncSessions = scannerSync.scan({ forceFullDiscovery: true, now })
      assert.equal(syncSessions.length, 2)

      const scannerAsync = new TranscriptScanner({ homeDir, orcaAppDirs: [], lookbackDays: 3650 })
      const asyncSessions = await scannerAsync.scanAsync({ forceFullDiscovery: true, now })
      assert.equal(asyncSessions.length, 2)

      const totalTokens = asyncSessions.reduce(
        (sum, s) => sum + Array.from(s.turnsByKey.values()).reduce((a, t) => a + t.total, 0),
        0
      )
      assert.equal(totalTokens, 23_000)

      const ids = new Set(asyncSessions.map((s) => s.sessionId))
      assert.ok(ids.has('019d9431-2eb1-7190-8656-c9193710ff39'))
      assert.ok(ids.has('019e015a-6fb2-7c22-adc2-fa06f04dcb5a'))
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true })
    }
  })

  it('loads external backfill ledgers from ~/.orca/token-pulse-imports with external provenance and explicit cost', async () => {
    const homeDir = makeTempHome()
    try {
      const importFile = path.join(homeDir, '.orca', 'token-pulse-imports', 'alolim-codex-2026-11.jsonl')
      fs.mkdirSync(path.dirname(importFile), { recursive: true })
      const rows = [
        JSON.stringify({
          agent: 'codex',
          sessionId: 'import:alolim-codex-2026-11',
          turnKey: 'alolim:1',
          timestamp: '2026-11-15T10:00:00.000+08:00',
          model: 'gpt-6.1-sol',
          input: 4000,
          output: 500,
          cacheRead: 20000,
          cacheWrite: 0,
          total: 24500,
          costUsd: 0.042,
          durationSec: 10,
          source: 'alolim',
          title: 'Relay Backfill (alolim 2026-11)'
        }),
        JSON.stringify({
          agent: 'codex',
          sessionId: 'import:alolim-codex-2026-11',
          turnKey: 'alolim:2',
          timestamp: '2026-11-15T10:05:00.000+08:00',
          model: 'gpt-6-luna',
          input: 1000,
          output: 200,
          cacheRead: 0,
          cacheWrite: 0,
          total: 1200,
          costUsd: 0.008,
          durationSec: 4,
          source: 'alolim',
          title: 'Relay Backfill (alolim 2026-11)'
        })
      ]
      fs.writeFileSync(importFile, rows.join('\n') + '\n', 'utf8')

      const now = Date.parse('2026-12-10T12:00:00Z')
      const scanner = new TranscriptScanner({ homeDir, orcaAppDirs: [], lookbackDays: 3650 })
      const sessions = await scanner.scanAsync({ forceFullDiscovery: true, now })
      assert.equal(sessions.length, 1)

      const st = sessions[0]
      assert.equal(st.agent, 'codex')
      assert.equal(st.sessionId, 'import:alolim-codex-2026-11')
      assert.equal(st.turnsByKey.size, 2)

      const prov = resolveSessionProvenance({
        state: st,
        workspacePath: null,
        botName: null,
        indexedWorkspaces: [],
        homeDir,
        orcaAppDirs: []
      })
      assert.equal(prov.bucket, 'external')
      assert.equal(prov.label, 'alolim')

      const pricing = new PricingEngine()
      const snap = buildDashboardSnapshot(
        sessions,
        { byNativeId: new Map(), accountHomes: new Map() },
        pricing,
        {
          focusedId: null,
          focusedProject: null,
          focusedName: null,
          focusedBranch: null,
          focusedPath: null,
          knownWorkspaces: [],
          liveAgents: [],
          homeDir,
          orcaAppDirs: []
        },
        now
      )
      assert.equal(snap.periods.all.all.tokens.total, 25_700)
      assert.equal(snap.periods.all.all.tokens.costUsd, 0.05)

      // Disabling codex also hides codex import ledgers
      scanner.setDisabledAgents(['codex'])
      const afterDisable = await scanner.scanAsync({ forceFullDiscovery: true, now })
      assert.equal(afterDisable.length, 0)
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true })
    }
  })
})
