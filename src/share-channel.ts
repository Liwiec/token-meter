import crypto from 'node:crypto'
import zlib from 'node:zlib'
import type { AllTimeStatsPayload, DashboardSnapshot } from './protocol'

/**
 * Orca lets a paired computer read an installed plugin's log, but call only development plugins.
 * So the host prints its dashboard to its own log, and paired computers read it from there.
 */
export interface SharedPayload {
  snapshot: DashboardSnapshot
  /** Null until the host has built its all-time archive. */
  allTime: AllTimeStatsPayload | null
}

export const SHARE_INTERVAL_MS = 15_000
/** An unchanged dashboard is still printed this often, so readers can tell an idle host from a stopped one. */
export const SHARE_HEARTBEAT_MS = 60_000

const PREFIX = 'tm1:'
/** Lines Orca keeps per plugin. */
const LOG_RING_LINES = 200
/** Every print fills the same share of the ring, so it holds two prints and a read stays small. */
const LINES_PER_PRINT = 90
/** Messages repeated after each print, which would otherwise push them out within a minute. */
const KEPT_MESSAGES = 10
const MAX_JSON_BYTES = 16 * 1024 * 1024

export function encodeShare(payload: SharedPayload, id: string): string[] {
  const data = zlib
    .brotliCompressSync(JSON.stringify(payload), { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } })
    .toString('base64')
  const size = Math.ceil(data.length / LINES_PER_PRINT)
  return Array.from(
    { length: LINES_PER_PRINT },
    (_, i) => `${PREFIX}${id}:${i}:${data.slice(i * size, (i + 1) * size)}`
  )
}

/** Returns the newest print whose lines are all present; the last one may still be arriving. */
export function decodeShare(lines: readonly string[]): { id: string; payload: SharedPayload } | null {
  const prints = new Map<string, Map<number, string>>()
  for (const line of lines) {
    const match = /^tm1:([^:]+):(\d+):(.*)$/.exec(line)
    if (!match) continue
    const parts = prints.get(match[1]) ?? new Map<number, string>()
    prints.set(match[1], parts.set(Number(match[2]), match[3]))
  }
  for (const [id, parts] of [...prints].reverse()) {
    if (parts.size !== LINES_PER_PRINT) continue
    const data = Array.from({ length: LINES_PER_PRINT }, (_, i) => parts.get(i) ?? '').join('')
    const json = zlib.brotliDecompressSync(Buffer.from(data, 'base64'), { maxOutputLength: MAX_JSON_BYTES })
    return { id, payload: JSON.parse(json.toString('utf8')) as SharedPayload }
  }
  return null
}

export class SharePublisher {
  private readonly write: (line: string) => void
  private messages: string[] = []
  private lastHash: string | null = null
  private lastAt = 0

  constructor(write: (line: string) => void) {
    this.write = write
  }

  /** Logs a normal message and keeps it readable between prints. */
  log(message: string): void {
    this.messages = [...this.messages, `${new Date().toISOString()} ${message}`].slice(-KEPT_MESSAGES)
    this.write(message)
  }

  publish(payload: SharedPayload, now = Date.now()): void {
    const content = JSON.stringify([{ ...payload.snapshot, generatedAt: 0 }, payload.allTime])
    const hash = crypto.createHash('sha256').update(content).digest('hex')
    if (hash === this.lastHash && now - this.lastAt < SHARE_HEARTBEAT_MS) return
    for (const line of encodeShare(payload, now.toString(36))) this.write(line)
    for (const message of this.messages) this.write(message)
    this.lastHash = hash
    this.lastAt = now
  }

  /** Pushes earlier prints out of the log once sharing is switched off. */
  clear(): void {
    if (this.lastHash === null) return
    this.lastHash = null
    for (let i = this.messages.length; i < LOG_RING_LINES; i++) this.write('')
    for (const message of this.messages) this.write(message)
  }
}
