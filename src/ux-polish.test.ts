import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import { buildDashboardSnapshot, type WorkspaceRuntimeContext } from './aggregator'
import type { JournalIndex } from './journal'
import {
  computePanelRenderSignature,
  getQuotaSeverity,
  initBrowserPanel,
  patchLiveDetailFocusSlot,
  renderDashboardShellHtml,
  renderFocusTerminalBtnHtml,
  renderLiveAgentDetailHtml
} from './panel/app'
import { getMessages, type SupportedLocale } from './panel/i18n'
import { createEmptySessionState, type SessionTranscriptState } from './parsers'
import { PricingEngine } from './pricing'
import {
  classifyQuotaSeverity,
  type DashboardSnapshot,
  type LiveAgentCard,
  type PeriodSummary,
  type QuotaProviderSnapshot,
  type QuotasSnapshot,
  resolveQuotaAlertThresholds,
  type WorktreeSessionItem
} from './protocol'
import * as workerModule from './worker'

function emptyJournal(): JournalIndex {
  return { byNativeId: new Map(), accountHomes: new Map() }
}

function makeSessionState(params: {
  id: string
  agent?: 'claude' | 'codex' | 'antigravity' | 'gemini'
  cwd: string
  title: string
  updatedAtMs: number
  inputTokens?: number
  outputTokens?: number
  explicitCostUsd?: number
  originator?: string
  orcaObserved?: boolean
}): SessionTranscriptState {
  const agent = params.agent ?? 'codex'
  const st = createEmptySessionState(params.id, agent, `/tmp/${params.id}.jsonl`)
  st.cwd = params.cwd
  st.titleHint = params.title
  st.latestModel = agent === 'claude' ? 'claude-sonnet-4-6' : 'gpt-5.4'
  st.createdAtMs = params.updatedAtMs - 60_000
  st.updatedAtMs = params.updatedAtMs
  st.lastMtimeMs = params.updatedAtMs
  st.lastEventState = 'done'
  if (params.orcaObserved) st.orcaObserved = true
  if (params.originator) st.provenanceSignals = { originator: params.originator }
  const input = params.inputTokens ?? 2000
  const output = params.outputTokens ?? 1000
  st.turnsByKey.set('t1', {
    turnKey: 't1',
    timestampMs: params.updatedAtMs,
    model: st.latestModel,
    input,
    output,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: input + output,
    durationSec: 5,
    tps: output / 5,
    explicitCostUsd: params.explicitCostUsd ?? null
  })
  return st
}

function makeLiveCard(overrides: Partial<LiveAgentCard> = {}): LiveAgentCard {
  return {
    id: overrides.terminalId ?? overrides.sessionKey ?? 'claude:live-1',
    sessionKey: 'claude:live-1',
    terminalId: 'term-tui-1',
    agent: 'claude',
    providerLabel: 'Anthropic',
    modelLabel: 'claude-sonnet-4-6',
    state: 'working',
    title: 'Active TUI session',
    projectName: 'orca-token-used',
    workspaceName: 'main',
    workspacePath: '/Users/dev/orca-token-used/main',
    botName: 'Atlas',
    provenanceBucket: 'orca',
    provenanceClient: 'orca',
    provenanceLabel: null,
    updatedAt: 1_800_000_000_000,
    tps: { liveTps: 42.5, avgTps: 38.0, peakTps: 65.0 },
    sparkline: [20, 35, 42.5],
    outSeries: new Array<number>(60).fill(0),
    inSeries: new Array<number>(60).fill(0),
    seriesEndSec: 1_800_000_000,
    liveOutRate: 42.5,
    liveInRate: 120.0,
    tokens: {
      input: 10_000,
      output: 2_000,
      reasoning: 0,
      cacheRead: 5_000,
      cacheWrite: 0,
      total: 17_000,
      costUsd: 0.45
    },
    ...overrides
  }
}

function makeProviderQuota(
  provider: QuotaProviderSnapshot['provider'],
  used5h: number | null,
  used7d: number | null,
  overrides: Partial<QuotaProviderSnapshot> = {}
): QuotaProviderSnapshot {
  const now = 1_800_000_000_000
  const labelMap = { codex: 'Codex', claude: 'Claude', antigravity: 'Antigravity' } as const
  const makeWin = (pct: number | null, mins: number) =>
    pct === null
      ? null
      : { usedPercent: pct, windowMinutes: mins, resetsAt: now + 3_600_000, resetDescription: null }
  return {
    provider,
    label: labelMap[provider],
    status: 'ok',
    error: null,
    accountEmail: `${provider}@example.com`,
    authKind: 'oauth',
    session: makeWin(used5h, 300),
    weekly: makeWin(used7d, 10080),
    pools: [],
    resetCredits: null,
    accounts: [],
    updatedAt: now,
    local: {
      window5h: { totalTokens: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, turnCount: 0, sessionCount: 0, rateLimitHits: 0 },
      window7d: { totalTokens: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, turnCount: 0, sessionCount: 0, rateLimitHits: 0 }
    },
    ...overrides
  }
}

interface MockPanelNode {
  dataset: Record<string, string | undefined>
  tagName: string
  parent: MockPanelNode | null
  classList: {
    add: (...cls: string[]) => void
    remove: (...cls: string[]) => void
    toggle: (cls: string, force?: boolean) => void
    contains: (cls: string) => boolean
  }
  focusCalls: unknown[]
  focus: (opts?: unknown) => void
  blur: () => void
  closest: (selector: string) => MockPanelNode | null
}

function createMockNode(
  tagName: string,
  dataset: Record<string, string | undefined>,
  parent: MockPanelNode | null = null
): MockPanelNode {
  const classes = new Set<string>()
  const node: MockPanelNode = {
    tagName: tagName.toUpperCase(),
    dataset,
    parent,
    focusCalls: [],
    classList: {
      add: (...c) => c.forEach((x) => classes.add(x)),
      remove: (...c) => c.forEach((x) => classes.delete(x)),
      toggle: (c, force) => {
        if (force === true) classes.add(c)
        else if (force === false) classes.delete(c)
        else if (classes.has(c)) classes.delete(c)
        else classes.add(c)
      },
      contains: (c) => classes.has(c)
    },
    focus: (opts) => node.focusCalls.push(opts ?? {}),
    blur: () => {},
    closest(selector: string): MockPanelNode | null {
      const parts = selector.split(',').map((s) => s.trim())
      let cur: MockPanelNode | null = node
      while (cur) {
        for (const p of parts) {
          if (p === 'button' && cur.tagName === 'BUTTON') return cur
          if (p === '[data-focus-terminal-id]' && cur.dataset.focusTerminalId !== undefined) return cur
          if (p === '[data-live-agent-key]' && cur.dataset.liveAgentKey !== undefined) return cur
          if (p === '[data-race-agent-key]' && cur.dataset.raceAgentKey !== undefined) return cur
          if (p === '[data-sessions-scope]' && cur.dataset.sessionsScope !== undefined) return cur
          if (p === '[data-sessions-sort]' && cur.dataset.sessionsSort !== undefined) return cur
          if (p === '[data-breakdown]' && cur.dataset.breakdown !== undefined) return cur
          if (p === '[data-tab]' && cur.dataset.tab !== undefined) return cur
          if (p === '[data-live-back]' && cur.dataset.liveBack !== undefined) return cur
          if (p === '[data-source-filter]' && cur.dataset.sourceFilter !== undefined) return cur
        }
        cur = cur.parent
      }
      return null
    }
  }
  return node
}

