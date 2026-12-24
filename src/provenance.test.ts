import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import {
  buildDashboardSnapshot,
  pollSingleLiveAgent,
  type KnownOrcaWorkspace,
  type WorkspaceRuntimeContext
} from './aggregator'
import type { JournalIndex } from './journal'
import {
  captureFocusAnchor,
  patchLiveDetailProvenanceSlot,
  renderDashboardShellHtml,
  restoreFocusAnchor
} from './panel/app'
import { getMessages, type SupportedLocale } from './panel/i18n'
import {
  cleanProvenanceToken,
  createEmptySessionState,
  hasOrcaPromptMarker,
  type SessionTranscriptState
} from './parsers'
import { PricingEngine } from './pricing'
import type { DashboardSnapshot, PeriodSummary, ProvenanceSummary } from './protocol'
import { QuotaEngine } from './quotas'
import {
  HISTORICAL_CACHE_STORAGE_KEY,
  LEGACY_HISTORICAL_CACHE_STORAGE_KEY,
  MAX_HISTORICAL_CACHE_BYTES,
  TranscriptScanner,
  inferSourceDirKind
} from './scanner'
import * as workerModule from './worker'

function emptyJournal(): JournalIndex {
  return { byNativeId: new Map(), accountHomes: new Map() }
}

function writeCodexRollout(
  filePath: string,
  opts: {
    sessionId: string
    originator?: string
    source?: unknown
    cwd?: string
    tsIso: string
    inputTokens?: number
    outputTokens?: number
    model?: string
    userText?: string
  }
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const metaPayload: Record<string, unknown> = {
    id: opts.sessionId
  }
  if (opts.cwd !== undefined) metaPayload.cwd = opts.cwd
  if (opts.originator !== undefined) metaPayload.originator = opts.originator
  if (opts.source !== undefined) metaPayload.source = opts.source

  const lines = [
    JSON.stringify({ timestamp: opts.tsIso, type: 'session_meta', payload: metaPayload }),
    JSON.stringify({
      timestamp: opts.tsIso,
      type: 'turn_context',
      payload: { model: opts.model ?? 'gpt-5.4', ...(opts.cwd ? { cwd: opts.cwd } : {}) }
    })
  ]
  if (opts.userText) {
    lines.push(
      JSON.stringify({
        timestamp: opts.tsIso,
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: opts.userText }] }
      })
    )
  }
  const input = opts.inputTokens ?? 2000
  const output = opts.outputTokens ?? 500
  lines.push(
    JSON.stringify({
      timestamp: opts.tsIso,
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { total_tokens: input + output },
          last_token_usage: {
            input_tokens: input,
            cached_input_tokens: 0,
            output_tokens: output,
            reasoning_output_tokens: 0
          }
        }
      }
    }),
    JSON.stringify({
      timestamp: opts.tsIso,
      type: 'event_msg',
      payload: { type: 'task_complete' }
    })
  )
  fs.writeFileSync(filePath, lines.join('\n') + '\n', 'utf8')
}

function writeAntigravityTranscript(
  filePath: string,
  opts: {
    tsStartIso: string
    tsEndIso: string
    userContent: string
    model?: string
    inputTokens?: number
    outputTokens?: number
  }
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const lines = [
    JSON.stringify({
      step_index: 0,
      type: 'USER_INPUT',
      status: 'DONE',
      source: 'USER',
      created_at: opts.tsStartIso,
      content: opts.userContent
    }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: opts.tsEndIso,
      model: opts.model ?? 'gemini-3-pro',
      input_tokens: opts.inputTokens ?? 3000,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      output_tokens: opts.outputTokens ?? 800,
      thoughts_tokens: 0,
      tool_calls: []
    })
  ]
  fs.writeFileSync(filePath, lines.join('\n') + '\n', 'utf8')
}

function writeClaudeTranscript(
  filePath: string,
  opts: {
    sessionId: string
    cwd?: string
    entrypoint?: string
    tsStartIso: string
    tsEndIso: string
    userText?: string
    model?: string
    inputTokens?: number
    outputTokens?: number
  }
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const userObj: Record<string, unknown> = {
    type: 'user',
    sessionId: opts.sessionId,
    uuid: `${opts.sessionId}-u1`,
    timestamp: opts.tsStartIso,
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    ...(opts.entrypoint ? { entrypoint: opts.entrypoint } : {}),
    message: { role: 'user', content: opts.userText ?? 'Fix the login flow' }
  }
  const asstObj: Record<string, unknown> = {
    type: 'assistant',
    sessionId: opts.sessionId,
    uuid: `${opts.sessionId}-a1`,
    timestamp: opts.tsEndIso,
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    ...(opts.entrypoint ? { entrypoint: opts.entrypoint } : {}),
    message: {
      id: `${opts.sessionId}-msg1`,
      model: opts.model ?? 'claude-sonnet-4-6',
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'Done.' }],
      usage: {
        input_tokens: opts.inputTokens ?? 4000,
        output_tokens: opts.outputTokens ?? 1000,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0
      }
    }
  }
  fs.writeFileSync(filePath, `${JSON.stringify(userObj)}\n${JSON.stringify(asstObj)}\n`, 'utf8')
}

function writeGeminiSession(
  filePath: string,
  opts: {
    sessionId: string
    cwd?: string
    tsStartIso: string
    tsEndIso: string
    userText?: string
    model?: string
    inputTokens?: number
    outputTokens?: number
  }
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const doc = {
    sessionId: opts.sessionId,
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    startTime: opts.tsStartIso,
    lastUpdated: opts.tsEndIso,
    messages: [
      { type: 'user', timestamp: opts.tsStartIso, content: opts.userText ?? 'Explain this file' },
      {
        id: `${opts.sessionId}-g1`,
        type: 'gemini',
        timestamp: opts.tsEndIso,
        model: opts.model ?? 'gemini-2.5-pro',
        tokens: {
          input: opts.inputTokens ?? 1500,
          cached: 0,
          output: opts.outputTokens ?? 400,
          thoughts: 0
        }
      }
    ]
  }
  fs.writeFileSync(filePath, JSON.stringify(doc), 'utf8')
}

function assertProvenanceConservation(
  label: string,
  totalTokens: number,
  totalCostUsd: number,
  prov: ProvenanceSummary | undefined
): void {
  assert.ok(prov, `${label}: provenance summary must be defined`)
  const bucketTokSum = prov.orca.tokens + prov.external.tokens + prov.cli.tokens
  assert.equal(bucketTokSum, totalTokens, `${label}: bucket tokens must sum to total`)
  const bucketCostSum = +(prov.orca.costUsd + prov.external.costUsd + prov.cli.costUsd).toFixed(6)
  assert.equal(bucketCostSum, +totalCostUsd.toFixed(6), `${label}: bucket costUsd must sum to total`)

  const clients = prov.clients ?? []
  const clientTokSum = clients.reduce((sum, c) => sum + c.tokens, 0)
  assert.equal(clientTokSum, totalTokens, `${label}: client tokens must sum to total`)
  const clientCostSum = +clients.reduce((sum, c) => sum + c.costUsd, 0).toFixed(6)
  assert.equal(clientCostSum, +totalCostUsd.toFixed(6), `${label}: client costUsd must sum to total`)
}

function assertPeriodConservation(label: string, period: PeriodSummary): void {
  assertProvenanceConservation(`${label}.total`, period.tokens.total, period.tokens.costUsd, period.provenance)
  for (const row of period.byAgent) {
    assertProvenanceConservation(`${label}.byAgent.${row.agent}`, row.tokens.total, row.tokens.costUsd, row.provenance)
  }
  for (const row of period.byModel ?? []) {
    assertProvenanceConservation(`${label}.byModel.${row.modelLabel}`, row.tokens.total, row.tokens.costUsd, row.provenance)
  }
  for (const row of period.byProject ?? []) {
    assertProvenanceConservation(`${label}.byProject.${row.projectKey}`, row.tokens.total, row.tokens.costUsd, row.provenance)
  }
}

