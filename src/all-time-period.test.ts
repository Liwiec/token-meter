import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { mockHost, mountWorker } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { buildDashboardSnapshot } from './aggregator'
import {
  ALL_TIME_ARCHIVE_STORAGE_KEY,
  type AllTimeArchiveV1,
  archiveBackupSlot,
  buildAllTimeStatsPayload,
  checkDailyTotals,
  computeFreezeBoundaryMs,
  DAILY_TOTALS_STORAGE_KEY,
  FREEZE_AGE_DAYS,
  freezeArchiveEntries,
  MAX_FREEZE_HOLD_DAYS,
  parseAllTimeArchive,
  parseDailyTotals,
  shouldRunScheduledFreeze,
  type AllTimeSessionInput
} from './all-time-archive'
import { renderChartFactsHtml, renderDashboardShellHtml, renderTokenHeatmapHtml, renderTrendChartHtml } from './panel/app'
import { getMessages } from './panel/i18n'
import { createEmptySessionState, type SessionTranscriptState } from './parsers'
import { baseModelLabel, PricingEngine } from './pricing'
import type { AgentKind, AgentSummaryRow, TimeBucket } from './protocol'
import { computeLocalRollingUsage } from './quotas'
import { TranscriptScanner } from './scanner'
import * as workerModule from './worker'

function makeSession(
  agent: 'claude' | 'codex' | 'antigravity',
  sessionId: string,
  timestampMs: number,
  input: number,
  output: number
): AllTimeSessionInput {
  const total = input + output
  const model =
    agent === 'claude' ? 'claude-sonnet-4-6' : agent === 'codex' ? 'gpt-5.4' : 'gemini-3-pro'
  const state: SessionTranscriptState = {
    agent,
    sessionId,
    filePath: `/tmp/${agent}/${sessionId}.jsonl`,
    cwd: '/tmp/demo',
    cwdIsHeuristic: false,
    title: `${agent} ${sessionId}`,
    model,
    updatedAtMs: timestampMs,
    lastMtimeMs: timestampMs,
    lastSizeBytes: 1024,
    turnsByKey: new Map([
      [
        't1',
        {
          key: 't1',
          timestampMs,
          model,
          input,
          output,
          reasoning: 0,
          cacheRead: 0,
          cacheWrite: 0,
          total,
          durationSec: 2,
          tps: +(output / 2).toFixed(1)
        }
      ]
    ])
  }
  return {
    state,
    projectKey: 'demo',
    projectLabel: 'demo',
    botKey: '__manual__',
    botLabel: 'Manual workspace',
    botIsManual: true,
    provenance: 'orca',
    inWorktree: true,
    fallbackModelLabel: model
  }
}

