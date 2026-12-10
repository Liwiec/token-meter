import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import { buildDashboardSnapshot, type WorkspaceRuntimeContext } from './aggregator'
import type { JournalIndex } from './journal'
import { renderDashboardShellHtml, renderLiveAgentDetailHtml } from './panel/app'
import {
  formatCostDisplay,
  getCostDisplayTooltip,
  getMessages,
  type SupportedLocale
} from './panel/i18n'
import { createEmptySessionState, type SessionTranscriptState } from './parsers'
import {
  BUILTIN_MODEL_RATES,
  normalizeModelId,
  parseModelsDevPayload,
  parseOpenRouterPayload,
  PricingEngine,
  providerLabelForAgent
} from './pricing'
import { mergeCostAvailabilityState } from './protocol'
import { computeLocalRollingUsage } from './quotas'
import {
  MAX_HISTORICAL_CACHE_BYTES,
  ORCA_STORAGE_VALUE_MAX_BYTES,
  TranscriptScanner
} from './scanner'
import * as workerModule from './worker'

function emptyJournal(): JournalIndex {
  return { byNativeId: new Map(), accountHomes: new Map() }
}

function emptyRuntime(): WorkspaceRuntimeContext {
  return {
    focusedName: null,
    focusedBranch: null,
    focusedPath: null,
    liveAgents: []
  }
}

function makeTurnSession(params: {
  id: string
  agent: 'claude' | 'codex' | 'antigravity' | 'gemini'
  now: number
  cwd?: string
  latestModel?: string | null
  turns: Array<{
    key: string
    model: string | null
    input: number
    output: number
    reasoning?: number
    cacheRead?: number
    cacheWrite?: number
    explicitCostUsd?: number | null
    tsOffsetMs?: number
  }>
}): SessionTranscriptState {
  const st = createEmptySessionState(params.id, params.agent, `/tmp/${params.id}.jsonl`)
  st.cwd = params.cwd ?? '/Users/dev/proj/main'
  st.latestModel = params.latestModel ?? params.turns.at(-1)?.model ?? null
  st.createdAtMs = params.now - 60_000
  st.updatedAtMs = params.now - 5_000
  st.orcaObserved = true
  for (const t of params.turns) {
    const reasoning = t.reasoning ?? 0
    const cacheRead = t.cacheRead ?? 0
    const cacheWrite = t.cacheWrite ?? 0
    st.turnsByKey.set(t.key, {
      turnKey: t.key,
      timestampMs: params.now - (t.tsOffsetMs ?? 10_000),
      input: t.input,
      output: t.output,
      reasoning,
      cacheRead,
      cacheWrite,
      total: t.input + t.output + reasoning + cacheRead + cacheWrite,
      durationSec: 2,
      tps: (t.output + reasoning) / 2,
      model: t.model,
      explicitCostUsd: t.explicitCostUsd ?? null
    })
  }
  return st
}

