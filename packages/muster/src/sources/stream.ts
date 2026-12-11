import { createHash, randomBytes } from 'node:crypto'
import { Failure } from '../failure.ts'
import { lookAfter, sleep } from './exec.ts'
import { atPath, pageHeaders, shownUrl } from './page.ts'
import { SseParser } from './sse.ts'
import type { SourceApi, SourceItem, SourceTo } from './source.ts'

/**
 * `source.stream()`: a connection held open to a server that sends events, Server-Sent Events over http(s) or text
 * messages over a WebSocket, each event an item as it comes. A connection that drops is no item: it is opened again
 * after a pause, and an SSE stream is sent `Last-Event-ID`, the last ID it gave, kept on the board as the cursor.
 */

/** What `source.stream()` takes. */
export type StreamSourceOptions = {
  to: SourceTo
  /** The most items it writes in any minute, 1 to 10,000. Default 60. An event dropped over it is not written later. */
  perMinute?: number
  /** False keeps it declared and runs it nowhere. Default true. */
  enabled?: boolean
  /** The machine it runs on, by host name, as for `source.custom()`. */
  on?: string
  /**
   * The stream: an http or https URL that answers `text/event-stream`, or a ws or wss URL of a WebSocket, with no
   * user name or password in it. Only its origin and path are written anywhere: its query is sent, never shown.
   */
  url: string
  /**
   * Headers sent with each connection, such as `{ authorization: 'Bearer ${EVENTS_TOKEN}' }`. A `${NAME}` is read
   * from the environment at each connection, and each name in one must be in `env`. They go to the stream's own
   * origin only: a connection follows no redirect to another.
   */
  headers?: Record<string, string>
  /** The environment variables its headers may name with `${NAME}`. Nothing else is read. */
  env?: string[]
  /** For an event whose data is JSON: a dotted path to the object to read, `'payload'`, `'data.0'`. Default the whole. */
  path?: string
  /** A dotted path, in that object, to what tells events apart: written once per key. Default its `id`, if it has one. */
  key?: string
  /** A dotted path, in that object, to the item's title. Default its `title`, if it has one. */
  title?: string
}

/** A stream source's options, checked: its URL, its headers as written and the names they read, and where to read an event's JSON. */
export type CheckedStream = { name: string; url: string; headers: Readonly<Record<string, string>>; env: readonly string[]; path: string | null; key: string | null; title: string | null }

/** The most one event may carry, its data in bytes: a bigger one is skipped, and the log says so. */
export const EVENT_MAX = 64 * 1024
/** How many WebSocket messages may wait to be written. A WebSocket can't be paused: past this, a message is dropped and said in the log. */
export const QUEUE_MAX = 100
/** The most text WebSocket messages waiting to be written may hold together, in characters: past this, too, a message is dropped. */
export const QUEUE_BYTES = 1024 * 1024
/**
 * How long a connection has to be answered, before it counts as failed. After that no timer of ours ends it, though
 * fetch may cut an SSE body that stays silent for minutes: that is a drop, and it connects again.
 */
const CONNECT_TIMEOUT = 30_000
/** The pause before a dropped connection is opened again, unless the stream's `retry:` says another. */
const RETRY = 3000
/** The least and most a stream's `retry:` may ask for: a stream can't make a source hammer its server, or never come back. */
export const RETRY_MIN = 1000
export const RETRY_MAX = 10 * 60_000
/** How long a connection must stay open, if it delivers nothing, for it to count as working: as the host's SOURCE_STEADY. */
const STEADY = 60_000
/** The longest last event ID kept and sent back: it is the server's, and goes in a header. */
const ID_MAX = 1024
const TITLE_MAX = 200
const BODY_MAX = 4000
const REDIRECTS_MAX = 5

/** What a stream source keeps: which stream, hashed, and the last event ID it gave. */
type Cursor = { stream: string; id: string }

const hash = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 32)

/** A failure with a short code, which its `source.failing` event says: `status`, `network`, `protocol`, `redirect` or `env`. */
const failed = (code: string, message: string) => Object.assign(new Error(message), { code })

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
const DOTTED = /^[^.]+(\.[^.]+)*$/

