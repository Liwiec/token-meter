import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { buildDashboardSnapshot } from './aggregator'
import { renderDashboardShellHtml } from './panel/app'
import type { SessionTranscriptState } from './parsers'
import { PricingEngine } from './pricing'

function makeSession(
  agent: 'claude' | 'codex' | 'antigravity',
  sessionId: string,
  timestampMs: number,
  input: number,
  output: number
): SessionTranscriptState {
  const total = input + output
  return {
    agent,
    sessionId,
    filePath: `/tmp/${agent}/${sessionId}.jsonl`,
    cwd: '/tmp/demo',
    cwdIsHeuristic: false,
    title: `${agent} ${sessionId}`,
    model: agent === 'claude' ? 'claude-sonnet-4-6' : agent === 'codex' ? 'gpt-5.4' : 'gemini-3-pro',
    updatedAtMs: timestampMs,
    lastMtimeMs: timestampMs,
    lastSizeBytes: 1024,
    turnsByKey: new Map([
      [
        't1',
        {
          key: 't1',
          timestampMs,
          model: agent === 'claude' ? 'claude-sonnet-4-6' : agent === 'codex' ? 'gpt-5.4' : 'gemini-3-pro',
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
}

describe('All-time period tab', () => {
  it('includes turns older than 30 days in periods.all.all while excluding them from month', () => {
    const now = Date.UTC(2026, 11, 10, 12, 0, 0)
    const oldTs = now - 120 * 86_400_000
    const recentTs = now - 2 * 86_400_000

    const sessions: SessionTranscriptState[] = [
      makeSession('claude', 'c-old', oldTs, 10_000, 2_000),
      makeSession('codex', 'x-old', oldTs + 1000, 5_000, 1_000),
      makeSession('antigravity', 'a-recent', recentTs, 3_000, 500)
    ]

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
        liveAgents: []
      },
      now
    )

    assert.equal(snap.periods.all.month.tokens.total, 3_500)
    assert.equal(snap.periods.all.all.tokens.total, 21_500)
    assert.equal(snap.periods.all.all.deltaPercent, null)
    assert.ok(snap.periods.all.all.buckets.length >= 4)

    const byAgent = new Map(snap.periods.all.all.byAgent.map((r) => [r.agent, r.tokens.total]))
    assert.equal(byAgent.get('claude'), 12_000)
    assert.equal(byAgent.get('codex'), 6_000)
    assert.equal(byAgent.get('antigravity'), 3_500)

    const zhHtml = renderDashboardShellHtml({
      snap,
      tab: 'all',
      scope: 'all',
      locale: 'zh-CN',
      lastPeriodTab: 'all',
      nowMs: now
    })
    assert.ok(zhHtml.includes('data-tab="all"'), 'Must render All-time tab button')
    assert.ok(zhHtml.includes('全部'), 'Must render 全部 label in zh-CN')
    assert.ok(zhHtml.includes('全部历史按月分布趋势'), 'Must render all-time chart header in zh-CN')
  })
})
