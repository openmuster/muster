import type { Filter, FeedEvent } from '../core/reads.ts'
import { Failure } from '../failure.ts'
import type { Board } from '../handle.ts'

/**
 * The MCP Events extension (`io.modelcontextprotocol/events`, SEP-3415) over the board's log.
 *
 * Every change on a board is already one event in one ordered log, with its place as a cursor, so the extension
 * is a view of what `mu tail` and `mu wait` read: the same filters, through the same handle, under the same
 * token. A client polls (`events/poll`) or keeps a stream open (`events/stream`). Webhook delivery is not
 * offered: the board's own outgoing webhooks, declared in a board module, do that job.
 */

export const EXT_EVENTS = 'io.modelcontextprotocol/events'

/** Error codes the extension defines. */
export const EventError = { NotFound: -32023, Forbidden: -32024, ResourceExhausted: -32025, InvalidParams: -32602, Internal: -32603 } as const

/** Thrown for a request the extension refuses, with its code. */
export class EventsRefusal extends Error {
  readonly code: number
  constructor(code: number, message: string) {
    super(message)
    this.code = code
  }
}

const FILTERS = {
  channel: { type: 'string', description: 'A channel, or every channel under one when it ends in "/" (db/).' },
  re: { type: 'integer', minimum: 1, description: 'One thread, by the ID of its first message.' },
  by: { type: 'string', description: 'Only what one actor did, by its ID as `mu actors` prints it.' },
  mentions: { type: 'string', description: 'Only messages that mention this handle.' },
  text: { type: 'string', description: 'Only messages whose text contains these words.' },
  labels: { type: 'array', items: { type: 'string' }, description: 'Labels the thread must have: a key, key=value, or key=a|b.' },
  root: { type: 'boolean', description: "Only what is about a thread's first message: replies are left out." },
  kinds: { type: 'array', items: { type: 'string' }, description: 'For task.blocked: hold kinds to keep (needs_input), or to drop (!backlog).' },
} as const

const PAYLOAD = {
  type: 'object',
  description: 'The board event as `mu tail --json` prints it: seq, at, type, by, channel, thread and data; a message event also has the message, a task event the task.',
  properties: { seq: { type: 'integer' }, at: { type: 'string' }, type: { type: 'string' }, by: { type: 'object' }, channel: { type: ['string', 'null'] }, thread: { type: ['integer', 'null'] }, data: { type: 'object' } },
  required: ['seq', 'at', 'type', 'by', 'data'],
}

type EventType = { name: string; description: string; types?: string[]; anyType?: true }

/** What a client can subscribe to. Each takes the filters `mu tail` takes. */
const TYPES: EventType[] = [
  { name: 'board.event', description: 'Every change on the board the caller may read. `types` narrows it, as `mu tail --type` does: a type ending in "." takes every type under it (task.).', anyType: true },
  { name: 'message.posted', description: 'A message was posted: a new thread or a reply.', types: ['message.posted'] },
  { name: 'task.changed', description: 'A task changed state or holder: created, claimed, blocked, completed, failed and the rest. `data.type` says which.', types: ['task.'] },
]

export function eventCatalog() {
  return TYPES.map((type) => ({
    name: type.name,
    description: type.description,
    delivery: ['poll', 'push'],
    inputSchema: { type: 'object', properties: type.anyType ? { ...FILTERS, types: { type: 'array', items: { type: 'string' }, description: 'Event types to keep: task.completed, or task. for every task event.' } } : FILTERS, additionalProperties: false },
    payloadSchema: PAYLOAD,
  }))
}