/** Checks `source.stream()`'s own options when `board()` is called. */
export function checkStream(name: string, given: Record<string, unknown>, fail: (why: string) => Failure, where: string): CheckedStream {
  const what = `of source "${name}" in ${where}`
  let url: URL | null = null
  try {
    url = typeof given.url === 'string' ? new URL(given.url) : null
  } catch {
    url = null
  }
  if (url === null || !['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) throw fail(`"url" ${what} is the stream: an http or https URL that sends text/event-stream, or a ws or wss URL, such as 'https://example.com/events'.`)
  if (url.username || url.password) throw fail(`"url" ${what} has a user name or password in it: send them in "headers", with the secret named by \${NAME} and listed in "env".`)
  if ((url.protocol === 'ws:' || url.protocol === 'wss:') && typeof globalThis.WebSocket !== 'function') throw fail(`"url" ${what} is a WebSocket, and this Node has no WebSocket. Use Node 22 or later.`)
  for (const field of ['path', 'key', 'title'] as const) {
    if (given[field] !== undefined && (typeof given[field] !== 'string' || !DOTTED.test(given[field]))) throw fail(`"${field}" ${what} is a dotted path into an event's JSON: 'payload', 'data.id'.`)
  }
  const env = given.env ?? []
  if (!Array.isArray(env) || !env.every((each) => typeof each === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(each))) throw fail(`"env" ${what} is a list of environment variable names its headers may read.`)
  const headers = given.headers ?? {}
  if (headers === null || typeof headers !== 'object' || Array.isArray(headers)) throw fail(`"headers" ${what} is an object of header names and text: { authorization: 'Bearer \${EVENTS_TOKEN}' }.`)
  const kept: Record<string, string> = {}
  for (const [header, value] of Object.entries(headers as Record<string, unknown>)) {
    if (!HEADER_NAME.test(header)) throw fail(`"${header}" in "headers" ${what} isn't a header name.`)
    // The value is never said: it may be a secret written out.
    if (typeof value !== 'string' || /[\r\n\0]/.test(value)) throw fail(`The header "${header}" ${what} is text on one line.`)
    for (const [, variable] of value.matchAll(/\$\{([^}]*)\}/g)) {
      if (!(env as string[]).includes(variable!)) throw fail(`The header "${header}" ${what} reads \${${variable}}, which isn't in "env": list each name it reads there.`)
    }
    kept[header.toLowerCase()] = value
  }
  return { name, url: url.href, headers: Object.freeze(kept), env: Object.freeze([...(env as string[])]), path: (given.path as string | undefined) ?? null, key: (given.key as string | undefined) ?? null, title: (given.title as string | undefined) ?? null }
}

/** A stream's `retry:`, within bounds: never sooner than `min`, never later than 10 minutes. */
export const retryWithin = (ms: number, min = RETRY_MIN) => Math.min(RETRY_MAX, Math.max(min, ms))

/** Text on one line, whitespace collapsed. */
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim()
const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`)

/** A string or number at a dotted path, as text; undefined for anything else. */
function textAt(object: Record<string, unknown>, path: string): string | undefined {
  const value = atPath(object, path)
  if (typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

/**
 * The item an event is. Its key is the SSE `id:` it gave itself, else the `key` field of its JSON, else its data
 * hashed with `seq`, this event's own place in this run, so an event that comes twice is written twice. Data that is
 * JSON is read at `path`, its title from `title`; any other data is a plain line, its first line the title. Never
 * the JSON spread whole: labels and the like are the board's, not the server's. Null for an event with no data, and
 * a reason for one to skip.
 */
export function streamItem(spec: Pick<CheckedStream, 'path' | 'key' | 'title'>, data: string, id: string | null, seq: string): SourceItem | { skip: string } | null {
  const text = data.trim()
  if (text === '') return null
  let parsed: unknown = undefined
  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = undefined
    }
  }
  let object: Record<string, unknown> | null = null
  if (parsed !== undefined) {
    const at = spec.path === null ? parsed : atPath(parsed, spec.path)
    if (at === undefined) return { skip: `an event with nothing at "${spec.path}"` }
    if (at !== null && typeof at === 'object' && !Array.isArray(at)) object = at as Record<string, unknown>
  }
  const own = object ? textAt(object, spec.key ?? 'id') : undefined
  const key = id !== null && id !== '' ? `id:${id}` : own !== undefined && own !== '' ? `key:${own}` : `at:${seq}:${hash(text)}`
  if (object) {
    const json = JSON.stringify(object, null, 2)
    const named = oneLine(textAt(object, spec.title ?? 'title') ?? '')
    const title = clip(named || oneLine(JSON.stringify(object)), TITLE_MAX)
    return { key, title, body: clip(json, BODY_MAX) }
  }
  const lines = text.split(/\r?\n/)
  const first = oneLine(lines[0]!)
  const title = clip(first, TITLE_MAX)
  return lines.length > 1 || title !== first ? { key, title, body: clip(text, BODY_MAX) } : { key, title }
}

/** One connection's run: whether it opened, whether it delivered anything, and a write that failed, which ends the source's run. */
type Conn = { opened: boolean; delivered: boolean; fatal: unknown; onOpen: () => void }
/** What lasts across connections: the last event ID, the pause a stream asked for, and the count that makes each key of its own. */
type Session = { lastId: string; retry: number; seq: number; nonce: string; print: string; badId: boolean }

/** What a connection's events do: write each, in turn, and move the cursor once each is done with. */
function deliverer(spec: CheckedStream, api: SourceApi, session: Session, conn: Conn) {
  return async (data: string | null, id: string | null, lastEventId: string | null) => {
    if (!conn.delivered) {
      conn.delivered = true
      api.working().catch((error: unknown) => api.log(`couldn't say it works again: ${(error as Error).message}`))
    }
    if (data === null) api.log(`skipped an event over ${EVENT_MAX / 1024} KiB`)
    else {
      const item = streamItem(spec, data, id, `${session.nonce}.${++session.seq}`)
      if (item !== null && 'skip' in item) api.log(`skipped ${item.skip}`)
      else if (item !== null) {
        try {
          await api.emit(item)
        } catch (error) {
          if (!(error instanceof Failure) || error.reason !== 'invalid_item') {
            conn.fatal = error
            throw error
          }
          api.log(`skipped an event: ${error.message}`)
        }
      }
    }
    // Past it, written, skipped or dropped: a reconnect never asks for it again.
    if (lastEventId !== null) await keepId(api, session, lastEventId)
  }
}

