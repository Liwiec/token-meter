import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import { buildDashboardSnapshot, type WorkspaceRuntimeContext } from './aggregator'
import type { JournalIndex } from './journal'
import {
  computePanelRenderSignature,
  initBrowserPanel,
  type PanelRenderSignatureInput
} from './panel/app'
import { createEmptySessionState, type SessionTranscriptState } from './parsers'
import {
  BUILTIN_MODEL_RATES,
  type ModelRatePerMillion,
  normalizeModelId,
  PricingEngine
} from './pricing'
import type { AgentKind, DashboardSnapshot } from './protocol'
import { QUOTAS_STORAGE_KEY } from './quotas'
import { HISTORICAL_CACHE_STORAGE_KEY, TranscriptScanner } from './scanner'
import * as workerModule from './worker'

function createEmptyJournal(): JournalIndex {
  return { byNativeId: new Map(), accountHomes: new Map() }
}

/** Reference unmemoized rate resolver matching vendor-isolated PricingEngine semantics. */
function referenceResolveRate(
  rates: Record<string, ModelRatePerMillion>,
  agent: AgentKind,
  rawModel?: string | null
): ModelRatePerMillion | null {
  const norm = normalizeModelId(rawModel)
  if (!norm) {
    const fallback: Record<AgentKind, string> = {
      claude: 'claude-sonnet-4-6',
      codex: 'gpt-6.1-sol',
      antigravity: 'gemini-3-pro',
      gemini: 'gemini-2.5-pro'
    }
    return rates[fallback[agent]] || BUILTIN_MODEL_RATES[fallback[agent]]
  }

  const rawLower = (rawModel ?? '').trim().toLowerCase()
  const bedrockRe = /^(?:(?:us|eu|apac|global|jp|au)\.)?(anthropic|openai|google|deepseek)\./
  const hostNeutral = new Set(['google-vertex', 'vertex', 'vertex_ai', 'bedrock', 'amazon-bedrock', 'openrouter'])
  const mapSingle = (seg: string): 'anthropic' | 'openai' | 'google' | 'deepseek' | null => {
    if (seg === 'anthropic') return 'anthropic'
    if (seg === 'openai' || seg === 'openai-codex') return 'openai'
    if (seg === 'deepseek') return 'deepseek'
    if (seg === 'google') return 'google'
    return null
  }
  let explicitProvider: 'anthropic' | 'openai' | 'google' | 'deepseek' | 'other' | null = null
  const slashIdx = rawLower.lastIndexOf('/')
  if (slashIdx > 0) {
    const parts = rawLower.slice(0, slashIdx).split('/').filter(Boolean)
    const parent = parts[parts.length - 1]
    const tail = rawLower.slice(slashIdx + 1)
    const direct = mapSingle(parent)
    if (direct) {
      explicitProvider = direct
    } else if (hostNeutral.has(parent)) {
      const tb = tail.match(bedrockRe)
      explicitProvider = tb ? (tb[1] as 'anthropic' | 'openai' | 'google' | 'deepseek') : null
    } else if (parent === 'models') {
      const prev = parts.length >= 2 ? parts[parts.length - 2] : null
      if (!prev) explicitProvider = 'google'
      else {
        const pv = mapSingle(prev)
        if (pv) explicitProvider = pv
        else if (hostNeutral.has(prev)) {
          const tb = tail.match(bedrockRe)
          explicitProvider = tb ? (tb[1] as 'anthropic' | 'openai' | 'google' | 'deepseek') : null
        } else explicitProvider = 'other'
      }
    } else {
      explicitProvider = 'other'
    }
  } else {
    const bedrock = rawLower.match(bedrockRe)
    if (bedrock) explicitProvider = bedrock[1] as 'anthropic' | 'openai' | 'google' | 'deepseek'
  }
  if (explicitProvider === 'other') return null

  const inferVendor = (id: string): 'anthropic' | 'openai' | 'google' | 'deepseek' | null => {
    if (id.startsWith('deepseek-') || id === 'deepseek') return 'deepseek'
    if (id.startsWith('claude-') || /^(?:opus|sonnet|haiku|fable)(?:-|$)/.test(id)) return 'anthropic'
    if (id.startsWith('gemini-') || id === 'gemini') return 'google'
    if (id.startsWith('gpt-') || id.startsWith('chatgpt-') || id.startsWith('codex-') || /^o[134](?:-|$)/.test(id)) {
      return 'openai'
    }
    return null
  }

  const normVendor = inferVendor(norm)
  if (explicitProvider && normVendor && normVendor !== explicitProvider) {
    return null
  }

  if (Object.prototype.hasOwnProperty.call(rates, norm) && rates[norm]) {
    return rates[norm]
  }
  const sortedKnownIds = Object.keys(rates).sort((a, b) => b.length - a.length)
  for (const knownId of sortedKnownIds) {
    if (knownId.includes('/')) continue
    if (explicitProvider) {
      const kv = inferVendor(knownId)
      if (kv && kv !== explicitProvider) continue
    }
    if (norm.startsWith(`${knownId}-`)) {
      return rates[knownId]
    }
  }
  if (explicitProvider === 'deepseek' || (!explicitProvider && (norm.startsWith('deepseek-') || norm === 'deepseek'))) {
    if (norm === 'deepseek') return rates['deepseek-chat'] || BUILTIN_MODEL_RATES['deepseek-chat']
    if (norm.includes('flash')) return rates['deepseek-flash'] || rates['deepseek-v4-flash'] || BUILTIN_MODEL_RATES['deepseek-flash']
    if (norm.includes('pro')) return rates['deepseek-v4-pro'] || BUILTIN_MODEL_RATES['deepseek-v4-pro']
    if (norm.includes('r1')) return rates['deepseek-r1'] || BUILTIN_MODEL_RATES['deepseek-r1']
    if (norm.includes('reasoner')) return rates['deepseek-reasoner'] || BUILTIN_MODEL_RATES['deepseek-reasoner']
    if (norm.includes('chat') || norm.includes('v3')) return rates['deepseek-chat'] || BUILTIN_MODEL_RATES['deepseek-chat']
    return null
  }
  if (explicitProvider === 'anthropic' || (!explicitProvider && (norm.startsWith('claude-') || /^(?:opus|sonnet|haiku|fable)(?:-|$)/.test(norm)))) {
    if (norm.includes('opus')) return rates['claude-opus-5-5'] || BUILTIN_MODEL_RATES['claude-opus-5-5']
    if (norm.includes('fable') || norm.includes('sonnet')) return rates['claude-sonnet-4-6'] || BUILTIN_MODEL_RATES['claude-sonnet-4-6']
    if (norm.includes('haiku')) return rates['claude-haiku-4-5'] || BUILTIN_MODEL_RATES['claude-haiku-4-5']
    return null
  }
  if (explicitProvider === 'google' || (!explicitProvider && (norm.startsWith('gemini-') || norm === 'gemini'))) {
    if (norm.includes('lite')) return rates['gemini-3.5-flash-lite'] || rates['gemini-2.5-flash-lite'] || BUILTIN_MODEL_RATES['gemini-3.5-flash-lite']
    if (norm.includes('argon') || norm.includes('flash')) return rates['gemini-3-flash'] || BUILTIN_MODEL_RATES['gemini-3-flash']
    if (norm.includes('gemini') || norm.includes('pro') || norm.includes('carbon') || norm.includes('ultra')) {
      return rates['gemini-3-pro'] || BUILTIN_MODEL_RATES['gemini-3-pro']
    }
    return null
  }
  if (explicitProvider === 'openai' || (!explicitProvider && (norm.startsWith('gpt-') || norm.startsWith('chatgpt-') || norm.startsWith('codex-') || /^o[134](?:-|$)/.test(norm)))) {
    if (norm.includes('nano')) return rates['gpt-5.4-nano'] || rates['gpt-6-luna'] || BUILTIN_MODEL_RATES['gpt-5.4-nano']
    if (norm.includes('luna')) return rates['gpt-6-luna'] || BUILTIN_MODEL_RATES['gpt-6-luna']
    if (norm.includes('terra') || norm.includes('mini')) return rates['gpt-6.1-terra'] || BUILTIN_MODEL_RATES['gpt-6.1-terra']
    if (norm.startsWith('gpt-') || norm.startsWith('chatgpt-') || norm.includes('codex')) {
      return rates['gpt-6.1-sol'] || BUILTIN_MODEL_RATES['gpt-6.1-sol']
    }
    return null
  }
  return null
}