function mountPanelEnv(initialSnap: DashboardSnapshot, initialStorage: Record<string, string> = {}) {
  const prevWindow = (globalThis as Record<string, unknown>).window
  const prevDocument = (globalThis as Record<string, unknown>).document
  const prevLocalStorage = (globalThis as Record<string, unknown>).localStorage
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevRaf = (globalThis as Record<string, unknown>).requestAnimationFrame
  const prevCancelRaf = (globalThis as Record<string, unknown>).cancelAnimationFrame

  const appListeners = new Map<string, Array<(ev: unknown) => void>>()
  const winListeners = new Map<string, Array<(ev: unknown) => void>>()
  const docListeners = new Map<string, Array<(ev: unknown) => void>>()
  const pluginListeners = new Map<string, Array<(payload: unknown) => void>>()
  const requests: Array<{ method: string; params: unknown }> = []
  const storage = new Map<string, string>(Object.entries(initialStorage))
  let currentHtml = ''

  const mockAppRoot = {
    get innerHTML() {
      return currentHtml
    },
    set innerHTML(val: string) {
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

  const mockWindow = {
    addEventListener(type: string, fn: (ev: unknown) => void) {
      const list = winListeners.get(type) ?? []
      list.push(fn)
      winListeners.set(type, list)
    },
    removeEventListener(type: string, fn: (ev: unknown) => void) {
      const list = winListeners.get(type) ?? []
      winListeners.set(type, list.filter((x) => x !== fn))
    },
    getSelection: () => ({ toString: () => '' }),
    orca: {
      locale: 'en',
      on() {},
      plugin: {
        on(event: string, fn: (payload: unknown) => void) {
          const list = pluginListeners.get(event) ?? []
          list.push(fn)
          pluginListeners.set(event, list)
        },
        request(method: string, params: unknown) {
          requests.push({ method, params })
          if (method === 'dashboard.get') {
            return Promise.resolve(JSON.parse(JSON.stringify(initialSnap)))
          }
          if (method === 'agent.livePoll') {
            return Promise.resolve({ agent: initialSnap.live.agents[0] ?? null, generatedAt: initialSnap.generatedAt })
          }
          return Promise.resolve({ focused: true })
        }
      }
    }
  }

  const mockDocument = {
    hidden: false,
    activeElement: null,
    hasFocus: () => true,
    elementFromPoint: () => null,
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
      docListeners.set(type, list.filter((x) => x !== fn))
    }
  }

  ;(globalThis as Record<string, unknown>).window = mockWindow
  ;(globalThis as Record<string, unknown>).document = mockDocument
  ;(globalThis as Record<string, unknown>).localStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v)
  }
  ;(globalThis as Record<string, unknown>).requestAnimationFrame = () => 1
  ;(globalThis as Record<string, unknown>).cancelAnimationFrame = () => {}
  Object.defineProperty(globalThis, 'navigator', {
    value: { language: 'en' },
    configurable: true,
    writable: true
  })

  return {
    storage,
    requests,
    getHtml: () => currentHtml,
    pushSnapshot: (snap: DashboardSnapshot) => {
      for (const fn of pluginListeners.get('dashboard.updated') ?? []) {
        fn(JSON.parse(JSON.stringify(snap)))
      }
    },
    click: async (target: MockPanelNode) => {
      let stopped = false
      for (const fn of appListeners.get('click') ?? []) {
        await fn({
          target,
          stopPropagation: () => {
            stopped = true
          }
        })
      }
      return { stopped }
    },
    keydown: (key: string, target: MockPanelNode) => {
      let prevented = false
      for (const fn of appListeners.get('keydown') ?? []) {
        fn({
          key,
          target,
          preventDefault: () => {
            prevented = true
          }
        })
      }
      return { prevented }
    },
      cleanup: async () => {
        await Promise.resolve()
        for (const fn of [...(winListeners.get('pagehide') ?? [])]) fn({})
      ;(globalThis as Record<string, unknown>).window = prevWindow
      ;(globalThis as Record<string, unknown>).document = prevDocument
      ;(globalThis as Record<string, unknown>).localStorage = prevLocalStorage
      ;(globalThis as Record<string, unknown>).requestAnimationFrame = prevRaf
      ;(globalThis as Record<string, unknown>).cancelAnimationFrame = prevCancelRaf
      if (prevNavigator !== undefined) {
        Object.defineProperty(globalThis, 'navigator', prevNavigator)
      }
    }
  }
}