describe('DeepSeek pricing ingestion & cross-provider heuristic isolation', () => {
  test('parseModelsDevPayload and parseOpenRouterPayload parse DeepSeek models with zero extra network requests', async () => {
    const mdParsed = parseModelsDevPayload({
      deepseek: {
        models: {
          'deepseek-flash': { cost: { input: 0.15, output: 0.6, cache_read: 0.003 } },
          'deepseek-v4-pro': { cost: { input: 0.66, output: 1.98, cache_read: 0.022 } },
          'deepseek-v4-flash': { cost: { input: 0.15, output: 0.6, cache_read: 0.003 } },
          'deepseek-chat': { cost: { input: 0.28, output: 0.42, cache_read: 0.028 } },
          'deepseek-reasoner': { cost: { input: 0.28, output: 0.42, cache_read: 0.028 } },
          'deepseek-bad': { cost: { input: -5, output: 1 } }
        }
      }
    })
    assert.deepEqual(mdParsed['deepseek-flash'], {
      input: 0.15,
      output: 0.6,
      cacheRead: 0.003,
      cacheWrite: 0.15
    })
    assert.deepEqual(mdParsed['deepseek-v4-pro'], {
      input: 0.66,
      output: 1.98,
      cacheRead: 0.022,
      cacheWrite: 0.66
    })
    assert.equal(mdParsed['deepseek-chat'].input, 0.28)
    assert.equal(mdParsed['deepseek-reasoner'].output, 0.42)
    assert.equal(mdParsed['deepseek-bad'], undefined)

    const orParsed = parseOpenRouterPayload({
      data: [
        {
          id: 'deepseek/deepseek-v4-pro',
          pricing: {
            prompt: '0.00000056',
            completion: '0.00000154',
            input_cache_read: '0.00000022'
          }
        },
        {
          id: 'deepseek/deepseek-v4.1-flash-1017',
          pricing: {
            prompt: '0.00000012',
            completion: '0.00000048',
            input_cache_read: '0.0000000024'
          }
        },
        {
          // Variant suffix should not overwrite base rate
          id: 'deepseek/deepseek-v4.1-flash-1017:tee',
          pricing: {
            prompt: '0.0000003',
            completion: '0.0000012',
            input_cache_read: '0.000000006'
          }
        },
        {
          id: 'deepseek/deepseek-chat',
          pricing: {
            prompt: '0.00000028',
            completion: '0.00000042',
            input_cache_read: '0.000000028'
          }
        }
      ]
    })
    // Unprefixed normalized keys only (no redundant deepseek/deepseek-* duplicate keys)
    assert.deepEqual(orParsed['deepseek-v4-pro'], {
      input: 0.56,
      output: 1.54,
      cacheRead: 0.22,
      cacheWrite: 0.56
    })
    assert.equal(orParsed['deepseek-v4.1-flash-1017'].input, 0.12)
    assert.equal(orParsed['deepseek-chat'].input, 0.28)
    assert.equal(orParsed['deepseek/deepseek-v4-pro'], undefined)
    assert.equal(orParsed['deepseek/deepseek-chat'], undefined)
    assert.equal(mdParsed['deepseek/deepseek-flash'], undefined)

    // Verify syncOnline uses strictly the existing 2 endpoints (zero extra requests)
    const fetchedUrls: string[] = []
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input)
      fetchedUrls.push(url)
      if (url.includes('openrouter.ai')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'deepseek/deepseek-v4.1-flash-1017',
                pricing: {
                  prompt: '0.00000012',
                  completion: '0.00000048',
                  input_cache_read: '0.0000000024'
                }
              }
            ]
          }),
          { status: 200 }
        )
      }
      return new Response(
        JSON.stringify({
          deepseek: {
            models: {
              'deepseek-flash': { cost: { input: 0.14, output: 0.55, cache_read: 0.0025 } },
              'deepseek-v4-pro': { cost: { input: 0.65, output: 1.95, cache_read: 0.02 } }
            }
          }
        }),
        { status: 200 }
      )
    }

    const engine = new PricingEngine(mockFetch)
    const status = await engine.syncOnline(2000)
    assert.equal(status.source, 'online')
    assert.deepEqual(fetchedUrls, [
      'https://openrouter.ai/api/v1/models',
      'https://models.dev/api.json'
    ])
    assert.equal(engine.resolveRate('claude', 'deepseek-flash')?.input, 0.14)
    assert.equal(engine.resolveRate('codex', 'deepseek/deepseek-v4-pro')?.input, 0.65)
    assert.equal(engine.resolveRate('gemini', 'deepseek/deepseek-v4.1-flash-1017')?.input, 0.12)
  })

  test('deepseek-flash hits DeepSeek rate offline & online and never collides with gemini-3-flash; custom flash/mini/opus models do not cross-match', () => {
    const engine = new PricingEngine()

    // Builtin DeepSeek coverage
    for (const id of [
      'deepseek-flash',
      'deepseek-v4-flash',
      'deepseek-v4-pro',
      'deepseek-chat',
      'deepseek-reasoner'
    ]) {
      assert.ok(BUILTIN_MODEL_RATES[id], `Expected builtin rate for ${id}`)
    }

    // deepseek-flash resolves to DeepSeek (0.15/0.60), NOT gemini-3-flash (0.30/2.50)
    const dsFlash = engine.resolveRate('gemini', 'deepseek-flash')
    assert.ok(dsFlash)
    assert.equal(dsFlash!.input, BUILTIN_MODEL_RATES['deepseek-flash'].input)
    assert.equal(dsFlash!.output, BUILTIN_MODEL_RATES['deepseek-flash'].output)
    assert.notEqual(dsFlash!.output, BUILTIN_MODEL_RATES['gemini-3-flash'].output)

    const dsPrefixedFlash = engine.resolveRate('claude', 'deepseek/deepseek-flash')
    assert.deepEqual(dsPrefixedFlash, dsFlash)

    const dsV41Flash = engine.resolveRate('codex', 'deepseek-v4.1-flash-1017')
    assert.deepEqual(dsV41Flash, dsFlash)

    const dsV4Pro = engine.resolveRate('claude', 'deepseek/deepseek-v4-pro')
    assert.deepEqual(dsV4Pro, BUILTIN_MODEL_RATES['deepseek-v4-pro'])

    assert.equal(providerLabelForAgent('claude', 'deepseek-flash'), 'DeepSeek')
    assert.equal(providerLabelForAgent('codex', 'deepseek/deepseek-v4-pro'), 'DeepSeek')
    assert.equal(normalizeModelId('us.deepseek.deepseek-v4-pro'), 'deepseek-v4-pro')

    // Cross-provider isolation: Gemini models containing "mini" must NOT match OpenAI mini/terra!
    const geminiUltra = engine.resolveRate('gemini', 'gemini-4-ultra-preview')
    assert.deepEqual(geminiUltra, BUILTIN_MODEL_RATES['gemini-3-pro'])
    const geminiLite = engine.resolveRate('gemini', 'gemini-4-flash-lite-exp')
    assert.deepEqual(geminiLite, BUILTIN_MODEL_RATES['gemini-3.5-flash-lite'])

    // Unrelated/custom models with flash/mini/nano/lite/opus/sonnet/haiku MUST return null
    const unknownCases: Array<['claude' | 'codex' | 'antigravity' | 'gemini', string]> = [
      ['claude', 'custom/acme-flash-7b'],
      ['gemini', 'custom/my-flash-70b'],
      ['codex', 'custom/foo-mini'],
      ['claude', 'custom/internal-70b'],
      ['claude', 'custom/my-opus-7b'],
      ['claude', 'custom/my-sonnet-8b'],
      ['claude', 'custom/my-haiku-3b'],
      ['codex', 'acme-flash-7b'],
      ['codex', 'acme-mini-7b'],
      ['codex', 'qwen3-coder-nano'],
      ['gemini', 'llama-3.3-lite'],
      ['claude', 'acme-opus-7b'],
      ['claude', 'toString']
    ]
    for (const [agent, model] of unknownCases) {
      assert.equal(
        engine.resolveRate(agent, model),
        null,
        `Expected null rate for ${agent}:${model}`
      )
      const est = engine.estimateCost(agent, model, {
        input: 100_000,
        output: 50_000,
        cacheRead: 20_000
      })
      assert.equal(est.costUsd, 0, `Expected 0 costUsd for ${agent}:${model}`)
      assert.equal(est.costUnavailable, true, `Expected costUnavailable=true for ${agent}:${model}`)
    }

    // Legacy empty / placeholder models still fall back to agent default rate
    for (const [agent, rawModel] of [
      ['claude', null],
      ['codex', ''],
      ['antigravity', '<synthetic>'],
      ['gemini', 'unknown'],
      ['claude', 'default']
    ] as const) {
      const rate = engine.resolveRate(agent, rawModel)
      assert.ok(rate !== null, `Expected fallback rate for placeholder ${agent}:${String(rawModel)}`)
    }
  })
})