/** A subscription's filter, from its event name and arguments, refused when either isn't one the board knows. */
export function filterFor(name: unknown, args: unknown): Filter {
  const type = TYPES.find((each) => each.name === name)
  if (!type) throw new EventsRefusal(EventError.NotFound, `No event "${String(name)}". events/list names those there are.`)
  const given = args === undefined || args === null ? {} : args
  if (typeof given !== 'object' || Array.isArray(given)) throw new EventsRefusal(EventError.InvalidParams, '"arguments" is an object.')
  const filter: Filter = {}
  for (const [key, value] of Object.entries(given as Record<string, unknown>)) {
    const bad = (what: string) => new EventsRefusal(EventError.InvalidParams, `"${key}" is ${what}.`)
    if (key === 'channel' || key === 'by' || key === 'mentions' || key === 'text') {
      if (typeof value !== 'string' || !value) throw bad('a string')
      filter[key] = value
    } else if (key === 're') {
      if (!Number.isInteger(value) || (value as number) < 1) throw bad('a message ID, a whole number')
      filter.re = value as number
    } else if (key === 'root') {
      if (typeof value !== 'boolean') throw bad('true or false')
      if (value) filter.root = true
    } else if (key === 'labels' || key === 'kinds' || (key === 'types' && type.anyType)) {
      if (!Array.isArray(value) || !value.every((item) => typeof item === 'string' && item)) throw bad('a list of strings')
      if (value.length) filter[key] = value as string[]
    } else {
      throw new EventsRefusal(EventError.InvalidParams, `"${key}" isn't an argument of ${type.name}.`)
    }
  }
  if (type.types) filter.types = type.types
  return filter
}

/** A cursor as the client holds it: the board's place in its log, as a string. `null` means from now. */
function cursorOf(value: unknown): number | null {
  if (value === undefined || value === null) return null
  if (typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value)) return Number(value)
  throw new EventsRefusal(EventError.InvalidParams, '"cursor" is one this server gave, or null for from now.')
}

/** A board event as an occurrence of the event a client subscribed to. */
export function occurrence(name: string, event: FeedEvent) {
  return { eventId: String(event.seq), name, timestamp: event.at, data: event }
}

/** A refusal from the board, as the code the extension gives it. */
export function refusalOf(error: unknown): EventsRefusal {
  if (error instanceof EventsRefusal) return error
  if (error instanceof Failure) {
    if (error.reason === 'forbidden' || error.reason === 'unauthorized') return new EventsRefusal(EventError.Forbidden, error.message)
    if (error.exit === 2 || error.reason === 'not_found') return new EventsRefusal(EventError.InvalidParams, error.message)
    return new EventsRefusal(EventError.Internal, error.message)
  }
  return new EventsRefusal(EventError.Internal, error instanceof Error ? error.message : String(error))
}

export type Page = { events: ReturnType<typeof occurrence>[]; cursor: string; truncated: boolean; hasMore: boolean }

/**
 * One read of the log for a subscription: what matched after its cursor, and where to read on from. A cursor
 * past the end of the log is one this board never gave (the board was restored from a backup, or is another),
 * so the read starts again from now and says events may have been missed. One below a compacted board's floor
 * reads on from the floor, and says so too.
 */
export async function readPage(team: Board, request: { name?: unknown; arguments?: unknown; cursor?: unknown; maxAgeMs?: unknown; maxEvents?: unknown }, now: number): Promise<Page> {
  const filter = filterFor(request.name, request.arguments)
  const name = request.name as string
  const asked = cursorOf(request.cursor)
  const maxEvents = request.maxEvents === undefined ? 100 : request.maxEvents
  if (!Number.isInteger(maxEvents) || (maxEvents as number) < 1) throw new EventsRefusal(EventError.InvalidParams, '"maxEvents" is a whole number of at least 1.')
  const limit = Math.min(maxEvents as number, 200)
  if (request.maxAgeMs !== undefined && (!Number.isInteger(request.maxAgeMs) || (request.maxAgeMs as number) < 0)) throw new EventsRefusal(EventError.InvalidParams, '"maxAgeMs" is a whole number of milliseconds.')
  const head = await team.head()
  if (asked === null) return { events: [], cursor: String(head), truncated: false, hasMore: false }
  if (asked > head) return { events: [], cursor: String(head), truncated: true, hasMore: false }
  // A cursor below a compacted board's floor: the events after it up to the floor are gone, so the read goes on
  // from the floor and says events may have been missed.
  let missed = false
  const page = await team.events({ after: asked, filter, limit }).catch(async (error: unknown) => {
    const floor = error instanceof Failure && error.reason === 'cursor_compacted' ? (error.data as { floor?: unknown } | undefined)?.floor : undefined
    if (typeof floor !== 'number') throw error
    missed = true
    return team.events({ after: floor, filter, limit })
  })
  // A replay floor: nothing older than maxAgeMs, though the cursor still moves past it.
  const floor = request.maxAgeMs === undefined ? null : now - (request.maxAgeMs as number)
  const kept = floor === null ? page.events : page.events.filter((event) => Date.parse(event.at) >= floor)
  return { events: kept.map((event) => occurrence(name, event)), cursor: String(page.cursor), truncated: missed, hasMore: page.events.length === limit }
}