describe('UX Polish Item 1: Sessions All/Worktree scope, Newest/Cost sort & Orcabot badge', () => {
  test('aggregator builds sessionsAll combining newest 40 and top-cost 40 across enabled agents without duplicates', () => {
    const now = Date.UTC(2026, 11, 7, 12, 0, 0)
    const pricing = new PricingEngine()
    const wsFocused = '/Users/dev/orca/workspaces/app/focused'
    const wsOther = '/Users/dev/orca/workspaces/other/bot-ws'

    const sessions: SessionTranscriptState[] = []
    // 45 recent cheap sessions across workspaces
    for (let i = 0; i < 45; i++) {
      sessions.push(
        makeSessionState({
          id: `recent-${i}`,
          agent: 'codex',
          cwd: i < 10 ? wsFocused : wsOther,
          title: `Recent session ${i}`,
          updatedAtMs: now - i * 1000,
          explicitCostUsd: 0.05 + i * 0.001,
          orcaObserved: true
        })
      )
    }
    // Older ultra-expensive session outside newest 40 must still be retained via top-cost union
    sessions.push(
      makeSessionState({
        id: 'expensive-old',
        agent: 'claude',
        cwd: wsOther,
        title: 'Expensive legacy refactor',
        updatedAtMs: now - 10 * 86_400_000,
        explicitCostUsd: 42.5,
        orcaObserved: true
      })
    )
    // Disabled agent session must be excluded from both sessions and sessionsAll
    sessions.push(
      makeSessionState({
        id: 'disabled-gemini',
        agent: 'gemini',
        cwd: wsFocused,
        title: 'Should be excluded',
        updatedAtMs: now,
        explicitCostUsd: 99.0,
        orcaObserved: true
      })
    )

    const botMap = new Map<string, string | null>([[wsOther, 'AtlasBot']])
    const runtime: WorkspaceRuntimeContext = {
      focusedId: 'ws-focused',
      focusedProject: 'app',
      focusedName: 'focused',
      focusedBranch: 'main',
      focusedPath: wsFocused,
      knownWorkspaces: [
        { id: 'ws-focused', project: 'app', name: 'focused', path: wsFocused, branch: 'main' },
        { id: 'ws-other', project: 'other', name: 'bot-ws', path: wsOther, branch: 'feat' }
      ],
      liveAgents: [],
      botByWorkspacePath: botMap,
      disabledAgents: new Set(['gemini'])
    }

    const snap = buildDashboardSnapshot(sessions, emptyJournal(), pricing, runtime, now)

    assert.equal(snap.sessions.length, 10, 'Focused worktree sessions must only include enabled focused sessions')
    assert.ok(snap.sessionsAll && snap.sessionsAll.length >= 41, 'sessionsAll must include newest 40 + older top-cost session')
    const idsAll = snap.sessionsAll!.map((s) => `${s.agent}:${s.sessionId}`)
    assert.equal(new Set(idsAll).size, idsAll.length, 'sessionsAll must be deduplicated')
    assert.ok(idsAll.includes('claude:expensive-old'), 'sessionsAll must preserve older high-cost session')
    assert.ok(!idsAll.includes('gemini:disabled-gemini'), 'sessionsAll must exclude disabled agents')
    const expItem = snap.sessionsAll!.find((s) => s.sessionId === 'expensive-old')!
    assert.equal(expItem.botName, 'AtlasBot', 'sessionsAll items must carry botName')
  })

  test('Sessions view renders scope/sort switches, sorts by cost with deterministic tie-breakers, applies source filter in both scopes, and shows Orcabot pill', () => {
    const now = Date.UTC(2026, 11, 7, 12, 0, 0)
    const pricing = new PricingEngine()
    const wsA = '/Users/dev/orca/workspaces/proj-a/main'
    const wsB = '/Users/dev/orca/workspaces/proj-b/bot-run'
    const sessions: SessionTranscriptState[] = [
      makeSessionState({
        id: 'a-newest-cheap',
        agent: 'codex',
        cwd: wsA,
        title: 'Worktree newest cheap',
        updatedAtMs: now - 1000,
        inputTokens: 1000,
        outputTokens: 500,
        explicitCostUsd: 1.0,
        orcaObserved: true
      }),
      makeSessionState({
        id: 'b-tie-cost-high-tok',
        agent: 'claude',
        cwd: wsB,
        title: 'Tie cost higher tokens',
        updatedAtMs: now - 20_000,
        inputTokens: 9000,
        outputTokens: 1000,
        explicitCostUsd: 5.0,
        orcaObserved: true
      }),
      makeSessionState({
        id: 'b-tie-cost-low-tok',
        agent: 'codex',
        cwd: wsB,
        title: 'Tie cost lower tokens',
        updatedAtMs: now - 5_000,
        inputTokens: 2000,
        outputTokens: 500,
        explicitCostUsd: 5.0,
        originator: 'Codex Desktop'
      })
    ]
    const snap = buildDashboardSnapshot(
      sessions,
      emptyJournal(),
      pricing,
      {
        focusedId: 'ws-a',
        focusedProject: 'proj-a',
        focusedName: 'main',
        focusedBranch: 'main',
        focusedPath: wsA,
        knownWorkspaces: [
          { id: 'ws-a', project: 'proj-a', name: 'main', path: wsA, branch: 'main' },
          { id: 'ws-b', project: 'proj-b', name: 'bot-run', path: wsB, branch: 'bot' }
        ],
        liveAgents: [],
        botByWorkspacePath: new Map([[wsB, 'NovaBot']])
      },
      now
    )

    // Worktree scope + newest (default)
    const htmlWt = renderDashboardShellHtml({
      snap,
      tab: 'sessions',
      scope: 'all',
      locale: 'en',
      nowMs: now
    })
    assert.ok(htmlWt.includes('data-sessions-scope="all"'))
    assert.ok(htmlWt.includes('data-sessions-scope="worktree"'))
    assert.ok(htmlWt.includes('data-sessions-sort="newest"'))
    assert.ok(htmlWt.includes('data-sessions-sort="cost"'))
    assert.ok(htmlWt.includes('Worktree newest cheap'))
    assert.ok(!htmlWt.includes('Tie cost higher tokens'))

    // All scope + Cost sort
    const htmlAllCost = renderDashboardShellHtml({
      snap,
      tab: 'sessions',
      scope: 'all',
      sessionsScope: 'all',
      sessionsSort: 'cost',
      locale: 'zh-TW',
      nowMs: now
    })
    assert.ok(htmlAllCost.includes('全機工作區 · 3 個對話'))
    assert.ok(htmlAllCost.includes('依花費由高到低排序'))
    assert.ok(htmlAllCost.includes('tp-bot-pill'), 'Orcabot pill must render on bot-owned session card')
    assert.ok(htmlAllCost.includes('NovaBot'))
    const idxHighTok = htmlAllCost.indexOf('Tie cost higher tokens')
    const idxLowTok = htmlAllCost.indexOf('Tie cost lower tokens')
    const idxCheap = htmlAllCost.indexOf('Worktree newest cheap')
    assert.ok(idxHighTok > 0 && idxLowTok > idxHighTok && idxCheap > idxLowTok, 'Cost sort must order by cost desc, then tokens desc, then updatedAt desc')

    // Source filter works in All scope
    const htmlAllExt = renderDashboardShellHtml({
      snap,
      tab: 'sessions',
      scope: 'all',
      sessionsScope: 'all',
      sessionsSort: 'cost',
      sourceFilter: 'external',
      locale: 'en',
      nowMs: now
    })
    assert.ok(htmlAllExt.includes('Tie cost lower tokens'))
    assert.ok(!htmlAllExt.includes('Tie cost higher tokens'))
    assert.ok(!htmlAllExt.includes('Worktree newest cheap'))
  })

  test('initBrowserPanel persists tp.sessionsScope and tp.sessionsSort to localStorage and restores on reload', async () => {
    const now = Date.UTC(2026, 11, 7, 12, 0, 0)
    const pricing = new PricingEngine()
    const wsA = '/Users/dev/orca/workspaces/p/a'
    const wsB = '/Users/dev/orca/workspaces/p/b'
    const snap = buildDashboardSnapshot(
      [
        makeSessionState({ id: 's-a', cwd: wsA, title: 'Session A', updatedAtMs: now - 1000, explicitCostUsd: 0.5, orcaObserved: true }),
        makeSessionState({ id: 's-b', cwd: wsB, title: 'Session B', updatedAtMs: now - 5000, explicitCostUsd: 9.0, orcaObserved: true })
      ],
      emptyJournal(),
      pricing,
      {
        focusedId: 'a',
        focusedProject: 'p',
        focusedName: 'a',
        focusedBranch: 'main',
        focusedPath: wsA,
        knownWorkspaces: [
          { id: 'a', project: 'p', name: 'a', path: wsA, branch: 'main' },
          { id: 'b', project: 'p', name: 'b', path: wsB, branch: 'b' }
        ],
        liveAgents: []
      },
      now
    )

    const env = mountPanelEnv(snap, { 'tp.activeTab': 'sessions' })
    try {
      initBrowserPanel()
      env.pushSnapshot(snap)
      assert.ok(env.getHtml().includes('Session A'))
      assert.ok(!env.getHtml().includes('Session B'), 'Default sessionsScope must be worktree')

      await env.click(createMockNode('button', { sessionsScope: 'all' }))
      assert.equal(env.storage.get('tp.sessionsScope'), 'all')
      assert.ok(env.getHtml().includes('Session B'), 'Switching to All must show cross-workspace sessions')

      await env.click(createMockNode('button', { sessionsSort: 'cost' }))
      assert.equal(env.storage.get('tp.sessionsSort'), 'cost')
      assert.ok(env.getHtml().indexOf('Session B') < env.getHtml().indexOf('Session A'))
    } finally {
      await env.cleanup()
    }

    // Re-mount with persisted values
    const env2 = mountPanelEnv(snap, {
      'tp.activeTab': 'sessions',
      'tp.sessionsScope': 'all',
      'tp.sessionsSort': 'cost'
    })
    try {
      initBrowserPanel()
      env2.pushSnapshot(snap)
      assert.ok(env2.getHtml().includes('All workspaces · 2 conversations'))
      assert.ok(env2.getHtml().includes('Sorted highest cost first'))
    } finally {
      await env2.cleanup()
    }
  })
})