describe('Honest costUnavailable propagation across aggregator, quotas, panel UI & status bar', () => {
  test('unknown model preserves all tokens with costUsd=0 and costUnavailable=true; mixed sessions preserve known cost with hasUnpricedCost=true', () => {
    const now = Date.UTC(2026, 11, 10, 10, 0, 0)
    const pricing = new PricingEngine()

    // Session 1: purely unknown model
    const unknownOnly = makeTurnSession({
      id: 'sess-unknown-only',
      agent: 'claude',
      now,
      turns: [
        {
          key: 't1',
          model: 'custom/internal-70b',
          input: 100_000,
          output: 20_000,
          cacheRead: 50_000
        }
      ]
    })

    const snapAllUnknown = buildDashboardSnapshot(
      [unknownOnly],
      emptyJournal(),
      pricing,
      emptyRuntime(),
      now
    )
    assert.equal(snapAllUnknown.sessions.length, 1)
    const sUnk = snapAllUnknown.sessions[0]
    assert.equal(sUnk.tokens.input, 100_000)
    assert.equal(sUnk.tokens.output, 20_000)
    assert.equal(sUnk.tokens.cacheRead, 50_000)
    assert.equal(sUnk.tokens.total, 170_000)
    assert.equal(sUnk.tokens.costUsd, 0)
    assert.equal(sUnk.tokens.costUnavailable, true)
    assert.equal(sUnk.tokens.hasUnpricedCost, undefined)

    const dayAllUnknown = snapAllUnknown.periods.all.day
    assert.equal(dayAllUnknown.tokens.total, 170_000)
    assert.equal(dayAllUnknown.tokens.costUsd, 0)
    assert.equal(dayAllUnknown.tokens.costUnavailable, true)
    assert.equal(dayAllUnknown.tokens.hasUnpricedCost, undefined)
    assert.equal(dayAllUnknown.byModel?.[0].tokens.costUnavailable, true)
    assert.equal(dayAllUnknown.byAgent[0].tokens.costUnavailable, true)
    assert.equal(dayAllUnknown.byProject?.[0].tokens.costUnavailable, true)
    assert.equal(dayAllUnknown.byBot?.[0].tokens.costUnavailable, true)

    // Session 2: mixed known + unknown model in one session
    const mixedSession = makeTurnSession({
      id: 'sess-mixed',
      agent: 'claude',
      now,
      turns: [
        {
          key: 't-known',
          model: 'deepseek-flash',
          input: 1_000_000,
          output: 1_000_000,
          cacheRead: 0,
          tsOffsetMs: 20_000
        },
        {
          key: 't-unknown',
          model: 'custom/internal-70b',
          input: 500_000,
          output: 100_000,
          cacheRead: 0,
          tsOffsetMs: 5_000
        }
      ]
    })

    const snapMixed = buildDashboardSnapshot(
      [mixedSession],
      emptyJournal(),
      pricing,
      emptyRuntime(),
      now
    )
    const sMix = snapMixed.sessions[0]
    // deepseek-flash: 1M * 0.15 + 1M * 0.60 = $0.75
    assert.equal(sMix.tokens.costUsd, 0.75)
    assert.equal(sMix.tokens.total, 2_600_000)
    assert.equal(sMix.tokens.costUnavailable, undefined)
    assert.equal(sMix.tokens.hasUnpricedCost, true)

    const dayMixed = snapMixed.periods.all.day
    assert.equal(dayMixed.tokens.costUsd, 0.75)
    assert.equal(dayMixed.tokens.costUnavailable, undefined)
    assert.equal(dayMixed.tokens.hasUnpricedCost, true)

    const dsRow = dayMixed.byModel?.find((r) => r.modelLabel === 'deepseek-flash')
    const unkRow = dayMixed.byModel?.find((r) => r.modelLabel === 'custom/internal-70b')
    assert.ok(dsRow && unkRow)
    assert.equal(dsRow!.tokens.costUsd, 0.75)
    assert.equal(dsRow!.tokens.costUnavailable, undefined)
    assert.equal(dsRow!.tokens.hasUnpricedCost, undefined)
    assert.equal(unkRow!.tokens.costUsd, 0)
    assert.equal(unkRow!.tokens.costUnavailable, true)
    assert.equal(unkRow!.tokens.hasUnpricedCost, undefined)

    // Local quota rolling usage also tracks costUnavailable / hasUnpricedCost
    const localUnk = computeLocalRollingUsage([unknownOnly], pricing, now)
    assert.equal(localUnk.claude.window5h.costUsd, 0)
    assert.equal(localUnk.claude.window5h.costUnavailable, true)
    const localMix = computeLocalRollingUsage([mixedSession], pricing, now)
    assert.equal(localMix.claude.window5h.costUsd, 0.75)
    assert.equal(localMix.claude.window5h.hasUnpricedCost, true)
    assert.equal(localMix.claude.window5h.costUnavailable, undefined)

    // Panel HTML rendering: all-unknown shows "—" with tooltip; mixed shows "$0.750*" with tooltip
    const enMsg = getMessages('en')
    const htmlAllUnknownSessions = renderDashboardShellHtml({
      snap: snapAllUnknown,
      tab: 'sessions',
      scope: 'all',
      sessionsScope: 'all',
      locale: 'en',
      nowMs: now
    })
    assert.ok(htmlAllUnknownSessions.includes('>—<'), 'Expected em-dash for unavailable cost')
    assert.ok(
      htmlAllUnknownSessions.includes(enMsg.costUnavailableTooltip),
      'Expected unavailable cost tooltip'
    )

    const htmlMixedDay = renderDashboardShellHtml({
      snap: snapMixed,
      tab: 'day',
      scope: 'all',
      statsBreakdown: 'model',
      locale: 'en',
      nowMs: now
    })
    assert.ok(htmlMixedDay.includes('$0.750*'), 'Expected partial cost marker $0.750*')
    assert.ok(
      htmlMixedDay.includes(enMsg.costPartialTooltip),
      'Expected partial cost tooltip'
    )
    assert.ok(htmlMixedDay.includes('>—<'), 'Expected em-dash on unknown model row')
    assert.ok(htmlMixedDay.includes('>$0.750<'), 'Expected clean $0.750 on known DeepSeek model row')

    // Live detail view also displays honest costUnavailable / hasUnpricedCost
    if (snapAllUnknown.live.agents[0]) {
      const detailHtml = renderLiveAgentDetailHtml(snapAllUnknown.live.agents[0], enMsg, now)
      assert.ok(detailHtml.includes('>—<'), 'Expected em-dash in live detail view')
      assert.ok(detailHtml.includes(enMsg.costUnavailableTooltip), 'Expected tooltip in live detail view')
    }
  })

  test('formatCostDisplay, 6-locale i18n keys, worker status bar, and historicalSessions.v7 < 262,144B', async () => {
    assert.equal(formatCostDisplay({ costUsd: 1.234 }), '$1.23')
    assert.equal(formatCostDisplay({ costUsd: 0, costUnavailable: true }), '—')
    assert.equal(formatCostDisplay({ costUsd: 1.234, hasUnpricedCost: true }), '$1.23*')
    assert.equal(formatCostDisplay({ costUsd: 0 }), '$0.00')

    const locales: SupportedLocale[] = ['zh-TW', 'zh-CN', 'en', 'ja', 'ko', 'cs']
    for (const loc of locales) {
      const m = getMessages(loc)
      assert.ok(m.costUnavailableTooltip.trim().length > 0, `${loc}: costUnavailableTooltip`)
      assert.ok(m.costPartialTooltip.trim().length > 0, `${loc}: costPartialTooltip`)
      assert.equal(getCostDisplayTooltip({ costUsd: 0, costUnavailable: true }, m), m.costUnavailableTooltip)
      assert.equal(getCostDisplayTooltip({ costUsd: 1.2, hasUnpricedCost: true }, m), m.costPartialTooltip)
      assert.equal(getCostDisplayTooltip({ costUsd: 1.2 }, m), null)
    }

    // Worker status bar shows "(—)" instead of "($0.00)" when today has only unknown-model usage
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-unk-sb-'))
    const prevHome = process.env.TOKEN_PULSE_HOME_DIR
    const prevOrca = process.env.TOKEN_PULSE_ORCA_DATA_DIR
    try {
      process.env.TOKEN_PULSE_HOME_DIR = tmpHome
      process.env.TOKEN_PULSE_ORCA_DATA_DIR = path.join(tmpHome, 'orca-data')
      const nowIso = new Date().toISOString()
      const claudeDir = path.join(tmpHome, '.claude', 'projects', 'p')
      fs.mkdirSync(claudeDir, { recursive: true })
      fs.writeFileSync(
        path.join(claudeDir, 'sess-unk.jsonl'),
        JSON.stringify({
          type: 'assistant',
          timestamp: nowIso,
          cwd: '/tmp/ws',
          message: {
            id: 'm1',
            model: 'custom/internal-70b',
            usage: { input_tokens: 10000, output_tokens: 2000 }
          }
        }) + '\n',
        'utf8'
      )

      workerModule.setWorktreePsRunnerForTests(async () => [])
      const host = mockHost({
        settings: { enableCodex: false, enableAntigravity: false, enableGemini: false },
        results: {
          'workspace.list': () => ({ workspaces: [], truncated: false }),
          'workspace.readContext': () => null,
          'agents.list': () => ({ agents: [] }),
          'agent.listSessions': () => ({ sessions: [], truncated: false }),
          'statusBar.update': () => ({ ok: true })
        }
      })
      const worker = await mountWorker(workerModule, { host })
      try {
        await worker.request('dashboard.get', { forceScan: true })
        await new Promise((r) => setTimeout(r, 40))
        const sbCalls = host.callsOf('statusBar.update') as Array<Record<string, unknown>>
        const last = sbCalls.at(-1)
        assert.ok(last, 'Expected statusBar.update call')
        assert.ok(
          String(last.text).includes('(—)'),
          `Expected status bar text to contain "(—)", got: ${String(last.text)}`
        )
        assert.ok(
          !String(last.text).includes('$0.00'),
          `Status bar must not show misleading $0.00 for unknown model, got: ${String(last.text)}`
        )
      } finally {
        await worker.deactivate()
      }

      // Verify historicalSessions.v7 export stays strictly < 262,144 bytes (and <= 240 KiB)
      // and adds zero costUnavailable/hasUnpricedCost bloat to persisted storage
      const futureNow = Date.now() + 2 * 86_400_000
      const scanner = new TranscriptScanner({ homeDir: tmpHome, orcaAppDirs: [] })
      await scanner.scanAsync({ forceFullDiscovery: true, now: futureNow })
      const cachePayload = scanner.consumeHistoricalCacheSnapshot(futureNow)
      assert.ok(cachePayload, 'Expected non-null historicalSessions.v7 snapshot')
      assert.ok(Object.keys(cachePayload.files).length >= 1, 'Expected archived file entry in historicalSessions.v7')
      const serialized = JSON.stringify(cachePayload)
      const bytes = Buffer.byteLength(serialized, 'utf8')
      assert.ok(bytes < ORCA_STORAGE_VALUE_MAX_BYTES, `Expected < 262,144 bytes, got ${bytes}`)
      assert.ok(bytes <= MAX_HISTORICAL_CACHE_BYTES, `Expected <= 240 KiB, got ${bytes}`)
      assert.ok(!serialized.includes('costUnavailable'), 'historicalSessions.v7 must not store costUnavailable')
      assert.ok(!serialized.includes('hasUnpricedCost'), 'historicalSessions.v7 must not store hasUnpricedCost')

      // Mixed known (DeepSeek) + unknown session -> status bar shows "($0.750*)" and partial tooltip
      fs.writeFileSync(
        path.join(claudeDir, 'sess-ds.jsonl'),
        JSON.stringify({
          type: 'assistant',
          timestamp: nowIso,
          cwd: '/tmp/ws',
          message: {
            id: 'm2',
            model: 'deepseek-flash',
            usage: { input_tokens: 1_000_000, output_tokens: 1_000_000 }
          }
        }) + '\n',
        'utf8'
      )
      const hostMixed = mockHost({
        settings: { enableCodex: false, enableAntigravity: false, enableGemini: false },
        results: {
          'workspace.list': () => ({ workspaces: [], truncated: false }),
          'workspace.readContext': () => null,
          'agents.list': () => ({ agents: [] }),
          'agent.listSessions': () => ({ sessions: [], truncated: false }),
          'statusBar.update': () => ({ ok: true })
        }
      })
      const workerMixed = await mountWorker(workerModule, { host: hostMixed })
      try {
        await workerMixed.request('dashboard.get', { forceScan: true, locale: 'en' })
        await new Promise((r) => setTimeout(r, 40))
        const sbCalls = hostMixed.callsOf('statusBar.update') as Array<Record<string, unknown>>
        const last = sbCalls.at(-1)
        assert.ok(last, 'Expected statusBar.update call for mixed session')
        assert.ok(
          String(last.text).includes('($0.750*)'),
          `Expected status bar text to contain "($0.750*)", got: ${String(last.text)}`
        )
        assert.ok(
          String(last.tooltip).includes(getMessages('en').costPartialTooltip),
          `Expected status bar tooltip to include partial cost note, got: ${String(last.tooltip)}`
        )
      } finally {
        await workerMixed.deactivate()
      }
    } finally {
      workerModule.setWorktreePsRunnerForTests(null)
      if (prevHome === undefined) delete process.env.TOKEN_PULSE_HOME_DIR
      else process.env.TOKEN_PULSE_HOME_DIR = prevHome
      if (prevOrca === undefined) delete process.env.TOKEN_PULSE_ORCA_DATA_DIR
      else process.env.TOKEN_PULSE_ORCA_DATA_DIR = prevOrca
      fs.rmSync(tmpHome, { recursive: true, force: true })
    }
  })

  test('mergeCostAvailabilityState and boundDashboardSnapshotForIpc preserve unavailable/partial cost flags across Other merges', () => {
    assert.deepEqual(mergeCostAvailabilityState([{ totalTokens: 0 }]), {})
    assert.deepEqual(mergeCostAvailabilityState([{ totalTokens: 100 }]), {})
    assert.deepEqual(
      mergeCostAvailabilityState([{ totalTokens: 100, costUnavailable: true }, { totalTokens: 0 }]),
      { costUnavailable: true }
    )
    assert.deepEqual(
      mergeCostAvailabilityState([
        { totalTokens: 100, costUnavailable: true },
        { totalTokens: 50 }
      ]),
      { hasUnpricedCost: true }
    )
    assert.deepEqual(
      mergeCostAvailabilityState([
        { totalTokens: 100, hasUnpricedCost: true },
        { totalTokens: 50, costUnavailable: true }
      ]),
      { hasUnpricedCost: true }
    )

    // Verify IPC bounding preserves costUnavailable when merging tail rows into Other (+N)
    const now = Date.UTC(2026, 11, 10, 12, 0, 0)
    const pricing = new PricingEngine()
    const sessions: SessionTranscriptState[] = []
    for (let i = 0; i < 15; i++) {
      sessions.push(
        makeTurnSession({
          id: `unk-proj-${i}`,
          agent: 'claude',
          now,
          cwd: `/Users/dev/proj-${i}/ws`,
          turns: [
            {
              key: `t-${i}`,
              model: `custom/model-${i}`,
              input: 10_000 + i * 100,
              output: 2_000
            }
          ]
        })
      )
    }
    const snap = buildDashboardSnapshot(sessions, emptyJournal(), pricing, emptyRuntime(), now)
    const bounded = workerModule.boundDashboardSnapshotForIpc(snap, 200 * 1024)
    const serialized = JSON.stringify(bounded)
    assert.ok(Buffer.byteLength(serialized, 'utf8') <= 200 * 1024)
    assert.equal(bounded.periods.all.day.tokens.costUnavailable, true)
    const otherProj = bounded.periods.all.day.byProject?.find((r) => r.projectKey === '__other__')
    assert.ok(otherProj, 'Expected Other (+N) project row')
    assert.equal(otherProj!.tokens.costUnavailable, true)
    assert.equal(otherProj!.tokens.costUsd, 0)
  })
})