/** Keeps the stream's last event ID, to send back and on the board, when a header can carry it. */
async function keepId(api: SourceApi, session: Session, id: string) {
  if (id === session.lastId) return
  if (id.length > ID_MAX || /[^\x20-\x7e]/.test(id)) {
    // Said once a run: a stream that gives such IDs gives them on every event.
    if (session.badId) return
    session.badId = true
    api.log(`an event ID longer than ${ID_MAX} or with characters a header can't carry: not sent back on reconnect`)
    return
  }
  session.lastId = id
  await api.cursor.set({ stream: session.print, id } satisfies Cursor)
}

/** What a failed connection says: a coded failure, its words scrubbed of the headers' values. */
function connectFailure(error: unknown, secrets: string[]): Error {
  const scrub = (text: string) => secrets.reduce((said, secret) => said.split(secret).join('[REDACTED]'), text)
  const coded = (error as { code?: unknown }).code
  if (error instanceof Error && typeof coded === 'string' && /^[a-z]+$/.test(coded)) return failed(coded, scrub(error.message))
  const cause = (error as { cause?: { code?: unknown; message?: unknown } }).cause
  const why = typeof cause?.code === 'string' ? cause.code : typeof cause?.message === 'string' ? cause.message : (error as Error).message
  return failed('network', `couldn't be reached: ${scrub(String(why))}`)
}

/**
 * One SSE connection: connects, following redirects within the stream's own origin only, and reads events until
 * the stream ends or the source stops. Throws a coded failure when it couldn't connect; once connected, an end of
 * any kind is a drop, and it returns. A chunk's events are written before the next chunk is read: the server waits.
 */
