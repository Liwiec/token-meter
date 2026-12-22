import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import { buildDashboardSnapshot } from './aggregator'
import { renderDashboardShellHtml } from './panel/app'
import { PricingEngine } from './pricing'
import type { AllTimeStatsPayload, DashboardSnapshot, LiveAgentCard } from './protocol'
import {
  parseHostOptions,
  REMOTE_STALE_MS,
  RemoteHostError,
  type RemoteHostRunner,
  RemoteHostView,
  resolveRemotePluginKeys
} from './remote-host'
import { decodeShare, encodeShare, SHARE_HEARTBEAT_MS, SharePublisher } from './share-channel'
import * as workerModule from './worker'

const DESKTOP = { id: 'env-1', name: 'desktop' }

function makeSnapshot(totalToday: number, generatedAt = 1000): DashboardSnapshot {
  const snap = buildDashboardSnapshot(
    [],
    { byNativeId: new Map(), accountHomes: new Map() },
    new PricingEngine(),
    {
      focusedId: null, focusedProject: null, focusedName: null, focusedBranch: null, focusedPath: null,
      knownWorkspaces: [], liveAgents: []
    },
    generatedAt
  )
  snap.periods.all.day.tokens.total = totalToday
  return snap
}

const ALL_TIME = { generatedAt: 5 } as AllTimeStatsPayload

/** Answers like the Orca CLI does for one paired host whose plugin log holds `log`. */
function fakeCli(options: {
  plugins?: unknown[]
  log?: (key: string) => string[]
  environments?: () => unknown[]
}): { run: RemoteHostRunner; calls: string[][] } {
  const calls: string[][] = []
  const run: RemoteHostRunner = async (args) => {
    calls.push([...args])
    if (args[0] === 'environment') {
      return { ok: true, result: { environments: options.environments?.() ?? [DESKTOP] } }
    }
    if (args[1] === 'list') {
      return { ok: true, result: { plugins: options.plugins ?? [{ pluginKey: 'liwiec.token-pulse' }] } }
    }
    const lines = options.log?.(args[2]) ?? encodeShare({ snapshot: makeSnapshot(42), allTime: null }, 'a')
    return { ok: true, result: { lines: lines.map((line) => ({ ts: 1, level: 'info', line })) } }
  }
  return { run, calls }
}

/** Keeps the newest 200 lines, as Orca does. */
function logRing(): { lines: () => string[]; write: (line: string) => void } {
  const all: string[] = []
  return { lines: () => all.slice(-200), write: (line) => void all.push(line) }
}

describe('Usage sharing through the plugin log', () => {
  test('restores the dashboard and skips a print that is still arriving', () => {
    const first = encodeShare({ snapshot: makeSnapshot(1), allTime: ALL_TIME }, 'a')
    const second = encodeShare({ snapshot: makeSnapshot(2), allTime: null }, 'b')
    assert.equal(decodeShare(['noise', ...first, ...second.slice(0, 40)])?.id, 'a')
    const newest = decodeShare([...first.slice(30), 'noise', ...second])
    assert.equal(newest?.payload.snapshot.periods.all.day.tokens.total, 2)
    assert.deepEqual(decodeShare(first)?.payload.allTime, ALL_TIME)
    assert.equal(decodeShare(['noise']), null)
  })

  test('the log always holds a full print and the recent messages', () => {
    const ring = logRing()
    const publisher = new SharePublisher(ring.write)
    for (let i = 0; i < 15; i++) publisher.log(`message ${i}`)
    for (let i = 1; i <= 8; i++) {
      publisher.publish({ snapshot: makeSnapshot(i), allTime: null }, i * 1000)
      assert.equal(decodeShare(ring.lines())?.payload.snapshot.periods.all.day.tokens.total, i)
    }
    // Even while the next print is one line short of complete.
    const partial = encodeShare({ snapshot: makeSnapshot(99), allTime: null }, 'z').slice(0, -1)
    assert.equal(
      decodeShare([...ring.lines(), ...partial].slice(-200))?.payload.snapshot.periods.all.day.tokens.total,
      8
    )
    assert.ok(ring.lines().some((l) => l.endsWith('message 14')))
  })

  test('prints an unchanged dashboard only as a heartbeat', () => {
    const lines: string[] = []
    const publisher = new SharePublisher((line) => void lines.push(line))
    publisher.publish({ snapshot: makeSnapshot(1, 100), allTime: null }, 1000)
    const printed = lines.length
    publisher.publish({ snapshot: makeSnapshot(1, 200), allTime: null }, 16_000)
    assert.equal(lines.length, printed)
    publisher.publish({ snapshot: makeSnapshot(1, 300), allTime: null }, 1000 + SHARE_HEARTBEAT_MS)
    assert.equal(lines.length, printed * 2)
  })

  test('switching sharing off removes earlier prints from the log', () => {
    const ring = logRing()
    const publisher = new SharePublisher(ring.write)
    publisher.log('kept')
    publisher.publish({ snapshot: makeSnapshot(1), allTime: null })
    publisher.clear()
    assert.ok(!ring.lines().some((l) => l.startsWith('tm1:')))
    assert.ok(ring.lines().some((l) => l.endsWith('kept')))
  })
})