describe('P0-1: PricingEngine memoization, pre-sorted index & cache invalidation', () => {
  test('matches unmemoized resolution bit-identically across exact, hyphen-prefix, keyword fallbacks, cache load, online sync, and >512 eviction', async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input)
      if (url.includes('openrouter.ai')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'openai/gpt-5-mini',
                pricing: { prompt: '0.00000033', completion: '0.00000222' }
              },
              {
                id: 'openai/gpt-5',
                pricing: { prompt: '0.00000145', completion: '0.0000111' }
              }
            ]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      return new Response(
        JSON.stringify({
          anthropic: {
            models: {
              'claude-opus-5-5': {
                cost: { input: 6.25, output: 31.25, cache_read: 0.625, cache_write: 7.8125 }
              },
              'claude-sonnet-4-6': {
                cost: { input: 3.5, output: 17.5, cache_read: 0.35, cache_write: 4.375 }
              }
            }
          },
          google: {
            models: {
              'gemini-3-flash': {
                cost: { input: 0.42, output: 2.9, cache_read: 0.042, cache_write: 0.42 }
              },
              'gemini-3-pro': {
                cost: { input: 1.75, output: 12.0, cache_read: 0.175, cache_write: 1.75 }
              }
            }
          }
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }

    const engine = new PricingEngine(mockFetch)
    const testCases: Array<[AgentKind, string | null | undefined]> = [
      ['claude', 'claude-sonnet-4-6'],
      ['claude', 'us.anthropic.claude-opus-4-6-20260101:thinking'],
      ['codex', 'gpt-5-mini-preview'],
      ['codex', 'gpt-5-preview'],
      ['codex', 'gpt-5.4-mini-2026-01-15'],
      ['claude', 'claude-opus-experimental'],
      ['claude', 'claude-fable-next'],
      ['claude', 'claude-haiku-fast'],
      ['codex', 'gpt-7-terra-preview'],
      ['codex', 'gpt-7-luna-tiny'],
      ['antigravity', 'gemini-5-argon-fast'],
      ['gemini', 'gemini-5-ultra'],
      ['codex', 'codex-v9'],
      ['claude', 'deepseek-flash'],
      ['codex', 'deepseek/deepseek-v4-pro'],
      ['codex', 'openai-codex/gpt-6.1-sol'],
      ['claude', 'google-vertex/claude-opus-4-1'],
      ['claude', 'anthropic.claude-sonnet-4-5-20250929-v1:0'],
      ['codex', 'o1-preview'],
      ['claude', 'google/claude-opus-4-1'],
      ['claude', 'custom/internal-70b'],
      ['claude', null],
      ['codex', ''],
      ['antigravity', '<synthetic>'],
      ['gemini', 'default'],
      ['claude', 'toString']
    ]

    const sampleTokens = {
      input: 12_345,
      output: 4_567,
      reasoning: 890,
      cacheRead: 98_765,
      cacheWrite: 3_210
    }

    // 1. Built-in phase: cold miss + warm cache hit both match reference bit-identically
    for (const [agent, model] of testCases) {
      const expected = referenceResolveRate(BUILTIN_MODEL_RATES, agent, model)
      const first = engine.resolveRate(agent, model)
      const second = engine.resolveRate(agent, model)
      assert.deepEqual(first, expected, `Builtin cold miss mismatch for ${agent}:${String(model)}`)
      assert.deepEqual(second, expected, `Builtin warm hit mismatch for ${agent}:${String(model)}`)
    }
    // Specifically verify hyphen-prefix longest match: gpt-5-mini-preview -> gpt-5-mini (0.25), NOT gpt-5 (1.25)
    assert.equal(engine.resolveRate('codex', 'gpt-5-mini-preview')?.input, 0.25)

    // 2. loadFromCache invalidates resolvedRateCache and rebuilds sortedKnownIds
    const cachedRates: Record<string, ModelRatePerMillion> = {
      'gpt-5-mini': { input: 0.77, output: 3.11, cacheRead: 0.077, cacheWrite: 0.77 },
      'gpt-5-mini-turbo': { input: 0.91, output: 4.05, cacheRead: 0.091, cacheWrite: 0.91 },
      'claude-opus-5-5': { input: 8.5, output: 42.5, cacheRead: 0.85, cacheWrite: 10.625 }
    }
    engine.loadFromCache({ version: 1, syncedAt: 1_700_000_000_000, rates: cachedRates })
    assert.equal(engine.resolveRate('codex', 'gpt-5-mini-preview')?.input, 0.77)
    assert.equal(engine.resolveRate('codex', 'gpt-5-mini-turbo-exp')?.input, 0.91)
    assert.equal(engine.resolveRate('claude', 'claude-opus-experimental')?.input, 8.5)
    const cachedCost = engine.computeCostUsd('codex', 'gpt-5-mini-preview', sampleTokens)
    const expectedCachedCost =
      (sampleTokens.input * 0.77 +
        sampleTokens.cacheRead * 0.077 +
        sampleTokens.cacheWrite * 0.77 +
        (sampleTokens.output + sampleTokens.reasoning) * 3.11) /
      1_000_000
    assert.equal(cachedCost, expectedCachedCost)

    // 3. syncOnline invalidates cached entries and reflects fresh online rates immediately
    const syncStatus = await engine.syncOnline(2000)
    assert.equal(syncStatus.source, 'online')
    assert.equal(engine.resolveRate('codex', 'gpt-5-mini-preview')?.input, 0.33)
    assert.equal(engine.resolveRate('codex', 'gpt-5-preview')?.input, 1.45)
    assert.equal(engine.resolveRate('claude', 'claude-opus-experimental')?.input, 6.25)
    assert.equal(engine.resolveRate('claude', 'claude-fable-next')?.input, 3.5)
    assert.equal(engine.resolveRate('antigravity', 'gemini-5-argon-fast')?.input, 0.42)
    assert.equal(engine.resolveRate('gemini', 'gemini-3-pro-experimental')?.input, 1.75)
    // Vendor-scoped resolution: "gemini-5-ultra" resolves to Gemini Pro (1.75), NOT OpenAI mini
    assert.equal(engine.resolveRate('gemini', 'gemini-5-ultra')?.input, 1.75)
    assert.equal(engine.resolveRate('claude', 'custom/internal-70b'), null)
    assert.equal(engine.resolveRate('claude', 'toString'), null)

    // Verify all test cases match reference against stored catalog rates
    const stored = engine.toStorableCatalog()
    assert.ok(stored)
    for (const [agent, model] of testCases) {
      const expected = referenceResolveRate(stored.rates, agent, model)
      assert.deepEqual(engine.resolveRate(agent, model), expected)
    }

    // 4. Bounded cache size <= 512 entries even after 700 distinct unknown model queries
    for (let i = 0; i < 700; i++) {
      const rate = engine.resolveRate('codex', `gpt-5-mini-variant-${i}`)
      assert.equal(rate?.input, 0.33)
    }
    const cacheSize = (engine as unknown as { resolvedRateCache: Map<string, ModelRatePerMillion | null> })
      .resolvedRateCache.size
    assert.ok(cacheSize <= 512, `resolvedRateCache must stay bounded <= 512, got ${cacheSize}`)
  })
})

