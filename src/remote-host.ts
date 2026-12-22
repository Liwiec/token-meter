import { isOrcaCliErrorPayload, runOrcaJson } from './orca-cli'
import type {
  AllTimeStatsPayload,
  DashboardSnapshot,
  HostOption,
  HostViewState,
  LiveAgentCard,
  LiveAgentPollResult,
  PricingStatus,
  QuotasSnapshot,
  RemoteHostErrorCode
} from './protocol'

export const VIEW_HOST_STORAGE_KEY = 'viewHost.v1'
/** Stored when the user picked this machine; nothing stored means the view follows a sole paired host. */
export const LOCAL_HOST_CHOICE = 'local'
export const REMOTE_POLL_INTERVAL_MS = 15_000
export const HOST_OPTIONS_REFRESH_MS = 5 * 60_000
/** Each live poll starts one CLI process, so the panel's 1s poll is answered from cache in between. */
export const REMOTE_LIVE_POLL_MIN_MS = 2_000

const PLUGIN_ID_SUFFIX = '.token-pulse'
const LIST_TIMEOUT_MS = 15_000
const REQUEST_TIMEOUT_MS = 30_000
const LONG_REQUEST_TIMEOUT_MS = 110_000
/** The CLI waits past the handler deadline while the host starts the worker. */
const CLI_GRACE_MS = 35_000

export type RemoteHostRunner = (
  args: readonly string[],
  signal: AbortSignal,
  timeoutMs: number
) => Promise<unknown>

interface RemoteResponses {
  'dashboard.get': DashboardSnapshot
  'agent.livePoll': LiveAgentPollResult
  'pricing.refresh': PricingStatus
  'quotas.refresh': QuotasSnapshot
  'stats.allTime': AllTimeStatsPayload
}

export class RemoteHostError extends Error {
  readonly code: RemoteHostErrorCode

  constructor(code: RemoteHostErrorCode, message: string) {
    super(message)
    this.name = 'RemoteHostError'
    this.code = code
  }
}

/** Reads the paired Orca servers from `orca environment list --json`. */
export function parseHostOptions(payload: unknown): HostOption[] | null {
  const environments = (payload as { result?: { environments?: unknown } } | null)?.result?.environments
  if (!Array.isArray(environments)) return null
  const options: HostOption[] = []
  for (const item of environments) {
    const { id, name } = (item ?? {}) as { id?: unknown; name?: unknown }
    if (typeof id !== 'string' || !id) continue
    options.push({ id, name: typeof name === 'string' && name.trim() ? name.trim() : id })
  }
  return options
}

/** Finds the host's copy of this plugin; only development plugins answer requests from the CLI. */
export function resolveRemotePluginKey(payload: unknown): string {
  const plugins = (payload as { result?: { plugins?: unknown } } | null)?.result?.plugins
  const matches = (Array.isArray(plugins) ? plugins : []).filter(
    (p): p is { pluginKey: string; isDev?: boolean } =>
      typeof p?.pluginKey === 'string' && p.pluginKey.endsWith(PLUGIN_ID_SUFFIX)
  )
  if (matches.length === 0) throw new RemoteHostError('not-installed', 'token-pulse is not installed on the host')
  const dev = matches.find((p) => p.isDev === true)
  if (!dev) throw new RemoteHostError('not-dev', `${matches[0].pluginKey} is not a development plugin on the host`)
  return dev.pluginKey
}

function toRemoteHostError(err: unknown): RemoteHostError {
  if (err instanceof RemoteHostError) return err
  // A failed CLI call still prints its JSON error envelope on stdout.
  let payload: unknown = err
  const stdout = (err as { stdout?: unknown } | null)?.stdout
  if (typeof stdout === 'string') {
    try {
      payload = JSON.parse(stdout)
    } catch {
      // Not an envelope; fall through to the process error
    }
  }
  const message = (payload as { error?: { message?: unknown } } | null)?.error?.message
  return new RemoteHostError(
    'unreachable',
    typeof message === 'string' ? message : err instanceof Error ? err.message.split('\n')[0] : String(err)
  )
}

/** Terminal ids belong to the other machine, so the panel must not offer to focus them here. */
function withoutTerminalIds(cards: LiveAgentCard[]): LiveAgentCard[] {
  return cards.map((card) => ({ ...card, terminalId: null }))
}

/**
 * Shows another paired Orca host's dashboard. Requests travel over the existing Orca pairing
 * (`orca plugin dev request --environment`), so no port is opened and no account is shared.
 */
export class RemoteHostView {
  private options: HostOption[] = []
  private selectedId: string | null = null
  /** Rises on every switch, so the panel can drop answers that belong to the previous host. */
  private seq = Date.now()
  private switched = false
  private snapshot: DashboardSnapshot | null = null
  private error: RemoteHostError | null = null
  private fetchedAt: number | null = null
  private pluginKey: string | null = null
  private refreshInFlight: { seq: number; force: boolean; done: Promise<void> } | null = null
  private livePoll: { key: string; at: number; result: Promise<LiveAgentPollResult> } | null = null
  private readonly abort = new AbortController()
  private readonly run: RemoteHostRunner
  private readonly onChange: () => void

  constructor(onChange: () => void, run: RemoteHostRunner = runOrcaJson) {
    this.onChange = onChange
    this.run = run
  }

  get isRemote(): boolean {
    return this.selectedId !== null
  }

  get current(): DashboardSnapshot | null {
    return this.snapshot
  }

