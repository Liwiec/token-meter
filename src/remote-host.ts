import { isOrcaCliErrorPayload, runOrcaJson } from './orca-cli'
import type {
  AllTimeStatsPayload,
  DashboardSnapshot,
  HostOption,
  HostViewState,
  LiveAgentCard,
  LiveAgentPollResult,
  RemoteHostErrorCode
} from './protocol'
import { decodeShare, SHARE_HEARTBEAT_MS, type SharedPayload } from './share-channel'

export const VIEW_HOST_STORAGE_KEY = 'viewHost.v1'
/** Stored when the user picked this machine; nothing stored means the view follows a sole paired host. */
export const LOCAL_HOST_CHOICE = 'local'
export const REMOTE_POLL_INTERVAL_MS = 15_000
export const HOST_OPTIONS_REFRESH_MS = 5 * 60_000
/** A running host prints at least once per heartbeat; past this it has stopped sharing. */
export const REMOTE_STALE_MS = 3 * SHARE_HEARTBEAT_MS

const PLUGIN_ID_SUFFIX = '.token-pulse'
const CLI_TIMEOUT_MS = 30_000

export type RemoteHostRunner = (
  args: readonly string[],
  signal: AbortSignal,
  timeoutMs: number
) => Promise<unknown>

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

/** Finds the host's copies of this plugin; a store install and a development folder can coexist. */
export function resolveRemotePluginKeys(payload: unknown): string[] {
  const plugins = (payload as { result?: { plugins?: unknown } } | null)?.result?.plugins
  const keys = (Array.isArray(plugins) ? plugins : [])
    .filter((p) => typeof p?.pluginKey === 'string' && p.pluginKey.endsWith(PLUGIN_ID_SUFFIX))
    .sort((a, b) => Number(b.status === 'running') - Number(a.status === 'running'))
    .map((p) => p.pluginKey as string)
  if (keys.length === 0) throw new RemoteHostError('not-installed', 'Token Meter is not installed on the host')
  return keys
}

function readLogLines(payload: unknown): string[] {
  const lines = (payload as { result?: { lines?: unknown } } | null)?.result?.lines
  return (Array.isArray(lines) ? lines : []).flatMap((l) => (typeof l?.line === 'string' ? [l.line as string] : []))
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
 * Shows another paired Orca host's dashboard, read from its plugin log over the existing Orca
 * pairing (`orca plugin logs --environment`), so no port is opened and no account is shared.
 */
export class RemoteHostView {
  private options: HostOption[] = []
  private selectedId: string | null = null
  /** Rises on every switch, so the panel can drop answers that belong to the previous host. */
  private seq = Date.now()
  private switched = false
  private shared: SharedPayload | null = null
  private shareId: string | null = null
  private error: RemoteHostError | null = null
  private fetchedAt: number | null = null
  private pluginKey: string | null = null
  private refreshInFlight: { seq: number; done: Promise<void> } | null = null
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
    return this.shared?.snapshot ?? null
  }

  get allTime(): AllTimeStatsPayload | null {
    return this.shared?.allTime ?? null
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
      status: !this.isRemote ? 'local' : this.error ? 'error' : this.shared ? 'ok' : 'connecting',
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
    this.shared = null
    this.shareId = null
    this.error = null
    this.fetchedAt = null
    this.pluginKey = null
  }

  /** Returns true when the selected host is no longer paired and the view fell back to this machine. */
  async loadOptions(): Promise<boolean> {
    let next: HostOption[] | null
    try {
      next = parseHostOptions(await this.run(['environment', 'list', '--json'], this.abort.signal, CLI_TIMEOUT_MS))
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

  async refresh(): Promise<void> {
    if (!this.isRemote || this.abort.signal.aborted) return
    if (this.refreshInFlight?.seq !== this.seq) {
      this.refreshInFlight = { seq: this.seq, done: this.fetchShared(this.seq) }
    }
    const entry = this.refreshInFlight
    await entry.done
    if (this.refreshInFlight === entry) this.refreshInFlight = null
  }

  private async fetchShared(seq: number): Promise<void> {
    try {
      const { id, payload } = await this.readShare(seq)
      if (seq !== this.seq) return
      if (id !== this.shareId) {
        const { live } = payload.snapshot
        this.shared = {
          ...payload,
          snapshot: {
            ...payload.snapshot,
            live: {
              ...live,
              agents: withoutTerminalIds(live.agents),
              subagents: withoutTerminalIds(live.subagents ?? [])
            }
          }
        }
        this.shareId = id
        this.fetchedAt = Date.now()
      } else if (Date.now() - (this.fetchedAt ?? 0) > REMOTE_STALE_MS) {
        throw new RemoteHostError('no-data', 'The host stopped sharing its usage')
      }
      this.error = null
    } catch (err) {
      if (seq !== this.seq) return
      // The plugin may have been reinstalled under another key; look it up again next time.
      this.pluginKey = null
      this.error = toRemoteHostError(err)
    }
    if (!this.abort.signal.aborted) this.onChange()
  }

  private async readShare(seq: number): Promise<{ id: string; payload: SharedPayload }> {
    const target = ['--environment', this.selectedId ?? '', '--json']
    const keys = this.pluginKey
      ? [this.pluginKey]
      : resolveRemotePluginKeys(await this.exec(['plugin', 'list', ...target]))
    for (const key of keys) {
      const share = decodeShare(readLogLines(await this.exec(['plugin', 'logs', key, ...target])))
      if (!share) continue
      if (seq === this.seq) this.pluginKey = key
      return share
    }
    throw new RemoteHostError('no-data', `${keys.join(', ')} shares no usage`)
  }

  /** The panel's 1s poll of one session, answered from the last shared dashboard. */
  pollLiveAgent(sessionKey: string): LiveAgentPollResult {
    const snap = this.current
    const cards = snap ? [...snap.live.agents, ...snap.live.subagents] : []
    return {
      generatedAt: snap?.generatedAt ?? Date.now(),
      agent: cards.find((card) => card.sessionKey === sessionKey) ?? null
    }
  }

  private async exec(args: readonly string[]): Promise<unknown> {
    const payload = await this.run(args, this.abort.signal, CLI_TIMEOUT_MS)
    if (isOrcaCliErrorPayload(payload)) throw payload
    return payload
  }

  dispose(): void {
    this.abort.abort()
  }
}