describe('P0-2 & P2: Worker instant snapshot, non-blocking refresh & tail I/O', () => {
  test('Cold-start instant snapshot resolves < 50ms from hydrated cache while 500ms Phase 1 runs uninterrupted and posts dashboard.updated', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-p02-cold-'))
    const prevHome = process.env.TOKEN_PULSE_HOME_DIR
    const prevOrca = process.env.TOKEN_PULSE_ORCA_DATA_DIR
    const origScanAsync = TranscriptScanner.prototype.scanAsync
    const now = Date.now()
    const repoDir = path.join(tmpHome, 'proj', 'main')
    fs.mkdirSync(repoDir, { recursive: true })
    const claudeDir = path.join(tmpHome, '.claude', 'projects', 'p')
    fs.mkdirSync(claudeDir, { recursive: true })

    // Today's hot file (will be discovered by slow Phase 1)
    const hotPath = path.join(claudeDir, 'hot-today.jsonl')
    fs.writeFileSync(
      hotPath,
      `${JSON.stringify({
        type: 'assistant',
        sessionId: 'hot-today',
        cwd: repoDir,
        timestamp: new Date(now - 5_000).toISOString(),
        message: {
          id: 'hot-msg-1',
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: 700, output_tokens: 300 }
        }
      })}\n`,
      'utf8'
    )

    // Hydrated historical cache (archived 2 days ago) + hydrated quota cache
    const archivedTs = now - 2 * 86_400_000
    const cachedHist = {
      files: {
        [path.join(claudeDir, 'arch-1.jsonl')]: {
          sessionId: 'arch-1',
          agent: 'claude',
          sizeBytes: 512,
          mtimeMs: archivedTs,
          cwd: repoDir,
          updatedAtMs: archivedTs,
          createdAtMs: archivedTs - 10_000,
          latestModel: 'claude-sonnet-4-6',
          turns: [
            {
              k: 't-1',
              ts: archivedTs,
              in: 2000,
              out: 500,
              tot: 2500,
              m: 'claude-sonnet-4-6'
            }
          ]
        }
      }
    }
    const cachedQuotas = {
      version: 1,
      syncedAt: now - 30_000,
      coveredProviders: ['antigravity', 'codex', 'claude'],
      providers: [
        {
          provider: 'claude',
          label: 'Claude',
          status: 'ok',
          error: null,
          accountEmail: 'dev@example.com',
          authKind: 'oauth',
          session: { usedPercent: 22, resetsAt: now + 3_600_000 },
          weekly: { usedPercent: 41, resetsAt: now + 5 * 86_400_000 },
          pools: [],
          updatedAt: now - 30_000
        }
      ]
    }

    let phase1Started = false
    let phase1Completed = false
    let phase2Started = false
    let scanCallCount = 0

    TranscriptScanner.prototype.scanAsync = async function (options = {}) {
      scanCallCount++
      if (scanCallCount === 1) {
        phase1Started = true
        await new Promise((r) => setTimeout(r, 500))
        if (options.shouldStop?.()) {
          throw new Error('Phase 1 should NOT have been cancelled by dashboard.get({ forceScan: false })')
        }
        const res = await origScanAsync.call(this, options)
        phase1Completed = true
        return res
      }
      phase2Started = true
      return await origScanAsync.call(this, options)
    }

    workerModule.setWorktreePsRunnerForTests(async () => ({ ok: true, result: { worktrees: [] } }))
    workerModule.setQuotaEngineOptionsForTests({
      execCli: async () => ({ ok: false, error: 'skip cli in test' })
    })

    try {
      process.env.TOKEN_PULSE_HOME_DIR = tmpHome
      process.env.TOKEN_PULSE_ORCA_DATA_DIR = path.join(tmpHome, 'orca-app')

      const host = mockHost({
        settings: { pricingSyncHours: 6, livePollSeconds: 10 },
        storage: {
          [HISTORICAL_CACHE_STORAGE_KEY]: cachedHist,
          [QUOTAS_STORAGE_KEY]: cachedQuotas
        },
        results: {
          'workspace.list': () => ({
            workspaces: [{ id: 'ws-1', name: 'main', branch: 'main', path: repoDir, project: 'proj', hostId: 'local' }],
            truncated: false
          }),
          'workspace.readContext': () => ({ workspaceId: 'ws-1', branch: 'main', displayName: 'main', terminals: [] }),
          'agents.list': () => ({ agents: [] }),
          'agent.listSessions': () => ({ sessions: [], truncated: false }),
          'statusBar.update': () => ({ ok: true })
        }
      })

      const worker = await mountWorker(workerModule, { host })
      try {
        const t0 = performance.now()
        const instantSnap = await worker.request('dashboard.get', { forceScan: false })
        const elapsedMs = performance.now() - t0

        assert.ok(elapsedMs < 50, `Cold-start cached dashboard.get must resolve in <50ms, took ${elapsedMs.toFixed(1)}ms`)
        assert.equal(phase1Completed, false, 'dashboard.get must return BEFORE 500ms Phase 1 finishes')
        assert.equal(instantSnap.periods.all.week.tokens.total, 2500, 'Instant snapshot must include hydrated historical cache')
        assert.equal(instantSnap.quotas?.source, 'cache', 'Instant snapshot must include hydrated quota cache')
        assert.equal(
          instantSnap.quotas?.providers.find((p) => p.provider === 'claude')?.weekly?.usedPercent,
          41
        )
        assert.ok(
          Buffer.byteLength(JSON.stringify(instantSnap), 'utf8') <= workerModule.MAX_PANEL_IPC_PAYLOAD_BYTES,
          'Instant snapshot must already be IPC-bounded <= 200 KiB'
        )

        // Wait for Phase 1 to complete and publish dashboard.updated
        const deadline = Date.now() + 2000
        while (Date.now() < deadline && !phase1Completed) {
          await new Promise((r) => setTimeout(r, 20))
        }
        assert.equal(phase1Started, true)
        assert.equal(phase1Completed, true)

        // Give Phase 1 publishSnapshot + Phase 2 kickoff a tick
        const postDeadline = Date.now() + 1000
        while (
          Date.now() < postDeadline &&
          !worker.posts.some(
            (p) =>
              p.event === 'dashboard.updated' &&
              (p.payload as DashboardSnapshot).periods.all.day.tokens.total === 1000
          )
        ) {
          await new Promise((r) => setTimeout(r, 20))
        }

        const updatedPost = worker.posts.find(
          (p) =>
            p.event === 'dashboard.updated' &&
            (p.payload as DashboardSnapshot).periods.all.day.tokens.total === 1000
        )
        assert.ok(updatedPost, 'Phase 1 completion must publish dashboard.updated with fresh hot scan data')
        assert.equal(phase2Started, true, 'Phase 2 backfill must still launch after Phase 1 completes')
        assert.deepEqual(worker.refusals, [])
      } finally {
        await worker.deactivate()
      }
    } finally {
      TranscriptScanner.prototype.scanAsync = origScanAsync
      workerModule.setWorktreePsRunnerForTests(null)
      workerModule.setQuotaEngineOptionsForTests(null)
      if (prevHome === undefined) delete process.env.TOKEN_PULSE_HOME_DIR
      else process.env.TOKEN_PULSE_HOME_DIR = prevHome
      if (prevOrca === undefined) delete process.env.TOKEN_PULSE_ORCA_DATA_DIR
      else process.env.TOKEN_PULSE_ORCA_DATA_DIR = prevOrca
      fs.rmSync(tmpHome, { recursive: true, force: true })
    }
  })

  test('Warm instant return, background staleness/focus refresh, non-blocking locale/statusBar, and forceScan: true full scan', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-p02-warm-'))
    const prevHome = process.env.TOKEN_PULSE_HOME_DIR
    const prevOrca = process.env.TOKEN_PULSE_ORCA_DATA_DIR
    const origScanAsync = TranscriptScanner.prototype.scanAsync
    const now = Date.now()
    const repo1 = path.join(tmpHome, 'proj', 'wt1')
    const repo2 = path.join(tmpHome, 'proj', 'wt2')
    fs.mkdirSync(repo1, { recursive: true })
    fs.mkdirSync(repo2, { recursive: true })

    let scanDelayMs = 0
    let scanCalls = 0
    let lastForceDiscovery = false
    TranscriptScanner.prototype.scanAsync = async function (options = {}) {
      scanCalls++
      lastForceDiscovery = Boolean(options.forceFullDiscovery)
      if (scanDelayMs > 0) {
        await new Promise((r) => setTimeout(r, scanDelayMs))
      }
      return await origScanAsync.call(this, options)
    }

    workerModule.setWorktreePsRunnerForTests(async () => ({ ok: true, result: { worktrees: [] } }))
    workerModule.setQuotaEngineOptionsForTests({
      execCli: async () => ({ ok: false, error: 'skip cli in test' })
    })

    let statusBarDelayMs = 0
    try {
      process.env.TOKEN_PULSE_HOME_DIR = tmpHome
      process.env.TOKEN_PULSE_ORCA_DATA_DIR = path.join(tmpHome, 'orca-app')

      const host = mockHost({
        settings: { pricingSyncHours: 6, livePollSeconds: 1 },
        results: {
          'workspace.list': () => ({
            workspaces: [
              { id: 'ws-1', name: 'wt1', branch: 'main', path: repo1, project: 'proj', hostId: 'local' },
              { id: 'ws-2', name: 'wt2', branch: 'feat', path: repo2, project: 'proj', hostId: 'local' }
            ],
            truncated: false
          }),
          'workspace.readContext': () => ({ workspaceId: 'ws-1', branch: 'main', displayName: 'wt1', terminals: [] }),
          'agents.list': () => ({ agents: [] }),
          'agent.listSessions': () => ({ sessions: [], truncated: false }),
          'statusBar.update': async () => {
            if (statusBarDelayMs > 0) await new Promise((r) => setTimeout(r, statusBarDelayMs))
            return { ok: true }
          }
        }
      })

      const worker = await mountWorker(workerModule, { host })
      try {
        // Initial cold blank boot waits for Phase 1
        const firstSnap = await worker.request('dashboard.get', { forceScan: false })
        assert.equal(firstSnap.workspace.id, 'ws-1')

        // Wait briefly for Phase 2 to finish so we are in steady-state warm mode
        await new Promise((r) => setTimeout(r, 80))

        // 1) Make scanAsync slow (450ms) and statusBar.update slow (200ms):
        //    warm dashboard.get({ forceScan: false, locale: 'en' }) must return latestSnapshot
        //    without blocking on scanAsync or statusBar.update!
        scanDelayMs = 450
        statusBarDelayMs = 200
        const callsBeforeWarm = scanCalls
        const sbBeforeLocale = host.callsOf('statusBar.update').length
        const tWarm = performance.now()
        const warmSnap = await worker.request('dashboard.get', { forceScan: false, locale: 'en' })
        const warmMs = performance.now() - tWarm
        assert.ok(warmMs < 50, `Warm dashboard.get(forceScan:false) must return immediately (<50ms), took ${warmMs.toFixed(1)}ms`)
        assert.ok(warmSnap.generatedAt >= firstSnap.generatedAt)
        const warmSnap2 = await worker.request('dashboard.get', { forceScan: false })
        assert.equal(warmSnap2.generatedAt, warmSnap.generatedAt, 'Repeated warm calls within TTL return cached latestSnapshot')
        assert.equal(scanCalls, callsBeforeWarm, 'Fresh snapshot (<livePollSeconds) must not kick off a redundant scan')
        await new Promise((r) => setTimeout(r, 20))
        assert.ok(
          host.callsOf('statusBar.update').length > sbBeforeLocale,
          'Locale change in dashboard.get must trigger non-blocking statusBar.update'
        )
        assert.equal(host.data().storage['lastLocale.v1'], 'en')

        // 1b) Focus change updates Current Worktree cleanly and immediately serves the updated workspace snapshot
        scanDelayMs = 0
        statusBarDelayMs = 0
        await worker.emit('workspace.changed', {
          context: { workspaceId: 'ws-2', branch: 'feat', displayName: 'wt2', terminals: [] }
        })
        const afterFocusSnap = await worker.request('dashboard.get', { forceScan: false })
        assert.equal(afterFocusSnap.workspace.id, 'ws-2')

        // 2) Wait past staleness window (1.1s for livePollSeconds=1) with slow 300ms scanAsync:
        //    dashboard.get(forceScan:false) must still return immediately (< 50ms) AND background refresh posts dashboard.updated!
        scanDelayMs = 300
        statusBarDelayMs = 0
        await new Promise((r) => setTimeout(r, 1100))
        const postsBeforeStale = worker.posts.length
        const tStale = performance.now()
        const staleInstant = await worker.request('dashboard.get', { forceScan: false })
        const staleMs = performance.now() - tStale
        assert.ok(staleMs < 50, `Stale warm dashboard.get must still return immediately (<50ms), took ${staleMs.toFixed(1)}ms`)
        assert.ok(staleInstant.generatedAt > 0)

        // Background refresh should complete within ~600ms and post dashboard.updated
        const staleDeadline = Date.now() + 1500
        while (
          Date.now() < staleDeadline &&
          !worker.posts.slice(postsBeforeStale).some((p) => p.event === 'dashboard.updated')
        ) {
          await new Promise((r) => setTimeout(r, 25))
        }
        assert.ok(
          worker.posts.slice(postsBeforeStale).some((p) => p.event === 'dashboard.updated'),
          'Stale warm dashboard.get must trigger background refresh posting dashboard.updated'
        )

        // 3) Manual forceScan: true MUST await full discovery scan (even with 150ms delay) and NOT block on 300ms statusBar tail I/O!
        scanDelayMs = 150
        statusBarDelayMs = 400
        const callsBeforeForce = scanCalls
        const tForce = performance.now()
        const forcedSnap = await worker.request('dashboard.get', { forceScan: true })
        const forceMs = performance.now() - tForce
        assert.ok(scanCalls > callsBeforeForce, 'forceScan: true must invoke scanAsync')
        assert.equal(lastForceDiscovery, true, 'forceScan: true must pass forceFullDiscovery: true')
        assert.ok(forceMs >= 130, `forceScan: true must await scan completion, took ${forceMs.toFixed(1)}ms`)
        assert.ok(
          forceMs < 350,
          `P2: publishSnapshot must NOT block on slow 400ms statusBar.update tail I/O (took ${forceMs.toFixed(1)}ms)`
        )
        assert.ok(forcedSnap.generatedAt >= staleInstant.generatedAt)
        assert.deepEqual(worker.refusals, [])
      } finally {
        statusBarDelayMs = 0
        scanDelayMs = 0
        await worker.deactivate()
      }
    } finally {
      TranscriptScanner.prototype.scanAsync = origScanAsync
      workerModule.setWorktreePsRunnerForTests(null)
      workerModule.setQuotaEngineOptionsForTests(null)
      if (prevHome === undefined) delete process.env.TOKEN_PULSE_HOME_DIR
      else process.env.TOKEN_PULSE_HOME_DIR = prevHome
      if (prevOrca === undefined) delete process.env.TOKEN_PULSE_ORCA_DATA_DIR
      else process.env.TOKEN_PULSE_ORCA_DATA_DIR = prevOrca
      fs.rmSync(tmpHome, { recursive: true, force: true })
    }
  })
})