describe('UX Polish Item 2: Live tab I/O detail vs terminal focus separation (Honest Chat UI)', () => {
  test('renders focus button only for TUI cards/details with terminalId and never for Chat UI (terminalId === null)', () => {
    const now = Date.UTC(2026, 11, 7, 12, 0, 0)
    const pricing = new PricingEngine()
    const snap = buildDashboardSnapshot([], emptyJournal(), pricing, {
      focusedName: 'main',
      focusedBranch: 'main',
      focusedPath: '/tmp/main',
      liveAgents: []
    }, now)
    const tuiCard = makeLiveCard({ sessionKey: 'codex:tui-1', terminalId: 'term-tui-1', title: 'TUI Agent' })
    const chatCard = makeLiveCard({ id: 'claude:chat-1', sessionKey: 'claude:chat-1', terminalId: null, title: 'Chat UI Agent' })
    snap.live.agents = [tuiCard, chatCard]

    const overviewHtml = renderDashboardShellHtml({ snap, tab: 'live', scope: 'all', locale: 'zh-TW', nowMs: now })
    const focusMatches = overviewHtml.match(/data-focus-terminal-id="[^"]*"/g) ?? []
    assert.deepEqual(focusMatches, ['data-focus-terminal-id="term-tui-1"'])
    assert.ok(overviewHtml.includes('title="跳轉至終端"'))
    assert.ok(overviewHtml.includes('aria-label="跳轉至終端"'))

    const msgEn = getMessages('en')
    const tuiDetailHtml = renderLiveAgentDetailHtml(tuiCard, msgEn, now)
    assert.ok(tuiDetailHtml.includes('data-focus-terminal-id="term-tui-1"'))
    const chatDetailHtml = renderLiveAgentDetailHtml(chatCard, msgEn, now)
    assert.ok(!chatDetailHtml.includes('data-focus-terminal-id='), 'Chat UI detail must never show a focus terminal button')
    assert.equal(renderFocusTerminalBtnHtml(null, msgEn), '')
    assert.equal(renderFocusTerminalBtnHtml('   ', msgEn), '')
  })

  test('clicking focus button calls session.focus without opening detail view; clicking card opens detail view without calling session.focus', async () => {
    const now = Date.UTC(2026, 11, 7, 12, 0, 0)
    const pricing = new PricingEngine()
    const snap = buildDashboardSnapshot([], emptyJournal(), pricing, {
      focusedName: 'main',
      focusedBranch: 'main',
      focusedPath: '/tmp/main',
      liveAgents: []
    }, now)
    snap.live.agents = [
      makeLiveCard({ sessionKey: 'codex:tui-1', terminalId: 'term-tui-1', title: 'TUI Agent' })
    ]

    const env = mountPanelEnv(snap)
    try {
      initBrowserPanel()
      env.pushSnapshot(snap)

      const cardNode = createMockNode('div', { liveAgentKey: 'codex:tui-1', squadKey: 'codex:tui-1' })
      const focusBtnNode = createMockNode('button', { focusTerminalId: 'term-tui-1' }, cardNode)
      const runnerNode = createMockNode('div', { raceAgentKey: 'codex:tui-1' })

      // 1. Click focus button nested inside card -> stopPropagation + session.focus ONLY (stays on overview)
      const res = await env.click(focusBtnNode)
      assert.equal(res.stopped, true, 'Focus button click must call stopPropagation()')
      assert.equal(env.requests.filter((r) => r.method === 'session.focus').length, 1)
      assert.deepEqual(env.requests.find((r) => r.method === 'session.focus')?.params, { terminalId: 'term-tui-1' })
      assert.equal(env.getHtml().includes('id="tp-live-detail-root"'), false, 'Focus button must NOT open I/O detail view')

      // 2. Keyboard Enter/Space on focus button must NOT open detail view
      const kd = env.keydown('Enter', focusBtnNode)
      assert.equal(kd.prevented, false)
      assert.equal(env.getHtml().includes('id="tp-live-detail-root"'), false)

      // 3. Click runner -> opens detail view WITHOUT calling session.focus again
      await env.click(runnerNode)
      assert.equal(env.requests.filter((r) => r.method === 'session.focus').length, 1, 'Runner click must NOT call session.focus')
      assert.equal(env.getHtml().includes('id="tp-live-detail-root"'), true, 'Runner click must open I/O detail view')
    } finally {
      await env.cleanup()
    }
  })

  test('patchLiveDetailFocusSlot synchronizes terminalId changes in place', () => {
    const slot = {
      dataset: { ioTerminalId: '' } as Record<string, string | undefined>,
      innerHTML: ''
    }
    const root = {
      querySelector: (sel: string) => (sel === '[data-io-focus-slot]' ? slot : null)
    } as unknown as ParentNode
    const msg = getMessages('en')

    assert.equal(patchLiveDetailFocusSlot(root, null, msg), false)
    assert.equal(patchLiveDetailFocusSlot(root, 'term-9', msg), true)
    assert.ok(slot.innerHTML.includes('data-focus-terminal-id="term-9"'))
    assert.equal(patchLiveDetailFocusSlot(root, 'term-9', msg), false)
    assert.equal(patchLiveDetailFocusSlot(root, null, msg), true)
    assert.equal(slot.innerHTML, '')
  })
})

