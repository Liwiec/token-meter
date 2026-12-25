import os from 'node:os'
import path, { win32 } from 'node:path'
import { assert, test } from 'orca/testing'
import {
  isOrcaCliErrorPayload,
  isUncPath,
  normalizeWorktreePathForBotMap,
  parseOrcaTabTitles,
  parseOrcaWorktreeBots,
  resolveBotNameForPath,
  resolveOrcaExecutable,
  runOrcaJson
} from './orca-cli'

test('joins custom tab labels to their exact connected terminal handles', () => {
  const pane = (handle: string, tabId: string, connected = true) => ({
    type: 'terminal', handle, tabId, title: 'agy', connected
  })
  const payload = { ok: true, result: { visualLayouts: [{ root: {
    type: 'group',
    tabs: [
      { tabId: 'tab-a', title: '#64', panes: pane('term-a', 'tab-a') },
      { tabId: 'tab-b', title: '#66', panes: {
        type: 'pane-split',
        first: pane('term-b1', 'tab-b'),
        second: pane('term-b2', 'tab-b')
      } },
      { tabId: 'tab-c', title: 'Terminal 12', panes: pane('term-generic', 'tab-c') },
      { tabId: 'tab-d', title: '#Other', panes: pane('term-closed', 'tab-d', false) },
      { tabId: 'tab-e', title: '#Wrong', panes: pane('term-other-tab', 'tab-a') },
      { tabId: 'tab-f', title: '#First', panes: pane('term-conflict', 'tab-f') },
      { tabId: 'tab-g', title: '#Second', panes: pane('term-conflict', 'tab-g') }
    ]
  } }] } }
  assert.deepEqual([...parseOrcaTabTitles(payload)], [
    ['term-a', '#64'], ['term-b1', '#66'], ['term-b2', '#66']
  ])
  assert.equal(parseOrcaTabTitles({ ok: false }).size, 0)
})

