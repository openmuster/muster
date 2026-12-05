import { hopsOf, WAKE_REFUSED, WAKE_SKIPPED, type Caller } from '../model.ts'
import { append, toEvent } from '../store/log.ts'
import { mintCause } from './causes.ts'
import type { Context } from './context.ts'
import { cursorOwner } from './reads.ts'

/**
 * Where a watcher stands with the events above its cursor: those it has delivered, and those it is
 * trying, with how many tries they have had and when the next is due. Bookkeeping like cursors and
 * leases: not in the log, and pruned as the cursor passes.
 */
export type Delivery = { seq: number; lane: string; attempts: number; retryAt: number; done: boolean }

/** The lease a watcher's host holds: each write below checks it, so a host that lost it records nothing. */
export type Fence = { name: string; holder: string; epoch: number }

const holds = (c: Context, fence: Fence) => c.db.raw.prepare('select 1 from leases where name = ? and holder = ? and epoch = ?').get(fence.name, fence.holder, fence.epoch) !== undefined

/** The rows above `after`, and the board's clock, which every deadline here is measured on. */
export function read(c: Context, request: { watcher: string; after: number }): { rows: Delivery[]; now: number } {
  const rows = c.db.raw.prepare('select seq, lane, attempts, retry_at as retryAt, done from deliveries where watcher = ? and seq > ? order by seq').all(request.watcher, request.after) as (Omit<Delivery, 'done'> & { done: number })[]
  return { rows: rows.map((row) => ({ ...row, done: row.done === 1 })), now: c.now().getTime() }
}

/** How many times a watcher tries one event before it gives up on it and says so on its thread. */
export const DELIVERY_ATTEMPTS = 5

/** The first wait before a failed event is tried again; each try after doubles it. */
export const RETRY_FIRST = 10_000
/** The longest wait between two tries of one event. */
export const RETRY_MOST = 10 * 60_000

/** How long after its `attempts`-th try an event may be tried again: 10s, 20s, 40s... up to ten minutes. */
export const retryDelay = (attempts: number) => Math.min(RETRY_MOST, RETRY_FIRST * 2 ** (attempts - 1))

/**
 * Counts a try before it is made, and says when the next may be: so a run that takes its host down with
 * it still counts, and a crash can't retry one event for ever.
 */
export function begin(c: Context, request: { watcher: string; seq: number; lane: string; fence: Fence }): { held: false } | { held: true; attempts: number } {
  return c.db.write(() => {
    if (!holds(c, request.fence)) return { held: false as const }
    const was = c.db.raw.prepare('select attempts from deliveries where watcher = ? and seq = ?').get(request.watcher, request.seq) as { attempts: number } | undefined
    const attempts = (was?.attempts ?? 0) + 1
    c.db.raw
      .prepare('insert into deliveries (watcher, seq, lane, attempts, retry_at, done) values (?, ?, ?, ?, ?, 0) on conflict (watcher, seq) do update set attempts = excluded.attempts, retry_at = excluded.retry_at')
      .run(request.watcher, request.seq, request.lane, attempts, c.now().getTime() + retryDelay(attempts))
    return { held: true as const, attempts }
  })
}

/** Marks events delivered, or never to be: one a watcher gave up on, its note about it, events a later one stood for. */
export function finish(c: Context, request: { watcher: string; seqs: number[]; fence: Fence }): { held: boolean } {
  return c.db.write(() => {
    if (!holds(c, request.fence)) return { held: false }
    const mark = c.db.raw.prepare("insert into deliveries (watcher, seq, lane, attempts, retry_at, done) values (?, ?, '', 0, 0, 1) on conflict (watcher, seq) do update set done = 1")
    for (const seq of request.seqs) mark.run(request.watcher, seq)
    return { held: true }
  })
}

/** Moves the watcher's cursor up to `to`, everything at or below it delivered, and forgets the rows it passed. */
export function advance(c: Context, caller: Caller, request: { watcher: string; to: number; fence: Fence }): { held: boolean } {
  return c.db.write(() => {
    if (!holds(c, request.fence)) return { held: false }
    c.db.raw
      .prepare('insert into cursors (name, profile, seq) values (?, ?, ?) on conflict (name, profile) do update set seq = max(seq, excluded.seq)')
      .run(`watch:${request.watcher}`, cursorOwner(caller), request.to)
    c.db.raw.prepare('delete from deliveries where watcher = ? and seq <= ?').run(request.watcher, request.to)
    return { held: true }
  })
}