async function sse(spec: CheckedStream, api: SourceApi, session: Session, conn: Conn, timing: Timing, from: NodeJS.ProcessEnv): Promise<void> {
  const { headers, secrets } = pageHeaders(spec, from)
  const sent: Record<string, string> = { ...headers, accept: 'text/event-stream', 'cache-control': 'no-store' }
  if (session.lastId !== '') sent['last-event-id'] = session.lastId
  const origin = new URL(spec.url).origin
  const own = new AbortController()
  const stop = () => own.abort()
  api.signal.addEventListener('abort', stop, { once: true })
  let late = false
  const timer = setTimeout(() => {
    late = true
    own.abort()
  }, timing.connectTimeout)
  const deliver = deliverer(spec, api, session, conn)
  try {
    let url = spec.url
    let response: Response
    for (let hop = 0; ; hop++) {
      response = await fetch(url, { headers: sent, signal: own.signal, redirect: 'manual' })
      if (response.status >= 300 && response.status < 400 && response.headers.has('location')) {
        await response.body?.cancel().catch(() => {})
        if (hop >= REDIRECTS_MAX) throw failed('redirect', `redirected more than ${REDIRECTS_MAX} times`)
        const next = new URL(response.headers.get('location')!, url)
        // Only the origin is said: the rest of where it pointed may hold a token.
        if (next.origin !== origin) throw failed('redirect', `redirected to ${next.protocol === 'http:' || next.protocol === 'https:' ? next.origin : `a ${next.protocol} URL`}, another origin, which a stream source doesn't follow`)
        url = next.href
        continue
      }
      break
    }
    clearTimeout(timer)
    if (response.status < 200 || response.status >= 300) {
      await response.body?.cancel().catch(() => {})
      throw failed('status', `answered ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`)
    }
    const type = (response.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
    if (type !== 'text/event-stream' || !response.body) {
      await response.body?.cancel().catch(() => {})
      throw failed('protocol', `answered ${type || 'no content type'}, not text/event-stream`)
    }
    conn.opened = true
    conn.onOpen()
    const reader = response.body.getReader()
    const parser = new SseParser(EVENT_MAX, session.lastId)
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      for (const event of parser.push(value)) await deliver(event.oversized ? null : event.data, event.id, event.lastEventId)
      // An ID on an event with no data moves the stream on too.
      if (parser.lastEventId !== session.lastId) await keepId(api, session, parser.lastEventId)
      if (parser.retry !== null) session.retry = parser.retry
    }
    api.log('the stream ended: connecting again')
  } catch (error) {
    if (api.signal.aborted) return
    if (conn.fatal !== null) throw conn.fatal
    if (late && !conn.opened) throw failed('network', `wasn't answered within ${Math.round(timing.connectTimeout / 1000)}s`)
    if (!conn.opened) throw connectFailure(error, secrets)
    api.log(`the connection dropped: ${connectFailure(error, secrets).message}`)
  } finally {
    clearTimeout(timer)
    api.signal.removeEventListener('abort', stop)
    own.abort()
  }
}

/** Node's WebSocket (undici's) takes headers for its handshake, from Node 22 on: the DOM's type doesn't say so. */
type WithHeaders = new (url: string, init: { headers: Record<string, string> }) => WebSocket

/**
 * One WebSocket connection, until it closes or the source stops. Each text message is an event; a binary one is
 * skipped and said, and so is one over `EVENT_MAX`, before it is kept. Messages are written one at a time, in order,
 * and a WebSocket can't be paused, so past `QUEUE_MAX` waiting, or `QUEUE_BYTES` between them, a message is dropped
 * and said. Its handshake follows no redirect, to anywhere.
 */
