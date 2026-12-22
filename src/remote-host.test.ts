import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import { buildDashboardSnapshot } from './aggregator'
import { renderDashboardShellHtml } from './panel/app'
import { PricingEngine } from './pricing'
import type { DashboardSnapshot, LiveAgentCard } from './protocol'
import { parseHostOptions, RemoteHostError, type RemoteHostRunner, RemoteHostView, resolveRemotePluginKey } from './remote-host'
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

/** Answers like the Orca CLI does for one paired host. */
function fakeCli(options: {
  plugins?: unknown[]
  answer?: (name: string, input: Record<string, unknown>) => unknown
  environments?: () => unknown[]
}): { run: RemoteHostRunner; calls: string[][] } {
  const calls: string[][] = []
  const run: RemoteHostRunner = async (args) => {
    calls.push([...args])
    if (args[0] === 'environment') {
      return { ok: true, result: { environments: options.environments?.() ?? [DESKTOP] } }
    }
    if (args[1] === 'list') {
      return { ok: true, result: { plugins: options.plugins ?? [{ pluginKey: 'local.token-pulse', isDev: true }] } }
    }
    const input = JSON.parse(args[args.indexOf('--data') + 1])
    return { ok: true, result: { result: options.answer?.(args[4], input) ?? makeSnapshot(42) } }
  }
  return { run, calls }
}

describe('Remote host view', () => {
  test('reads only id and name of paired servers', () => {
    assert.deepEqual(
      parseHostOptions({ result: { environments: [{ ...DESKTOP, endpoints: ['x'] }, { id: 'env-2' }, null] } }),
      [DESKTOP, { id: 'env-2', name: 'env-2' }]
    )
    assert.equal(parseHostOptions({ ok: false }), null)
  })

  test('names why a host cannot answer', () => {
    const codeOf = (plugins: unknown[]): string => {
      try {
        return resolveRemotePluginKey({ result: { plugins } })
      } catch (err) {
        return (err as RemoteHostError).code
      }
    }
    assert.equal(codeOf([]), 'not-installed')
    assert.equal(codeOf([{ pluginKey: 'local.token-pulse', isDev: false }]), 'not-dev')
    assert.equal(codeOf([{ pluginKey: 'liwiec.token-pulse', isDev: true }]), 'liwiec.token-pulse')
  })

  test('requests the host data over the pairing and hides its terminal ids', async () => {
    const snap = makeSnapshot(42)
    snap.live.agents = [{ id: 'a', sessionKey: 'claude:a', terminalId: 'term-1' } as LiveAgentCard]
    const cli = fakeCli({ answer: () => snap })
    const view = new RemoteHostView(() => {}, cli.run)
    view.select('env-1')
    await view.refresh()
    assert.equal(view.getState().status, 'ok')
    assert.equal(view.current?.live.agents[0].terminalId, null)
    const request = cli.calls.find((c) => c[2] === 'request')
    assert.ok(request)
    assert.deepEqual(request.slice(0, 5), ['plugin', 'dev', 'request', 'local.token-pulse', 'dashboard.get'])
    assert.equal(request[request.indexOf('--environment') + 1], 'env-1')
    assert.equal(JSON.parse(request[request.indexOf('--data') + 1]).direct, true)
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
    let release: (value: unknown) => void = () => {}
    const cli = fakeCli({ answer: () => new Promise((resolve) => (release = resolve)) })
    const run: RemoteHostRunner = async (...args) => {
      const payload = (await cli.run(...args)) as { result: { result?: unknown } }
      return payload.result.result ? { result: { result: await payload.result.result } } : payload
    }
    const view = new RemoteHostView(() => {}, run)
    view.select('env-1')
    const pending = view.refresh()
    while (!cli.calls.some((c) => c[2] === 'request')) await new Promise((r) => setTimeout(r, 1))
    view.select(null)
    release(makeSnapshot(42))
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
      errorCode: 'not-dev' as const, errorDetail: null, fetchedAt: null
    }
    const html = renderDashboardShellHtml({ ...base, snap: { ...makeSnapshot(0), host } })
    assert.ok(html.includes('data-host-id="env-1"'))
    assert.ok(html.includes('orca plugin dev load &lt;插件文件夹&gt;'))
    assert.ok(!html.includes('tp-stats-hero'))
  })

  test('worker serves the chosen host, and its own data to direct requests', async () => {
    const cli = fakeCli({ answer: () => makeSnapshot(777_000) })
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
      const own = await worker.request('dashboard.get', { direct: true })
      assert.equal(own.host, undefined)
      assert.notEqual(own.periods.all.day.tokens.total, 777_000)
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