describe('Remote host view', () => {
  test('reads only id and name of paired servers', () => {
    assert.deepEqual(
      parseHostOptions({ result: { environments: [{ ...DESKTOP, endpoints: ['x'] }, { id: 'env-2' }, null] } }),
      [DESKTOP, { id: 'env-2', name: 'env-2' }]
    )
    assert.equal(parseHostOptions({ ok: false }), null)
  })

  test('prefers the running copy of the plugin on the host', () => {
    assert.deepEqual(
      resolveRemotePluginKeys({
        result: {
          plugins: [
            { pluginKey: 'local.token-pulse', status: 'disabled' },
            { pluginKey: 'acme.other', status: 'running' },
            { pluginKey: 'liwiec.token-pulse', status: 'running' }
          ]
        }
      }),
      ['liwiec.token-pulse', 'local.token-pulse']
    )
    assert.throws(
      () => resolveRemotePluginKeys({ result: { plugins: [] } }),
      (err: unknown) => (err as RemoteHostError).code === 'not-installed'
    )
  })

  test('reports a host that shares nothing, or has stopped sharing', async () => {
    const silent = new RemoteHostView(() => {}, fakeCli({ log: () => ['started'] }).run)
    silent.select('env-1')
    await silent.refresh()
    assert.equal(silent.getState().errorCode, 'no-data')

    const view = new RemoteHostView(() => {}, fakeCli({}).run)
    view.select('env-1')
    const realNow = Date.now
    try {
      await view.refresh()
      assert.equal(view.getState().status, 'ok')
      const later = realNow() + REMOTE_STALE_MS + 1000
      Date.now = () => later
      await view.refresh()
      assert.equal(view.getState().errorCode, 'no-data')
      assert.equal(view.current?.periods.all.day.tokens.total, 42)
    } finally {
      Date.now = realNow
    }
  })

  test('finds the copy that shares when several are installed', async () => {
    const cli = fakeCli({
      plugins: [{ pluginKey: 'wilsonliu123.token-pulse' }, { pluginKey: 'liwiec.token-pulse' }],
      log: (key) =>
        key.startsWith('liwiec') ? encodeShare({ snapshot: makeSnapshot(7), allTime: ALL_TIME }, 'a') : []
    })
    const view = new RemoteHostView(() => {}, cli.run)
    view.select('env-1')
    await view.refresh()
    assert.equal(view.current?.periods.all.day.tokens.total, 7)
    assert.deepEqual(view.allTime, ALL_TIME)
    const before = cli.calls.length
    await view.refresh()
    assert.deepEqual(cli.calls.slice(before).map((c) => c[2]), ['liwiec.token-pulse'])
  })

  test('reads the host log over the pairing and hides its terminal ids', async () => {
    const snap = makeSnapshot(42)
    snap.live.agents = [{ id: 'a', sessionKey: 'claude:a', terminalId: 'term-1' } as LiveAgentCard]
    const cli = fakeCli({ log: () => encodeShare({ snapshot: snap, allTime: null }, 'a') })
    const view = new RemoteHostView(() => {}, cli.run)
    view.select('env-1')
    await view.refresh()
    assert.equal(view.getState().status, 'ok')
    assert.equal(view.current?.live.agents[0].terminalId, null)
    assert.equal(view.pollLiveAgent('claude:a').agent?.id, 'a')
    assert.equal(view.pollLiveAgent('claude:gone').agent, null)
    assert.deepEqual(cli.calls[1], [
      'plugin', 'logs', 'liwiec.token-pulse', '--environment', 'env-1', '--json'
    ])
  })

  test('keeps the last data and the CLI reason when the host goes offline', async () => {
    let offline = false
    const cli = fakeCli({})
    const view = new RemoteHostView(() => {}, async (...args) => {
      if (offline) {
        throw Object.assign(new Error('Command failed'), {
          stdout: JSON.stringify({ ok: false, error: { message: 'connect timeout' } })
        })
      }
      return await cli.run(...args)
    })
    view.select('env-1')
    await view.refresh()
    offline = true
    await view.refresh()
    assert.equal(view.getState().errorCode, 'unreachable')
    assert.equal(view.getState().errorDetail, 'connect timeout')
    assert.equal(view.current?.periods.all.day.tokens.total, 42)
  })

  test('drops an answer that arrives after switching away', async () => {
    let release: () => void = () => {}
    const cli = fakeCli({})
    const run: RemoteHostRunner = async (...args) => {
      if (args[0][1] === 'logs') await new Promise<void>((resolve) => (release = resolve))
      return await cli.run(...args)
    }
    const view = new RemoteHostView(() => {}, run)
    view.select('env-1')
    const pending = view.refresh()
    while (cli.calls.length === 0) await new Promise((r) => setTimeout(r, 1))
    view.select(null)
    await new Promise((r) => setTimeout(r, 5))
    release()
    await pending
    assert.equal(view.current, null)
    assert.equal(view.getState().status, 'local')
  })

  test('falls back to this machine when the pairing is removed', async () => {
    let environments: unknown[] = [DESKTOP]
    const view = new RemoteHostView(() => {}, fakeCli({ environments: () => environments }).run)
    await view.loadOptions()
    view.select('env-1')
    environments = []
    assert.equal(await view.loadOptions(), true)
    assert.equal(view.isRemote, false)
  })

  test('follows a paired host only when there is exactly one', async () => {
    const two = new RemoteHostView(() => {}, fakeCli({ environments: () => [DESKTOP, { id: 'env-2' }] }).run)
    await two.loadOptions()
    assert.equal(two.selectSoleHost(), false)
    const one = new RemoteHostView(() => {}, fakeCli({}).run)
    await one.loadOptions()
    assert.equal(one.selectSoleHost(), true)
    assert.equal(one.hostName, 'desktop')
  })

  test('panel shows the switcher, and never zero usage for an unreachable host', () => {
    const base = { tab: 'day' as const, scope: 'all' as const, locale: 'zh-CN' }
    assert.ok(!renderDashboardShellHtml({ ...base, snap: makeSnapshot(1) }).includes('data-host-id'))
    const host = {
      seq: 1, selectedId: 'env-1', options: [DESKTOP], status: 'error' as const,
      errorCode: 'no-data' as const, errorDetail: null, fetchedAt: null
    }
    const html = renderDashboardShellHtml({ ...base, snap: { ...makeSnapshot(0), host } })
    assert.ok(html.includes('data-host-id="env-1"'))
    assert.ok(html.includes('没有提供用量数据'))
    assert.ok(!html.includes('tp-stats-hero'))
    const ok = { ...host, status: 'ok' as const, errorCode: null, fetchedAt: 1 }
    const all = renderDashboardShellHtml({ ...base, tab: 'all', snap: { ...makeSnapshot(1), host: ok } })
    assert.ok(all.includes('还没有全部时间的统计'))
    assert.ok(!all.includes('tp-stats-hero'))
  })

  test('worker shows the chosen host while sharing its own data', async () => {
    const cli = fakeCli({
      log: () => encodeShare({ snapshot: makeSnapshot(777_000), allTime: ALL_TIME }, 'a')
    })
    workerModule.setRemoteHostRunnerForTests(cli.run)
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'token-meter-remote-'))
    const savedEnv = [process.env.TOKEN_PULSE_HOME_DIR, process.env.TOKEN_PULSE_ORCA_DATA_DIR]
    process.env.TOKEN_PULSE_HOME_DIR = tmp
    process.env.TOKEN_PULSE_ORCA_DATA_DIR = tmp
    const host = mockHost({
      results: {
        'workspace.list': () => ({ workspaces: [], truncated: false }),
        'agents.list': () => ({ agents: [] }),
        'agent.listSessions': () => ({ sessions: [], truncated: false }),
        'statusBar.update': () => ({ ok: true })
      }
    })
    const worker = await mountWorker(workerModule, { host })
    try {
      assert.deepEqual(worker.refusals, [])
      // A sole paired host is shown without a click.
      await new Promise((r) => setTimeout(r, 50))
      const auto = await worker.request('dashboard.get', {})
      assert.equal(auto.host?.selectedId, 'env-1')
      assert.equal(auto.periods.all.day.tokens.total, 777_000)
      const remote = await worker.request('host.select', { hostId: 'env-1' })
      assert.equal(remote.host?.status, 'ok')
      assert.equal(remote.periods.all.day.tokens.total, 777_000)
      assert.deepEqual(await worker.request('stats.allTime', {}), ALL_TIME)
      // What this machine shares is its own usage, not the host it is showing.
      while (!decodeShare(worker.logs)) await new Promise((r) => setTimeout(r, 5))
      const own = decodeShare(worker.logs)?.payload.snapshot
      assert.equal(own?.host, undefined)
      assert.equal(own?.periods.all.day.tokens.total, 0)
      await new Promise((r) => setTimeout(r, 50))
      const bars = host.callsOf('statusBar.update')
      assert.match(JSON.stringify(bars[bars.length - 1]), /desktop · .*777/)
      const local = await worker.request('host.select', { hostId: null })
      assert.equal(local.host?.status, 'local')
      assert.ok((local.host?.seq ?? 0) > (remote.host?.seq ?? 0))
      // Picking this machine is remembered instead of falling back to the host.
      assert.equal(host.data().storage['viewHost.v1'], 'local')
      const kept = await worker.request('dashboard.get', { forceScan: true })
      assert.equal(kept.host?.selectedId, null)
    } finally {
      await worker.deactivate()
      workerModule.setRemoteHostRunnerForTests(null)
      for (const [i, key] of ['TOKEN_PULSE_HOME_DIR', 'TOKEN_PULSE_ORCA_DATA_DIR'].entries()) {
        if (savedEnv[i] === undefined) delete process.env[key]
        else process.env[key] = savedEnv[i]
      }
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})