test('parses flat and nested worktree ps payloads, normalizes paths, prevents prefix collisions, and skips remote/WSL hosts', () => {
  const envelopePayload = {
    ok: true,
    result: {
      worktrees: [
        { path: '/repo/a/', bot: 'BotAlpha', hostId: 'local', workspaceKind: 'git' },
        { path: '/repo/a/nested///', bot: 'BotNested', hostId: 'local', workspaceKind: 'git' },
        { path: '/repo/a/.worktrees/manual', bot: null, hostId: 'local', workspaceKind: 'git' },
        { path: '/repo/manual', bot: '   ', hostId: 'local', workspaceKind: 'git' },
        { path: '/repo/archived-swap', bot: 'OldArchivedBot', hostId: 'local', workspaceKind: 'git', isArchived: true },
        { path: '/repo/archived-swap', bot: null, hostId: 'local', workspaceKind: 'git', isArchived: false },
        { path: '/repo/active-beats-archived', bot: 'ActiveBot', hostId: 'local', workspaceKind: 'git', isArchived: false },
        { path: '/repo/active-beats-archived', bot: 'ArchivedOther', hostId: 'local', workspaceKind: 'git', isArchived: true },
        { path: '/repo/ssh', bot: 'RemoteBot', hostId: 'ssh:prod', workspaceKind: 'ssh' },
        { path: '/repo/legacy-ssh', bot: 'LegacySshBot', connectionId: 'ssh:legacy-host', workspaceKind: 'git' },
        { path: '/repo/wsl-kind', bot: 'WslBot', hostId: 'local', workspaceKind: 'wsl' },
        { path: '/repo/wsl-distro', bot: 'WslDistroBot', hostId: 'local', workspaceKind: 'git', wslDistro: 'Ubuntu-24.04' },
        { path: '/repo/wsl-conn', bot: 'WslConnBot', hostId: 'local', workspaceKind: 'folder-workspace', connectionId: 'wsl:Ubuntu' },
        { path: String.raw`\\wsl.localhost\Ubuntu\home\dev\repo`, bot: 'WslUncBot', hostId: 'local', workspaceKind: 'git' },
        { path: String.raw`\\wsl$\Ubuntu\home\dev\repo2`, bot: 'WslDollarBot', hostId: 'local', workspaceKind: 'git' },
        {
          path: '/repo/exec-remote',
          bot: 'ExecRemoteBot',
          identity: { executionHostId: 'remote-box' }
        },
        { path: 'C:\\Users\\Dev\\Work\\BotWin\\', bot: 'WinBot', hostId: 'local' }
      ]
    }
  }
  const map = parseOrcaWorktreeBots(envelopePayload)
  assert.equal(map.get('/repo/a'), 'BotAlpha')
  assert.equal(map.get('/repo/a/nested'), 'BotNested')
  assert.equal(map.get('/repo/a/.worktrees/manual'), null)
  assert.equal(map.get('/repo/manual'), null)
  assert.equal(map.get('/repo/archived-swap'), null)
  assert.equal(map.get('/repo/active-beats-archived'), 'ActiveBot')
  assert.equal(map.get('c:/users/dev/work/botwin'), 'WinBot')
  assert.equal(map.has('/repo/ssh'), false)
  assert.equal(map.has('/repo/legacy-ssh'), false)
  assert.equal(map.has('/repo/wsl-kind'), false)
  assert.equal(map.has('/repo/wsl-distro'), false)
  assert.equal(map.has('/repo/wsl-conn'), false)
  assert.equal(map.has('//wsl.localhost/ubuntu/home/dev/repo'), false)
  assert.equal(map.has('//wsl$/ubuntu/home/dev/repo2'), false)
  assert.equal(map.has('/repo/exec-remote'), false)

  // Safe path matching: exact match, child prefix, longest nested root, manual sentinel override, dot-dot normalization
  assert.equal(resolveBotNameForPath('/repo/a', map), 'BotAlpha')
  assert.equal(resolveBotNameForPath('/repo/a/sub/dir', map), 'BotAlpha')
  assert.equal(resolveBotNameForPath('/repo/a/nested/file', map), 'BotNested')
  assert.equal(resolveBotNameForPath('/repo/a/.worktrees/manual', map), null)
  assert.equal(resolveBotNameForPath('/repo/a/.worktrees/manual/src/index.ts', map), null)
  assert.equal(resolveBotNameForPath('/repo/a/../b', map), null)
  assert.equal(resolveBotNameForPath('/repo/a/./sub', map), 'BotAlpha')
  assert.equal(resolveBotNameForPath('/repo/a2', map), null)
  assert.equal(resolveBotNameForPath('/repo/a2/sub', map), null)
  assert.equal(resolveBotNameForPath(String.raw`c:\users\dev\work\botwin\src`, map, 'win32'), 'WinBot')
  assert.equal(resolveBotNameForPath(String.raw`C:\Users\Dev\Work\BotWin\..\Other`, map, 'win32'), null)
  assert.equal(resolveBotNameForPath(String.raw`C:\Users\Dev\Work\BotWin2`, map, 'win32'), null)
  assert.equal(isUncPath(String.raw`\\server\share\repo`), true)
  assert.equal(isUncPath('//wsl.localhost/Ubuntu/repo'), true)
  assert.equal(isUncPath('/Users/dev/repo'), false)
  assert.equal(isOrcaCliErrorPayload({ ok: false, error: 'offline' }), true)
  assert.equal(isOrcaCliErrorPayload({ ok: true, result: {} }), false)

  // Flat array and nested repo objects
  const flatMap = parseOrcaWorktreeBots([{ path: '/flat/wt/', bot: 'FlatBot' }])
  assert.equal(flatMap.get('/flat/wt'), 'FlatBot')

  const nestedReposMap = parseOrcaWorktreeBots({
    repos: [{ name: 'r1', worktrees: [{ path: '/nested/repo/wt', bot: 'NestedRepoBot' }] }]
  })
  assert.equal(nestedReposMap.get('/nested/repo/wt'), 'NestedRepoBot')

  // Malformed / error / cyclic inputs degrade gracefully
  assert.equal(parseOrcaWorktreeBots(null).size, 0)
  assert.equal(parseOrcaWorktreeBots('bad').size, 0)
  assert.equal(parseOrcaWorktreeBots({ ok: false, result: { worktrees: [{ path: '/x', bot: 'B' }] } }).size, 0)
  const cyclic: Record<string, unknown> = {}
  cyclic.result = cyclic
  assert.equal(parseOrcaWorktreeBots(cyclic).size, 0)
  assert.equal(normalizeWorktreePathForBotMap('   '), null)
})