describe('UX Polish Item 3: Status bar quota alert indicator & Quotas dashboard threshold sync', () => {
  test('resolveQuotaAlertThresholds and classifyQuotaSeverity obey unified rules across all boundary values', () => {
    // Alerts off (<= 0)
    assert.equal(resolveQuotaAlertThresholds(0), null)
    assert.equal(resolveQuotaAlertThresholds(-10), null)
    assert.equal(classifyQuotaSeverity(99, 0), 'normal')
    assert.equal(classifyQuotaSeverity(100, 0), 'normal')
    assert.equal(getQuotaSeverity(98, 0), 'normal')

    // Default 85 -> warn 85 / crit 95
    assert.deepEqual(resolveQuotaAlertThresholds(undefined), { warn: 85, crit: 95 })
    assert.deepEqual(resolveQuotaAlertThresholds(85), { warn: 85, crit: 95 })
    assert.equal(classifyQuotaSeverity(84.9, 85), 'normal')
    assert.equal(classifyQuotaSeverity(85, 85), 'warn')
    assert.equal(classifyQuotaSeverity(94.9, 85), 'warn')
    assert.equal(classifyQuotaSeverity(95, 85), 'crit')

    // Custom thresholds
    assert.deepEqual(resolveQuotaAlertThresholds(75), { warn: 75, crit: 90 })
    assert.deepEqual(resolveQuotaAlertThresholds(82), { warn: 82, crit: 92 })
    assert.deepEqual(resolveQuotaAlertThresholds(90), { warn: 90, crit: 95 })
    assert.deepEqual(resolveQuotaAlertThresholds(95), { warn: 95, crit: 95 })
    assert.deepEqual(resolveQuotaAlertThresholds(98), { warn: 98, crit: 98 })
    assert.equal(classifyQuotaSeverity(97, 98), 'normal')
    assert.equal(classifyQuotaSeverity(98, 98), 'crit')
  })

  test('summarizeQuotasForStatus & evaluateStatusBarQuotaAlert append short provider tag only when threshold triggers', () => {
    const qSnap: QuotasSnapshot = {
      source: 'live',
      syncedAt: 1_800_000_000_000,
      refreshing: false,
      lastError: null,
      providers: [
        makeProviderQuota('codex', 92, 40),
        makeProviderQuota('claude', 60, 70)
      ]
    }

    const healthy = workerModule.evaluateStatusBarQuotaAlert(
      { ...qSnap, providers: [makeProviderQuota('codex', 70, 40)] },
      85
    )
    assert.equal(healthy.severity, 'normal')
    assert.equal(healthy.suffix, '')

    const warn = workerModule.evaluateStatusBarQuotaAlert(qSnap, 85)
    assert.equal(warn.maxPercent, 92)
    assert.equal(warn.maxProviderLabel, 'Codex')
    assert.equal(warn.severity, 'warn')
    assert.equal(warn.suffix, ' · Codex 92%')

    const crit = workerModule.evaluateStatusBarQuotaAlert(
      { ...qSnap, providers: [makeProviderQuota('claude', 96, 50, { label: 'Claude Code' })] },
      85
    )
    assert.equal(crit.maxProviderLabel, 'Claude')
    assert.equal(crit.severity, 'crit')
    assert.equal(crit.suffix, ' · Claude 96%')

    // quotaAlertPercent === 0 disables both tone and suffix even at 98%
    const disabled = workerModule.evaluateStatusBarQuotaAlert(
      { ...qSnap, providers: [makeProviderQuota('antigravity', 98, 95)] },
      0
    )
    assert.equal(disabled.severity, 'normal')
    assert.equal(disabled.suffix, '')
  })

  test('Quotas dashboard gauges follow quotas.alertPercent dynamically and computePanelRenderSignature tracks alertPercent', () => {
    const now = Date.UTC(2026, 11, 7, 12, 0, 0)
    const pricing = new PricingEngine()
    const baseSnap = buildDashboardSnapshot([], emptyJournal(), pricing, {
      focusedName: 'main',
      focusedBranch: 'main',
      focusedPath: '/tmp/main',
      liveAgents: []
    }, now)
    const quotasBase: QuotasSnapshot = {
      source: 'live',
      syncedAt: now,
      refreshing: false,
      lastError: null,
      alertPercent: 85,
      providers: [makeProviderQuota('codex', 78, 92)]
    }

    // At alertPercent = 85: 78% is normal, 92% is warn
    const html85 = renderDashboardShellHtml({
      snap: { ...baseSnap, quotas: quotasBase },
      tab: 'quotas',
      scope: 'all',
      locale: 'en',
      nowMs: now
    })
    const svgs85 = html85.match(/<svg class="tp-quota-gauge-svg"[\s\S]*?<\/svg>/g) ?? []
    assert.equal(svgs85.length, 2)
    assert.ok(Array.isArray(html85.match(/<svg class="tp-quota-gauge-svg"[\s\S]*?<\/svg>/g)))
    assert.ok(svgs85[0]?.includes('tp-quota-arc-normal'))
    assert.ok(svgs85[1]?.includes('tp-quota-arc-warn'))

    // At alertPercent = 75: 78% is warn, 92% is crit
    const html75 = renderDashboardShellHtml({
      snap: { ...baseSnap, quotas: { ...quotasBase, alertPercent: 75 } },
      tab: 'quotas',
      scope: 'all',
      locale: 'en',
      nowMs: now
    })
    const svgs75 = html75.match(/<svg class="tp-quota-gauge-svg"[\s\S]*?<\/svg>/g) ?? []
    assert.ok(svgs75[0]?.includes('tp-quota-arc-warn'))
    assert.ok(svgs75[1]?.includes('tp-quota-arc-crit'))

    // At alertPercent = 0 (off): both 78% and 92% are normal
    const htmlOff = renderDashboardShellHtml({
      snap: { ...baseSnap, quotas: { ...quotasBase, alertPercent: 0 } },
      tab: 'quotas',
      scope: 'all',
      locale: 'en',
      nowMs: now
    })
    const svgsOff = htmlOff.match(/<svg class="tp-quota-gauge-svg"[\s\S]*?<\/svg>/g) ?? []
    assert.ok(svgsOff[0]?.includes('tp-quota-arc-normal'))
    assert.ok(svgsOff[1]?.includes('tp-quota-arc-normal'))

    // Signature changes when alertPercent changes
    const sig85 = computePanelRenderSignature({
      snap: { ...baseSnap, quotas: quotasBase },
      tab: 'quotas',
      scope: 'all',
      locale: 'en',
      lastPeriodTab: 'day',
      statsBreakdown: 'agent',
      sourceFilter: 'all',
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
    })
    const sigOff = computePanelRenderSignature({
      snap: { ...baseSnap, quotas: { ...quotasBase, alertPercent: 0 } },
      tab: 'quotas',
      scope: 'all',
      locale: 'en',
      lastPeriodTab: 'day',
      statsBreakdown: 'agent',
      sourceFilter: 'all',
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
    })
    assert.notEqual(sig85, sigOff, 'Render signature must change when quotas.alertPercent changes')
  })

  test('worker propagates quotaAlertPercent to snapshot.quotas.alertPercent and statusBar.update text/tone', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-quota-sb-'))
    const prevHome = process.env.TOKEN_PULSE_HOME_DIR
    process.env.TOKEN_PULSE_HOME_DIR = tmpHome
    const now = Date.now()
    workerModule.setWorktreePsRunnerForTests(async () => ({ items: [] }))
    workerModule.setQuotaEngineOptionsForTests({
      execCli: async () => ({
        ok: true,
        result: {
          codex: {
            accounts: [],
            activeAccountId: null,
            systemDefault: {
              hasAuth: true,
              authKind: 'oauth',
              email: 'dev@example.com',
              providerAccountId: 'codex-sys',
              workspaceLabel: null
            }
          },
          rateLimits: {
            codex: {
              provider: 'codex',
              status: 'ok',
              error: null,
              updatedAt: now,
              session: { usedPercent: 92, windowMinutes: 300, resetsAt: now + 3_600_000, resetDescription: null },
              weekly: { usedPercent: 40, windowMinutes: 10080, resetsAt: now + 86_400_000, resetDescription: null }
            }
          }
        }
      })
    })
    try {
      const host = mockHost({
        settings: { quotaAlertPercent: 85, enableClaude: false, enableAntigravity: false, enableGemini: false },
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
        await worker.request('quotas.refresh', {})
        const snap = await worker.request('dashboard.get', { forceScan: false })
        assert.equal(snap.quotas?.alertPercent, 85)
        await new Promise((r) => setTimeout(r, 40))
        const sbCalls = host.callsOf('statusBar.update') as Array<Record<string, unknown>>
        const latestSb = sbCalls.at(-1)
        assert.ok(latestSb, 'Expected statusBar.update to be called')
        assert.equal(latestSb.tone, 'warning')
        assert.ok(String(latestSb.text).endsWith(' · Codex 92%'), `Expected Codex 92% suffix, got: ${String(latestSb.text)}`)
      } finally {
        await worker.deactivate()
      }

      // Verify quotaAlertPercent = 0 disables warning/danger tone and suffix even at 92%
      const hostOff = mockHost({
        settings: { quotaAlertPercent: 0, enableClaude: false, enableAntigravity: false, enableGemini: false },
        results: {
          'workspace.list': () => ({ workspaces: [], truncated: false }),
          'workspace.readContext': () => null,
          'agents.list': () => ({ agents: [] }),
          'agent.listSessions': () => ({ sessions: [], truncated: false }),
          'statusBar.update': () => ({ ok: true })
        }
      })
      const workerOff = await mountWorker(workerModule, { host: hostOff })
      try {
        await workerOff.request('quotas.refresh', {})
        const snapOff = await workerOff.request('dashboard.get', { forceScan: false })
        assert.equal(snapOff.quotas?.alertPercent, 0)
        await new Promise((r) => setTimeout(r, 40))
        const sbCallsOff = hostOff.callsOf('statusBar.update') as Array<Record<string, unknown>>
        const latestSbOff = sbCallsOff.at(-1)
        assert.ok(latestSbOff, 'Expected statusBar.update to be called when quotaAlertPercent=0')
        assert.equal(latestSbOff.tone, 'neutral')
        assert.ok(!String(latestSbOff.text).includes('Codex'), `Expected no provider alert suffix when disabled, got: ${String(latestSbOff.text)}`)
      } finally {
        await workerOff.deactivate()
      }
    } finally {
      workerModule.setQuotaEngineOptionsForTests(null)
      workerModule.setWorktreePsRunnerForTests(null)
      if (prevHome === undefined) delete process.env.TOKEN_PULSE_HOME_DIR
      else process.env.TOKEN_PULSE_HOME_DIR = prevHome
      fs.rmSync(tmpHome, { recursive: true, force: true })
    }
  })
})