describe('Usage Source Provenance Attribution (Option 2)', () => {
  test('1. Codex hardlink trap + originator classification (Codex Desktop, orca_desktop, VS Code, external GUI, CLI)', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-prov-codex-'))
    try {
      const homeDir = path.join(tmpRoot, 'home')
      const orcaAppDir = path.join(tmpRoot, 'orca-app')
      const managedRepo = path.join(tmpRoot, 'projects', 'app-a')
      const unregisteredRepo = path.join(tmpRoot, 'other', 'side-project')
      const orcaWorktreeRepo = path.join(homeDir, 'orca', 'workspaces', 'app-a', 'feat-1')
      fs.mkdirSync(managedRepo, { recursive: true })
      fs.mkdirSync(unregisteredRepo, { recursive: true })
      fs.mkdirSync(orcaWorktreeRepo, { recursive: true })

      const now = Date.now()
      const tsIso = new Date(now - 60_000).toISOString()

      // Hardlink trap: Codex Desktop session inside ~/.codex/sessions hardlinked into codex-runtime-home/home/sessions
      const codexDesktopGlobal = path.join(
        homeDir,
        '.codex',
        'sessions',
        '2026',
        '12',
        '03',
        'rollout-desktop-11111111-1111-4111-8111-111111111111.jsonl'
      )
      const codexDesktopRuntime = path.join(
        orcaAppDir,
        'codex-runtime-home',
        'home',
        'sessions',
        '2026',
        '12',
        '03',
        'rollout-desktop-11111111-1111-4111-8111-111111111111.jsonl'
      )
      writeCodexRollout(codexDesktopRuntime, {
        sessionId: '11111111-1111-4111-8111-111111111111',
        originator: 'Codex Desktop',
        source: 'vscode',
        cwd: managedRepo,
        tsIso,
        inputTokens: 5000,
        outputTokens: 1000
      })
      fs.mkdirSync(path.dirname(codexDesktopGlobal), { recursive: true })
      fs.linkSync(codexDesktopRuntime, codexDesktopGlobal)

      // Subagent of Codex Desktop inside codex-runtime-home (carries originator: "Codex Desktop")
      writeCodexRollout(
        path.join(
          orcaAppDir,
          'codex-runtime-home',
          'home',
          'sessions',
          '2026',
          '12',
          '03',
          'rollout-sub-22222222-2222-4222-8222-222222222222.jsonl'
        ),
        {
          sessionId: '22222222-2222-4222-8222-222222222222',
          originator: 'Codex Desktop',
          source: { subagent: { thread_spawn: { parent_thread_id: '11111111-1111-4111-8111-111111111111' } } },
          cwd: managedRepo,
          tsIso,
          inputTokens: 1000,
          outputTokens: 200
        }
      )

      // Orca Desktop Codex session (originator: "orca_desktop", source: "vscode")
      writeCodexRollout(
        path.join(homeDir, '.codex', 'sessions', '2026', '12', '03', 'rollout-orca-33333333-3333-4333-8333-333333333333.jsonl'),
        {
          sessionId: '33333333-3333-4333-8333-333333333333',
          originator: 'orca_desktop',
          source: 'vscode',
          cwd: managedRepo,
          tsIso,
          inputTokens: 4000,
          outputTokens: 800
        }
      )

      // VS Code extension (`originator: "codex_cli_rs"`)
      writeCodexRollout(
        path.join(homeDir, '.codex', 'sessions', '2026', '12', '03', 'rollout-vsc-44444444-4444-4444-8444-444444444444.jsonl'),
        {
          sessionId: '44444444-4444-4444-8444-444444444444',
          originator: 'codex_cli_rs',
          source: 'vscode',
          cwd: managedRepo,
          tsIso,
          inputTokens: 3000,
          outputTokens: 600
        }
      )

      // Unknown external GUI originator
      writeCodexRollout(
        path.join(homeDir, '.codex', 'sessions', '2026', '12', '03', 'rollout-ext-55555555-5555-4555-8555-555555555555.jsonl'),
        {
          sessionId: '55555555-5555-4555-8555-555555555555',
          originator: 'Cursor IDE',
          source: 'ide',
          cwd: managedRepo,
          tsIso,
          inputTokens: 2000,
          outputTokens: 400
        }
      )

      // Codex CLI in managed workspace (no observation -> honest 'cli')
      writeCodexRollout(
        path.join(homeDir, '.codex', 'sessions', '2026', '12', '03', 'rollout-cli-66666666-6666-4666-8666-666666666666.jsonl'),
        {
          sessionId: '66666666-6666-4666-8666-666666666666',
          originator: 'codex-tui',
          source: 'cli',
          cwd: managedRepo,
          tsIso,
          inputTokens: 1500,
          outputTokens: 300
        }
      )

      // Codex CLI outside registered workspaces -> 'external-cli'
      writeCodexRollout(
        path.join(homeDir, '.codex', 'sessions', '2026', '12', '03', 'rollout-extcli-77777777-7777-4777-8777-777777777777.jsonl'),
        {
          sessionId: '77777777-7777-4777-8777-777777777777',
          originator: 'codex_exec',
          source: 'cli',
          cwd: unregisteredRepo,
          tsIso,
          inputTokens: 1200,
          outputTokens: 200
        }
      )

      // Codex CLI inside ~/orca/workspaces/* -> 'orca'
      writeCodexRollout(
        path.join(homeDir, '.codex', 'sessions', '2026', '12', '03', 'rollout-wt-88888888-8888-4888-8888-888888888888.jsonl'),
        {
          sessionId: '88888888-8888-4888-8888-888888888888',
          originator: 'codex-tui',
          source: 'cli',
          cwd: orcaWorktreeRepo,
          tsIso,
          inputTokens: 1800,
          outputTokens: 200
        }
      )

      const scanner = new TranscriptScanner({ homeDir, orcaAppDirs: [orcaAppDir] })
      const sessions = scanner.scan({ forceFullDiscovery: true, now })
      const knownWorkspaces: KnownOrcaWorkspace[] = [
        { id: 'ws-a', project: 'app-a', name: 'main', path: managedRepo, branch: 'main' }
      ]
      const snap = buildDashboardSnapshot(
        sessions,
        emptyJournal(),
        new PricingEngine(),
        {
          focusedId: null,
          focusedName: null,
          focusedBranch: null,
          focusedPath: null,
          knownWorkspaces,
          liveAgents: [],
          homeDir,
          orcaAppDirs: [orcaAppDir]
        },
        now
      )

      const byId = new Map(sessions.map((s) => [s.sessionId, s.provenance]))
      assert.deepEqual(byId.get('11111111-1111-4111-8111-111111111111'), {
        bucket: 'external',
        client: 'codex-app',
        clientLabel: 'Codex App'
      })
      assert.deepEqual(byId.get('22222222-2222-4222-8222-222222222222'), {
        bucket: 'external',
        client: 'codex-app',
        clientLabel: 'Codex App'
      })
      assert.deepEqual(byId.get('33333333-3333-4333-8333-333333333333'), {
        bucket: 'orca',
        client: 'orca'
      })
      assert.deepEqual(byId.get('44444444-4444-4444-8444-444444444444'), {
        bucket: 'external',
        client: 'vscode',
        clientLabel: 'VS Code'
      })
      assert.deepEqual(byId.get('55555555-5555-4555-8555-555555555555'), {
        bucket: 'external',
        client: 'external-other',
        clientLabel: 'Cursor IDE'
      })
      assert.deepEqual(byId.get('66666666-6666-4666-8666-666666666666'), {
        bucket: 'cli',
        client: 'cli',
        clientLabel: 'CLI'
      })
      assert.deepEqual(byId.get('77777777-7777-4777-8777-777777777777'), {
        bucket: 'external',
        client: 'external-cli',
        clientLabel: 'External CLI'
      })
      assert.deepEqual(byId.get('88888888-8888-4888-8888-888888888888'), {
        bucket: 'orca',
        client: 'orca'
      })

      assertPeriodConservation('codex.day', snap.periods.all.day)
      // Verify hardlinked Codex Desktop session + its subagent counted under external, NEVER orca
      assert.equal(snap.periods.all.day.provenance?.orca.tokens, 4800 + 2000)
      assert.equal(snap.periods.all.day.provenance?.cli.tokens, 1800)
      assert.equal(snap.periods.all.day.provenance?.external.tokens, 6000 + 1200 + 3600 + 2400 + 1400)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('2. Antigravity 3-directory split (antigravity-chat -> orca, antigravity/brain -> AGY IDE, antigravity-cli -> marker/bot/external-cli/cli)', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-prov-agy-'))
    try {
      const homeDir = path.join(tmpRoot, 'home')
      const orcaAppDir = path.join(tmpRoot, 'orca-app')
      const managedRepo = path.join(tmpRoot, 'projects', 'web-app')
      const outsideRepo = path.join(tmpRoot, 'scratch', 'play')
      const botRepo = path.join(homeDir, '.orca', 'bots', 'helper-bot', 'repo')
      fs.mkdirSync(managedRepo, { recursive: true })
      fs.mkdirSync(outsideRepo, { recursive: true })
      fs.mkdirSync(botRepo, { recursive: true })

      const now = Date.now()
      const tsStartIso = new Date(now - 90_000).toISOString()
      const tsEndIso = new Date(now - 60_000).toISOString()

      // 1) Orca antigravity-chat/antigravity-acp -> orca
      writeAntigravityTranscript(
        path.join(orcaAppDir, 'antigravity-chat', 'antigravity-acp', 'brain', 'ag-orca-acp', '.system_generated', 'logs', 'transcript.jsonl'),
        { tsStartIso, tsEndIso, userContent: `Command Working Directory: ${managedRepo}\nHello ACP` }
      )
      // 2) ~/.gemini/antigravity/brain -> AGY IDE (external)
      writeAntigravityTranscript(
        path.join(homeDir, '.gemini', 'antigravity', 'brain', 'ag-ide-1', '.system_generated', 'logs', 'transcript.jsonl'),
        { tsStartIso, tsEndIso, userContent: `Command Working Directory: ${managedRepo}\nIDE edit` }
      )
      // 3) ~/.gemini/antigravity-cli/brain with Orca system marker -> orca
      writeAntigravityTranscript(
        path.join(homeDir, '.gemini', 'antigravity-cli', 'brain', 'ag-cli-marker', '.system_generated', 'logs', 'transcript.jsonl'),
        { tsStartIso, tsEndIso, userContent: `Command Working Directory: ${managedRepo}\n[Orca: dispatched task] Run tests` }
      )
      // 4) ~/.gemini/antigravity-cli/brain with Orcabot cwd -> orca
      writeAntigravityTranscript(
        path.join(homeDir, '.gemini', 'antigravity-cli', 'brain', 'ag-cli-bot', '.system_generated', 'logs', 'transcript.jsonl'),
        { tsStartIso, tsEndIso, userContent: `Command Working Directory: ${botRepo}\nCheck queue` }
      )
      // 5) ~/.gemini/antigravity-cli/brain outside managed workspaces -> external-cli
      writeAntigravityTranscript(
        path.join(homeDir, '.gemini', 'antigravity-cli', 'brain', 'ag-cli-ext', '.system_generated', 'logs', 'transcript.jsonl'),
        { tsStartIso, tsEndIso, userContent: `Command Working Directory: ${outsideRepo}\nQuick script` }
      )
      // 6) ~/.gemini/antigravity-cli/brain inside managed workspace without marker/observation -> cli
      writeAntigravityTranscript(
        path.join(homeDir, '.gemini', 'antigravity-cli', 'brain', 'ag-cli-ambig', '.system_generated', 'logs', 'transcript.jsonl'),
        { tsStartIso, tsEndIso, userContent: `Command Working Directory: ${managedRepo}\nPlain cli question` }
      )

      const scanner = new TranscriptScanner({ homeDir, orcaAppDirs: [orcaAppDir] })
      const sessions = scanner.scan({ forceFullDiscovery: true, now })
      const snap = buildDashboardSnapshot(
        sessions,
        emptyJournal(),
        new PricingEngine(),
        {
          focusedId: null,
          focusedName: null,
          focusedBranch: null,
          focusedPath: null,
          knownWorkspaces: [{ id: 'ws-web', project: 'web-app', name: 'main', path: managedRepo, branch: 'main' }],
          liveAgents: [],
          homeDir,
          orcaAppDirs: [orcaAppDir]
        },
        now
      )

      const byId = new Map(sessions.map((s) => [s.sessionId, s.provenance]))
      assert.deepEqual(byId.get('ag-orca-acp'), { bucket: 'orca', client: 'orca' })
      assert.deepEqual(byId.get('ag-ide-1'), { bucket: 'external', client: 'agy-ide', clientLabel: 'AGY IDE' })
      assert.deepEqual(byId.get('ag-cli-marker'), { bucket: 'orca', client: 'orca' })
      assert.deepEqual(byId.get('ag-cli-bot'), { bucket: 'orca', client: 'orca' })
      assert.deepEqual(byId.get('ag-cli-ext'), { bucket: 'external', client: 'external-cli', clientLabel: 'External CLI' })
      assert.deepEqual(byId.get('ag-cli-ambig'), { bucket: 'cli', client: 'cli', clientLabel: 'CLI' })

      assertPeriodConservation('agy.day', snap.periods.all.day)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('3. Claude Code & Gemini CLI honest 3-state classification', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-prov-cg-'))
    try {
      const homeDir = path.join(tmpRoot, 'home')
      const managedRepo = path.join(tmpRoot, 'projects', 'core')
      const outsideRepo = path.join(tmpRoot, 'external', 'blog')
      const botRepo = path.join(homeDir, '.orca', 'bots', 'reviewer', 'core')
      fs.mkdirSync(managedRepo, { recursive: true })
      fs.mkdirSync(outsideRepo, { recursive: true })
      fs.mkdirSync(botRepo, { recursive: true })

      const now = Date.now()
      const tsStartIso = new Date(now - 90_000).toISOString()
      const tsEndIso = new Date(now - 60_000).toISOString()

      // Claude: Orcabot cwd -> orca
      writeClaudeTranscript(path.join(homeDir, '.claude', 'projects', 'p-bot', 'cl-bot.jsonl'), {
        sessionId: 'cl-bot',
        cwd: botRepo,
        entrypoint: 'cli',
        tsStartIso,
        tsEndIso
      })
      // Claude: outside managed workspaces -> external-cli
      writeClaudeTranscript(path.join(homeDir, '.claude', 'projects', 'p-ext', 'cl-ext.jsonl'), {
        sessionId: 'cl-ext',
        cwd: outsideRepo,
        entrypoint: 'cli',
        tsStartIso,
        tsEndIso
      })
      // Claude: inside shared managed workspace with entrypoint 'cli' or 'sdk-cli' without observation -> cli
      writeClaudeTranscript(path.join(homeDir, '.claude', 'projects', 'p-shared', 'cl-cli.jsonl'), {
        sessionId: 'cl-cli',
        cwd: managedRepo,
        entrypoint: 'sdk-cli',
        tsStartIso,
        tsEndIso
      })
      // Claude: explicit Orca handoff prompt marker -> orca
      writeClaudeTranscript(path.join(homeDir, '.claude', 'projects', 'p-shared', 'cl-marker.jsonl'), {
        sessionId: 'cl-marker',
        cwd: managedRepo,
        entrypoint: 'cli',
        userText: 'Continue work from the prior Orca session\nSession: Fix auth',
        tsStartIso,
        tsEndIso
      })

      // Gemini CLI: Orcabot cwd -> orca
      writeGeminiSession(path.join(homeDir, '.gemini', 'tmp', 'h-bot', 'chats', 'session-gem-bot.json'), {
        sessionId: 'gem-bot',
        cwd: botRepo,
        tsStartIso,
        tsEndIso
      })
      // Gemini CLI: outside managed workspaces -> external-cli
      writeGeminiSession(path.join(homeDir, '.gemini', 'tmp', 'h-ext', 'chats', 'session-gem-ext.json'), {
        sessionId: 'gem-ext',
        cwd: outsideRepo,
        tsStartIso,
        tsEndIso
      })
      // Gemini CLI: inside shared managed workspace without observation -> cli
      writeGeminiSession(path.join(homeDir, '.gemini', 'tmp', 'h-shared', 'chats', 'session-gem-cli.json'), {
        sessionId: 'gem-cli',
        cwd: managedRepo,
        tsStartIso,
        tsEndIso
      })

      const scanner = new TranscriptScanner({ homeDir, orcaAppDirs: [] })
      const sessions = scanner.scan({ forceFullDiscovery: true, now })
      const snap = buildDashboardSnapshot(
        sessions,
        emptyJournal(),
        new PricingEngine(),
        {
          focusedId: null,
          focusedName: null,
          focusedBranch: null,
          focusedPath: null,
          knownWorkspaces: [{ id: 'ws-core', project: 'core', name: 'main', path: managedRepo, branch: 'main' }],
          liveAgents: [],
          homeDir
        },
        now
      )

      const byId = new Map(sessions.map((s) => [s.sessionId, s.provenance]))
      assert.deepEqual(byId.get('cl-bot'), { bucket: 'orca', client: 'orca' })
      assert.deepEqual(byId.get('cl-marker'), { bucket: 'orca', client: 'orca' })
      assert.deepEqual(byId.get('cl-ext'), { bucket: 'external', client: 'external-cli', clientLabel: 'External CLI' })
      assert.deepEqual(byId.get('cl-cli'), { bucket: 'cli', client: 'cli', clientLabel: 'CLI' })
      assert.deepEqual(byId.get('gem-bot'), { bucket: 'orca', client: 'orca' })
      assert.deepEqual(byId.get('gem-ext'), { bucket: 'external', client: 'external-cli', clientLabel: 'External CLI' })
      assert.deepEqual(byId.get('gem-cli'), { bucket: 'cli', client: 'cli', clientLabel: 'CLI' })

      assertPeriodConservation('claude-gemini.day', snap.periods.all.day)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('4. Runtime agents.list terminalId observation persists in historicalSessions.v7 and survives terminal exit + reload', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-prov-obs-'))
    try {
      const homeDir = path.join(tmpRoot, 'home')
      const managedRepo = path.join(tmpRoot, 'projects', 'svc')
      fs.mkdirSync(managedRepo, { recursive: true })

      const now = Date.now()
      const tsStartIso = new Date(now - 120_000).toISOString()
      const tsEndIso = new Date(now - 60_000).toISOString()

      // Today's Claude CLI session in a registered workspace (starts as 'cli')
      writeClaudeTranscript(path.join(homeDir, '.claude', 'projects', 'svc', 'obs-claude-1.jsonl'), {
        sessionId: 'obs-claude-1',
        cwd: managedRepo,
        entrypoint: 'cli',
        tsStartIso,
        tsEndIso
      })
      // Workspace+agent fallback candidate (no sessionId reported on liveAgent)
      writeGeminiSession(path.join(homeDir, '.gemini', 'tmp', 'svc', 'chats', 'session-obs-gem-1.json'), {
        sessionId: 'obs-gem-1',
        cwd: managedRepo,
        tsStartIso,
        tsEndIso
      })
      // Codex Desktop session in same workspace MUST NOT be corrupted by workspace+agent fallback
      writeCodexRollout(
        path.join(homeDir, '.codex', 'sessions', '2026', '12', '03', 'rollout-desk-99999999-9999-4999-8999-999999999999.jsonl'),
        {
          sessionId: '99999999-9999-4999-8999-999999999999',
          originator: 'Codex Desktop',
          source: 'vscode',
          cwd: managedRepo,
          tsIso: tsEndIso
        }
      )

      const knownWorkspaces: KnownOrcaWorkspace[] = [
        { id: 'ws-svc', project: 'svc', name: 'main', path: managedRepo, branch: 'main' }
      ]
      const pricing = new PricingEngine()

      // Step A: Before observation, claude & gemini CLI sessions are 'cli'
      const scanner1 = new TranscriptScanner({ homeDir, orcaAppDirs: [] })
      let sessions1 = scanner1.scan({ forceFullDiscovery: true, now })
      buildDashboardSnapshot(sessions1, emptyJournal(), pricing, {
        focusedId: null, focusedName: null, focusedBranch: null, focusedPath: null,
        knownWorkspaces, liveAgents: [], homeDir
      }, now)
      assert.equal(sessions1.find((s) => s.sessionId === 'obs-claude-1')?.provenance?.bucket, 'cli')
      assert.equal(sessions1.find((s) => s.sessionId === 'obs-gem-1')?.provenance?.bucket, 'cli')

      // Step B: agents.list reports running terminals with non-null terminalId
      const observed = scanner1.recordObservedOrcaAgents(
        [
          {
            terminalId: 'term-claude-1',
            sessionId: 'obs-claude-1',
            agent: 'claude',
            title: 'claude',
            state: 'working',
            stateStartedAt: now - 30_000,
            workspacePath: managedRepo
          },
          {
            terminalId: 'term-gem-1',
            sessionId: null,
            agent: 'gemini',
            title: 'gemini',
            state: 'working',
            stateStartedAt: now - 30_000,
            workspacePath: managedRepo
          },
          {
            terminalId: 'term-codex-1',
            sessionId: null,
            agent: 'codex',
            title: 'codex',
            state: 'working',
            stateStartedAt: now - 30_000,
            workspacePath: managedRepo
          }
        ],
        now
      )
      assert.equal(observed, true)
      assert.equal(HISTORICAL_CACHE_STORAGE_KEY, 'historicalSessions.v7')
      const persisted = scanner1.consumeHistoricalCacheSnapshot(now)
      assert.ok(persisted)
      assert.ok(persisted.observedOrca?.includes('claude:obs-claude-1'))
      assert.ok(persisted.observedOrca?.includes('gemini:obs-gem-1'))
      assert.ok(!persisted.observedOrca?.includes('codex:99999999-9999-4999-8999-999999999999'))

      // Step C: Terminals exit (liveAgents: []) and a brand-new scanner hydrates from v7 cache
      const scanner2 = new TranscriptScanner({ homeDir, orcaAppDirs: [] })
      scanner2.hydrateHistoricalCache(persisted)
      const sessions2 = scanner2.scan({ forceFullDiscovery: true, now: now + 30_000 })
      const snapAfterExit = buildDashboardSnapshot(sessions2, emptyJournal(), pricing, {
        focusedId: null, focusedName: null, focusedBranch: null, focusedPath: null,
        knownWorkspaces, liveAgents: [], homeDir
      }, now + 30_000)

      assert.equal(sessions2.find((s) => s.sessionId === 'obs-claude-1')?.provenance?.bucket, 'orca')
      assert.equal(sessions2.find((s) => s.sessionId === 'obs-gem-1')?.provenance?.bucket, 'orca')
      assert.equal(sessions2.find((s) => s.sessionId === '99999999-9999-4999-8999-999999999999')?.provenance?.client, 'codex-app')
      assert.equal(snapAfterExit.periods.all.day.provenance?.cli.tokens, 0)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('5. Dynamic workspace.list resolution updates external-cli vs cli without re-reading unchanged files', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-prov-dynws-'))
    try {
      const homeDir = path.join(tmpRoot, 'home')
      const repoX = path.join(tmpRoot, 'repos', 'repo-x')
      fs.mkdirSync(repoX, { recursive: true })

      const now = Date.now()
      const archivedTs = now - 3 * 86_400_000
      const archivedPath = path.join(homeDir, '.claude', 'projects', 'repo-x', 'dyn-sess-1.jsonl')
      writeClaudeTranscript(archivedPath, {
        sessionId: 'dyn-sess-1',
        cwd: repoX,
        entrypoint: 'cli',
        tsStartIso: new Date(archivedTs - 10_000).toISOString(),
        tsEndIso: new Date(archivedTs).toISOString()
      })
      fs.utimesSync(archivedPath, new Date(archivedTs), new Date(archivedTs))

      const scanner1 = new TranscriptScanner({ homeDir, orcaAppDirs: [] })
      scanner1.scan({ forceFullDiscovery: true, now })
      const cachePayload = scanner1.consumeHistoricalCacheSnapshot(now)
      assert.ok(cachePayload && Object.keys(cachePayload.files).length === 1)

      // Hydrate into a fresh scanner and delete the file on disk to PROVE it is never re-read!
      const scanner2 = new TranscriptScanner({ homeDir, orcaAppDirs: [] })
      scanner2.hydrateHistoricalCache(cachePayload)
      fs.rmSync(archivedPath)
      const hydratedSessions = scanner2.getSessions()
      assert.equal(hydratedSessions.length, 1)

      const pricing = new PricingEngine()
      const baseRuntime = (knownWorkspaces: KnownOrcaWorkspace[]): WorkspaceRuntimeContext => ({
        focusedId: null,
        focusedName: null,
        focusedBranch: null,
        focusedPath: null,
        knownWorkspaces,
        liveAgents: [],
        homeDir
      })

      // Not registered in workspace.list -> external-cli
      const snapUnregistered = buildDashboardSnapshot(hydratedSessions, emptyJournal(), pricing, baseRuntime([]), now)
      assert.equal(snapUnregistered.periods.all.week.provenance?.external.tokens, 5000)
      assert.equal(snapUnregistered.periods.all.week.provenance?.cli.tokens, 0)

      // Added to workspace.list -> dynamically resolves to cli
      const snapRegistered = buildDashboardSnapshot(
        hydratedSessions,
        emptyJournal(),
        pricing,
        baseRuntime([{ id: 'ws-x', project: 'repo-x', name: 'main', path: repoX, branch: 'main' }]),
        now
      )
      assert.equal(snapRegistered.periods.all.week.provenance?.cli.tokens, 5000)
      assert.equal(snapRegistered.periods.all.week.provenance?.external.tokens, 0)

      // Removed from workspace.list -> dynamically reverts to external-cli
      const snapRemoved = buildDashboardSnapshot(hydratedSessions, emptyJournal(), pricing, baseRuntime([]), now)
      assert.equal(snapRemoved.periods.all.week.provenance?.external.tokens, 5000)
      assert.equal(snapRemoved.periods.all.week.provenance?.cli.tokens, 0)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('6 & 7. 100% conservation invariant, Option 2 filter modes, UI restraint, multi-client tooltip, 6 locales & Quotas untouched', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-prov-ui-'))
    try {
      const homeDir = path.join(tmpRoot, 'home')
      const orcaAppDir = path.join(tmpRoot, 'orca-app')
      const repoA = path.join(tmpRoot, 'projects', 'alpha')
      const outsideRepo = path.join(tmpRoot, 'outside', 'sandbox')
      fs.mkdirSync(repoA, { recursive: true })
      fs.mkdirSync(outsideRepo, { recursive: true })

      const now = Date.now()
      const tsIso = new Date(now - 30_000).toISOString()
      const tsStartIso = new Date(now - 60_000).toISOString()

      // Multi-client on same model (gpt-5.4): Orca + Codex App + VS Code + External CLI + CLI
      writeCodexRollout(
        path.join(homeDir, '.codex', 'sessions', '2026', '12', '03', 'rollout-a-10000000-0000-4000-8000-000000000001.jsonl'),
        { sessionId: '10000000-0000-4000-8000-000000000001', originator: 'orca_desktop', source: 'vscode', cwd: repoA, tsIso, model: 'gpt-5.4', inputTokens: 10000, outputTokens: 2000 }
      )
      writeCodexRollout(
        path.join(homeDir, '.codex', 'sessions', '2026', '12', '03', 'rollout-b-10000000-0000-4000-8000-000000000002.jsonl'),
        { sessionId: '10000000-0000-4000-8000-000000000002', originator: 'Codex Desktop', source: 'vscode', cwd: repoA, tsIso, model: 'gpt-5.4', inputTokens: 6000, outputTokens: 1000 }
      )
      writeCodexRollout(
        path.join(homeDir, '.codex', 'sessions', '2026', '12', '03', 'rollout-c-10000000-0000-4000-8000-000000000003.jsonl'),
        { sessionId: '10000000-0000-4000-8000-000000000003', originator: 'codex_cli_rs', source: 'vscode', cwd: repoA, tsIso, model: 'gpt-5.4', inputTokens: 3000, outputTokens: 500 }
      )
      writeCodexRollout(
        path.join(homeDir, '.codex', 'sessions', '2026', '12', '03', 'rollout-d-10000000-0000-4000-8000-000000000004.jsonl'),
        { sessionId: '10000000-0000-4000-8000-000000000004', originator: 'codex-tui', source: 'cli', cwd: repoA, tsIso, model: 'gpt-5.4', inputTokens: 2000, outputTokens: 500 }
      )
      // Single external client on gemini-3-pro: Orca ACP + AGY IDE
      writeAntigravityTranscript(
        path.join(orcaAppDir, 'antigravity-chat', 'antigravity-acp', 'brain', 'ag-pure-orca', '.system_generated', 'logs', 'transcript.jsonl'),
        { tsStartIso, tsEndIso: tsIso, userContent: `Command Working Directory: ${repoA}\nBuild UI`, model: 'gemini-3-pro', inputTokens: 4000, outputTokens: 1000 }
      )
      writeAntigravityTranscript(
        path.join(homeDir, '.gemini', 'antigravity', 'brain', 'ag-ide-mix', '.system_generated', 'logs', 'transcript.jsonl'),
        { tsStartIso, tsEndIso: tsIso, userContent: `Command Working Directory: ${repoA}\nIDE review`, model: 'gemini-3-pro', inputTokens: 4000, outputTokens: 1000 }
      )
      // 100% Orca model (claude-sonnet-4-6)
      writeClaudeTranscript(path.join(homeDir, '.claude', 'projects', 'alpha', 'cl-pure-orca.jsonl'), {
        sessionId: 'cl-pure-orca',
        cwd: repoA,
        entrypoint: 'cli',
        userText: '[Orca: main] Implement feature',
        tsStartIso,
        tsEndIso: tsIso,
        model: 'claude-sonnet-4-6',
        inputTokens: 5000,
        outputTokens: 1000
      })

      const scanner = new TranscriptScanner({ homeDir, orcaAppDirs: [orcaAppDir] })
      const sessions = scanner.scan({ forceFullDiscovery: true, now })
      const snap = buildDashboardSnapshot(
        sessions,
        emptyJournal(),
        new PricingEngine(),
        {
          focusedId: 'ws-a',
          focusedProject: 'alpha',
          focusedName: 'main',
          focusedBranch: 'main',
          focusedPath: repoA,
          knownWorkspaces: [{ id: 'ws-a', project: 'alpha', name: 'main', path: repoA, branch: 'main' }],
          liveAgents: [],
          homeDir,
          orcaAppDirs: [orcaAppDir]
        },
        now
      )

      // Conservation invariant across all scopes & periods
      for (const scope of ['all', 'worktree'] as const) {
        for (const p of ['day', 'week', 'month'] as const) {
          assertPeriodConservation(`${scope}.${p}`, snap.periods[scope][p])
          const orcaP = snap.periodsBySource!.orca[scope][p]
          const extP = snap.periodsBySource!.external[scope][p]
          // I-6: Orca-only sub-periods omit redundant provenance payloads
          assert.equal(orcaP.provenance, undefined, `orca.${scope}.${p} should omit redundant provenance`)
          for (const row of orcaP.byModel ?? []) assert.equal(row.provenance, undefined)
          for (const row of orcaP.byAgent) assert.equal(row.provenance, undefined)
          assertPeriodConservation(`external.${scope}.${p}`, extP)
          assert.equal(
            orcaP.tokens.total + extP.tokens.total,
            snap.periods[scope][p].tokens.total,
            `${scope}.${p}: orca + external filtered totals must equal all total`
          )
          assert.equal(
            +(orcaP.tokens.costUsd + extP.tokens.costUsd).toFixed(6),
            snap.periods[scope][p].tokens.costUsd,
            `${scope}.${p}: orca + external filtered cost must equal all cost`
          )
        }
      }

      // Render Stats -> By Model under All:
      const htmlAllModels = renderDashboardShellHtml({
        snap,
        tab: 'day',
        scope: 'all',
        locale: 'en',
        statsBreakdown: 'model',
        sourceFilter: 'all',
        nowMs: now
      })
      // 3-segment source filter present
      assert.ok(htmlAllModels.includes('data-source-filter="all"'))
      assert.ok(htmlAllModels.includes('data-source-filter="orca"'))
      assert.ok(htmlAllModels.includes('data-source-filter="external"'))
      // KPI stacked provenance strip present
      assert.ok(htmlAllModels.includes('data-provenance-summary="1"'))
      assert.ok(htmlAllModels.includes('tp-prov-seg-orca'))
      assert.ok(htmlAllModels.includes('tp-prov-seg-external'))
      assert.ok(htmlAllModels.includes('tp-prov-seg-cli'))
      // Multi-external-client model (gpt-5.4) shows compact 'External X%' inline + detailed tooltip with Codex App & VS Code
      assert.ok(htmlAllModels.includes('External '))
      assert.ok(htmlAllModels.includes('Codex App:'))
      assert.ok(htmlAllModels.includes('VS Code:'))
      // Single-external-client model (gemini-3-pro) shows concrete 'AGY IDE' inline
      assert.ok(htmlAllModels.includes('AGY IDE '))
      // Honest CLI tooltip present
      assert.ok(htmlAllModels.includes(getMessages('en').provenanceCliTooltip))

      // Render Stats -> By Model under Orca filter: zero provenance clutter!
      const htmlOrcaOnly = renderDashboardShellHtml({
        snap,
        tab: 'day',
        scope: 'all',
        locale: 'en',
        statsBreakdown: 'model',
        sourceFilter: 'orca',
        nowMs: now
      })
      assert.equal(htmlOrcaOnly.includes('data-provenance-summary="1"'), false)
      assert.equal(htmlOrcaOnly.includes('data-provenance-subline="1"'), false)
      assert.ok(htmlOrcaOnly.includes('claude-sonnet-4-6'))

      // Render Stats -> By Model under External & CLI filter: omits 100% Orca claude-sonnet-4-6!
      const htmlExternalOnly = renderDashboardShellHtml({
        snap,
        tab: 'day',
        scope: 'all',
        locale: 'en',
        statsBreakdown: 'model',
        sourceFilter: 'external',
        nowMs: now
      })
      assert.equal(htmlExternalOnly.includes('claude-sonnet-4-6'), false)
      assert.ok(htmlExternalOnly.includes('gpt-5.4'))
      assert.ok(htmlExternalOnly.includes('gemini-3-pro'))

      // 100% Orca-only snapshot stays completely quiet under 'All' too!
      const orcaOnlySnap: DashboardSnapshot = {
        ...snap,
        periods: snap.periodsBySource!.orca,
        sessions: snap.sessions.filter((s) => s.provenanceBucket === 'orca'),
        live: {
          ...snap.live,
          agents: snap.live.agents.filter((a) => a.provenanceBucket === 'orca')
        }
      }
      const htmlPureOrcaStats = renderDashboardShellHtml({
        snap: orcaOnlySnap,
        tab: 'day',
        scope: 'all',
        locale: 'en',
        statsBreakdown: 'model',
        sourceFilter: 'all',
        nowMs: now
      })
      assert.equal(htmlPureOrcaStats.includes('data-provenance-summary="1"'), false)
      assert.equal(htmlPureOrcaStats.includes('data-provenance-subline="1"'), false)

      // Live & Sessions cards: External/CLI only quiet badge rule (ZERO 'Orca' badge on Orca cards!)
      const htmlPureOrcaLive = renderDashboardShellHtml({
        snap: orcaOnlySnap,
        tab: 'live',
        scope: 'all',
        locale: 'en',
        nowMs: now
      })
      assert.equal(htmlPureOrcaLive.includes('tp-prov-badge'), false)

      const htmlMixedLive = renderDashboardShellHtml({
        snap,
        tab: 'live',
        scope: 'all',
        locale: 'en',
        nowMs: now
      })
      assert.ok(htmlMixedLive.includes('tp-prov-badge-external'))
      assert.ok(htmlMixedLive.includes('Codex App'))
      assert.ok(htmlMixedLive.includes('AGY IDE'))
      assert.ok(htmlMixedLive.includes('tp-prov-badge-cli'))

      // Sessions tab filtering
      const htmlSessionsExternal = renderDashboardShellHtml({
        snap,
        tab: 'sessions',
        scope: 'worktree',
        locale: 'en',
        sourceFilter: 'external',
        nowMs: now
      })
      assert.ok(htmlSessionsExternal.includes('Codex App'))
      assert.equal(htmlSessionsExternal.includes('Implement feature'), false)

      // patchLiveDetailProvenanceSlot in-place DOM patching
      const fakeSlot = {
        dataset: { ioProvKey: '' } as Record<string, string>,
        innerHTML: ''
      }
      const fakeRoot = {
        querySelector: (sel: string) => (sel === '[data-io-prov-slot]' ? fakeSlot : null)
      } as unknown as ParentNode
      const msgEn = getMessages('en')
      assert.equal(
        patchLiveDetailProvenanceSlot(
          fakeRoot,
          { provenanceBucket: 'external', provenanceClient: 'codex-app', provenanceLabel: 'Codex App' },
          msgEn
        ),
        true
      )
      assert.ok(fakeSlot.innerHTML.includes('Codex App'))
      // Same provenance -> no-op
      assert.equal(
        patchLiveDetailProvenanceSlot(
          fakeRoot,
          { provenanceBucket: 'external', provenanceClient: 'codex-app', provenanceLabel: 'Codex App' },
          msgEn
        ),
        false
      )
      // Switch to orca -> clears badge quietly
      assert.equal(
        patchLiveDetailProvenanceSlot(
          fakeRoot,
          { provenanceBucket: 'orca', provenanceClient: 'orca', provenanceLabel: null },
          msgEn
        ),
        true
      )
      assert.equal(fakeSlot.innerHTML, '')

      // All 6 locales have complete provenance messages
      const locales: SupportedLocale[] = ['zh-TW', 'zh-CN', 'en', 'ja', 'ko', 'cs']
      for (const loc of locales) {
        const m = getMessages(loc)
        assert.ok(m.sourceFilterAll.trim().length > 0, `${loc}: sourceFilterAll`)
        assert.equal(m.sourceFilterOrca, 'Orca', `${loc}: sourceFilterOrca`)
        assert.ok(m.sourceFilterExternal.trim().length > 0, `${loc}: sourceFilterExternal`)
        assert.ok(m.provenanceExternalCli.trim().length > 0, `${loc}: provenanceExternalCli`)
        assert.ok(m.provenanceCliTooltip.trim().length > 10, `${loc}: provenanceCliTooltip`)
      }

      // Quotas tab renders official gauges cleanly without any provenance filter/split
      const htmlQuotas = renderDashboardShellHtml({
        snap: {
          ...snap,
          quotas: {
            source: 'live',
            syncedAt: now,
            refreshing: false,
            lastError: null,
            providers: [
              {
                provider: 'codex',
                label: 'Codex',
                status: 'ok',
                error: null,
                accountEmail: 'user@example.com',
                authKind: 'oauth',
                session: { usedPercent: 42, windowMinutes: 300, resetsAt: now + 3600_000, resetDescription: null },
                weekly: { usedPercent: 25, windowMinutes: 10080, resetsAt: now + 86_400_000, resetDescription: null },
                pools: [],
                resetCredits: null,
                accounts: [],
                updatedAt: now,
                local: {
                  window5h: { totalTokens: 1000, inputTokens: 800, outputTokens: 200, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.01, turnCount: 1, sessionCount: 1, rateLimitHits: 0 },
                  window7d: { totalTokens: 2000, inputTokens: 1600, outputTokens: 400, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.02, turnCount: 2, sessionCount: 2, rateLimitHits: 0 }
                }
              }
            ]
          }
        },
        tab: 'quotas',
        scope: 'all',
        locale: 'en',
        sourceFilter: 'orca',
        nowMs: now
      })
      assert.ok(htmlQuotas.includes('42%'))
      assert.equal(htmlQuotas.includes('data-source-filter='), false)
      assert.equal(htmlQuotas.includes('data-provenance-summary='), false)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('8. Issue #16 non-blocking startup guardrail (v6 -> v7 upgrade) & Entity Delta +0 manifest capabilities check', async () => {
    // Verify orca-plugin.json capabilities & settings count unchanged
    const manifestPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'orca-plugin.json')
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
      capabilities: Array<{ kind: string }>
      contributes: { settings: Array<{ key: string }> }
    }
    assert.deepEqual(
      manifest.capabilities.map((c) => c.kind),
      ['workspace:read', 'workspace:write', 'agent:read', 'history:read', 'storage:own', 'settings:own']
    )
    assert.equal(manifest.contributes.settings.length, 10)
    assert.equal(HISTORICAL_CACHE_STORAGE_KEY, 'historicalSessions.v7')

    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-prov-v6v7-'))
    const prevHome = process.env.TOKEN_PULSE_HOME_DIR
    const prevOrcaData = process.env.TOKEN_PULSE_ORCA_DATA_DIR
    try {
      const repoDir = path.join(tmpHome, 'proj', 'main')
      fs.mkdirSync(repoDir, { recursive: true })
      const now = Date.now()
      // Create 80 archived files (>2d old) + 1 hot file (today)
      for (let i = 0; i < 80; i++) {
        const ts = now - (3 + (i % 10)) * 86_400_000
        const fp = path.join(tmpHome, '.claude', 'projects', 'p', `arch-${i}.jsonl`)
        writeClaudeTranscript(fp, {
          sessionId: `arch-${i}`,
          cwd: repoDir,
          entrypoint: 'cli',
          tsStartIso: new Date(ts - 5000).toISOString(),
          tsEndIso: new Date(ts).toISOString()
        })
        fs.utimesSync(fp, new Date(ts), new Date(ts))
      }
      writeClaudeTranscript(path.join(tmpHome, '.claude', 'projects', 'p', 'hot-today.jsonl'), {
        sessionId: 'hot-today',
        cwd: repoDir,
        entrypoint: 'cli',
        userText: '[Orca: hot] today work',
        tsStartIso: new Date(now - 20_000).toISOString(),
        tsEndIso: new Date(now - 5_000).toISOString()
      })

      process.env.TOKEN_PULSE_HOME_DIR = tmpHome
      process.env.TOKEN_PULSE_ORCA_DATA_DIR = path.join(tmpHome, 'orca-app')

      // Pre-populate legacy historicalSessions.v6 in storage to verify v6 never blocks activate()
      const host = mockHost({
        storage: {
          'historicalSessions.v6': { files: { '/legacy/stale.jsonl': { sessionId: 'stale', agent: 'claude', sizeBytes: 10, mtimeMs: now - 5 * 86_400_000, updatedAtMs: now - 5 * 86_400_000, turns: [] } } }
        },
        handlers: {
          'workspace.list': () => ({
            workspaces: [{ id: 'ws-1', name: 'main', branch: 'main', path: repoDir, project: 'proj', hostId: 'local' }],
            truncated: false
          }),
          'workspace.readContext': () => ({ workspaceId: 'ws-1', branch: 'main', displayName: 'main', terminals: [] }),
          'agents.list': () => ({ agents: [] }),
          'statusBar.update': () => ({ ok: true })
        }
      })

      const t0 = performance.now()
      const worker = await mountWorker(workerModule, { host })
      const activateMs = performance.now() - t0
      try {
        assert.ok(activateMs < 500, `activate() must remain non-blocking, took ${activateMs.toFixed(1)}ms`)
        const snap = await worker.request('dashboard.get', { forceScan: false })
        assert.equal(snap.periods.all.day.provenance?.orca.tokens, 5000)
        // Wait briefly for Phase 2 background backfill to finish and persist v7
        for (let attempt = 0; attempt < 40; attempt++) {
          if (host.data().storage[HISTORICAL_CACHE_STORAGE_KEY]) break
          await new Promise((r) => setTimeout(r, 25))
        }
        await worker.deactivate()
        const savedV7 = host.data().storage[HISTORICAL_CACHE_STORAGE_KEY] as { files?: Record<string, unknown> } | undefined
        assert.ok(savedV7 && savedV7.files && Object.keys(savedV7.files).length >= 80, 'Expected v7 cache persisted after backfill')
        // I-6: legacy historicalSessions.v6 cleaned up asynchronously after first v7 write
        assert.equal(host.data().storage[LEGACY_HISTORICAL_CACHE_STORAGE_KEY], undefined)
      } finally {
        await worker.deactivate().catch(() => {})
      }
    } finally {
      if (prevHome === undefined) delete process.env.TOKEN_PULSE_HOME_DIR
      else process.env.TOKEN_PULSE_HOME_DIR = prevHome
      if (prevOrcaData === undefined) delete process.env.TOKEN_PULSE_ORCA_DATA_DIR
      else process.env.TOKEN_PULSE_ORCA_DATA_DIR = prevOrcaData
      fs.rmSync(tmpHome, { recursive: true, force: true })
    }
  })

  test('R1-1 (I-1): real Rust Codex CLI (codex_cli_rs + source cli) classifies via Orca/worktree/external-cli/cli, while source vscode stays VS Code', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-r1-codex-rs-'))
    try {
      const homeDir = path.join(tmpRoot, 'home')
      const managedRepo = path.join(tmpRoot, 'projects', 'app')
      const outsideRepo = path.join(tmpRoot, 'outside', 'scratch')
      const orcaWt = path.join(homeDir, 'orca', 'workspaces', 'app', 'feat-rs')
      fs.mkdirSync(managedRepo, { recursive: true })
      fs.mkdirSync(outsideRepo, { recursive: true })
      fs.mkdirSync(orcaWt, { recursive: true })

      const now = Date.now()
      const tsIso = new Date(now - 30_000).toISOString()

      // 1) codex_cli_rs + source: 'cli' in managed workspace + observed Orca terminal -> orca
      writeCodexRollout(
        path.join(homeDir, '.codex', 'sessions', '2026', '12', '03', 'rollout-rs-orca-aaaaaaaa-1111-4111-8111-111111111111.jsonl'),
        { sessionId: 'aaaaaaaa-1111-4111-8111-111111111111', originator: 'codex_cli_rs', source: 'cli', cwd: managedRepo, tsIso }
      )
      // 2) codex_cli_rs + source: 'cli' in Orca managed worktree -> orca
      writeCodexRollout(
        path.join(homeDir, '.codex', 'sessions', '2026', '12', '03', 'rollout-rs-wt-bbbbbbbb-2222-4222-8222-222222222222.jsonl'),
        { sessionId: 'bbbbbbbb-2222-4222-8222-222222222222', originator: 'codex_cli_rs', source: 'cli', cwd: orcaWt, tsIso }
      )
      // 3) codex_cli_rs + source: 'cli' outside registered workspaces -> external-cli
      writeCodexRollout(
        path.join(homeDir, '.codex', 'sessions', '2026', '12', '03', 'rollout-rs-ext-cccccccc-3333-4333-8333-333333333333.jsonl'),
        { sessionId: 'cccccccc-3333-4333-8333-333333333333', originator: 'codex_cli_rs', source: 'cli', cwd: outsideRepo, tsIso }
      )
      // 4) codex_cli_rs + source: 'cli' inside managed workspace without observation -> honest cli
      writeCodexRollout(
        path.join(homeDir, '.codex', 'sessions', '2026', '12', '03', 'rollout-rs-cli-dddddddd-4444-4444-8444-444444444444.jsonl'),
        { sessionId: 'dddddddd-4444-4444-8444-444444444444', originator: 'codex_cli_rs', source: 'cli', cwd: managedRepo, tsIso }
      )
      // 5) codex_cli_rs + source: 'vscode' -> external (VS Code)
      writeCodexRollout(
        path.join(homeDir, '.codex', 'sessions', '2026', '12', '03', 'rollout-rs-vsc-eeeeeeee-5555-4555-8555-555555555555.jsonl'),
        { sessionId: 'eeeeeeee-5555-4555-8555-555555555555', originator: 'codex_cli_rs', source: 'vscode', cwd: managedRepo, tsIso }
      )
      // 6) codex_cli_rs + source: 'cli' in isolated workspace -> matched via workspace+agent fallback (sessionId: null)
      const fallbackRepo = path.join(tmpRoot, 'projects', 'app-fallback')
      fs.mkdirSync(fallbackRepo, { recursive: true })
      writeCodexRollout(
        path.join(homeDir, '.codex', 'sessions', '2026', '12', '03', 'rollout-rs-fb-ffffffff-6666-4666-8666-666666666666.jsonl'),
        { sessionId: 'ffffffff-6666-4666-8666-666666666666', originator: 'codex_cli_rs', source: 'cli', cwd: fallbackRepo, tsIso }
      )

      const scanner = new TranscriptScanner({ homeDir, orcaAppDirs: [] })
      const sessions = scanner.scan({ forceFullDiscovery: true, now })

      // Both exact sessionId observation AND workspace+agent fallback (sessionId: null) MUST work on codex_cli_rs + source: 'cli'
      const obsChanged = scanner.recordObservedOrcaAgents(
        [
          {
            terminalId: 'term-rs-1',
            sessionId: 'aaaaaaaa-1111-4111-8111-111111111111',
            agent: 'codex',
            title: 'codex',
            state: 'working',
            stateStartedAt: now - 40_000,
            workspacePath: managedRepo
          },
          {
            terminalId: 'term-rs-fb',
            sessionId: null,
            agent: 'codex',
            title: 'codex',
            state: 'working',
            stateStartedAt: now - 40_000,
            workspacePath: fallbackRepo
          }
        ],
        now
      )
      assert.equal(obsChanged, true)

      buildDashboardSnapshot(
        sessions,
        emptyJournal(),
        new PricingEngine(),
        {
          focusedId: null,
          focusedName: null,
          focusedBranch: null,
          focusedPath: null,
          knownWorkspaces: [
            { id: 'ws-app', project: 'app', name: 'main', path: managedRepo, branch: 'main' },
            { id: 'ws-fb', project: 'app-fallback', name: 'main', path: fallbackRepo, branch: 'main' }
          ],
          liveAgents: [],
          homeDir
        },
        now
      )

      const byId = new Map(sessions.map((s) => [s.sessionId, s.provenance]))
      assert.deepEqual(byId.get('aaaaaaaa-1111-4111-8111-111111111111'), { bucket: 'orca', client: 'orca' })
      assert.deepEqual(byId.get('ffffffff-6666-4666-8666-666666666666'), { bucket: 'orca', client: 'orca' })
      assert.deepEqual(byId.get('bbbbbbbb-2222-4222-8222-222222222222'), { bucket: 'orca', client: 'orca' })
      assert.deepEqual(byId.get('cccccccc-3333-4333-8333-333333333333'), {
        bucket: 'external',
        client: 'external-cli',
        clientLabel: 'External CLI'
      })
      assert.deepEqual(byId.get('dddddddd-4444-4444-8444-444444444444'), {
        bucket: 'cli',
        client: 'cli',
        clientLabel: 'CLI'
      })
      assert.deepEqual(byId.get('eeeeeeee-5555-4555-8555-555555555555'), {
        bucket: 'external',
        client: 'vscode',
        clientLabel: 'VS Code'
      })
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('R1-2 (I-3): external GUI opening an Orca/Orcabot worktree (including spawned subagents & 3-level reverse-ordered chains) stays external, and pollSingleLiveAgent loads >6h ancestors', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-r1-subagent-'))
    try {
      const homeDir = path.join(tmpRoot, 'home')
      const botWorktree = path.join(homeDir, 'orca', 'workspaces', 'proj', 'bot-wt')
      fs.mkdirSync(botWorktree, { recursive: true })
      const now = Date.now()
      const oldTs = now - 10 * 3600_000 // >6h ago!
      const recentTs = now - 30_000

      const makeTurn = (k: string, ts: number, model: string) => ({
        turnKey: k,
        timestampMs: ts,
        input: 1000,
        output: 200,
        reasoning: 0,
        cacheRead: 0,
        cacheWrite: 0,
        total: 1200,
        durationSec: 2,
        tps: 100,
        model,
        explicitCostUsd: null
      })

      // 3-level Codex chain in REVERSE order (Grandchild C -> Subagent B -> Root A), all on Orcabot worktree!
      const rootCodex = createEmptySessionState('codex-root', 'codex', path.join(homeDir, '.codex', 'sessions', 'root.jsonl'))
      rootCodex.cwd = botWorktree
      rootCodex.updatedAtMs = oldTs
      rootCodex.createdAtMs = oldTs
      rootCodex.provenanceSignals = { originator: 'Codex Desktop', source: 'vscode', sourceDirKind: 'codex-shared' }
      rootCodex.turnsByKey.set('t1', makeTurn('t1', oldTs, 'gpt-5.4'))

      // Child B has codex_cli_rs originator (non-empty!) and subagent source — must STILL inherit Codex App!
      const childCodex = createEmptySessionState('codex-child', 'codex', path.join(homeDir, '.codex', 'sessions', 'child.jsonl'))
      childCodex.isSubagent = true
      childCodex.parentSessionId = 'codex-root'
      childCodex.cwd = botWorktree
      childCodex.updatedAtMs = recentTs - 10_000
      childCodex.createdAtMs = recentTs - 10_000
      childCodex.provenanceSignals = { originator: 'codex_cli_rs', source: 'subagent', sourceDirKind: 'codex-shared' }
      childCodex.turnsByKey.set('t2', makeTurn('t2', recentTs - 10_000, 'gpt-5.4'))

      const grandchildCodex = createEmptySessionState('codex-grandchild', 'codex', path.join(homeDir, '.codex', 'sessions', 'grandchild.jsonl'))
      grandchildCodex.isSubagent = true
      grandchildCodex.parentSessionId = 'codex-child'
      grandchildCodex.cwd = botWorktree
      grandchildCodex.updatedAtMs = recentTs
      grandchildCodex.createdAtMs = recentTs
      grandchildCodex.provenanceSignals = { originator: 'codex-tui', source: 'subagent', sourceDirKind: 'codex-shared' }
      grandchildCodex.turnsByKey.set('t3', makeTurn('t3', recentTs, 'gpt-5.4'))

      // Claude VS Code root + sidechain child opened on Orcabot worktree
      const claudeVscRoot = createEmptySessionState('cl-vsc-root', 'claude', path.join(homeDir, '.claude', 'projects', 'p', 'root.jsonl'))
      claudeVscRoot.cwd = botWorktree
      claudeVscRoot.updatedAtMs = recentTs - 5_000
      claudeVscRoot.createdAtMs = recentTs - 5_000
      claudeVscRoot.provenanceSignals = { entrypoint: 'claude-vscode', sourceDirKind: 'claude-home' }
      claudeVscRoot.turnsByKey.set('c1', makeTurn('c1', recentTs - 5_000, 'claude-sonnet-4-6'))

      const claudeVscChild = createEmptySessionState('cl-vsc-child', 'claude', path.join(homeDir, '.claude', 'projects', 'p', 'subagents', 'agent-c1.jsonl'))
      claudeVscChild.isSubagent = true
      claudeVscChild.parentSessionId = 'cl-vsc-root'
      claudeVscChild.cwd = botWorktree
      claudeVscChild.updatedAtMs = recentTs
      claudeVscChild.createdAtMs = recentTs
      claudeVscChild.provenanceSignals = { entrypoint: 'cli', sourceDirKind: 'claude-home' }
      claudeVscChild.turnsByKey.set('c2', makeTurn('c2', recentTs, 'claude-sonnet-4-6'))

      // AGY IDE root + agy-cli child opened on Orcabot worktree
      const agIdeRoot = createEmptySessionState('ag-ide-root', 'antigravity', path.join(homeDir, '.gemini', 'antigravity', 'brain', 'ag-ide-root', '.system_generated', 'logs', 'transcript.jsonl'))
      agIdeRoot.cwd = botWorktree
      agIdeRoot.updatedAtMs = recentTs - 5_000
      agIdeRoot.createdAtMs = recentTs - 5_000
      agIdeRoot.provenanceSignals = { sourceDirKind: 'agy-ide' }
      agIdeRoot.turnsByKey.set('a1', makeTurn('a1', recentTs - 5_000, 'gemini-3-pro'))

      const agIdeChild = createEmptySessionState('ag-ide-child', 'antigravity', path.join(homeDir, '.gemini', 'antigravity-cli', 'brain', 'ag-ide-child', '.system_generated', 'logs', 'transcript.jsonl'))
      agIdeChild.isSubagent = true
      agIdeChild.parentSessionId = 'ag-ide-root'
      agIdeChild.cwd = botWorktree
      agIdeChild.updatedAtMs = recentTs
      agIdeChild.createdAtMs = recentTs
      agIdeChild.provenanceSignals = { sourceDirKind: 'agy-cli' }
      agIdeChild.turnsByKey.set('a2', makeTurn('a2', recentTs, 'gemini-3-pro'))

      // Reverse array order: grandchild before child before root!
      const rawSessions: SessionTranscriptState[] = [
        grandchildCodex,
        childCodex,
        rootCodex,
        claudeVscChild,
        claudeVscRoot,
        agIdeChild,
        agIdeRoot
      ]
      const botMap = new Map<string, string | null>([[botWorktree, 'AlphaBot']])
      const runtime: WorkspaceRuntimeContext = {
        focusedId: null,
        focusedName: null,
        focusedBranch: null,
        focusedPath: null,
        knownWorkspaces: [{ id: 'ws-b', project: 'proj', name: 'bot-wt', path: botWorktree, branch: 'bot-wt' }],
        liveAgents: [],
        botByWorkspacePath: botMap,
        homeDir
      }

      const pricing = new PricingEngine()
      buildDashboardSnapshot(rawSessions, emptyJournal(), pricing, runtime, now)
      assert.equal(rootCodex.provenance?.client, 'codex-app')
      assert.equal(childCodex.provenance?.client, 'codex-app')
      assert.equal(grandchildCodex.provenance?.client, 'codex-app')
      assert.equal(claudeVscRoot.provenance?.client, 'vscode')
      assert.equal(claudeVscChild.provenance?.client, 'vscode')
      assert.equal(agIdeRoot.provenance?.client, 'agy-ide')
      assert.equal(agIdeChild.provenance?.client, 'agy-ide')

      // pollSingleLiveAgent for grandchild whose root was updated >6h ago must still resolve 'codex-app'!
      const polled = pollSingleLiveAgent('codex:codex-grandchild', rawSessions, emptyJournal(), pricing, runtime, now)
      assert.ok(polled)
      assert.equal(polled.provenanceBucket, 'external')
      assert.equal(polled.provenanceClient, 'codex-app')
      assert.equal(polled.provenanceLabel, 'Codex App')
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('R1-3 (I-2): >=500 archived Orca files hydration + 920 KB cache budget preserves newest observedOrca entries without duplication', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-r1-v7lru-'))
    try {
      const homeDir = path.join(tmpRoot, 'home')
      const now = Date.now()
      const archivedTs = now - 5 * 86_400_000
      const files: Record<string, unknown> = {}
      for (let i = 0; i < 550; i++) {
        files[`/archive/orca-arch-${i}.jsonl`] = {
          sessionId: `arch-orca-${i}`,
          agent: 'claude',
          sizeBytes: 2048,
          mtimeMs: archivedTs - i * 1000,
          updatedAtMs: archivedTs - i * 1000,
          latestModel: 'claude-sonnet-4-6',
          orcaObs: 1,
          turns: [{ k: 'h0', ts: archivedTs - i * 1000, in: 1000, out: 200, tot: 1200 }]
        }
      }
      // Today's unarchived observed Orca keys (newest-first in v7 payload)
      const todayObserved = ['claude:today-newest', 'codex:today-second', 'gemini:today-third']

      const scanner1 = new TranscriptScanner({ homeDir, orcaAppDirs: [] })
      scanner1.hydrateHistoricalCache({ files, observedOrca: todayObserved })

      // Re-add one more live observation today so cache becomes dirty and flush under budget
      scanner1.recordObservedOrcaAgents(
        [
          {
            terminalId: 'term-live-new',
            sessionId: 'today-brand-new',
            agent: 'claude',
            title: 'claude',
            state: 'working',
            stateStartedAt: now - 5000,
            workspacePath: '/proj/a'
          }
        ],
        now
      )
      const persisted = scanner1.consumeHistoricalCacheSnapshot(now)
      assert.ok(persisted)
      const totalBytes = Buffer.byteLength(JSON.stringify(persisted), 'utf8')
      assert.ok(
        totalBytes <= MAX_HISTORICAL_CACHE_BYTES,
        `Expected <= ${MAX_HISTORICAL_CACHE_BYTES} bytes, got ${totalBytes}`
      )
      assert.ok(persisted.observedOrca, 'observedOrca must not be starved by archived files')
      // Newest-first ordering preserved and today's keys were NOT evicted by 550 archived files!
      assert.equal(persisted.observedOrca![0], 'claude:today-brand-new')
      assert.ok(persisted.observedOrca!.includes('claude:today-newest'))
      assert.ok(persisted.observedOrca!.includes('codex:today-second'))
      assert.ok(persisted.observedOrca!.includes('gemini:today-third'))
      // Archived files with orcaObs: 1 are NOT duplicated inside observedOrca
      assert.equal(persisted.observedOrca!.includes('claude:arch-orca-0'), false)
      assert.equal(persisted.files['/archive/orca-arch-0.jsonl']?.orcaObs, 1)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('R1-4 (I-4): recordObservedOrcaAgents ignores done terminals and pre-start external CLI sessions', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-r1-obs-guard-'))
    try {
      const homeDir = path.join(tmpRoot, 'home')
      const repoDir = path.join(tmpRoot, 'proj')
      fs.mkdirSync(repoDir, { recursive: true })
      const now = Date.now()

      // External CLI session modified 5 minutes ago (BEFORE the Orca terminal started 30s ago)
      const preStartMs = now - 5 * 60_000
      const fp = path.join(homeDir, '.claude', 'projects', 'p', 'ext-before-orca.jsonl')
      writeClaudeTranscript(fp, {
        sessionId: 'ext-before-orca',
        cwd: repoDir,
        entrypoint: 'cli',
        tsStartIso: new Date(preStartMs - 10_000).toISOString(),
        tsEndIso: new Date(preStartMs).toISOString()
      })
      fs.utimesSync(fp, new Date(preStartMs), new Date(preStartMs))

      const scanner = new TranscriptScanner({ homeDir, orcaAppDirs: [] })
      const sessions = scanner.scan({ forceFullDiscovery: true, now })
      assert.equal(sessions.length, 1)

      // 1) A `done` terminal without sessionId must NOT stamp workspace sessions as orcaObserved
      const doneChanged = scanner.recordObservedOrcaAgents(
        [
          {
            terminalId: 'term-done',
            sessionId: null,
            agent: 'claude',
            title: 'claude',
            state: 'done',
            stateStartedAt: preStartMs - 5_000,
            workspacePath: repoDir
          }
        ],
        now
      )
      assert.equal(doneChanged, false)
      assert.equal(sessions[0].orcaObserved, undefined)

      // 2) An active terminal started AFTER the external CLI session finished must NOT stamp it
      const preStartChanged = scanner.recordObservedOrcaAgents(
        [
          {
            terminalId: 'term-new',
            sessionId: null,
            agent: 'claude',
            title: 'claude',
            state: 'working',
            stateStartedAt: now - 30_000,
            workspacePath: repoDir
          }
        ],
        now
      )
      assert.equal(preStartChanged, false)
      assert.equal(sessions[0].orcaObserved, undefined)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('R1-5 (I-5 & I-7): non-hardlink duplicate dedupe merges orcaObserved & provenanceSignals; parser hygiene & Gemini re-read preservation', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-r1-dedupe-'))
    try {
      const homeDir = path.join(tmpRoot, 'home')
      const repoDir = path.join(tmpRoot, 'proj')
      fs.mkdirSync(repoDir, { recursive: true })
      const now = Date.now()

      // Winning copy (more tokens) lacks orcaObserved; losing copy has orcaObserved: true
      const winner = createEmptySessionState('dup-sess', 'claude', path.join(homeDir, '.claude', 'projects', 'p', 'a.jsonl'))
      winner.cwd = repoDir
      winner.updatedAtMs = now - 10_000
      winner.createdAtMs = now - 20_000
      winner.lastSizeBytes = 4096
      winner.provenanceSignals = { entrypoint: 'cli', sourceDirKind: 'claude-home' }
      winner.turnsByKey.set('t1', {
        turnKey: 't1', timestampMs: now - 10_000, input: 4000, output: 1000, reasoning: 0,
        cacheRead: 0, cacheWrite: 0, total: 5000, durationSec: 2, tps: 500, model: 'claude-sonnet-4-6', explicitCostUsd: null
      })

      const loser = createEmptySessionState('dup-sess', 'claude', path.join(homeDir, '.claude', 'projects', 'p', 'b.jsonl'))
      loser.cwd = repoDir
      loser.updatedAtMs = now - 15_000
      loser.createdAtMs = now - 20_000
      loser.lastSizeBytes = 1024
      loser.orcaObserved = true
      loser.provenanceSignals = { orcaMarker: true, sourceDirKind: 'claude-home' }
      loser.turnsByKey.set('t1', {
        turnKey: 't1', timestampMs: now - 15_000, input: 1000, output: 200, reasoning: 0,
        cacheRead: 0, cacheWrite: 0, total: 1200, durationSec: 2, tps: 100, model: 'claude-sonnet-4-6', explicitCostUsd: null
      })

      const snap = buildDashboardSnapshot(
        [winner, loser],
        emptyJournal(),
        new PricingEngine(),
        {
          focusedId: null, focusedName: null, focusedBranch: null, focusedPath: null,
          knownWorkspaces: [{ id: 'ws-1', project: 'proj', name: 'main', path: repoDir, branch: 'main' }],
          liveAgents: [],
          homeDir
        },
        now
      )
      assert.equal(snap.periods.all.day.provenance?.orca.tokens, 5000)
      assert.equal(snap.periods.all.day.provenance?.cli.tokens, 0)
      // Raw winner state was not mutated for orcaObserved
      assert.equal(winner.orcaObserved, undefined)

      // I-7: cleanProvenanceToken strips control chars and caps to 128
      assert.equal(cleanProvenanceToken('  Bad\x00\x1f  Name\nHere  '), 'Bad Name Here')
      assert.equal(cleanProvenanceToken('x'.repeat(200))?.length, 128)
      // I-7: bare 'Orca handoff' phrase no longer triggers hasOrcaPromptMarker
      assert.equal(hasOrcaPromptMarker('We discussed Orca handoff design in our notes'), false)
      assert.equal(hasOrcaPromptMarker('<orca_handoff>payload</orca_handoff>'), true)
      // I-7: Windows case-insensitive inferSourceDirKind
      assert.equal(
        inferSourceDirKind(
          'antigravity',
          'C:\\Users\\Alice\\AppData\\Roaming\\Orca\\antigravity-chat\\antigravity-acp\\brain\\conv1\\transcript.jsonl',
          'C:\\Users\\Alice',
          ['c:\\users\\alice\\appdata\\roaming\\orca']
        ),
        'orca-managed'
      )
      assert.equal(
        inferSourceDirKind(
          'antigravity',
          'C:\\Users\\Alice\\.gemini\\antigravity\\brain\\conv2\\transcript.jsonl',
          'c:\\users\\alice',
          []
        ),
        'agy-ide'
      )

      // I-7: Gemini JSON re-read preserves existing.orcaObserved even if not in observedOrcaSessionKeys
      const gemPath = path.join(homeDir, '.gemini', 'tmp', 'proj1', 'chats', 'session-gem-reread.json')
      writeGeminiSession(gemPath, {
        sessionId: 'gem-reread',
        cwd: repoDir,
        tsStartIso: new Date(now - 30_000).toISOString(),
        tsEndIso: new Date(now - 20_000).toISOString(),
        inputTokens: 1000,
        outputTokens: 200
      })
      const scanner = new TranscriptScanner({ homeDir, orcaAppDirs: [] })
      let gemSessions = scanner.scan({ forceFullDiscovery: true, now })
      assert.equal(gemSessions.length, 1)
      gemSessions[0].orcaObserved = true // simulated hydrated archived flag not in observedOrcaSessionKeys
      writeGeminiSession(gemPath, {
        sessionId: 'gem-reread',
        cwd: repoDir,
        tsStartIso: new Date(now - 30_000).toISOString(),
        tsEndIso: new Date(now - 5_000).toISOString(),
        inputTokens: 2000,
        outputTokens: 500
      })
      gemSessions = scanner.scan({ forceFullDiscovery: true, now: now + 5_000 })
      assert.equal(gemSessions[0].orcaObserved, true)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('R1-6 (I-6, I-8, I-10): pure Orca omits periodsBySource & hides Stats filter strip; clients capped with 100% conservation; tooltip vs inline % parity; source-filter focus anchor', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-r1-ui-'))
    try {
      const homeDir = path.join(tmpRoot, 'home')
      const repoDir = path.join(tmpRoot, 'proj')
      fs.mkdirSync(repoDir, { recursive: true })
      const now = Date.now()
      const tsIso = new Date(now - 30_000).toISOString()

      // 1) Pure Orca snapshot omits periodsBySource & hides Stats source filter strip when sourceFilter === 'all'
      writeCodexRollout(
        path.join(homeDir, '.codex', 'sessions', '2026', '12', '03', 'rollout-o-11111111-1111-4111-8111-111111111111.jsonl'),
        { sessionId: '11111111-1111-4111-8111-111111111111', originator: 'orca_desktop', source: 'vscode', cwd: repoDir, tsIso }
      )
      const scannerPure = new TranscriptScanner({ homeDir, orcaAppDirs: [] })
      const pureSessions = scannerPure.scan({ forceFullDiscovery: true, now })
      const pureSnap = buildDashboardSnapshot(
        pureSessions,
        emptyJournal(),
        new PricingEngine(),
        {
          focusedId: 'ws-1', focusedProject: 'proj', focusedName: 'main', focusedBranch: 'main', focusedPath: repoDir,
          knownWorkspaces: [{ id: 'ws-1', project: 'proj', name: 'main', path: repoDir, branch: 'main' }],
          liveAgents: [],
          homeDir
        },
        now
      )
      assert.equal(pureSnap.periodsBySource, undefined)
      const pureHtml = renderDashboardShellHtml({
        snap: pureSnap, tab: 'day', scope: 'all', locale: 'en', statsBreakdown: 'model', sourceFilter: 'all', nowMs: now
      })
      assert.equal(pureHtml.includes('data-source-filter='), false)

      // 2) >8 external clients capped to 8 + 'Other' with strict 100% conservation
      const manySessions: SessionTranscriptState[] = []
      for (let i = 0; i < 11; i++) {
        const st = createEmptySessionState(`ext-client-${i}`, 'codex', path.join(homeDir, '.codex', 'sessions', `c-${i}.jsonl`))
        st.cwd = repoDir
        st.updatedAtMs = now - 20_000
        st.createdAtMs = now - 30_000
        st.provenanceSignals = { originator: `CustomIDE-${i}`, source: 'ide', sourceDirKind: 'codex-shared' }
        st.turnsByKey.set(`t-${i}`, {
          turnKey: `t-${i}`,
          timestampMs: now - 20_000,
          input: 1000 * (i + 1),
          output: 200 * (i + 1),
          reasoning: 0,
          cacheRead: 0,
          cacheWrite: 0,
          total: 1200 * (i + 1),
          durationSec: 2,
          tps: 100,
          model: 'gpt-5.4',
          explicitCostUsd: null
        })
        manySessions.push(st)
      }
      const cappedSnap = buildDashboardSnapshot(
        manySessions,
        emptyJournal(),
        new PricingEngine(),
        {
          focusedId: null, focusedName: null, focusedBranch: null, focusedPath: null,
          knownWorkspaces: [],
          liveAgents: [],
          homeDir
        },
        now
      )
      const cappedProv = cappedSnap.periods.all.day.provenance!
      assert.equal(cappedProv.clients?.length, 9, 'Expected top 8 clients + 1 merged Other entry')
      assert.equal(cappedProv.clients?.[8]?.label, 'Other')
      assertPeriodConservation('capped.day', cappedSnap.periods.all.day)

      // 3) Tooltip vs inline largest-remainder % parity (3 equal thirds -> 34/33/33 in BOTH inline and tooltip)
      const equalSessions: SessionTranscriptState[] = [
        (() => {
          const s = createEmptySessionState('eq-orca', 'codex', path.join(homeDir, '.codex', 'sessions', 'eq1.jsonl'))
          s.cwd = repoDir; s.updatedAtMs = now - 10_000; s.createdAtMs = now - 10_000
          s.provenanceSignals = { originator: 'orca_desktop', source: 'vscode', sourceDirKind: 'codex-shared' }
          s.turnsByKey.set('t', { turnKey: 't', timestampMs: now - 10_000, input: 1000, output: 1000, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 2000, durationSec: 2, tps: 500, model: 'gpt-5.4', explicitCostUsd: 1.0 })
          return s
        })(),
        (() => {
          const s = createEmptySessionState('eq-ext', 'codex', path.join(homeDir, '.codex', 'sessions', 'eq2.jsonl'))
          s.cwd = repoDir; s.updatedAtMs = now - 10_000; s.createdAtMs = now - 10_000
          s.provenanceSignals = { originator: 'Codex Desktop', source: 'vscode', sourceDirKind: 'codex-shared' }
          s.turnsByKey.set('t', { turnKey: 't', timestampMs: now - 10_000, input: 1000, output: 1000, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 2000, durationSec: 2, tps: 500, model: 'gpt-5.4', explicitCostUsd: 1.0 })
          return s
        })(),
        (() => {
          const s = createEmptySessionState('eq-cli', 'codex', path.join(homeDir, '.codex', 'sessions', 'eq3.jsonl'))
          s.cwd = repoDir; s.updatedAtMs = now - 10_000; s.createdAtMs = now - 10_000
          s.provenanceSignals = { originator: 'codex_cli_rs', source: 'cli', sourceDirKind: 'codex-shared' }
          s.turnsByKey.set('t', { turnKey: 't', timestampMs: now - 10_000, input: 1000, output: 1000, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 2000, durationSec: 2, tps: 500, model: 'gpt-5.4', explicitCostUsd: 1.0 })
          return s
        })()
      ]
      const eqSnap = buildDashboardSnapshot(
        equalSessions,
        emptyJournal(),
        new PricingEngine(),
        {
          focusedId: null, focusedName: null, focusedBranch: null, focusedPath: null,
          knownWorkspaces: [{ id: 'ws-1', project: 'proj', name: 'main', path: repoDir, branch: 'main' }],
          liveAgents: [],
          homeDir
        },
        now
      )
      const eqHtml = renderDashboardShellHtml({
        snap: eqSnap, tab: 'day', scope: 'all', locale: 'en', statsBreakdown: 'model', sourceFilter: 'all', nowMs: now
      })
      const tooltipMatch = eqHtml.match(/class="tp-agent-row" title="([^"]+)"/)
      assert.ok(tooltipMatch, 'Expected row tooltip')
      const tipPcts = Array.from(tooltipMatch[1].matchAll(/:\s*(\d+)%/g)).map((m) => Number(m[1]))
      assert.equal(tipPcts.reduce((a, b) => a + b, 0), 100, `Tooltip percentages must sum to 100, got ${tipPcts.join(',')}`)
      const inlineMatch = eqHtml.match(/data-provenance-subline="1">([\s\S]*?)<\/div>/)
      assert.ok(inlineMatch)
      const inlinePcts = Array.from(inlineMatch[1].matchAll(/(\d+)%/g)).map((m) => Number(m[1]))
      assert.equal(inlinePcts.reduce((a, b) => a + b, 0), 100)
      assert.deepEqual([...tipPcts].sort(), [...inlinePcts].sort())

      // 4) I-8: captureFocusAnchor / restoreFocusAnchor for [data-source-filter]
      let focused = false
      const fakeBtn = {
        dataset: { sourceFilter: 'external' },
        closest: (sel: string) => (sel === '[data-source-filter]' ? fakeBtn : null),
        focus: () => { focused = true }
      } as unknown as HTMLElement
      const fakeRoot = {
        contains: (el: Element | null) => el === fakeBtn,
        querySelectorAll: (sel: string) => (sel === '[data-source-filter]' ? [fakeBtn] : [])
      } as unknown as HTMLElement
      const anchor = captureFocusAnchor(fakeRoot, fakeBtn)
      assert.deepEqual(anchor, { kind: 'source-filter', sourceFilter: 'external' })
      const restored = restoreFocusAnchor(fakeRoot, anchor)
      assert.equal(restored, fakeBtn)
      assert.equal(focused, true)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('IPC-1: QuotaEngine.loadFromCache and sanitizeJsonValue produce strict JSON-safe values without undefined/NaN/Infinity', () => {
    function assertStrictJsonSafe(val: unknown, trail = '$'): void {
      if (val === null || typeof val === 'string' || typeof val === 'boolean') return
      if (typeof val === 'number') {
        assert.ok(Number.isFinite(val), `Non-finite number at ${trail}: ${String(val)}`)
        return
      }
      if (Array.isArray(val)) {
        for (let i = 0; i < val.length; i++) {
          assertStrictJsonSafe(val[i], `${trail}[${i}]`)
        }
        return
      }
      if (typeof val === 'object') {
        for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
          assert.notEqual(v, undefined, `Explicit undefined property at ${trail}.${k}`)
          assertStrictJsonSafe(v, `${trail}.${k}`)
        }
        return
      }
      assert.fail(`Non-JSON value (${typeof val}) at ${trail}`)
    }

    const now = Date.now()
    const quotas = new QuotaEngine({ nowFn: () => now })
    // Simulate persisted quotasCache.v1 where codex/claude omit officialQuotaAvailable
    quotas.loadFromCache({
      version: 1,
      syncedAt: now - 5_000,
      coveredProviders: ['codex', 'claude', 'antigravity'],
      providers: [
        {
          provider: 'codex',
          label: 'Codex',
          status: 'ok',
          error: null,
          accountEmail: 'dev@example.com',
          authKind: 'oauth',
          session: { usedPercent: 12, remainingPercent: 88, resetsAt: null, resetInSec: 3600 },
          weekly: null,
          pools: [],
          resetCredits: null,
          accounts: [],
          updatedAt: now - 5_000
        },
        {
          provider: 'claude',
          label: 'Claude',
          status: 'ok',
          error: null,
          accountEmail: null,
          authKind: null,
          session: null,
          weekly: null,
          pools: [],
          resetCredits: null,
          accounts: [],
          updatedAt: now - 5_000
        },
        {
          provider: 'antigravity',
          label: 'Antigravity',
          status: 'ok',
          error: null,
          accountEmail: 'dev@example.com',
          authKind: 'oauth',
          session: null,
          weekly: null,
          pools: [],
          resetCredits: null,
          accounts: [],
          updatedAt: now - 5_000,
          officialQuotaAvailable: false
        }
      ]
    })

    const quotaSnap = quotas.getSnapshot([], new PricingEngine(), now)
    assertStrictJsonSafe(quotaSnap, 'quotas')
    assert.equal(Object.prototype.hasOwnProperty.call(quotaSnap.providers[0], 'officialQuotaAvailable'), false)
    assert.equal(quotaSnap.providers.find((p) => p.provider === 'antigravity')?.officialQuotaAvailable, false)

    // Verify sanitizeJsonValue strips undefined and normalizes NaN/Infinity/-Infinity/bigint
    const sanitize = (workerModule as unknown as { sanitizeJsonValue?: <T>(v: T) => T }).sanitizeJsonValue
    assert.equal(typeof sanitize, 'function', 'worker.ts must export sanitizeJsonValue')
    const dirty = {
      ok: true,
      undefKey: undefined,
      nanVal: Number.NaN,
      infVal: Number.POSITIVE_INFINITY,
      negInfVal: Number.NEGATIVE_INFINITY,
      nested: { keep: 'yes', drop: undefined, arr: [1, undefined, Number.NaN, { a: undefined, b: 2 }] }
    }
    const clean = sanitize!(dirty) as Record<string, unknown>
    assertStrictJsonSafe(clean, 'sanitized')
    assert.equal(Object.prototype.hasOwnProperty.call(clean, 'undefKey'), false)
    assert.equal(clean.nanVal, 0)
    assert.equal(clean.infVal, 0)
    assert.equal(clean.negInfVal, 0)
    assert.deepEqual((clean.nested as Record<string, unknown>).arr, [1, null, 0, { b: 2 }])
  })

  test('IPC-2: large multi-agent multi-source DashboardSnapshot caps byProject with 100% conservation and stays strictly under 220 KiB (< 256 KiB IPC limit)', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-ipc-budget-'))
    const homeDir = path.join(tmpRoot, 'home')
    const orcaBase = path.join(homeDir, 'orca', 'workspaces')
    fs.mkdirSync(orcaBase, { recursive: true })

    try {
      const now = Date.now()
      const sessions: SessionTranscriptState[] = []
      const agents: Array<'claude' | 'codex' | 'antigravity' | 'gemini'> = ['claude', 'codex', 'antigravity', 'gemini']
      const extClients = ['VS Code', 'Cursor', 'Codex Desktop', 'Windsurf', 'Zed', 'Terminal']

      // Build 180 distinct projects across day/week/month and mixed Orca + External + CLI sources
      for (let i = 0; i < 180; i++) {
        const agent = agents[i % agents.length]
        const isOrca = i % 3 === 0
        const isCli = i % 3 === 1
        const projDir = isOrca
          ? path.join(orcaBase, `project-${String(i).padStart(3, '0')}`, 'feat-branch')
          : path.join(tmpRoot, 'external-repos', `external-project-${String(i).padStart(3, '0')}`)
        const s = createEmptySessionState(
          `sess-${String(i).padStart(3, '0')}`,
          agent,
          path.join(homeDir, `.${agent}`, 'sessions', `sess-${i}.jsonl`)
        )
        s.cwd = projDir
        const ageMs = i < 40 ? 60_000 * (i + 1) : i < 100 ? 86_400_000 * ((i % 5) + 1) : 86_400_000 * ((i % 25) + 2)
        s.updatedAtMs = now - ageMs
        s.createdAtMs = now - ageMs - 10_000
        if (isOrca) {
          s.provenanceSignals = { originator: 'orca_desktop', source: 'vscode', sourceDirKind: 'codex-shared' }
        } else if (isCli) {
          s.provenanceSignals = { originator: 'codex_cli_rs', source: 'cli', sourceDirKind: 'codex-shared' }
        } else {
          s.provenanceSignals = {
            originator: extClients[i % extClients.length],
            source: 'vscode',
            sourceDirKind: 'codex-shared'
          }
        }
        const model = `model-${agent}-${i % 24}`
        s.latestModel = model
        s.turnsByKey.set('t1', {
          turnKey: 't1',
          timestampMs: now - ageMs,
          input: 1000 + i * 10,
          output: 400 + i * 5,
          reasoning: 100,
          cacheRead: 200,
          cacheWrite: 50,
          total: 1750 + i * 15,
          durationSec: 2,
          tps: 250,
          model,
          explicitCostUsd: +(0.01 * (i + 1)).toFixed(6)
        })
        sessions.push(s)
      }

      const rawSnap = buildDashboardSnapshot(
        sessions,
        emptyJournal(),
        new PricingEngine(),
        {
          focusedId: null,
          focusedName: null,
          focusedBranch: null,
          focusedPath: null,
          knownWorkspaces: [],
          liveAgents: [],
          homeDir
        },
        now
      )

      // Period conservation holds even with 180 distinct projects (capped into top-N + Other)
      assertPeriodConservation('ipc.all.month', rawSnap.periods.all.month)
      assert.ok(
        (rawSnap.periods.all.month.byProject?.length ?? 0) <= 13,
        `Expected capped byProject (<= 13 rows), got ${rawSnap.periods.all.month.byProject?.length}`
      )
      const otherProj = rawSnap.periods.all.month.byProject?.find((r) => r.projectKey === '__other__')
      assert.ok(otherProj, 'Expected merged __other__ project row when > 12 projects exist')

      const boundFn = (
        workerModule as unknown as {
          boundDashboardSnapshotForIpc?: (snap: DashboardSnapshot, maxBytes?: number) => DashboardSnapshot
        }
      ).boundDashboardSnapshotForIpc
      assert.equal(typeof boundFn, 'function', 'worker.ts must export boundDashboardSnapshotForIpc')

      // Stress-test boundDashboardSnapshotForIpc with an oversized synthetic snapshot (> 256 KiB)
      const bloatedSnap: DashboardSnapshot = JSON.parse(JSON.stringify(rawSnap))
      // Inflate sessions and byProject to guarantee input > 280 KiB (non-vacuous RED-GREEN proof)
      while (Buffer.byteLength(JSON.stringify(bloatedSnap), 'utf8') < 280 * 1024) {
        bloatedSnap.sessions.push(...rawSnap.sessions.slice(0, 20))
        bloatedSnap.periods.all.month.byProject?.push(...(rawSnap.periods.all.month.byProject ?? []))
      }
      const bloatedBytes = Buffer.byteLength(JSON.stringify(bloatedSnap), 'utf8')
      assert.ok(bloatedBytes > 256 * 1024, `Precondition: bloated snapshot must exceed 256 KiB (got ${bloatedBytes})`)

      const bounded = boundFn!(bloatedSnap)
      const boundedBytes = Buffer.byteLength(JSON.stringify(bounded), 'utf8')
      assert.ok(
        boundedBytes < 220 * 1024,
        `Expected bounded snapshot < 220 KiB (< 256 KiB IPC limit), got ${boundedBytes} B (${(boundedBytes / 1024).toFixed(1)} KiB)`
      )

      // Also verify the normal unfocused 180-project snapshot bounds cleanly while preserving All/Orca/External
      const normalBounded = boundFn!(rawSnap)
      const normalBytes = Buffer.byteLength(JSON.stringify(normalBounded), 'utf8')
      assert.ok(
        normalBytes < 220 * 1024,
        `Expected 180-project snapshot < 220 KiB, got ${normalBytes} B (${(normalBytes / 1024).toFixed(1)} KiB)`
      )
      assert.equal(normalBounded.periods.all.month.tokens.total, rawSnap.periods.all.month.tokens.total)
      assert.ok(normalBounded.periods.all.month.provenance, 'Expected period provenance preserved')
      assert.ok(normalBounded.periodsBySource, 'Expected periodsBySource preserved for instant source switching')
      assert.equal(
        normalBounded.periodsBySource.orca.all.month.tokens.total +
          normalBounded.periodsBySource.external.all.month.tokens.total,
        rawSnap.periods.all.month.tokens.total
      )
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })
})