describe('P1: Aggregator day/week pre-filter boundary & O(1) active subagent parent index', () => {
  test('20-day-old session with turns across 20d ago, yesterday, and today aggregates identically across day/week/month and preserves zero-turn agent fallback model', () => {
    const now = new Date(2026, 11, 4, 15, 30, 0, 0).getTime()
    const todayTurnTs = new Date(2026, 11, 4, 10, 0, 0, 0).getTime()
    const yesterdayTurnTs = new Date(2026, 11, 3, 14, 0, 0, 0).getTime()
    const twentyDaysAgoTs = now - 20 * 86_400_000
    const prevWeekTurnTs = now - 10 * 86_400_000

    const repoA = '/tmp/perf-p1-repo-a'

    // Long-lived session created 20 days ago with turns 20d ago, 10d ago, yesterday, and today.
    // Deliberately set stale updatedAtMs & lastMtimeMs (20d ago) to prove pre-filter uses true maxTurnTimestampMs!
    const spanning = createEmptySessionState('span-1', 'claude', '/tmp/.claude/span-1.jsonl')
    spanning.cwd = repoA
    spanning.orcaObserved = true
    spanning.createdAtMs = twentyDaysAgoTs
    spanning.updatedAtMs = twentyDaysAgoTs
    spanning.lastMtimeMs = twentyDaysAgoTs
    spanning.latestModel = 'claude-sonnet-4-6'
    spanning.turnsByKey.set('t-20d', {
      turnKey: 't-20d',
      timestampMs: twentyDaysAgoTs,
      input: 10_000,
      output: 2_000,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 12_000,
      durationSec: 4,
      tps: 500,
      model: 'claude-sonnet-4-6',
      explicitCostUsd: null
    })
    spanning.turnsByKey.set('t-10d', {
      turnKey: 't-10d',
      timestampMs: prevWeekTurnTs,
      input: 5_000,
      output: 1_000,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 6_000,
      durationSec: 2,
      tps: 500,
      model: 'claude-sonnet-4-6',
      explicitCostUsd: null
    })
    spanning.turnsByKey.set('t-yest', {
      turnKey: 't-yest',
      timestampMs: yesterdayTurnTs,
      input: 3_000,
      output: 1_000,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 4_000,
      durationSec: 2,
      tps: 500,
      model: 'claude-sonnet-4-6',
      explicitCostUsd: null
    })
    spanning.turnsByKey.set('t-today', {
      turnKey: 't-today',
      timestampMs: todayTurnTs,
      input: 1_500,
      output: 500,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 2_000,
      durationSec: 1,
      tps: 500,
      model: 'claude-sonnet-4-6',
      explicitCostUsd: null
    })

    // Old-only codex session (20d ago) with custom model to verify day.byAgent fallback topModel preservation
    const oldCodex = createEmptySessionState('old-codex', 'codex', '/tmp/.codex/old-codex.jsonl')
    oldCodex.cwd = repoA
    oldCodex.createdAtMs = twentyDaysAgoTs
    oldCodex.updatedAtMs = twentyDaysAgoTs
    oldCodex.lastMtimeMs = twentyDaysAgoTs
    oldCodex.latestModel = 'gpt-5.4-mini'
    oldCodex.turnsByKey.set('c-20d', {
      turnKey: 'c-20d',
      timestampMs: twentyDaysAgoTs,
      input: 8_000,
      output: 1_000,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 9_000,
      durationSec: 3,
      tps: 333.3,
      model: 'gpt-5.4-mini',
      explicitCostUsd: null
    })

    const pricing = new PricingEngine()
    const runtime: WorkspaceRuntimeContext = {
      focusedId: 'ws-a',
      focusedProject: 'repo-a',
      focusedName: 'main',
      focusedBranch: 'main',
      focusedPath: repoA,
      knownWorkspaces: [{ id: 'ws-a', project: 'repo-a', name: 'main', path: repoA, branch: 'main' }],
      liveAgents: []
    }

    const snap = buildDashboardSnapshot([spanning, oldCodex], createEmptyJournal(), pricing, runtime, now)

    // Day: only today's 2,000 tokens; previousTotalTokens = yesterday's 4,000 -> delta = -50%
    assert.equal(snap.periods.all.day.tokens.total, 2_000)
    assert.equal(snap.periods.all.day.previousTotalTokens, 4_000)
    assert.equal(snap.periods.all.day.deltaPercent, -50)

    // Week (last 7 days): today (2,000) + yesterday (4,000) = 6,000; previous week = 10d-ago turn (6,000) -> delta = 0%
    assert.equal(snap.periods.all.week.tokens.total, 6_000)
    assert.equal(snap.periods.all.week.previousTotalTokens, 6_000)
    assert.equal(snap.periods.all.week.deltaPercent, 0)

    // Month (last 30 days): all 4 claude turns (24,000) + old codex turn (9,000) = 33,000
    assert.equal(snap.periods.all.month.tokens.total, 33_000)

    // Zero-turn codex row in `day` must STILL preserve topModel = 'gpt-5.4-mini' from scopeSessions
    const dayCodexRow = snap.periods.all.day.byAgent.find((r) => r.agent === 'codex')
    assert.equal(dayCodexRow?.tokens.total, 0)
    assert.equal(dayCodexRow?.topModel, 'gpt-5.4-mini')
  })

  test('O(1) active parent index keeps parents alive/waiting for active subagents (bare & qualified parentSessionId) and excludes stale parents of done subagents', () => {
    const now = 1_800_000_000_000
    const staleTs = now - 25 * 60_000 // older than 15m LIVE_RECENT_MS
    const activeTs = now - 10_000
    const repo = '/tmp/perf-p1-subagents'

    const makeSession = (
      id: string,
      agent: AgentKind,
      opts: {
        isSubagent?: boolean
        parentSessionId?: string | null
        updatedAtMs: number
        lastEventState: 'working' | 'waiting' | 'done'
      }
    ): SessionTranscriptState => {
      const st = createEmptySessionState(id, agent, `/tmp/.${agent}/${id}.jsonl`)
      st.cwd = repo
      st.isSubagent = Boolean(opts.isSubagent)
      st.parentSessionId = opts.parentSessionId ?? null
      st.createdAtMs = opts.updatedAtMs - 5_000
      st.updatedAtMs = opts.updatedAtMs
      st.lastMtimeMs = opts.updatedAtMs
      st.lastEventState = opts.lastEventState
      st.latestModel = agent === 'claude' ? 'claude-sonnet-4-6' : 'gpt-5-mini'
      st.turnsByKey.set('t1', {
        turnKey: 't1',
        timestampMs: opts.updatedAtMs,
        input: 500,
        output: 100,
        reasoning: 0,
        cacheRead: 0,
        cacheWrite: 0,
        total: 600,
        durationSec: 1.5,
        tps: 66.7,
        model: st.latestModel,
        explicitCostUsd: null
      })
      return st
    }

    // 1. Stale parent with working child (bare parentSessionId) -> kept alive as 'waiting'
    const parentWorking = makeSession('p-working', 'claude', { updatedAtMs: staleTs, lastEventState: 'done' })
    const childWorking = makeSession('c-working', 'claude', {
      isSubagent: true,
      parentSessionId: 'p-working',
      updatedAtMs: activeTs,
      lastEventState: 'working'
    })

    // 2. Stale parent with waiting child (qualified parentSessionId 'codex:p-waiting') -> kept alive as 'waiting'
    const parentWaiting = makeSession('p-waiting', 'codex', { updatedAtMs: staleTs, lastEventState: 'done' })
    const childWaiting = makeSession('c-waiting', 'codex', {
      isSubagent: true,
      parentSessionId: 'codex:p-waiting',
      updatedAtMs: activeTs,
      lastEventState: 'waiting'
    })

    // 3. Stale parent with DONE child -> MUST NOT be kept alive in live cards or marked active
    const parentDone = makeSession('p-done', 'claude', { updatedAtMs: staleTs, lastEventState: 'done' })
    const childDone = makeSession('c-done', 'claude', {
      isSubagent: true,
      parentSessionId: 'p-done',
      updatedAtMs: staleTs,
      lastEventState: 'done'
    })

    // 4. Multi-level chain: recent grandparent -> stale mid subagent -> working grandchild
    const grandParent = makeSession('gp-1', 'claude', { updatedAtMs: activeTs - 60_000, lastEventState: 'done' })
    const midSub = makeSession('mid-1', 'claude', {
      isSubagent: true,
      parentSessionId: 'gp-1',
      updatedAtMs: staleTs,
      lastEventState: 'done'
    })
    const grandChild = makeSession('gc-1', 'claude', {
      isSubagent: true,
      parentSessionId: 'mid-1',
      updatedAtMs: activeTs,
      lastEventState: 'working'
    })

    const runtime: WorkspaceRuntimeContext = {
      focusedId: 'ws-sub',
      focusedProject: 'sub-proj',
      focusedName: 'main',
      focusedBranch: 'main',
      focusedPath: repo,
      knownWorkspaces: [{ id: 'ws-sub', project: 'sub-proj', name: 'main', path: repo, branch: 'main' }],
      liveAgents: []
    }

    const snap = buildDashboardSnapshot(
      [
        parentWorking,
        childWorking,
        parentWaiting,
        childWaiting,
        parentDone,
        childDone,
        grandParent,
        midSub,
        grandChild
      ],
      createEmptyJournal(),
      new PricingEngine(),
      runtime,
      now
    )

    const liveMainByKey = new Map(snap.live.agents.map((c) => [c.sessionKey, c]))
    const liveSubByKey = new Map(snap.live.subagents.map((c) => [c.sessionKey, c]))

    assert.equal(liveMainByKey.get('claude:p-working')?.state, 'waiting')
    assert.equal(liveMainByKey.get('codex:p-waiting')?.state, 'waiting')
    assert.equal(liveMainByKey.has('claude:p-done'), false, 'Stale parent of done subagent must not appear in live cards')

    // Multi-level: mid-1 stays visible & waiting due to active grandchild gc-1, and gp-1 stays visible
    assert.equal(liveSubByKey.get('claude:mid-1')?.state, 'waiting')
    assert.equal(liveSubByKey.get('claude:gc-1')?.state, 'working')
    assert.equal(liveMainByKey.has('claude:gp-1'), true)

    // Sessions list `active` flag matches identically
    const sessById = new Map(snap.sessions.map((s) => [s.sessionId, s]))
    assert.equal(sessById.get('p-working')?.active, true)
    assert.equal(sessById.get('p-waiting')?.active, true)
    assert.equal(sessById.get('p-done')?.active, false)
  })
})