describe('UX Polish Item 4: Stats Orcabot progressive disclosure, dynamic headers & IPC bounds', () => {
  test('aggregator computes conserved byBot rows with manual bucket and caps >20 bots into Other', () => {
    const now = Date.UTC(2026, 11, 7, 12, 0, 0)
    const pricing = new PricingEngine()
    const botMap = new Map<string, string | null>()
    const sessions: SessionTranscriptState[] = []

    // 23 named bots + 2 manual sessions
    for (let i = 1; i <= 23; i++) {
      const ws = `/Users/dev/.orca/bots/bot-${i}/ws`
      botMap.set(ws, `Bot-${String(i).padStart(2, '0')}`)
      sessions.push(
        makeSessionState({
          id: `bot-s-${i}`,
          cwd: ws,
          title: `Bot ${i} work`,
          updatedAtMs: now - i * 1000,
          inputTokens: 1000 * i,
          outputTokens: 200 * i,
          explicitCostUsd: +(0.1 * i).toFixed(4),
          orcaObserved: true
        })
      )
    }
    sessions.push(
      makeSessionState({
        id: 'manual-1',
        cwd: '/Users/dev/manual-proj/a',
        title: 'Manual 1',
        updatedAtMs: now - 500,
        inputTokens: 3000,
        outputTokens: 1000,
        explicitCostUsd: 1.5,
        orcaObserved: true
      }),
      makeSessionState({
        id: 'manual-2',
        cwd: '/Users/dev/manual-proj/b',
        title: 'Manual 2',
        updatedAtMs: now - 600,
        inputTokens: 2000,
        outputTokens: 500,
        explicitCostUsd: 0.75,
        originator: 'Codex Desktop'
      })
    )

    const snap = buildDashboardSnapshot(
      sessions,
      emptyJournal(),
      pricing,
      {
        focusedName: null,
        focusedBranch: null,
        focusedPath: null,
        liveAgents: [],
        botByWorkspacePath: botMap
      },
      now
    )

    const day = snap.periods.all.day
    assert.ok(day.byBot && day.byBot.length === 21, `Expected 20 top rows + 1 Other row, got ${day.byBot?.length}`)
    const sumTok = day.byBot!.reduce((s, r) => s + r.tokens.total, 0)
    const sumCost = +day.byBot!.reduce((s, r) => s + r.tokens.costUsd, 0).toFixed(6)
    assert.equal(sumTok, day.tokens.total, 'byBot tokens must conserve period total')
    assert.ok(Math.abs(sumCost - day.tokens.costUsd) < 1e-4, 'byBot cost must conserve period total')
    const manualRow = day.byBot!.find((r) => r.isManual)
    assert.ok(manualRow, 'Expected merged isManual row')
    assert.equal(manualRow!.sessionCount, 2)
    const otherRow = day.byBot!.find((r) => r.botKey === '__other__')
    assert.ok(otherRow, 'Expected conserved __other__ row when >20 bot groups exist')
  })

  test('Stats progressively discloses Orcabot tab, smoothly falls back to Agent when absent, and updates section header dynamically', () => {
    const now = Date.UTC(2026, 11, 7, 12, 0, 0)
    const pricing = new PricingEngine()
    const wsManual = '/Users/dev/manual/ws'
    const wsBot = '/Users/dev/.orca/bots/echo/ws'

    // Case A: Manual-only period -> NO Orcabot button; statsBreakdown='bot' falls back to agent
    const manualSnap = buildDashboardSnapshot(
      [
        makeSessionState({
          id: 'm1',
          cwd: wsManual,
          title: 'Manual task',
          updatedAtMs: now - 1000,
          explicitCostUsd: 1.0,
          orcaObserved: true
        })
      ],
      emptyJournal(),
      pricing,
      { focusedName: 'ws', focusedBranch: 'main', focusedPath: wsManual, liveAgents: [] },
      now
    )

    const htmlNoBot = renderDashboardShellHtml({
      snap: manualSnap,
      tab: 'day',
      scope: 'all',
      statsBreakdown: 'bot',
      locale: 'zh-TW',
      nowMs: now
    })
    assert.equal(htmlNoBot.includes('data-breakdown="bot"'), false, 'Orcabot button must stay hidden when no named bot usage exists')
    assert.ok(htmlNoBot.includes(getMessages('zh-TW').byAgentHeader), 'Fallback from bot to agent must show byAgentHeader')

    // Dynamic headers for model and project
    const htmlModel = renderDashboardShellHtml({
      snap: manualSnap,
      tab: 'day',
      scope: 'all',
      statsBreakdown: 'model',
      locale: 'zh-TW',
      nowMs: now
    })
    assert.ok(htmlModel.includes(getMessages('zh-TW').byModelHeader))
    assert.ok(!htmlModel.includes(getMessages('zh-TW').byAgentHeader))

    const htmlProject = renderDashboardShellHtml({
      snap: manualSnap,
      tab: 'day',
      scope: 'all',
      statsBreakdown: 'project',
      locale: 'zh-TW',
      nowMs: now
    })
    assert.ok(htmlProject.includes(getMessages('zh-TW').byProjectHeader))
    assert.ok(!htmlProject.includes(getMessages('zh-TW').byAgentHeader))

    // Case B: Period with named Orcabot -> shows Orcabot button + bot pill + localized manual label + provenance bar + byBotHeader
    const botSnap = buildDashboardSnapshot(
      [
        makeSessionState({
          id: 'b1',
          cwd: wsBot,
          title: 'EchoBot work',
          updatedAtMs: now - 1000,
          explicitCostUsd: 3.0,
          orcaObserved: true
        }),
        makeSessionState({
          id: 'm2',
          cwd: wsManual,
          title: 'Manual external work',
          updatedAtMs: now - 2000,
          explicitCostUsd: 1.0,
          originator: 'Codex Desktop'
        })
      ],
      emptyJournal(),
      pricing,
      {
        focusedName: 'ws',
        focusedBranch: 'main',
        focusedPath: wsManual,
        liveAgents: [],
        botByWorkspacePath: new Map([[wsBot, 'EchoBot']])
      },
      now
    )

    const htmlBot = renderDashboardShellHtml({
      snap: botSnap,
      tab: 'day',
      scope: 'all',
      statsBreakdown: 'bot',
      locale: 'zh-TW',
      nowMs: now
    })
    assert.ok(htmlBot.includes('data-breakdown="bot"'))
    assert.ok(htmlBot.includes(getMessages('zh-TW').byBotHeader))
    assert.ok(htmlBot.includes('tp-bot-pill'))
    assert.ok(htmlBot.includes('EchoBot'))
    assert.ok(htmlBot.includes(getMessages('zh-TW').raceManualWorkspace))
    assert.ok(htmlBot.includes('tp-share-fill-segmented'), 'Bot row with external usage must render segmented provenance bar')
  })

  test('boundDashboardSnapshotForIpc caps oversized snapshots with sessionsAll and byBot strictly <= 200 KiB with zero undefined values', () => {
    const assertStrictJsonTree = (val: unknown, currentPath = '$'): void => {
      if (val === null) return
      const t = typeof val
      if (t === 'string' || t === 'boolean') return
      if (t === 'number') {
        assert.ok(Number.isFinite(val), `Non-finite number at ${currentPath}`)
        return
      }
      assert.ok(t === 'object', `Non-JSON value (${t}) at ${currentPath}`)
      if (Array.isArray(val)) {
        for (let i = 0; i < val.length; i++) {
          assertStrictJsonTree(val[i], `${currentPath}[${i}]`)
        }
        return
      }
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        assert.notEqual(v, undefined, `Explicit undefined property found at ${currentPath}.${k}`)
        assertStrictJsonTree(v, `${currentPath}.${k}`)
      }
    }

    const now = Date.UTC(2026, 11, 7, 12, 0, 0)
    const pricing = new PricingEngine()
    const baseSnap = buildDashboardSnapshot([], emptyJournal(), pricing, {
      focusedName: 'main',
      focusedBranch: 'main',
      focusedPath: '/tmp/main',
      liveAgents: []
    }, now)

    const makeFakeSession = (i: number, costOverride?: number): WorktreeSessionItem => ({
      sessionId: `sess-${i}-${'x'.repeat(40)}`,
      agent: i % 2 === 0 ? 'codex' : 'claude',
      providerLabel: i % 2 === 0 ? 'OpenAI' : 'Anthropic',
      modelLabel: 'gpt-5.4',
      title: `Oversized cross-workspace session title #${i} ${'detail '.repeat(12)}`,
      projectName: `project-${i % 15}`,
      workspaceName: `wt-${i}`,
      workspacePath: `/Users/dev/orca/workspaces/project-${i % 15}/wt-${i}`,
      botName: i % 3 === 0 ? `Bot-${i}` : null,
      provenanceBucket: 'orca',
      provenanceClient: 'orca',
      provenanceLabel: null,
      updatedAt: now - i * 1000,
      createdAt: now - i * 2000,
      active: false,
      tps: { liveTps: 0, avgTps: 45, peakTps: 80 },
      tokens: {
        input: 5000,
        output: 1000,
        reasoning: 0,
        cacheRead: 2000,
        cacheWrite: 0,
        total: 8000,
        costUsd: costOverride ?? +(i * 0.25).toFixed(4)
      }
    })

    const bloated: DashboardSnapshot = JSON.parse(JSON.stringify(baseSnap))
    bloated.sessionsAll = Array.from({ length: 180 }, (_, i) => makeFakeSession(i))
    bloated.sessions = bloated.sessionsAll.slice(0, 60)

    const manyBots = Array.from({ length: 45 }, (_, i) => ({
      botKey: `bot-${i}`,
      label: `Bot-${i}-${'name'.repeat(5)}`,
      isManual: false,
      sharePercent: 2,
      tokens: { input: 1000, output: 500, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 1500, costUsd: 0.5 },
      sessionCount: 3
    }))
    const periods: PeriodSummary[] = [
      bloated.periods.all.day,
      bloated.periods.all.week,
      bloated.periods.all.month,
      bloated.periods.worktree.day,
      bloated.periods.worktree.week,
      bloated.periods.worktree.month
    ]
    for (const p of periods) {
      p.tokens.total = 45 * 1500
      p.tokens.costUsd = 45 * 0.5
      p.byBot = JSON.parse(JSON.stringify(manyBots))
    }
    // Inject an undefined property to prove strict JSON sanitization
    ;(bloated as unknown as Record<string, unknown>).strayUndefined = undefined

    const rawBytes = Buffer.byteLength(JSON.stringify(bloated), 'utf8')
    assert.ok(rawBytes > 200 * 1024, `Precondition: bloated snapshot must exceed 200 KiB (got ${rawBytes})`)

    const bounded = workerModule.boundDashboardSnapshotForIpc(bloated)
    assertStrictJsonTree(bounded)
    const boundedJson = JSON.stringify(bounded)
    const boundedBytes = Buffer.byteLength(boundedJson, 'utf8')
    assert.ok(
      boundedBytes <= workerModule.MAX_PANEL_IPC_PAYLOAD_BYTES,
      `Expected bounded snapshot <= 200 KiB (${workerModule.MAX_PANEL_IPC_PAYLOAD_BYTES}), got ${boundedBytes}`
    )
    assert.equal('strayUndefined' in (bounded as unknown as Record<string, unknown>), false)
    assert.ok((bounded.periods.all.month.byBot?.length ?? 0) <= 21)

    // Strict JSON regression (Review Fix 1): omitting sessionsAll while exceeding maxBytes must NEVER inject `sessionsAll: undefined`
    const bloatedNoAll: DashboardSnapshot = JSON.parse(JSON.stringify(bloated))
    delete bloatedNoAll.sessionsAll
    bloatedNoAll.sessions = Array.from({ length: 180 }, (_, i) =>
      makeFakeSession(i, i === 150 ? 199.99 : +(0.05 + (i % 10) * 0.01).toFixed(4))
    )
    const rawNoAllBytes = Buffer.byteLength(JSON.stringify(bloatedNoAll), 'utf8')
    assert.ok(rawNoAllBytes > 200 * 1024, `Precondition: snapshot without sessionsAll must exceed 200 KiB (got ${rawNoAllBytes})`)

    const boundedNoAll = workerModule.boundDashboardSnapshotForIpc(bloatedNoAll)
    assertStrictJsonTree(boundedNoAll)
    assert.equal(
      Object.prototype.hasOwnProperty.call(boundedNoAll, 'sessionsAll'),
      false,
      'boundDashboardSnapshotForIpc must NOT write sessionsAll: undefined when input omitted sessionsAll'
    )
    assert.ok(
      Buffer.byteLength(JSON.stringify(boundedNoAll), 'utf8') <= workerModule.MAX_PANEL_IPC_PAYLOAD_BYTES
    )
    // Dual-axis IPC trimming preserves older high-cost worktree session inside clean.sessions
    assert.ok(
      boundedNoAll.sessions.some((s) => s.sessionId.startsWith('sess-150-')),
      'Dual-axis IPC trimming on clean.sessions must preserve older top-cost worktree session'
    )

    // Even when under 200 KiB, byBot with >20 rows is capped to top 20 + conserved Other
    const smallOver20: DashboardSnapshot = JSON.parse(JSON.stringify(baseSnap))
    smallOver20.periods.all.day.tokens.total = 25 * 1500
    smallOver20.periods.all.day.tokens.costUsd = 25 * 0.5
    smallOver20.periods.all.day.byBot = manyBots.slice(0, 25)
    const cappedSmall = workerModule.boundDashboardSnapshotForIpc(smallOver20)
    assertStrictJsonTree(cappedSmall)
    assert.equal(cappedSmall.periods.all.day.byBot?.length, 21)
    assert.equal(
      cappedSmall.periods.all.day.byBot?.reduce((s, r) => s + r.tokens.total, 0),
      25 * 1500
    )
  })

  test('Review Fix 2: fractional quota boundaries (84.9%@85, 94.6%@85, 99.5%@100) classify identically between status bar and Quotas dashboard', () => {
    const now = Date.UTC(2026, 11, 7, 12, 0, 0)
    const pricing = new PricingEngine()
    const baseSnap = buildDashboardSnapshot([], emptyJournal(), pricing, {
      focusedName: 'main',
      focusedBranch: 'main',
      focusedPath: '/tmp/main',
      liveAgents: []
    }, now)

    const cases: Array<{
      usedPercent: number
      alertPercent: number
      expectedSeverity: 'normal' | 'warn' | 'crit'
      expectedSuffix: string
      expectedArcClass: string
    }> = [
      {
        usedPercent: 84.9,
        alertPercent: 85,
        expectedSeverity: 'normal',
        expectedSuffix: '',
        expectedArcClass: 'tp-quota-arc-normal'
      },
      {
        usedPercent: 94.6,
        alertPercent: 85,
        expectedSeverity: 'warn',
        expectedSuffix: ' · Codex 95%',
        expectedArcClass: 'tp-quota-arc-warn'
      },
      {
        usedPercent: 99.5,
        alertPercent: 100,
        expectedSeverity: 'normal',
        expectedSuffix: '',
        expectedArcClass: 'tp-quota-arc-normal'
      }
    ]

    for (const tc of cases) {
      const qSnap: QuotasSnapshot = {
        source: 'live',
        syncedAt: now,
        refreshing: false,
        lastError: null,
        alertPercent: tc.alertPercent,
        providers: [makeProviderQuota('codex', tc.usedPercent, 10)]
      }
      const sbAlert = workerModule.evaluateStatusBarQuotaAlert(qSnap, tc.alertPercent)
      const directSev = classifyQuotaSeverity(tc.usedPercent, tc.alertPercent)
      const panelSev = getQuotaSeverity(tc.usedPercent, tc.alertPercent)

      assert.equal(sbAlert.severity, tc.expectedSeverity, `statusBar severity mismatch for ${tc.usedPercent}% @ ${tc.alertPercent}`)
      assert.equal(sbAlert.severity, directSev, `statusBar must match classifyQuotaSeverity for ${tc.usedPercent}% @ ${tc.alertPercent}`)
      assert.equal(sbAlert.severity, panelSev, `statusBar must match getQuotaSeverity for ${tc.usedPercent}% @ ${tc.alertPercent}`)
      assert.equal(sbAlert.suffix, tc.expectedSuffix, `statusBar suffix mismatch for ${tc.usedPercent}% @ ${tc.alertPercent}`)

      const html = renderDashboardShellHtml({
        snap: { ...baseSnap, quotas: qSnap },
        tab: 'quotas',
        scope: 'all',
        locale: 'en',
        nowMs: now
      })
      const svgs = html.match(/<svg class="tp-quota-gauge-svg"[\s\S]*?<\/svg>/g) ?? []
      assert.ok(
        svgs[0]?.includes(tc.expectedArcClass),
        `Expected Quotas gauge SVG class ${tc.expectedArcClass} for ${tc.usedPercent}% @ ${tc.alertPercent}`
      )
    }
  })

  test('Review Fix 3: single worktree with >40 sessions preserves older high-cost session identically across Worktree and All scopes', () => {
    const now = Date.UTC(2026, 11, 7, 12, 0, 0)
    const pricing = new PricingEngine()
    const wsFocused = '/Users/dev/orca/workspaces/single-app/main'
    const sessions: SessionTranscriptState[] = []

    // 45 recent cheap sessions inside the same focused worktree
    for (let i = 0; i < 45; i++) {
      sessions.push(
        makeSessionState({
          id: `wt-recent-${i}`,
          agent: 'codex',
          cwd: wsFocused,
          title: `Worktree recent #${i}`,
          updatedAtMs: now - i * 1000,
          explicitCostUsd: +(0.05 + i * 0.001).toFixed(4),
          orcaObserved: true
        })
      )
    }
    // Older top-cost session outside newest 40 in the SAME worktree
    sessions.push(
      makeSessionState({
        id: 'wt-old-expensive',
        agent: 'claude',
        cwd: wsFocused,
        title: 'Worktree legacy whale session',
        updatedAtMs: now - 14 * 86_400_000,
        explicitCostUsd: 88.0,
        orcaObserved: true
      })
    )
    // Additional older cheap sessions (rank > 40 in both recency and cost)
    for (let i = 0; i < 4; i++) {
      sessions.push(
        makeSessionState({
          id: `wt-old-cheap-${i}`,
          agent: 'codex',
          cwd: wsFocused,
          title: `Worktree old cheap #${i}`,
          updatedAtMs: now - (20 + i) * 86_400_000,
          explicitCostUsd: 0.01,
          orcaObserved: true
        })
      )
    }

    const snap = buildDashboardSnapshot(
      sessions,
      emptyJournal(),
      pricing,
      {
        focusedId: 'ws-main',
        focusedProject: 'single-app',
        focusedName: 'main',
        focusedBranch: 'main',
        focusedPath: wsFocused,
        knownWorkspaces: [
          { id: 'ws-main', project: 'single-app', name: 'main', path: wsFocused, branch: 'main' }
        ],
        liveAgents: []
      },
      now
    )

    const wtIds = snap.sessions.map((s) => `${s.agent}:${s.sessionId}`)
    const allIds = (snap.sessionsAll ?? []).map((s) => `${s.agent}:${s.sessionId}`)
    assert.equal(new Set(wtIds).size, wtIds.length, 'snap.sessions must be deduplicated')
    assert.deepEqual(wtIds, allIds, 'When all sessions belong to the focused worktree, Worktree and All lists must match identically')
    assert.ok(wtIds.includes('claude:wt-old-expensive'), 'Worktree scope must preserve older high-cost session beyond newest 40')

    const htmlWtCost = renderDashboardShellHtml({
      snap,
      tab: 'sessions',
      scope: 'all',
      sessionsScope: 'worktree',
      sessionsSort: 'cost',
      locale: 'en',
      nowMs: now
    })
    const htmlAllCost = renderDashboardShellHtml({
      snap,
      tab: 'sessions',
      scope: 'all',
      sessionsScope: 'all',
      sessionsSort: 'cost',
      locale: 'en',
      nowMs: now
    })
    assert.ok(htmlWtCost.includes('Worktree legacy whale session'))
    assert.ok(htmlAllCost.includes('Worktree legacy whale session'))
    assert.ok(
      htmlWtCost.indexOf('Worktree legacy whale session') < htmlWtCost.indexOf('Worktree recent #0'),
      'Older top-cost session must rank first in Worktree + Cost view'
    )
    assert.ok(
      htmlAllCost.indexOf('Worktree legacy whale session') < htmlAllCost.indexOf('Worktree recent #0'),
      'Older top-cost session must rank first in All + Cost view'
    )
  })
})