function websocket(spec: CheckedStream, api: SourceApi, session: Session, conn: Conn, timing: Timing, from: NodeJS.ProcessEnv): Promise<void> {
  const { headers, secrets } = pageHeaders(spec, from)
  return new Promise((resolve, reject) => {
    const deliver = deliverer(spec, api, session, conn)
    const ws = new (WebSocket as unknown as WithHeaders)(spec.url, { headers })
    ws.binaryType = 'arraybuffer'
    const queue: string[] = []
    let queued = 0
    let writing = false
    let ended: Error | null = null
    let closed = false
    let settled = false
    let overflow = 0
    let big = 0
    let binary = false
    const timer = setTimeout(() => end(failed('network', `wasn't answered within ${Math.round(timing.connectTimeout / 1000)}s`)), timing.connectTimeout)
    // A stop clears what waits, however the connection ended: nothing is written once the source stops.
    const onAbort = () => {
      queue.length = 0
      queued = 0
      end(null)
      settle()
    }
    // The first end of any kind: an error (Node 22 sends no close after a failed handshake), a close, a stop.
    function end(why: Error | null) {
      if (closed) return
      closed = true
      ended = why
      clearTimeout(timer)
      if (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN) ws.close()
      if (api.signal.aborted || conn.fatal !== null) {
        queue.length = 0
        queued = 0
      }
      settle()
    }
    function settle() {
      if (settled || writing || queue.length > 0 || !closed) return
      settled = true
      api.signal.removeEventListener('abort', onAbort)
      if (big > 1) api.log(`skipped ${big} events in all over ${EVENT_MAX / 1024} KiB`)
      if (overflow > 1) api.log(`dropped ${overflow} messages in all that came faster than they were written`)
      if (api.signal.aborted) return resolve()
      if (conn.fatal !== null) return reject(conn.fatal)
      if (!conn.opened) return reject(ended ?? failed('network', "couldn't connect"))
      api.log('the connection closed: connecting again')
      resolve()
    }
    const drain = async () => {
      if (writing) return
      writing = true
      while (queue.length > 0 && conn.fatal === null && !api.signal.aborted) {
        const data = queue.shift()!
        queued -= data.length
        await deliver(data, null, null).catch(() => {
          queue.length = 0
          queued = 0
          end(null)
        })
      }
      writing = false
      settle()
    }
    ws.addEventListener('open', () => {
      clearTimeout(timer)
      conn.opened = true
      conn.onOpen()
    })
    ws.addEventListener('message', (event: MessageEvent) => {
      if (closed) return
      if (typeof event.data !== 'string') {
        if (!binary) api.log('skipped a binary message: a stream source reads text messages only')
        binary = true
        return
      }
      // Its length first, which costs nothing and is never more than its bytes: then its bytes, near the cap only.
      const data = event.data
      if (data.length > EVENT_MAX || (data.length * 3 > EVENT_MAX && Buffer.byteLength(data) > EVENT_MAX)) {
        // Said at the first, and counted at the end: a server sending nothing else can't fill the log.
        if (++big === 1) api.log(`skipped an event over ${EVENT_MAX / 1024} KiB`)
        return
      }
      if (queue.length >= QUEUE_MAX || queued + data.length > QUEUE_BYTES) {
        overflow += 1
        if (overflow === 1) api.log('dropping messages that come faster than they are written')
        return
      }
      queue.push(data)
      queued += data.length
      void drain()
    })
    ws.addEventListener('error', (event) => {
      const message = (event as ErrorEvent).message || 'the connection failed'
      const scrub = (text: string) => secrets.reduce((said, secret) => said.split(secret).join('[REDACTED]'), text)
      end(failed('network', `couldn't connect: ${scrub(message)}`))
    })
    ws.addEventListener('close', () => end(null))
    api.signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** How long a stream source waits, and for what. Fixed but for tests. */
export type Timing = { retry: number; retryMin: number; steady: number; connectTimeout: number }

/**
 * What a stream source starts: a connection, held until it drops, then another after a pause. A connection that
 * fails says so, once an outage, and the pause grows while they keep failing, or keep dropping before they deliver
 * anything or stay up a minute. One that delivers, or stays up that long, says it works again. Only a write the
 * board refuses ends the run: the host starts it again.
 */
export function streamStart(spec: CheckedStream, options: { random?: () => number; from?: NodeJS.ProcessEnv; timing?: Partial<Timing> } = {}) {
  const timing: Timing = { retry: RETRY, retryMin: RETRY_MIN, steady: STEADY, connectTimeout: CONNECT_TIMEOUT, ...options.timing }
  const random = options.random ?? Math.random
  const from = options.from ?? process.env
  const isWs = spec.url.startsWith('ws:') || spec.url.startsWith('wss:')
  return async (api: SourceApi): Promise<void> => {
    const print = hash(spec.url)
    const before = (await api.cursor.get()) as Cursor | null
    const lastId = before !== null && typeof before === 'object' && before.stream === print && typeof before.id === 'string' ? before.id : ''
    const session: Session = { lastId, retry: timing.retry, seq: 0, nonce: `${Date.now().toString(36)}.${randomBytes(3).toString('hex')}`, print, badId: false }
    let strikes = 0
    while (!api.signal.aborted) {
      let steady: NodeJS.Timeout | null = null
      let stayed = false
      const conn: Conn = {
        opened: false,
        delivered: false,
        fatal: null,
        onOpen: () => {
          steady = setTimeout(() => {
            stayed = true
            api.working().catch(() => {})
          }, timing.steady)
        },
      }
      try {
        await (isWs ? websocket : sse)(spec, api, session, conn, timing, from)
        if (conn.delivered || stayed) strikes = 0
        else strikes += 1
      } catch (error) {
        if (api.signal.aborted) break
        if (conn.fatal !== null) throw conn.fatal
        strikes += 1
        await api.failing(error)
      } finally {
        if (steady) clearTimeout(steady)
      }
      await sleep(lookAfter(retryWithin(session.retry, timing.retryMin), strikes, random), api.signal)
    }
  }
}

/** The stream as `mu sources` and `mu doctor` read it: its origin and path, and the names its headers read. */
export const declaredStream = (spec: CheckedStream) => Object.freeze({ url: shownUrl(spec.url), env: spec.env })