const SUBSCRIPTION = 'io.modelcontextprotocol/subscriptionId'

/** The heartbeat a stream is granted: what the client asked for, within 5 seconds and a minute, 30 seconds if it asked nothing. */
function heartbeatOf(asked: unknown): number {
  if (asked === undefined) return 30_000
  if (!Number.isInteger(asked) || (asked as number) < 1) throw new EventsRefusal(EventError.InvalidParams, '"heartbeatMs" is a whole number of milliseconds.')
  return Math.min(Math.max(asked as number, 5_000), 60_000)
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve()
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done)
  })

export type Notify = (message: { jsonrpc: '2.0'; method: string; params: Record<string, unknown> }) => void

/**
 * `events/stream`: a subscription held open, pushing each matching event as it is written, as `mu tail` follows
 * the log. It reads at most a second apart, and says it is still there when nothing happened for a heartbeat.
 * It ends when the client gives up (`signal`), or when the board refuses it a read: a token revoked, a channel it
 * may no longer read. A read that fails for any other reason is said and tried again.
 *
 * A request the stream can't start for is refused as an error before anything is sent. Otherwise the answer is
 * the stream's final frame, or null when the client gave up, since nobody is left to read it.
 */
export async function streamEvents(team: Board, request: { name?: unknown; arguments?: unknown; cursor?: unknown; maxAgeMs?: unknown; heartbeatMs?: unknown }, subscription: string | number, notify: Notify, signal: AbortSignal, now: () => number = Date.now): Promise<Record<string, unknown> | null> {
  const name = request.name as string
  filterFor(request.name, request.arguments)
  const heartbeatMs = heartbeatOf(request.heartbeatMs)
  const meta = { [SUBSCRIPTION]: subscription }
  const send = (method: string, params: Record<string, unknown>) => notify({ jsonrpc: '2.0', method, params: { ...params, _meta: meta } })
  // The first read places the stream: where it starts, and whether its cursor was one this board gave.
  const opening = await readPage(team, { ...request, cursor: request.cursor ?? null, maxEvents: 200 }, now())
  let cursor = opening.cursor
  send('notifications/events/active', { cursor: request.cursor === undefined || request.cursor === null ? cursor : opening.truncated ? cursor : String(request.cursor), truncated: opening.truncated, heartbeatMs })
  let pending = opening.events
  let more = opening.hasMore
  let quietSince = now()
  let pause = 100
  for (;;) {
    for (const event of pending) send('notifications/events/event', { ...event, cursor: event.eventId })
    if (pending.length) quietSince = now()
    if (signal.aborted) return null
    if (now() - quietSince >= heartbeatMs) {
      send('notifications/events/heartbeat', { cursor })
      quietSince = now()
    }
    pause = pending.length || more ? 0 : Math.min(Math.max(pause * 2, 100), 1000)
    await sleep(pause, signal)
    if (signal.aborted) return null
    try {
      const page = await readPage(team, { name, arguments: request.arguments, cursor, maxAgeMs: request.maxAgeMs, maxEvents: 200 }, now())
      pending = page.events
      more = page.hasMore
      cursor = page.cursor
    } catch (failure) {
      const refused = refusalOf(failure)
      if (refused.code !== EventError.Internal) {
        send('notifications/events/terminated', { error: { code: refused.code, message: refused.message } })
        return { _meta: meta }
      }
      send('notifications/events/error', { error: { code: refused.code, message: refused.message } })
      pending = []
      more = false
      pause = 1000
    }
  }
}