  get hostName(): string | null {
    if (this.selectedId === null) return null
    return this.options.find((o) => o.id === this.selectedId)?.name ?? this.selectedId
  }

  getState(): HostViewState {
    return {
      seq: this.seq,
      selectedId: this.selectedId,
      options: this.options,
      status: !this.isRemote ? 'local' : this.error ? 'error' : this.snapshot ? 'ok' : 'connecting',
      errorCode: this.error?.code ?? null,
      errorDetail: this.error?.message ?? null,
      fetchedAt: this.fetchedAt
    }
  }

  /** Adds the host switcher state; machines without paired servers keep the plain snapshot. */
  decorate(snap: DashboardSnapshot): DashboardSnapshot {
    return this.options.length > 0 || this.switched ? { ...snap, host: this.getState() } : snap
  }

  /** A computer paired with one host works on that host's accounts, so show it until the user picks. */
  selectSoleHost(): boolean {
    if (this.isRemote || this.options.length !== 1) return false
    this.select(this.options[0].id)
    return true
  }

  select(hostId: string | null): void {
    if (hostId === this.selectedId) return
    this.selectedId = hostId
    this.seq++
    this.switched = true
    this.snapshot = null
    this.error = null
    this.fetchedAt = null
    this.pluginKey = null
    this.livePoll = null
  }

  /** Returns true when the selected host is no longer paired and the view fell back to this machine. */
  async loadOptions(): Promise<boolean> {
    let next: HostOption[] | null
    try {
      next = parseHostOptions(await this.run(['environment', 'list', '--json'], this.abort.signal, LIST_TIMEOUT_MS))
    } catch {
      return false
    }
    if (!next || this.abort.signal.aborted) return false
    const changed = JSON.stringify(next) !== JSON.stringify(this.options)
    this.options = next
    const lost = this.selectedId !== null && !next.some((o) => o.id === this.selectedId)
    if (lost) this.select(null)
    if (changed || lost) this.onChange()
    return lost
  }

  async refresh(force = false): Promise<void> {
    if (!this.isRemote || this.abort.signal.aborted) return
    const seq = this.seq
    const running = this.refreshInFlight
    if (running && running.seq === seq) {
      await running.done
      if (!force || running.force) return
      return await this.refresh(true)
    }
    const done = this.fetchSnapshot(seq, force)
    const entry = { seq, force, done }
    this.refreshInFlight = entry
    try {
      await done
    } finally {
      if (this.refreshInFlight === entry) this.refreshInFlight = null
    }
  }

  private async fetchSnapshot(seq: number, force: boolean): Promise<void> {
    try {
      const snap = await this.request('dashboard.get', { forceScan: force }, force)
      if (seq !== this.seq) return
      this.snapshot = {
        ...snap,
        live: {
          ...snap.live,
          agents: withoutTerminalIds(snap.live.agents),
          subagents: withoutTerminalIds(snap.live.subagents ?? [])
        }
      }
      this.fetchedAt = Date.now()
      this.error = null
    } catch (err) {
      if (seq !== this.seq) return
      this.error = toRemoteHostError(err)
    }
    if (!this.abort.signal.aborted) this.onChange()
  }

  pollLiveAgent(sessionKey: string): Promise<LiveAgentPollResult> {
    const now = Date.now()
    if (this.livePoll?.key === sessionKey && now - this.livePoll.at < REMOTE_LIVE_POLL_MIN_MS) {
      return this.livePoll.result
    }
    const result = this.request('agent.livePoll', { sessionKey }).then((res) => ({
      ...res,
      agent: res.agent ? withoutTerminalIds([res.agent])[0] : null
    }))
    this.livePoll = { key: sessionKey, at: now, result }
    return result
  }

  async request<K extends keyof RemoteResponses>(
    name: K,
    input: Record<string, unknown> = {},
    long = false
  ): Promise<RemoteResponses[K]> {
    const environment = this.selectedId
    if (environment === null) throw new RemoteHostError('unreachable', 'No remote host selected')
    const seq = this.seq
    try {
      let key = this.pluginKey
      if (key === null) {
        const list = await this.exec(['plugin', 'list', '--environment', environment, '--json'], LIST_TIMEOUT_MS)
        key = resolveRemotePluginKey(list)
        if (seq === this.seq) this.pluginKey = key
      }
      const timeoutMs = long ? LONG_REQUEST_TIMEOUT_MS : REQUEST_TIMEOUT_MS
      const payload = await this.exec(
        [
          'plugin', 'dev', 'request', key, name,
          // `direct` asks for the host's own data even while its panel shows a third machine.
          '--data', JSON.stringify({ ...input, direct: true }),
          '--timeout-ms', String(timeoutMs),
          '--environment', environment, '--json'
        ],
        timeoutMs + CLI_GRACE_MS
      )
      const result = (payload as { result?: { result?: unknown } } | null)?.result?.result
      if (!result || typeof result !== 'object') {
        throw new RemoteHostError('unreachable', `The host returned no data for ${name}`)
      }
      return result as RemoteResponses[K]
    } catch (err) {
      // The plugin may have been reinstalled under another key; look it up again next time.
      if (seq === this.seq) this.pluginKey = null
      throw toRemoteHostError(err)
    }
  }

  private async exec(args: readonly string[], timeoutMs: number): Promise<unknown> {
    const payload = await this.run(args, this.abort.signal, timeoutMs)
    if (isOrcaCliErrorPayload(payload)) throw payload
    return payload
  }

  dispose(): void {
    this.abort.abort()
  }
}