test('selects the bundled Windows CLI even when the desktop exe has the same name', () => {
  const desktop = String.raw`D:\Orca Preview\Orca.exe`
  const cli = String.raw`D:\Orca Preview\resources\bin\orca.exe`
  const installed = (file: string) => file === cli
  assert.equal(resolveOrcaExecutable('', 'win32', desktop, installed), cli)
  // Newer Orca builds run plugin workers with a runtime nested under resources.
  const runtime = String.raw`D:\Orca Preview\resources\runtime\bun-aot\orca-runtime.exe`
  assert.equal(resolveOrcaExecutable('', 'win32', runtime, installed), cli)
  // Without any bundled CLI the search ends and names the path next to the executable.
  assert.equal(resolveOrcaExecutable('', 'win32', desktop, () => false), cli)
  assert.equal(resolveOrcaExecutable(' custom-cli ', 'win32', desktop), 'custom-cli')
  assert.equal(resolveOrcaExecutable('', 'darwin', desktop), 'orca')
})

test('restores default Windows APPDATA for child CLI when stripped while preserving explicit overrides', async () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
  const envKeys = ['ORCA_BIN', 'HOME', 'USERPROFILE', 'ORCA_USER_DATA_PATH', 'ELECTRON_RUN_AS_NODE']
  const savedEnv = new Map<string, string | undefined>()
  for (const key of envKeys) {
    savedEnv.set(key, process.env[key])
  }
  const savedAppDataEntries = Object.entries(process.env).filter(([key]) => key.toUpperCase() === 'APPDATA')

  const childScript = [
    'if (!process.env.ORCA_USER_DATA_PATH && !process.env.APPDATA) process.exit(1);',
    'process.stdout.write(JSON.stringify({',
    '  ok: true,',
    '  appData: process.env.APPDATA ?? null,',
    '  userData: process.env.ORCA_USER_DATA_PATH ?? null',
    '}));'
  ].join(' ')

  const fakeHome = path.join(os.tmpdir(), 'orca-win-home-test')
  const expectedAppData = win32.join(fakeHome, 'AppData', 'Roaming')
  const customAppData = path.join(os.tmpdir(), 'orca-custom-appdata')
  const customUserData = path.join(os.tmpdir(), 'orca-custom-userdata')

  const runProbe = async () =>
    (await runOrcaJson(['-e', childScript], new AbortController().signal, 5000)) as {
      ok: boolean
      appData: string | null
      userData: string | null
    }

  try {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    process.env.ORCA_BIN = process.execPath
    process.env.HOME = fakeHome
    process.env.USERPROFILE = fakeHome
    process.env.ELECTRON_RUN_AS_NODE = process.env.ELECTRON_RUN_AS_NODE ?? '1'

    for (const [key] of savedAppDataEntries) {
      delete process.env[key]
    }
    delete process.env.ORCA_USER_DATA_PATH

    const fallback = await runProbe()
    assert.equal(fallback.ok, true)
    assert.equal(fallback.appData, expectedAppData)
    assert.equal(fallback.userData, null)

    process.env.APPDATA = customAppData
    const withAppData = await runProbe()
    assert.equal(withAppData.appData, customAppData)
    assert.equal(withAppData.userData, null)

    delete process.env.APPDATA
    process.env.ORCA_USER_DATA_PATH = customUserData
    const withUserData = await runProbe()
    assert.equal(withUserData.appData, null)
    assert.equal(withUserData.userData, customUserData)
  } finally {
    if (originalPlatform) {
      Object.defineProperty(process, 'platform', originalPlatform)
    }
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    for (const [key] of Object.entries(process.env)) {
      if (key.toUpperCase() === 'APPDATA') delete process.env[key]
    }
    for (const [key, value] of savedAppDataEntries) {
      if (value !== undefined) process.env[key] = value
    }
  }
})