/** What refused to wake for an event that was past the hop limit. */
export type Waker = 'watcher' | 'hook' | 'workflow'

/**
 * Records, once, that a watcher, hook or workflow did not wake for an event because it was more than
 * `limit` hops from a person: a `wake.refused` event by the board in the refused event's thread, carrying
 * the refused event's seq and hops. Its own cause is the refused event, one hop on, so it is past the limit
 * too; and no waker wakes for a `wake.refused` at all. A second call for the same waker and event (a host
 * that crashed before marking the event delivered) records nothing more.
 */
export function refuse(c: Context, request: { waker: Waker; name: string; seq: number; limit: number }): { recorded: boolean } {
  return c.db.write(() => {
    const key = `board\nwake.refused:${request.waker}:${request.name}:${request.seq}`
    if (c.db.raw.prepare('select 1 from idempotency where key = ?').get(key)) return { recorded: false }
    const row = c.db.raw.prepare('select * from events where seq = ?').get(request.seq) as Parameters<typeof toEvent>[0] | undefined
    if (!row) return { recorded: false }
    const event = toEvent(row)
    const hops = hopsOf(event)
    append(
      c.db,
      {
        type: WAKE_REFUSED,
        by: { principal: 'board', profile: null },
        channel: event.channel,
        thread: event.thread,
        data: { [request.waker]: request.name, seq: event.seq, hops, limit: request.limit, cause: { seq: event.seq, hops: hops + 1 }, idem: { key, fingerprint: '', answer: null } },
      },
      c.now().toISOString(),
    )
    return { recorded: true }
  })
}

/** What a triage said about a wake it skipped, as the `wake.skipped` event carries it. */
export type Skipped = { name: string; seq: number; count: number; last: number; priority: string; reason: string; label?: string; model: string; usage: { input: number; output: number } }

/**
 * Records, once, that a watcher's triage chose not to wake it for an event (or a batch, standing on its oldest
 * event): a `wake.skipped` event by the board in that event's thread, with what the model said and the tokens
 * it used, so a person can see what was filtered. Its cause is the event, one hop on; no waker wakes for a
 * `wake.skipped`. A second call for the same watcher and event records nothing more.
 */
export function skip(c: Context, request: Skipped): { recorded: boolean } {
  return c.db.write(() => {
    const key = `board\nwake.skipped:watcher:${request.name}:${request.seq}`
    if (c.db.raw.prepare('select 1 from idempotency where key = ?').get(key)) return { recorded: false }
    const row = c.db.raw.prepare('select * from events where seq = ?').get(request.seq) as Parameters<typeof toEvent>[0] | undefined
    if (!row) return { recorded: false }
    const event = toEvent(row)
    const hops = hopsOf(event)
    append(
      c.db,
      {
        type: WAKE_SKIPPED,
        by: { principal: 'board', profile: null },
        channel: event.channel,
        thread: event.thread,
        data: {
          watcher: request.name,
          seq: event.seq,
          count: request.count,
          last: request.last,
          triage: { priority: request.priority, reason: request.reason.slice(0, 500), ...(request.label !== undefined ? { label: request.label } : {}), model: request.model, tokens: request.usage },
          cause: { seq: event.seq, hops: hops + 1 },
          idem: { key, fingerprint: '', answer: null },
        },
      },
      c.now().toISOString(),
    )
    return { recorded: true }
  })
}

/** A cause handle for a run that event `seq` woke, made with the board's own key. Nothing is written. */
export function cause(c: Context, request: { seq: number }): { cause: string } {
  if (!c.causeKey || !Number.isSafeInteger(request.seq) || request.seq < 1) throw new Error('A cause handle is made where the board is, for an event in its log.')
  return { cause: mintCause(c.causeKey(), request.seq, c.now().getTime()) }
}