describe('Frozen All-time archive & daily roll-up', () => {
  it('freezes >21d turns once with locked pricing and never re-prices them when pricing changes', () => {
    // 2026-12-06 is a Sunday
    const sunday1 = new Date(2026, 11, 6, 10, 0, 0).getTime()
    const boundary1 = computeFreezeBoundaryMs(sunday1)
    const oldTurnTs = boundary1 - 45 * 86_400_000 // ~76 days old
    const midTurnTs = boundary1 + 2 * 86_400_000 // inside the unfrozen window on sunday1, aged out by sunday2
    const recentTurnTs = sunday1 - 2 * 86_400_000

    const sessions = [
      makeSession('claude', 'c-old', oldTurnTs, 1_000_000, 100_000),
      makeSession('codex', 'x-mid', midTurnTs, 500_000, 50_000),
      makeSession('antigravity', 'a-recent', recentTurnTs, 200_000, 20_000)
    ]

    const pricingV1 = new PricingEngine()
    const archive1 = freezeArchiveEntries(null, sessions, pricingV1, sunday1)
    assert.equal(archive1.frozenBeforeMs, boundary1)
    assert.equal(archive1.entries.length, 1, 'Only turns strictly older than boundary1 are frozen')
    assert.equal(archive1.entries[0].agent, 'claude')
    const lockedClaudeCost = archive1.entries[0].costUsd
    assert.ok(lockedClaudeCost > 0)

    // Verify persistence round-trip
    const roundTripped = parseAllTimeArchive(JSON.parse(JSON.stringify(archive1)))
    assert.ok(roundTripped)
    assert.equal(roundTripped.entries[0].costUsd, lockedClaudeCost)

    // Next Sunday (+7 days): simulate a price change on Claude (10x higher)
    const sunday2 = new Date(2026, 11, 13, 10, 0, 0).getTime()
    const pricingV2 = new PricingEngine()
    pricingV2.loadFromCache({
      version: 1,
      syncedAt: sunday2,
      rates: {
        'claude-sonnet-4-6': { input: 30, output: 150, cacheRead: 3, cacheWrite: 37.5 },
        'gpt-5.4': { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 2 }
      }
    })

    const archive2 = freezeArchiveEntries(roundTripped, sessions, pricingV2, sunday2)
    const claudeEntryAfter = archive2.entries.find((e) => e.agent === 'claude')
    const codexEntryAfter = archive2.entries.find((e) => e.agent === 'codex')
    assert.ok(claudeEntryAfter)
    assert.ok(codexEntryAfter, 'Mid turn aged past boundary2 and was frozen on Sunday 2')
    assert.equal(
      claudeEntryAfter.costUsd,
      lockedClaudeCost,
      'Previously frozen Claude entry MUST keep its original locked cost and NEVER be re-priced'
    )

    // Merge frozen archive + recent sessions on-demand
    const allTime = buildAllTimeStatsPayload({
      archive: archive2,
      recentSessions: sessions,
      pricing: pricingV2,
      now: sunday2
    })
    assert.equal(allTime.all.tokens.total, 1_100_000 + 550_000 + 220_000)
    const byAgent = new Map(allTime.all.byAgent.map((r) => [r.agent, r]))
    assert.equal(byAgent.get('claude')?.tokens.total, 1_100_000)
    assert.equal(byAgent.get('claude')?.tokens.costUsd, lockedClaudeCost)
    assert.equal(byAgent.get('codex')?.tokens.total, 550_000)
    assert.equal(byAgent.get('antigravity')?.tokens.total, 220_000)

    // Regular 2s DashboardSnapshot stays strictly lean (day/week/month only)
    const snap = buildDashboardSnapshot(
      sessions.map((s) => s.state),
      { byNativeId: new Map(), accountHomes: new Map() },
      pricingV2,
      {
        focusedId: null,
        focusedProject: null,
        focusedName: null,
        focusedBranch: null,
        focusedPath: null,
        knownWorkspaces: [],
        liveAgents: []
      },
      sunday2
    )
    assert.equal('all' in snap.periods.all, false, 'Regular 2s snapshot must not carry All-time period')

    // Panel renders the All-time tab button and frozen archive note
    const zhHtml = renderDashboardShellHtml({
      snap,
      tab: 'all',
      scope: 'all',
      locale: 'zh-CN',
      lastPeriodTab: 'all',
      allTimeStats: allTime,
      nowMs: sunday2
    })
    assert.ok(zhHtml.includes('data-tab="all"'))
    assert.ok(zhHtml.includes('全部'))
    assert.ok(zhHtml.includes('每日自动更新'))
  })

  it('triggers the scheduled freeze once per local calendar day', () => {
    const day1 = new Date(2026, 11, 6, 9, 0, 0).getTime()
    const archive = freezeArchiveEntries(null, [], new PricingEngine(), day1)

    assert.equal(shouldRunScheduledFreeze(null, day1), true, 'Never frozen -> initial freeze')
    assert.equal(shouldRunScheduledFreeze(archive, new Date(2026, 11, 6, 23, 59, 0).getTime()), false)
    assert.equal(shouldRunScheduledFreeze(archive, new Date(2026, 11, 7, 0, 1, 0).getTime()), true)
    assert.equal(shouldRunScheduledFreeze(archive, new Date(2026, 11, 15, 10, 0, 0).getTime()), true)
  })

  it('freezes a turn before Claude Code would delete its transcript (30-day default cleanup)', () => {
    const DAY = 86_400_000
    const day1 = new Date(2026, 11, 1, 12, 0, 0).getTime()
    // A session whose only turn was its last activity: Claude Code deletes the file at day 30.
    const turnTs = day1 - 10 * DAY
    const sessions = [makeSession('claude', 'c-short', turnTs, 400_000, 40_000)]
    const pricing = new PricingEngine()

    let archive = freezeArchiveEntries(null, [], pricing, day1)
    let frozenAtAgeDays: number | null = null
    // Daily roll-ups while the transcript still exists (age < 30 days)
    for (let d = 1; d <= 30 && frozenAtAgeDays === null; d++) {
      const now = day1 + d * DAY
      const ageDays = Math.floor((now - turnTs) / DAY)
      if (ageDays >= 30) break
      archive = freezeArchiveEntries(archive, sessions, pricing, now)
      if (archive.entries.some((e) => e.agent === 'claude')) frozenAtAgeDays = ageDays
    }
    assert.ok(frozenAtAgeDays !== null, 'Turn must be frozen while its transcript still exists')
    assert.ok(frozenAtAgeDays <= FREEZE_AGE_DAYS + 1, `Frozen at age ${frozenAtAgeDays}d`)
    assert.ok(FREEZE_AGE_DAYS + 7 < 30, 'Keeps at least a week of slack before the 30-day cleanup')
    assert.ok(FREEZE_AGE_DAYS + MAX_FREEZE_HOLD_DAYS < 30, 'A held freeze still beats the cleanup')
  })

  it('holds the freeze when a day about to be frozen lost tokens, but not forever', () => {
    const DAY = 86_400_000
    const day1 = new Date(2026, 11, 10, 12, 0, 0).getTime()
    const pricing = new PricingEngine()
    const archive = freezeArchiveEntries(null, [], pricing, day1)
    const turnTs = archive.frozenBeforeMs + 3_600_000 // frozen by the next day's roll-up
    const full = [makeSession('claude', 'a', turnTs, 900, 100), makeSession('codex', 'b', turnTs, 400, 100)]
    const partial = full.slice(0, 1)
    const check = (prev: ReturnType<typeof parseDailyTotals>, sessions: AllTimeSessionInput[], now: number, agents = ['claude', 'codex'] as const) =>
      checkDailyTotals(prev, archive, sessions, [...agents], now)

    const first = check(parseDailyTotals(null), full, day1)
    assert.equal(first.ready, true)
    const held = check(first.totals, partial, day1 + DAY)
    assert.equal(held.ready, false)
    assert.deepEqual(held.shrunk, ['2026-11-19 codex'])
    assert.equal(held.totals.days['2026-11-19'].codex, 500, 'The higher total stays on record')
    assert.equal(check(held.totals, full, day1 + DAY).ready, true, 'A complete scan releases it')
    assert.equal(check(held.totals, partial, day1 + (1 + MAX_FREEZE_HOLD_DAYS) * DAY).ready, true)
    assert.equal(
      checkDailyTotals(first.totals, archive, partial, ['claude'], day1 + DAY).ready,
      true,
      'An agent switched off in the settings does not hold the freeze'
    )
  })

  it('worker freezes only after the startup backfill has read every transcript', async () => {
    const DAY = 86_400_000
    const now = Date.now()
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'token-meter-freeze-'))
    const dir = path.join(tmp, '.claude', 'projects', 'demo')
    fs.mkdirSync(dir, { recursive: true })
    const turnTs = now - 25 * DAY
    const file = path.join(dir, 'old.jsonl')
    fs.writeFileSync(
      file,
      `${JSON.stringify({
        type: 'assistant',
        sessionId: 'old',
        uuid: 'u1',
        cwd: tmp,
        timestamp: new Date(turnTs).toISOString(),
        message: { id: 'm1', role: 'assistant', model: 'claude-sonnet-4-6', usage: { input_tokens: 1000, output_tokens: 234 } }
      })}\n`
    )
    fs.utimesSync(file, new Date(turnTs), new Date(turnTs))
    const before = freezeArchiveEntries(null, [], new PricingEngine(), now - 10 * DAY)

    const savedEnv = [process.env.TOKEN_PULSE_HOME_DIR, process.env.TOKEN_PULSE_ORCA_DATA_DIR]
    process.env.TOKEN_PULSE_HOME_DIR = tmp
    process.env.TOKEN_PULSE_ORCA_DATA_DIR = tmp
    workerModule.setWorktreePsRunnerForTests(async () => ({ ok: true, result: { worktrees: [] } }))
    workerModule.setQuotaEngineOptionsForTests({ execCli: async () => ({ ok: false, error: 'skip' }) })
    const origScan = TranscriptScanner.prototype.scanAsync
    let release = (): void => {}
    const gate = new Promise<void>((resolve) => (release = resolve))
    let backfillStarted = false
    TranscriptScanner.prototype.scanAsync = async function (options = {}) {
      if (options.minMtimeMs === undefined) {
        backfillStarted = true
        await gate
      }
      return origScan.call(this, options)
    }
    const until = async (done: () => boolean, what: string): Promise<void> => {
      const deadline = Date.now() + 5000
      while (!done()) {
        if (Date.now() > deadline) throw new Error(`timed out: ${what}`)
        await new Promise((r) => setTimeout(r, 10))
      }
    }
    const host = mockHost({
      storage: { [ALL_TIME_ARCHIVE_STORAGE_KEY]: JSON.parse(JSON.stringify(before)) },
      results: {
        'workspace.list': () => ({ workspaces: [], truncated: false }),
        'agents.list': () => ({ agents: [] }),
        'agent.listSessions': () => ({ sessions: [], truncated: false }),
        'statusBar.update': () => ({ ok: true })
      }
    })
    const stored = (): AllTimeArchiveV1 =>
      host.data().storage[ALL_TIME_ARCHIVE_STORAGE_KEY] as unknown as AllTimeArchiveV1
    const worker = await mountWorker(workerModule, { host })
    try {
      await until(() => backfillStarted, 'backfill start')
      await worker.request('stats.allTime', {})
      assert.equal(stored().frozenBeforeMs, before.frozenBeforeMs, 'Opening All mid-scan must not freeze')

      release()
      await until(() => stored().frozenBeforeMs > before.frozenBeforeMs, 'freeze after backfill')
      assert.equal(stored().entries.reduce((sum, e) => sum + e.total, 0), 1234)
      const { storage } = host.data()
      assert.deepEqual((storage[archiveBackupSlot(now).key] as { archive?: unknown }).archive, before)
      const recorded = parseDailyTotals(storage[DAILY_TOTALS_STORAGE_KEY])
      assert.deepEqual(Object.values(recorded.days).map((d) => d.claude), [1234])
    } finally {
      release()
      TranscriptScanner.prototype.scanAsync = origScan
      await worker.deactivate()
      workerModule.setWorktreePsRunnerForTests(null)
      workerModule.setQuotaEngineOptionsForTests(null)
      for (const [i, key] of ['TOKEN_PULSE_HOME_DIR', 'TOKEN_PULSE_ORCA_DATA_DIR'].entries()) {
        if (savedEnv[i] === undefined) delete process.env[key]
        else process.env[key] = savedEnv[i]
      }
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})

describe('Usage grouped by model, not by reasoning level', () => {
  const HOUR = 3_600_000
  const now = new Date(2026, 11, 20, 12, 0, 0).getTime()
  const pricing = new PricingEngine()

  const session = (agent: AgentKind, model: string, total: number, times = [now - HOUR]): SessionTranscriptState => {
    const s = createEmptySessionState(`${agent}-${model}`, agent, `/tmp/${agent}-${model}.jsonl`)
    s.latestModel = model
    for (const timestampMs of times) {
      s.turnsByKey.set(String(timestampMs), {
        turnKey: String(timestampMs), timestampMs, input: total, output: 0, reasoning: 0, cacheRead: 0,
        cacheWrite: 0, total, durationSec: null, tps: null, model, explicitCostUsd: null
      })
    }
    s.updatedAtMs = Math.max(...times)
    s.lastMtimeMs = s.updatedAtMs
    return s
  }
  const snapshot = (sessions: SessionTranscriptState[]) =>
    buildDashboardSnapshot(
      sessions,
      { byNativeId: new Map(), accountHomes: new Map() },
      pricing,
      { focusedPath: null, focusedName: null, focusedBranch: null, liveAgents: [] },
      now
    )
  const allTime = (sessions: SessionTranscriptState[]) => {
    const inputs = sessions.map((state) => ({ ...makeSession('claude', state.sessionId, now, 0, 0), state }))
    const archive = freezeArchiveEntries(null, inputs, pricing, now)
    return { archive, all: buildAllTimeStatsPayload({ archive, recentSessions: inputs, pricing, now }).all }
  }
  const rows = (list: readonly { modelLabel: string; tokens: { total: number } }[] = []) =>
    list.map((r) => [r.modelLabel, r.tokens.total])
  const agentRow = (period: { byAgent: AgentSummaryRow[] }, agent: AgentKind) =>
    period.byAgent.find((r) => r.agent === agent)

  it('drops only a trailing reasoning level, and only for Antigravity', () => {
    for (const level of ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
      assert.equal(baseModelLabel('antigravity', `gemini-4-neon-${level}`), 'gemini-4-neon')
    }
    assert.equal(baseModelLabel('antigravity', 'gemini-3.5-flash-lite'), 'gemini-3.5-flash-lite')
    assert.equal(baseModelLabel('antigravity', '-high'), '-high', 'A label is never emptied')
    assert.equal(baseModelLabel('codex', 'gpt-5.1-codex-max'), 'gpt-5.1-codex-max')
    assert.equal(baseModelLabel('claude', 'mistral-medium'), 'mistral-medium')
  })

  it('merges levels in the period views and in the frozen archive', () => {
    const times = [now - HOUR, now - 40 * 24 * HOUR]
    const sessions = ['high', 'medium', 'low'].map((level, i) =>
      session('antigravity', `gemini-4-neon-${level}`, 100 * (i + 1), times)
    )
    sessions.push(session('claude', 'mistral-medium', 50, times))
    const snap = snapshot(sessions)
    assert.deepEqual(rows(snap.periods.all.month.byModel), [['gemini-4-neon', 600], ['mistral-medium', 50]])
    const antigravity = snap.sessions.find((s) => s.agent === 'antigravity')
    assert.match(antigravity?.modelLabel ?? '', /-(high|medium|low)$/, 'Sessions still show the level')

    const { archive, all } = allTime(sessions)
    assert.equal(archive.entries.length, 4, 'The archive keeps the names it was given')
    assert.deepEqual(rows(all.byModel), [['gemini-4-neon', 1200], ['mistral-medium', 100]])
  })

  it('takes the provider of an agent from its top model after grouping', () => {
    const times = [now - HOUR, now - 40 * 24 * HOUR]
    const sessions = [
      session('antigravity', 'claude-opus-5-5', 600, times),
      session('antigravity', 'gemini-4-neon-high', 400, times),
      session('antigravity', 'gemini-4-neon-medium', 400, times)
    ]
    const month = agentRow(snapshot(sessions).periods.all.month, 'antigravity')
    assert.deepEqual([month?.topModel, month?.providerLabel], ['gemini-4-neon', 'Google'])
    // All-time has its own name for Gemini models used in Antigravity.
    const all = agentRow(allTime(sessions).all, 'antigravity')
    assert.deepEqual([all?.topModel, all?.providerLabel], ['gemini-4-neon', 'Antigravity'])
  })

  it('drops the level from the fallback model of a period without turns', () => {
    const { day } = snapshot([session('antigravity', 'gemini-4-neon-high', 100, [now - 72 * HOUR])]).periods.all
    assert.equal(agentRow(day, 'antigravity')?.tokens.total, 0)
    assert.equal(agentRow(day, 'antigravity')?.topModel, 'gemini-4-neon')
  })

  it('merges levels in the 7-day model mix of Quotas', () => {
    const usage = computeLocalRollingUsage(
      [
        session('antigravity', 'gemini-4-neon-high', 100),
        session('antigravity', 'gemini-4-neon-medium', 200),
        session('claude', 'mistral-medium', 100)
      ],
      pricing,
      now
    )
    assert.deepEqual(usage.antigravity.modelMix7d, [{ model: 'gemini-4-neon', totalTokens: 300, pct: 100 }])
    assert.deepEqual(usage.claude.modelMix7d, [{ model: 'mistral-medium', totalTokens: 100, pct: 100 }])
  })
})

describe('Month dot matrix', () => {
  it('draws a column of 3-hour dots and a day total for each day', () => {
    const now = new Date(2026, 11, 20, 23, 0, 0).getTime()
    const session = createEmptySessionState('s1', 'claude', '/tmp/s1.jsonl')
    const add = (day: number, hour: number, total: number): void => {
      const timestampMs = new Date(2026, 11, day, hour, 30).getTime()
      session.turnsByKey.set(String(timestampMs), {
        timestampMs,
        model: 'claude-opus-5-6',
        input: total,
        output: 0,
        reasoning: 0,
        cacheRead: 0,
        cacheWrite: 0,
        total,
        durationSec: null,
        tps: null
      })
    }
    add(14, 0, 8_000) // a Monday
    add(14, 2, 8_000)
    add(20, 22, 2_000)
    const snap = buildDashboardSnapshot(
      [session],
      { byNativeId: new Map(), accountHomes: new Map() },
      new PricingEngine(),
      { focusedPath: null, focusedName: null, focusedBranch: null, liveAgents: [] },
      now
    )
    const { week, month } = snap.periods.all
    assert.deepEqual(month.buckets[23].slots, [16_000, 0, 0, 0, 0, 0, 0, 0])
    assert.deepEqual(month.buckets[29].slots, [0, 0, 0, 0, 0, 0, 0, 2_000])
    assert.equal(week.buckets[0].slots, undefined)

    const html = renderTokenHeatmapHtml(month.buckets, getMessages('en'))
    assert.equal(html.match(/<circle/g)?.length, 30 * 9)
    assert.deepEqual(
      [...html.matchAll(/r="([\d.]+)" class="tp-heat-([1-4])"/g)].map((m) => [m[1], m[2]]),
      [['5.5', '4'], ['5.5', '4'], ['3.5', '2'], ['3.5', '2']]
    )
    assert.match(html, />12\/14 00:00-03:00: 16\.0K tok</)
    assert.match(html, /text-anchor="middle">12\/14</)
  })
})

describe('Week trend', () => {
  const week = (rows: [number, number][]): TimeBucket[] =>
    rows.map(([claude, codex], i) => ({
      key: String(i),
      label: `12/${i + 1}`,
      startMs: i,
      endMs: i + 1,
      totalTokens: claude + codex,
      costUsd: 0,
      byAgent: { claude, codex, antigravity: 0, gemini: 0 }
    }))

  it('draws one curve per used agent over a bar for the total of each day', () => {
    const html = renderTrendChartHtml(week([[0, 0], [3e6, 1e6], [0, 2e6], [4e6, 0]]), getMessages('en'))
    assert.equal(html.match(/class="tp-trend-line"/g)?.length, 2)
    const heights = [...html.matchAll(/tp-trend-total"[^>]* height="([\d.]+)"/g)].map((m) => Number(m[1]))
    assert.deepEqual(heights, [0, 134, 67, 134])
    const ticks = [...html.matchAll(/top:[\d.]+px">([^<]+)</g)].map((m) => m[1])
    assert.deepEqual(ticks, ['0', '1M', '2M', '3M', '4M'])
    assert.doesNotMatch(html, /NaN|Infinity/)
  })

  it('labels only some of many months, the latest one included', () => {
    const labels = (n: number): string[] => {
      const rows = Array.from({ length: n }, (): [number, number] => [1e6, 0])
      const html = renderTrendChartHtml(week(rows), getMessages('en'))
      return [...html.matchAll(/translateX\(-?\d+%\)">([^<]+)</g)].map((m) => m[1])
    }
    assert.equal(labels(7).length, 7)
    assert.deepEqual(labels(9), ['12/1', '12/3', '12/5', '12/7', '12/9'])
    assert.deepEqual(labels(24), ['12/4', '12/9', '12/14', '12/19', '12/24'])
  })

  it('ends the curves of today at the current hour and labels every sixth hour', () => {
    const hours = week(Array.from({ length: 24 }, (_, i): [number, number] => [i < 3 ? 1e6 : 0, 0])).map((b, i) => ({
      ...b,
      key: `h-${i}`,
      label: `${String(i).padStart(2, '0')}:00`
    }))
    const html = renderTrendChartHtml(hours, getMessages('en'), 2.5)
    assert.equal(html.match(/tp-trend-line" d="([^"]+)"/)?.[1].match(/C/g)?.length, 2)
    assert.equal(html.match(/class="tp-trend-total"/g)?.length, 24)
    const labels = [...html.matchAll(/translateX\(-?\d+%\)">([^<]+)</g)].map((m) => m[1])
    assert.deepEqual(labels, ['00:00', '06:00', '12:00', '18:00', '23:00'])
    assert.doesNotMatch(renderTrendChartHtml(hours, getMessages('en'), 0), /NaN|Infinity/)
  })

  it('sums up active days, the daily average and the heaviest day', () => {
    const html = renderChartFactsHtml(week([[0, 0], [3e6, 1e6], [0, 2e6]]), getMessages('en'))
    const values = [...html.matchAll(/<b>([^<]+)<\/b><small>([^<]+)|<b>([^<]+)/g)].map((m) => m[3] ?? `${m[1]} ${m[2]}`)
    assert.deepEqual(values, ['2 / 3', '2.00M', '4.00M 12/2'])
  })

  it('stays valid without any usage', () => {
    assert.equal(renderChartFactsHtml(week([[0, 0]]), getMessages('en')), '')
    const html = renderTrendChartHtml(week([[0, 0], [0, 0]]), getMessages('en'))
    assert.doesNotMatch(html, /NaN|Infinity|tp-trend-line/)
  })

  it('replaces day totals recorded in another time zone instead of comparing them', () => {
    const now = new Date(2026, 11, 10, 12, 0, 0).getTime()
    const archive = freezeArchiveEntries(null, [], new PricingEngine(), now)
    const sessions = [makeSession('claude', 'a', archive.frozenBeforeMs + 3_600_000, 900, 100)]
    const prev = { version: 1 as const, days: { '2026-11-19': { claude: 5000 } }, heldSinceMs: null }
    assert.equal(checkDailyTotals(prev, archive, sessions, ['claude'], now + 86_400_000).ready, false)
    const moved = checkDailyTotals(prev, archive, sessions, ['claude'], now + 86_400_000, 'Asia/Shanghai')
    assert.equal(moved.ready, true)
    assert.equal(moved.totals.days['2026-11-19'].claude, 1000)
    assert.equal(parseDailyTotals(moved.totals).timeZone, 'Asia/Shanghai')
  })

  it('keeps the hours of old sessions in the cache and reads day-merged entries again', async () => {
    const now = Date.now()
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'token-meter-hours-'))
    try {
      const dir = path.join(tmp, '.claude', 'projects', 'demo')
      fs.mkdirSync(dir, { recursive: true })
      const first = new Date(now - 12 * 86_400_000)
      first.setHours(1, 10, 0, 0)
      const times = [0, 5, 600].map((min) => first.getTime() + min * 60_000)
      const file = path.join(dir, 'old.jsonl')
      fs.writeFileSync(
        file,
        times
          .map((ts, i) =>
            JSON.stringify({
              type: 'assistant',
              sessionId: 'old',
              cwd: tmp,
              timestamp: new Date(ts).toISOString(),
              message: { id: `m${i}`, model: 'claude-sonnet-4-6', usage: { input_tokens: 100, output_tokens: 0 } }
            })
          )
          .join('\n') + '\n'
      )
      fs.utimesSync(file, new Date(times[2]), new Date(times[2]))
      const scanner = new TranscriptScanner({ homeDir: tmp, orcaAppDirs: [] })
      await scanner.scanAsync({ forceFullDiscovery: true, now })
      const cache = scanner.consumeHistoricalCacheSnapshot(now)
      assert.ok(cache)
      const [entry] = Object.values(cache.files)
      assert.deepEqual(
        entry.turns.map((t) => [new Date(t.ts).getHours(), t.tot]),
        [[1, 200], [11, 100]]
      )

      const cachedTurns = (keys: string): number => {
        const copy = JSON.parse(JSON.stringify(cache))
        for (const f of Object.values(copy.files) as { turns: { k: string }[] }[]) {
          f.turns.forEach((t, i) => (t.k = `${keys}${i}`))
        }
        const next = new TranscriptScanner({ homeDir: tmp, orcaAppDirs: [] })
        next.hydrateHistoricalCache(copy)
        return next.scan({ now }).reduce((sum, st) => sum + st.turnsByKey.size, 0)
      }
      assert.equal(cachedTurns('h'), 2, 'Hour-merged entries are used as they are')
      assert.equal(cachedTurns('d'), 3, 'Day-merged entries from 0.6.1 are read from the file again')
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('counts days in Beijing time when the setting asks for it, and in system time again after', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'token-meter-zone-'))
    const dir = path.join(tmp, '.claude', 'projects', 'demo')
    fs.mkdirSync(dir, { recursive: true })
    const savedEnv = [process.env.TOKEN_PULSE_HOME_DIR, process.env.TOKEN_PULSE_ORCA_DATA_DIR]
    const systemZone = Intl.DateTimeFormat().resolvedOptions().timeZone
    process.env.TOKEN_PULSE_HOME_DIR = tmp
    process.env.TOKEN_PULSE_ORCA_DATA_DIR = tmp
    workerModule.setWorktreePsRunnerForTests(async () => ({ ok: true, result: { worktrees: [] } }))
    workerModule.setQuotaEngineOptionsForTests({ execCli: async () => ({ ok: false, error: 'skip' }) })
    // Two days ago at 20:30 UTC, which is 04:30 of the next day in Beijing.
    const turnTs = Math.floor(Date.now() / 86_400_000 - 2) * 86_400_000 + 20.5 * 3_600_000
    const beijing = new Date(turnTs + 8 * 3_600_000).toISOString()
    const local = new Date(turnTs)
    const systemDay = [local.getFullYear(), local.getMonth() + 1, local.getDate()]
      .map((n) => String(n).padStart(2, '0'))
      .join('-')
    const file = path.join(dir, 's.jsonl')
    fs.writeFileSync(
      file,
      `${JSON.stringify({
        type: 'assistant',
        sessionId: 's',
        cwd: tmp,
        timestamp: new Date(turnTs).toISOString(),
        message: { id: 'm1', model: 'claude-sonnet-4-6', usage: { input_tokens: 1000, output_tokens: 0 } }
      })}\n`
    )
    fs.utimesSync(file, new Date(turnTs), new Date(turnTs))
    let api: OrcaWorkerApi | null = null
    const host = mockHost({
      settings: { timeZone: 'Asia/Shanghai' },
      results: {
        'workspace.list': () => ({ workspaces: [], truncated: false }),
        'agents.list': () => ({ agents: [] }),
        'agent.listSessions': () => ({ sessions: [], truncated: false }),
        'statusBar.update': () => ({ ok: true })
      }
    })
    const worker = await mountWorker(
      { ...workerModule, default: (orca: OrcaWorkerApi) => workerModule.default((api = orca)) },
      { host }
    )
    try {
      const dayWithTokens = async (): Promise<{ zone?: string; key?: string }> => {
        const deadline = Date.now() + 5000
        for (;;) {
          const snap = await worker.request('dashboard.get', { forceScan: true })
          const hit = snap.periods.all.month.buckets.find((b: TimeBucket) => b.totalTokens > 0)
          if (hit || Date.now() > deadline) return { zone: snap.timeZone, key: hit?.key }
          await new Promise((r) => setTimeout(r, 20))
        }
      }
      assert.deepEqual(await dayWithTokens(), { zone: 'Asia/Shanghai', key: beijing.slice(0, 10) })
      assert.equal(new Date(turnTs).getHours(), 4)

      await api!.settings.set('timeZone', 'system')
      await new Promise((r) => setTimeout(r, 50))
      assert.deepEqual(await dayWithTokens(), { zone: undefined, key: systemDay })
    } finally {
      await worker.deactivate()
      process.env.TZ = systemZone
      workerModule.setWorktreePsRunnerForTests(null)
      workerModule.setQuotaEngineOptionsForTests(null)
      for (const [i, key] of ['TOKEN_PULSE_HOME_DIR', 'TOKEN_PULSE_ORCA_DATA_DIR'].entries()) {
        if (savedEnv[i] === undefined) delete process.env[key]
        else process.env[key] = savedEnv[i]
      }
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

})