describe('Round 1 review regressions: gateways/Bedrock/o1, variant/null parsing, forward-only prefix, and provenance share fallback', () => {
  test('Item 1: openai-codex, Bedrock (unprefixed/global/jp/au), Vertex/publishers, host-neutral gateways, conflict guards, and offline o1', () => {
    const engine = new PricingEngine()

    // openai-codex/* maps to OpenAI
    assert.deepEqual(
      engine.resolveRate('codex', 'openai-codex/gpt-6.1-sol'),
      BUILTIN_MODEL_RATES['gpt-6.1-sol']
    )
    assert.deepEqual(
      engine.resolveRate('codex', 'openai-codex/gpt-5-mini-preview'),
      BUILTIN_MODEL_RATES['gpt-5-mini']
    )

    // Bedrock: unprefixed and global/jp/au cross-region inference profiles
    assert.deepEqual(
      engine.resolveRate('claude', 'anthropic.claude-sonnet-4-5-20250929-v1:0'),
      BUILTIN_MODEL_RATES['claude-sonnet-4-5']
    )
    assert.deepEqual(
      engine.resolveRate('claude', 'global.anthropic.claude-opus-4-6-v1:0'),
      BUILTIN_MODEL_RATES['claude-opus-4-6']
    )
    assert.deepEqual(
      engine.resolveRate('claude', 'jp.anthropic.claude-sonnet-4-5-20250929-v1:0'),
      BUILTIN_MODEL_RATES['claude-sonnet-4-5']
    )
    assert.deepEqual(
      engine.resolveRate('claude', 'au.anthropic.claude-haiku-4-5-20251001-v1:0'),
      BUILTIN_MODEL_RATES['claude-haiku-4-5']
    )
    assert.deepEqual(
      engine.resolveRate('claude', 'bedrock/anthropic.claude-sonnet-4-5-20250929-v1:0'),
      BUILTIN_MODEL_RATES['claude-sonnet-4-5']
    )
    assert.deepEqual(
      engine.resolveRate('claude', 'amazon-bedrock/global.deepseek.deepseek-v4-pro'),
      BUILTIN_MODEL_RATES['deepseek-v4-pro']
    )

    // Multi-vendor cloud gateways are host-neutral: google-vertex/claude-opus-4-1 gets exact $15/$75, NOT 3x cheaper opus-5-5!
    const vertexOpus41 = engine.resolveRate('claude', 'google-vertex/claude-opus-4-1')
    assert.deepEqual(vertexOpus41, BUILTIN_MODEL_RATES['claude-opus-4-1'])
    assert.equal(vertexOpus41?.input, 15)
    assert.equal(vertexOpus41?.output, 75)

    assert.deepEqual(
      engine.resolveRate('claude', 'vertex_ai/claude-sonnet-4-6'),
      BUILTIN_MODEL_RATES['claude-sonnet-4-6']
    )
    assert.deepEqual(
      engine.resolveRate('gemini', 'google-vertex/gemini-3-flash'),
      BUILTIN_MODEL_RATES['gemini-3-flash']
    )
    assert.deepEqual(
      engine.resolveRate('claude', 'openrouter/deepseek-flash'),
      BUILTIN_MODEL_RATES['deepseek-flash']
    )
    // Unknown custom models under host-neutral gateways still honestly return null
    assert.equal(engine.resolveRate('gemini', 'google-vertex/custom-foo-7b'), null)
    assert.equal(engine.resolveRate('claude', 'vertex/my-internal-flash'), null)
    assert.equal(engine.resolveRate('codex', 'openrouter/custom-foo-mini'), null)

    // Vertex publishers/<pub>/models/<id> paths
    assert.deepEqual(
      engine.resolveRate(
        'claude',
        'projects/p/locations/us-east5/publishers/anthropic/models/claude-opus-4-1'
      ),
      BUILTIN_MODEL_RATES['claude-opus-4-1']
    )
    assert.deepEqual(
      engine.resolveRate('claude', 'publishers/deepseek/models/deepseek-v4-pro'),
      BUILTIN_MODEL_RATES['deepseek-v4-pro']
    )
    assert.deepEqual(
      engine.resolveRate('codex', 'publishers/openai/models/gpt-5'),
      BUILTIN_MODEL_RATES['gpt-5']
    )
    assert.equal(
      engine.resolveRate('claude', 'publishers/meta/models/llama-3.3-70b'),
      null
    )

    // Conflicting single-vendor prefix MUST NEVER fall through to another vendor's heuristics
    assert.equal(engine.resolveRate('claude', 'google/claude-opus-4-1'), null)
    assert.equal(engine.resolveRate('codex', 'openai/claude-sonnet-4-6'), null)
    assert.equal(engine.resolveRate('gemini', 'deepseek/gemini-3-flash'), null)
    assert.equal(engine.resolveRate('claude', 'anthropic/gpt-5-mini'), null)

    // OpenAI o1 family works offline without regressing to costUnavailable
    assert.deepEqual(engine.resolveRate('codex', 'o1'), BUILTIN_MODEL_RATES['o1'])
    assert.deepEqual(engine.resolveRate('codex', 'o1-preview'), BUILTIN_MODEL_RATES['o1'])
    assert.deepEqual(engine.resolveRate('codex', 'o1-2024-12-17'), BUILTIN_MODEL_RATES['o1'])
    assert.deepEqual(engine.resolveRate('codex', 'o1-mini'), BUILTIN_MODEL_RATES['o1-mini'])
    assert.deepEqual(engine.resolveRate('codex', 'o1-pro'), BUILTIN_MODEL_RATES['o1-pro'])
    assert.deepEqual(engine.resolveRate('codex', 'o3-mini-high'), BUILTIN_MODEL_RATES['o3-mini'])
    const o1Est = engine.estimateCost('codex', 'o1-preview', { input: 1_000_000, output: 1_000_000 })
    assert.equal(o1Est.costUnavailable, false)
    assert.equal(o1Est.costUsd, 75)
  })

  test('Items 3, 4 & 5: variant/batch skipping, forward-only prefix matching, and strict null/empty rate parsing', async () => {
    // Item 3: models.dev variant protection + skipping :batch/:tee/:nitro/:floor/:free in both parsers
    const mdParsed = parseModelsDevPayload({
      deepseek: {
        models: {
          'deepseek-flash': { cost: { input: 0.15, output: 0.6, cache_read: 0.003 } },
          'deepseek-flash:thinking': { cost: { input: 0.99, output: 3.99, cache_read: 0.5 } },
          'deepseek-v4-pro:batch': { cost: { input: 0.05, output: 0.1, cache_read: 0.001 } },
          'deepseek-v4-pro:tee': { cost: { input: 2.0, output: 6.0, cache_read: 0.1 } }
        }
      },
      openai: {
        models: {
          // Item 5: null / "" cache rates must fall back to default ratios (NOT 0), and null input must be skipped
          'gpt-5': { cost: { input: 1.25, output: 10.0, cache_read: null, cache_write: '' } },
          'gpt-bad-null': { cost: { input: null, output: 10.0 } },
          'gpt-bad-empty': { cost: { input: '', output: 10.0 } },
          'gpt-bad-bool': { cost: { input: false, output: 10.0 } }
        }
      }
    })
    assert.equal(mdParsed['deepseek-flash'].input, 0.15, ':thinking after base must not overwrite base rate')
    assert.equal(mdParsed['deepseek-v4-pro'], undefined, 'batch/tee-only entries must be skipped')
    assert.deepEqual(mdParsed['gpt-5'], {
      input: 1.25,
      output: 10.0,
      cacheRead: 0.125,
      cacheWrite: 1.25
    })
    assert.equal(mdParsed['gpt-bad-null'], undefined)
    assert.equal(mdParsed['gpt-bad-empty'], undefined)
    assert.equal(mdParsed['gpt-bad-bool'], undefined)

    const orParsed = parseOpenRouterPayload({
      data: [
        // Only non-standard routing/batch variants for deepseek-flash -> must be skipped
        {
          id: 'deepseek/deepseek-flash:batch',
          pricing: { prompt: '0.00000001', completion: '0.00000002' }
        },
        {
          id: 'deepseek/deepseek-flash:nitro',
          pricing: { prompt: '0.0000009', completion: '0.000002' }
        },
        {
          id: 'deepseek/deepseek-flash:floor',
          pricing: { prompt: '0.00000002', completion: '0.00000004' }
        },
        // Item 5: null / "" cache rates fall back cleanly, null prompt is skipped
        {
          id: 'openai/gpt-5',
          pricing: {
            prompt: '0.00000125',
            completion: '0.00001',
            input_cache_read: null,
            input_cache_write: ''
          }
        },
        {
          id: 'openai/gpt-null-prompt',
          pricing: { prompt: null, completion: '0.00001' }
        },
        {
          id: 'openai/gpt-empty-prompt',
          pricing: { prompt: '  ', completion: '0.00001' }
        }
      ]
    })
    assert.equal(orParsed['deepseek-flash'], undefined, 'OpenRouter :batch/:nitro/:floor must be skipped')
    assert.deepEqual(orParsed['gpt-5'], {
      input: 1.25,
      output: 10.0,
      cacheRead: 0.125,
      cacheWrite: 1.25
    })
    assert.equal(orParsed['gpt-null-prompt'], undefined)
    assert.equal(orParsed['gpt-empty-prompt'], undefined)

    // Verify syncOnline does NOT let batch/tee-only online entries clobber BUILTIN_MODEL_RATES['deepseek-flash']
    const engine = new PricingEngine(async (input) => {
      const url = String(input)
      if (url.includes('openrouter.ai')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'deepseek/deepseek-flash:batch',
                pricing: { prompt: '0.00000001', completion: '0.00000002' }
              }
            ]
          }),
          { status: 200 }
        )
      }
      return new Response(
        JSON.stringify({
          deepseek: {
            models: {
              'deepseek-flash:tee': { cost: { input: 9.99, output: 19.99 } },
              'deepseek-chat': { cost: { input: 0.28, output: 0.42, cache_read: 0.028 } }
            }
          }
        }),
        { status: 200 }
      )
    })
    await engine.syncOnline(2000)
    assert.deepEqual(engine.resolveRate('claude', 'deepseek-flash'), BUILTIN_MODEL_RATES['deepseek-flash'])

    // Item 4: forward-only prefix matching prevents bare names from being hijacked by longer sub-variants
    const fresh = new PricingEngine()
    assert.deepEqual(
      fresh.resolveRate('claude', 'deepseek'),
      BUILTIN_MODEL_RATES['deepseek-chat'],
      'Bare deepseek should resolve to deepseek-chat, not deepseek-v4-flash'
    )
    assert.deepEqual(
      fresh.resolveRate('gemini', 'gemini'),
      BUILTIN_MODEL_RATES['gemini-3-pro'],
      'Bare gemini should resolve to gemini-3-pro, not gemini-3.5-flash-lite'
    )
    assert.equal(
      fresh.resolveRate('codex', 'o4'),
      null,
      'Bare o4 must not be hijacked by o4-mini'
    )
  })

  test('Item 2: Provenance bar and client tooltip fall back to token shares whenever any bucket or client has unavailable/partial cost', () => {
    const now = Date.UTC(2026, 11, 10, 14, 0, 0)
    const pricing = new PricingEngine()

    // Case A: Orca 10M unknown tokens ($0, costUnavailable) vs External (Codex App) 10k known tokens ($0.05)
    const orcaUnknown = makeTurnSession({
      id: 'prov-orca-unk',
      agent: 'claude',
      now,
      turns: [
        {
          key: 't1',
          model: 'custom/internal-70b',
          input: 8_000_000,
          output: 2_000_000
        }
      ]
    })
    const extKnown = makeTurnSession({
      id: 'prov-ext-known',
      agent: 'codex',
      now,
      turns: [
        {
          key: 't2',
          model: 'gpt-5.4',
          input: 8_000,
          output: 2_000
        }
      ]
    })
    extKnown.orcaObserved = false
    extKnown.provenanceSignals = { originator: 'Codex Desktop', source: 'vscode' }

    const snapA = buildDashboardSnapshot(
      [orcaUnknown, extKnown],
      emptyJournal(),
      pricing,
      emptyRuntime(),
      now
    )
    const htmlA = renderDashboardShellHtml({
      snap: snapA,
      tab: 'day',
      scope: 'all',
      statsBreakdown: 'agent',
      locale: 'en',
      nowMs: now
    })
    // Must fall back to token shares: Orca ~99% (—), Ext ~1%, NOT inverted Orca 1% / Ext 99%!
    assert.ok(htmlA.includes('Orca 99% (—)'), `Expected Orca 99% (—) in provenance legend, got snippet: ${htmlA.slice(htmlA.indexOf('tp-prov-strip'), htmlA.indexOf('tp-prov-strip') + 800)}`)
    assert.ok(htmlA.includes('Ext 1% ($0.032)'), `Expected Ext 1% ($0.032) in provenance legend`)
    // Row tooltip for project (contains both Orca and Codex App) also uses token shares
    const htmlProjA = renderDashboardShellHtml({
      snap: snapA,
      tab: 'day',
      scope: 'all',
      statsBreakdown: 'project',
      locale: 'en',
      nowMs: now
    })
    assert.ok(htmlProjA.includes('Orca: 99% (—'), 'Expected Orca: 99% in client breakdown tooltip')
    assert.ok(htmlProjA.includes('Codex App: 1% ($0.032'), 'Expected Codex App: 1% in client breakdown tooltip')

    // Case B: Single bucket (Orca) has mixed known + unknown (hasUnpricedCost: true): 10M unknown + 10k known vs External 100k known
    const orcaMixed = makeTurnSession({
      id: 'prov-orca-mixed',
      agent: 'claude',
      now,
      turns: [
        { key: 'tm1', model: 'custom/internal-70b', input: 8_000_000, output: 2_000_000 },
        { key: 'tm2', model: 'gpt-5.4', input: 8_000, output: 2_000 }
      ]
    })
    const extLargerKnown = makeTurnSession({
      id: 'prov-ext-larger',
      agent: 'codex',
      now,
      turns: [
        { key: 'tm3', model: 'gpt-5.4', input: 80_000, output: 20_000 }
      ]
    })
    extLargerKnown.orcaObserved = false
    extLargerKnown.provenanceSignals = { originator: 'Codex Desktop', source: 'vscode' }

    const snapB = buildDashboardSnapshot(
      [orcaMixed, extLargerKnown],
      emptyJournal(),
      pricing,
      emptyRuntime(),
      now
    )
    const htmlB = renderDashboardShellHtml({
      snap: snapB,
      tab: 'day',
      scope: 'all',
      statsBreakdown: 'project',
      locale: 'en',
      nowMs: now
    })
    assert.ok(htmlB.includes('Orca 99% ($0.032*)'), 'Expected Orca 99% ($0.032*) under token-share fallback')
    assert.ok(htmlB.includes('Ext 1% ($0.320)'), 'Expected Ext 1% ($0.320) under token-share fallback')
    assert.ok(htmlB.includes('Orca: 99% ($0.032*'), 'Expected Orca: 99% in client tooltip for partial bucket')
    assert.ok(htmlB.includes('Codex App: 1% ($0.320'), 'Expected Codex App: 1% in client tooltip for partial bucket')
  })
})
