import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { buildDashboardSnapshot } from './aggregator'
import {
  buildAllTimeStatsPayload,
  computeFreezeBoundaryMs,
  freezeArchiveEntries,
  parseAllTimeArchive,
  shouldRunScheduledFreeze,
  type AllTimeSessionInput
} from './all-time-archive'
import { renderDashboardShellHtml } from './panel/app'
import type { SessionTranscriptState } from './parsers'
import { PricingEngine } from './pricing'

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

describe('Frozen All-time archive & Sunday roll-up', () => {
  it('freezes >31d turns once with locked pricing and never re-prices them when pricing changes', () => {
    // 2026-12-06 is a Sunday
    const sunday1 = new Date(2026, 11, 6, 10, 0, 0).getTime()
    const boundary1 = computeFreezeBoundaryMs(sunday1)
    const oldTurnTs = boundary1 - 45 * 86_400_000 // ~76 days old
    const midTurnTs = boundary1 + 2 * 86_400_000 // inside rolling 31d window on sunday1, aged out by sunday2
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
    assert.ok(zhHtml.includes('每周日自动更新'))
  })

  it('triggers scheduled freeze only on Sunday (once per Sunday) or after >=7d catch-up', () => {
    const sunday = new Date(2026, 11, 6, 9, 0, 0).getTime()
    const archive = freezeArchiveEntries(null, [], new PricingEngine(), sunday)

    // Same Sunday later -> false
    assert.equal(shouldRunScheduledFreeze(archive, new Date(2026, 11, 6, 20, 0, 0).getTime()), false)
    // Wednesday (+3d) -> false
    assert.equal(shouldRunScheduledFreeze(archive, new Date(2026, 11, 9, 10, 0, 0).getTime()), false)
    // Saturday (+6d) -> false
    assert.equal(shouldRunScheduledFreeze(archive, new Date(2026, 11, 12, 23, 0, 0).getTime()), false)
    // Next Sunday (+7d) -> true
    assert.equal(shouldRunScheduledFreeze(archive, new Date(2026, 11, 13, 8, 0, 0).getTime()), true)
    // Missed Sunday, next Tuesday (+9d) -> true (catch-up)
    assert.equal(shouldRunScheduledFreeze(archive, new Date(2026, 11, 15, 10, 0, 0).getTime()), true)
  })
})