describe('6-locale i18n key parity for all UX polish strings', () => {
  test('all 6 locales define identical keys and non-empty translations for all new UI strings', () => {
    const locales: SupportedLocale[] = ['zh-TW', 'zh-CN', 'en', 'ja', 'ko', 'cs']
    const enKeys = Object.keys(getMessages('en')).sort()
    const enBreakdownKeys = Object.keys(getMessages('en').breakdownModes).sort()

    for (const loc of locales) {
      const m = getMessages(loc)
      assert.deepEqual(Object.keys(m).sort(), enKeys, `Top-level i18n keys mismatch for ${loc}`)
      assert.deepEqual(Object.keys(m.breakdownModes).sort(), enBreakdownKeys, `breakdownModes keys mismatch for ${loc}`)
      assert.equal(m.breakdownModes.bot, 'Orcabot')
      assert.ok(m.byModelHeader.trim().length > 0, `${loc}: byModelHeader`)
      assert.ok(m.byProjectHeader.trim().length > 0, `${loc}: byProjectHeader`)
      assert.ok(m.byBotHeader.trim().length > 0, `${loc}: byBotHeader`)
      assert.ok(m.focusTerminalTooltip.trim().length > 0, `${loc}: focusTerminalTooltip`)
      assert.ok(m.sessionsScopeAriaLabel.trim().length > 0, `${loc}: sessionsScopeAriaLabel`)
      assert.ok(m.sessionsSortAriaLabel.trim().length > 0, `${loc}: sessionsSortAriaLabel`)
      assert.ok(m.sessionsSortNewest.trim().length > 0, `${loc}: sessionsSortNewest`)
      assert.ok(m.sessionsSortCost.trim().length > 0, `${loc}: sessionsSortCost`)
      assert.ok(m.sortedCostHint.trim().length > 0, `${loc}: sortedCostHint`)
      assert.ok(m.allWorkspacesLabel.trim().length > 0, `${loc}: allWorkspacesLabel`)
      assert.ok(m.noSessionsAll.trim().length > 0, `${loc}: noSessionsAll`)
    }
  })
})