describe('P0-2 & P2: Frontend bootstrap forceScan: false, manual forceScan: true & duplicate-render skip guard', () => {
  function makeSampleSnapshot(generatedAt: number): DashboardSnapshot {
    const pricing = new PricingEngine()
    return buildDashboardSnapshot([], createEmptyJournal(), pricing, {
      focusedId: 'ws-1',
      focusedProject: 'demo',
      focusedName: 'main',
      focusedBranch: 'main',
      focusedPath: '/tmp/demo',
      knownWorkspaces: [{ id: 'ws-1', project: 'demo', name: 'main', path: '/tmp/demo', branch: 'main' }],
      liveAgents: []
    }, generatedAt)
  }

  test('computePanelRenderSignature stays identical for cloned same-generatedAt snapshots and changes on EVERY UI state mutation', () => {
    const snap1 = makeSampleSnapshot(1_800_000_001_000)
    const snap1Clone = JSON.parse(JSON.stringify(snap1)) as DashboardSnapshot
    const snap2 = makeSampleSnapshot(1_800_000_002_000)

    const base: PanelRenderSignatureInput = {
      snap: snap1,
      tab: 'live',
      scope: 'all',
      locale: 'en',
      lastPeriodTab: 'day',
      statsBreakdown: 'agent',
      sourceFilter: 'all',
      sessionsScope: 'worktree',
      sessionsSort: 'newest',
      selectedLiveAgentKey: null,
      liveDetailAgentKey: null,
      liveDetailGeneratedAt: 0,
      liveBotFilter: { kind: 'all' },
      pinnedTipSessionKey: null,
      isRefreshing: false,
      isRefreshingQuotas: false,
      isSyncingPricing: false,
      quotasError: null,
      collapsedGroups: {},
      themeRevision: 0,
      quotasRevision: 0
    }

    const baseSig = computePanelRenderSignature(base)
    assert.equal(
      computePanelRenderSignature({ ...base, snap: snap1Clone }),
      baseSig,
      'Cloned identical snapshot must yield exact same render signature'
    )

    const mutations: Array<[string, Partial<PanelRenderSignatureInput>]> = [
      ['newer generatedAt', { snap: snap2 }],
      ['tab', { tab: 'day' }],
      ['scope', { scope: 'worktree' }],
      ['locale', { locale: 'zh-TW' }],
      ['lastPeriodTab', { lastPeriodTab: 'month' }],
      ['statsBreakdown', { statsBreakdown: 'model' }],
      ['statsBreakdown bot', { statsBreakdown: 'bot' }],
      ['sourceFilter', { sourceFilter: 'orca' }],
      ['sessionsScope', { sessionsScope: 'all' }],
      ['sessionsSort', { sessionsSort: 'cost' }],
      ['selectedLiveAgentKey', { selectedLiveAgentKey: 'claude:s1' }],
      ['liveDetailAgentKey', { liveDetailAgentKey: 'claude:s1' }],
      ['liveDetailGeneratedAt', { liveDetailGeneratedAt: 12345 }],
      ['liveBotFilter manual', { liveBotFilter: { kind: 'manual' } }],
      ['liveBotFilter bot', { liveBotFilter: { kind: 'bot', botName: 'BotA' } }],
      ['pinnedTipSessionKey', { pinnedTipSessionKey: 'claude:s1' }],
      ['isRefreshing', { isRefreshing: true }],
      ['isRefreshingQuotas', { isRefreshingQuotas: true }],
      ['isSyncingPricing', { isSyncingPricing: true }],
      ['quotasError', { quotasError: 'timeout' }],
      ['collapsedGroups', { collapsedGroups: { 'live:done': true } }],
      ['themeRevision', { themeRevision: 1 }],
      ['quotasRevision', { quotasRevision: 1 }]
    ]

    for (const [label, patch] of mutations) {
      const nextSig = computePanelRenderSignature({ ...base, ...patch })
      assert.notEqual(nextSig, baseSig, `Signature MUST change when ${label} changes`)
    }
  })

  test('initBrowserPanel bootstraps with forceScan: false, skips duplicate innerHTML rebuild for identical generatedAt, re-renders on UI change, and keeps forceScan: true on #btn-refresh', async () => {
    const prevWindow = (globalThis as Record<string, unknown>).window
    const prevDocument = (globalThis as Record<string, unknown>).document
    const prevLocalStorage = (globalThis as Record<string, unknown>).localStorage
    const prevNavigator = (globalThis as Record<string, unknown>).navigator

    let innerHtmlWrites = 0
    let currentHtml = ''
    const appListeners = new Map<string, Array<(ev: unknown) => void>>()
    const winListeners = new Map<string, Array<(ev: unknown) => void>>()
    const docListeners = new Map<string, Array<(ev: unknown) => void>>()

    const mockAppRoot = {
      get innerHTML() {
        return currentHtml
      },
      set innerHTML(val: string) {
        innerHtmlWrites++
        currentHtml = val
      },
      addEventListener(type: string, fn: (ev: unknown) => void) {
        const list = appListeners.get(type) ?? []
        list.push(fn)
        appListeners.set(type, list)
      },
      querySelector: () => null,
      querySelectorAll: () => [],
      contains: () => false
    }

    const pluginListeners = new Map<string, Array<(payload: unknown) => void>>()
    const themeListeners: Array<() => void> = []
    const requests: Array<{ method: string; params: unknown }> = []

    const snapT1 = makeSampleSnapshot(1_800_000_010_000)
    const snapT2 = makeSampleSnapshot(1_800_000_020_000)

    let resolveInitialGet!: (snap: DashboardSnapshot) => void
    const initialGetPromise = new Promise<DashboardSnapshot>((resolve) => {
      resolveInitialGet = resolve
    })

    const mockWindow = {
      addEventListener(type: string, fn: (ev: unknown) => void) {
        const list = winListeners.get(type) ?? []
        list.push(fn)
        winListeners.set(type, list)
      },
      orca: {
        locale: 'en',
        on(event: string, fn: () => void) {
          if (event === 'theme') themeListeners.push(fn)
        },
        plugin: {
          on(event: string, fn: (payload: unknown) => void) {
            const list = pluginListeners.get(event) ?? []
            list.push(fn)
            pluginListeners.set(event, list)
          },
          request(method: string, params: unknown) {
            requests.push({ method, params })
            if (method === 'dashboard.get' && requests.length === 1) {
              return initialGetPromise
            }
            return Promise.resolve(JSON.parse(JSON.stringify(snapT2)))
          }
        }
      }
    }

    const mockDocument = {
      hidden: false,
      activeElement: null,
      documentElement: { lang: 'en' },
      getElementById: (id: string) => (id === 'app' ? mockAppRoot : null),
      querySelector: () => null,
      addEventListener(type: string, fn: (ev: unknown) => void) {
        const list = docListeners.get(type) ?? []
        list.push(fn)
        docListeners.set(type, list)
      },
      removeEventListener(type: string, fn: (ev: unknown) => void) {
        const list = docListeners.get(type) ?? []
        docListeners.set(
          type,
          list.filter((x) => x !== fn)
        )
      }
    }

    const memStorage = new Map<string, string>()
    const mockLocalStorage = {
      getItem: (k: string) => memStorage.get(k) ?? null,
      setItem: (k: string, v: string) => memStorage.set(k, v)
    }

    try {
      ;(globalThis as Record<string, unknown>).window = mockWindow
      ;(globalThis as Record<string, unknown>).document = mockDocument
      ;(globalThis as Record<string, unknown>).localStorage = mockLocalStorage
      Object.defineProperty(globalThis, 'navigator', {
        value: { language: 'en' },
        configurable: true,
        writable: true
      })

      initBrowserPanel()

      // Initial render (loading shell) = 1 write, and initial dashboard.get MUST use forceScan: false
      assert.equal(innerHtmlWrites, 1)
      assert.equal(requests.length, 1)
      assert.equal(requests[0].method, 'dashboard.get')
      assert.equal((requests[0].params as { forceScan?: boolean }).forceScan, false)

      // 1) dashboard.updated pushes snapT1 -> renders (write #2)
      for (const fn of pluginListeners.get('dashboard.updated') ?? []) {
        fn(JSON.parse(JSON.stringify(snapT1)))
      }
      assert.equal(innerHtmlWrites, 2)

      // 2) Initial dashboard.get resolves milliseconds later with cloned snapT1 (identical generatedAt & UI state)
      //    -> MUST SKIP redundant innerHTML rebuild (stays at 2)!
      resolveInitialGet(JSON.parse(JSON.stringify(snapT1)))
      await new Promise((r) => setTimeout(r, 10))
      assert.equal(
        innerHtmlWrites,
        2,
        'Duplicate snapshot with identical generatedAt and UI state must skip redundant innerHTML rebuild'
      )

      // 3) Switching UI tab -> MUST re-render (write #3)
      const clickHandlers = appListeners.get('click') ?? []
      const makeTarget = (matchSelector: string, dataset: Record<string, string> = {}) => ({
        closest: (sel: string) => (sel === matchSelector ? { dataset } : null)
      })
      for (const fn of clickHandlers) {
        await fn({ target: makeTarget('[data-tab]', { tab: 'day' }) })
      }
      assert.equal(innerHtmlWrites, 3, 'Switching active tab must trigger re-render')

      // 4) Switching sourceFilter -> MUST re-render (write #4)
      for (const fn of clickHandlers) {
        await fn({ target: makeTarget('[data-source-filter]', { sourceFilter: 'orca' }) })
      }
      assert.equal(innerHtmlWrites, 4, 'Switching sourceFilter must trigger re-render')

      // 5) Theme event -> MUST re-render (write #5)
      for (const fn of themeListeners) fn()
      assert.equal(innerHtmlWrites, 5, 'Theme event must trigger re-render')

      // 6) Clicking manual #btn-refresh -> MUST send forceScan: true and re-render loading + settled states!
      const writesBeforeRefresh = innerHtmlWrites
      for (const fn of clickHandlers) {
        await fn({ target: makeTarget('#btn-refresh') })
      }
      const refreshReq = requests[requests.length - 1]
      assert.equal(refreshReq.method, 'dashboard.get')
      assert.equal(
        (refreshReq.params as { forceScan?: boolean }).forceScan,
        true,
        'Manual #btn-refresh must preserve forceScan: true'
      )
      assert.ok(innerHtmlWrites >= writesBeforeRefresh + 2, 'Refresh click must render loading and completed states')
    } finally {
      // Clean up timers & keydown listener via pagehide
      for (const fn of winListeners.get('pagehide') ?? []) fn({})
      ;(globalThis as Record<string, unknown>).window = prevWindow
      ;(globalThis as Record<string, unknown>).document = prevDocument
      ;(globalThis as Record<string, unknown>).localStorage = prevLocalStorage
      if (prevNavigator !== undefined) {
        Object.defineProperty(globalThis, 'navigator', {
          value: prevNavigator,
          configurable: true,
          writable: true
        })
      }
    }
  })

  test('I-1: stale out-of-order dashboard.get (T1 < T2) and stale dashboard.updated never overwrite or re-render a newer pushed snapshot (T2)', async () => {
    const prevWindow = (globalThis as Record<string, unknown>).window
    const prevDocument = (globalThis as Record<string, unknown>).document
    const prevLocalStorage = (globalThis as Record<string, unknown>).localStorage
    const prevNavigator = (globalThis as Record<string, unknown>).navigator

    let innerHtmlWrites = 0
    let currentHtml = ''
    const appListeners = new Map<string, Array<(ev: unknown) => void>>()
    const winListeners = new Map<string, Array<(ev: unknown) => void>>()
    const docListeners = new Map<string, Array<(ev: unknown) => void>>()

    const mockAppRoot = {
      get innerHTML() {
        return currentHtml
      },
      set innerHTML(val: string) {
        innerHtmlWrites++
        currentHtml = val
      },
      addEventListener(type: string, fn: (ev: unknown) => void) {
        const list = appListeners.get(type) ?? []
        list.push(fn)
        appListeners.set(type, list)
      },
      querySelector: () => null,
      querySelectorAll: () => [],
      contains: () => false
    }

    const pluginListeners = new Map<string, Array<(payload: unknown) => void>>()
    const snapT1 = makeSampleSnapshot(1_800_000_010_000)
    snapT1.workspace.name = 'stale-worktree-T1'
    snapT1.pricing.modelCount = 11

    const snapT2 = makeSampleSnapshot(1_800_000_020_000)
    snapT2.workspace.name = 'fresh-worktree-T2'
    snapT2.pricing.modelCount = 99

    let resolveInitialGet!: (snap: DashboardSnapshot) => void
    const initialGetPromise = new Promise<DashboardSnapshot>((resolve) => {
      resolveInitialGet = resolve
    })

    const mockWindow = {
      addEventListener(type: string, fn: (ev: unknown) => void) {
        const list = winListeners.get(type) ?? []
        list.push(fn)
        winListeners.set(type, list)
      },
      orca: {
        locale: 'en',
        on() {},
        plugin: {
          on(event: string, fn: (payload: unknown) => void) {
            const list = pluginListeners.get(event) ?? []
            list.push(fn)
            pluginListeners.set(event, list)
          },
          request(method: string) {
            if (method === 'dashboard.get') return initialGetPromise
            return Promise.resolve(JSON.parse(JSON.stringify(snapT2)))
          }
        }
      }
    }

    const mockDocument = {
      hidden: false,
      activeElement: null,
      documentElement: { lang: 'en' },
      getElementById: (id: string) => (id === 'app' ? mockAppRoot : null),
      querySelector: () => null,
      addEventListener(type: string, fn: (ev: unknown) => void) {
        const list = docListeners.get(type) ?? []
        list.push(fn)
        docListeners.set(type, list)
      },
      removeEventListener(type: string, fn: (ev: unknown) => void) {
        const list = docListeners.get(type) ?? []
        docListeners.set(
          type,
          list.filter((x) => x !== fn)
        )
      }
    }

    const memStorage = new Map<string, string>()
    const mockLocalStorage = {
      getItem: (k: string) => memStorage.get(k) ?? null,
      setItem: (k: string, v: string) => memStorage.set(k, v)
    }

    try {
      ;(globalThis as Record<string, unknown>).window = mockWindow
      ;(globalThis as Record<string, unknown>).document = mockDocument
      ;(globalThis as Record<string, unknown>).localStorage = mockLocalStorage
      Object.defineProperty(globalThis, 'navigator', {
        value: { language: 'en' },
        configurable: true,
        writable: true
      })

      initBrowserPanel()
      assert.equal(innerHtmlWrites, 1)

      // Newer snapshot T2 arrives first via dashboard.updated push
      for (const fn of pluginListeners.get('dashboard.updated') ?? []) {
        fn(JSON.parse(JSON.stringify(snapT2)))
      }
      assert.equal(innerHtmlWrites, 2)
      assert.ok(currentHtml.includes('99'), 'Fresh T2 snapshot must be rendered')

      // Stale initial dashboard.get({ forceScan: false }) resolves later with T1 < T2
      // -> MUST NOT overwrite snapshot or re-render T1!
      resolveInitialGet(JSON.parse(JSON.stringify(snapT1)))
      await new Promise((r) => setTimeout(r, 15))
      assert.equal(innerHtmlWrites, 2, 'Stale dashboard.get (T1 < T2) must not trigger a re-render')
      assert.ok(currentHtml.includes('99'), 'Panel must keep T2 rendered content')
      assert.equal(currentHtml.includes('11 models'), false, 'Stale T1 data must not overwrite T2')

      // Out-of-order stale dashboard.updated (T1 < T2) must also be ignored
      for (const fn of pluginListeners.get('dashboard.updated') ?? []) {
        fn(JSON.parse(JSON.stringify(snapT1)))
      }
      assert.equal(innerHtmlWrites, 2, 'Stale dashboard.updated (T1 < T2) must not trigger a re-render')

      // Switching tabs afterwards must still render from T2 (proving internal `snapshot` was not overwritten by T1)
      const clickHandlers = appListeners.get('click') ?? []
      for (const fn of clickHandlers) {
        await fn({
          target: {
            closest: (sel: string) => (sel === '[data-tab]' ? { dataset: { tab: 'sessions' } } : null)
          }
        })
      }
      assert.equal(innerHtmlWrites, 3)
      assert.ok(currentHtml.includes('fresh-worktree-T2'), 'Subsequent renders must still read T2 snapshot')
      assert.equal(currentHtml.includes('stale-worktree-T1'), false, 'Stale T1 snapshot must never have overwritten state')
    } finally {
      for (const fn of winListeners.get('pagehide') ?? []) fn({})
      ;(globalThis as Record<string, unknown>).window = prevWindow
      ;(globalThis as Record<string, unknown>).document = prevDocument
      ;(globalThis as Record<string, unknown>).localStorage = prevLocalStorage
      if (prevNavigator !== undefined) {
        Object.defineProperty(globalThis, 'navigator', {
          value: prevNavigator,
          configurable: true,
          writable: true
        })
      }
    }
  })
})
