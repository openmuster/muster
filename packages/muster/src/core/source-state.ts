import { misuse } from '../failure.ts'
import { append } from '../store/log.ts'
import { allowed, type Context } from './context.ts'
import type { Caller } from '../model.ts'

/**
 * Where each event source has got to, by its name: what its last good look saw, as the source keeps it (JSON), so
 * a restart, or another host taking its lease, carries on from there and the first look ever is the baseline. A
 * row in the board's own file. Bookkeeping: not in the log, and not in a checkpoint.
 */

/** The most a source keeps: a cursor is where it has got to, never what it saw. */
export const STATE_MAX = 1024 * 1024

/** What source `name` kept last, or null when it never kept anything. */
export function get(c: Context, name: string): unknown {
  const row = c.db.raw.prepare('select value from source_state where name = ?').get(name) as { value: string } | undefined
  return row ? (JSON.parse(row.value) as unknown) : null
}

/** Keeps `value` for source `name`, in place of what it kept before. */
export function set(c: Context, name: string, value: unknown, at: number): void {
  const text = JSON.stringify(value ?? null)
  if (text === undefined) throw misuse('invalid_source_state', `What source "${name}" keeps is JSON.`)
  if (Buffer.byteLength(text) > STATE_MAX) throw misuse('invalid_source_state', `What source "${name}" keeps is ${Buffer.byteLength(text)} bytes: at most ${STATE_MAX}. Keep where it has got to, not what it saw.`)
  c.db.write(() => c.db.raw.prepare('insert into source_state (name, value, at) values (?, ?, ?) on conflict (name) do update set value = excluded.value, at = excluded.at').run(name, text, at))
}

/** The most of a failure's own words kept: they are a command's or a service's, shown to people, never in the log. */
export const MESSAGE_KEPT = 400

/** A source failing now: since when, how many failures in a row, its code, and the last failure's words. */
export type Health = { since: string; looks: number; error: string; message: string; at: string }

const healthRow = (c: Context, name: string) => c.db.raw.prepare('select since, looks, error, message, at from source_health where name = ?').get(name) as { since: number; looks: number; error: string; message: string; at: number } | undefined

/** Whether source `name` is failing now, and how; null while it works. */
export function health(c: Context, name: string): Health | null {
  const row = healthRow(c, name)
  return row ? { since: new Date(row.since).toISOString(), looks: row.looks, error: row.error, message: row.message, at: new Date(row.at).toISOString() } : null
}

/** Who a source's health events are by, and where they go: the source itself, in its one channel. */
type Where = { name: string; channel: string }

/** The channel, made when the source writes there first: as a post makes it, by the same writer. */
function channelOf(c: Context, where: Where, at: string) {
  if (c.db.raw.prepare('select 1 from channels where path = ?').get(where.channel) !== undefined) return
  append(c.db, { type: 'channel.created', by: { principal: `source:${where.name}`, profile: null }, channel: where.channel, data: { path: where.channel, private: false } }, at)
}

/**
 * Notes a failure. The first in a row writes `source.failing` in the source's channel, with a short code, never the
 * failure's words; the rest only count, and keep their words here: one event an outage, however its words change.
 * One write, so two hosts can't both say it.
 */
export function failing(c: Context, where: Where, error: string, message: string): boolean {
  const now = c.now()
  return c.db.write(() => {
    const was = healthRow(c, where.name)
    const words = message.length > MESSAGE_KEPT ? `${message.slice(0, MESSAGE_KEPT - 1)}…` : message
    if (was) {
      c.db.raw.prepare('update source_health set looks = looks + 1, message = ?, at = ? where name = ?').run(words, now.getTime(), where.name)
      return false
    }
    c.db.raw.prepare('insert into source_health (name, since, looks, error, message, at) values (?, ?, 1, ?, ?, ?)').run(where.name, now.getTime(), error, words, now.getTime())
    channelOf(c, where, now.toISOString())
    append(c.db, { type: 'source.failing', by: { principal: `source:${where.name}`, profile: null }, channel: where.channel, data: { source: where.name, error, since: now.toISOString() } }, now.toISOString())
    return true
  })
}

/** Says that a source dropped `count` items over its `perMinute`, in its channel: the host writes at most one a minute. */
export function dropped(c: Context, where: Where, count: number, why: 'rate'): void {
  const at = c.now().toISOString()
  c.db.write(() => {
    channelOf(c, where, at)
    append(c.db, { type: 'source.dropped', by: { principal: `source:${where.name}`, profile: null }, channel: where.channel, data: { source: where.name, count, why } }, at)
  })
}

/** Notes that a source works: when it was failing, writes `source.recovered`, with how many failures and for how long. */
export function working(c: Context, where: Where): boolean {
  if (!healthRow(c, where.name)) return false
  const now = c.now()
  return c.db.write(() => {
    const was = healthRow(c, where.name)
    if (!was) return false
    c.db.raw.prepare('delete from source_health where name = ?').run(where.name)
    append(c.db, { type: 'source.recovered', by: { principal: `source:${where.name}`, profile: null }, channel: where.channel, data: { source: where.name, looks: was.looks, since: new Date(was.since).toISOString(), down: now.getTime() - was.since } }, now.toISOString())
    return true
  })
}

/** A source or inbound webhook as a host declares it to the board: where it writes and what it makes, nothing else. */
export type Declared = { name: string; kind: string; channel: string; creates: 'message' | 'task'; ready: boolean; for: string | null; enabled: boolean; auth: 'signature' | 'bearer' | null }

/** A declared source as `sourceList` gives it: whether a host runs it now, and how it is failing, by its code alone. */
export type Listed = Declared & { running: boolean; failing: { since: string; looks: number; error: string } | null }

type DeclaredRow = { name: string; kind: string; channel: string; creates: string; ready: number; assignee: string | null; enabled: number; auth: string | null }

const declaredOf = (row: DeclaredRow): Declared => ({ name: row.name, kind: row.kind, channel: row.channel, creates: row.creates as Declared['creates'], ready: row.ready === 1, for: row.assignee, enabled: row.enabled === 1, auth: row.auth as Declared['auth'] })

/**
 * Replaces the declared sources with the ones a host's module has: what a host starting on the module says. Nothing
 * is written when they are the same. True when they changed.
 */
export function declare(c: Context, sources: readonly Declared[]): boolean {
  const wanted = [...sources].sort((a, b) => (a.name < b.name ? -1 : 1))
  return c.db.write(() => {
    const had = (c.db.raw.prepare('select name, kind, channel, creates, ready, assignee, enabled, auth from source_declared order by name').all() as DeclaredRow[]).map(declaredOf)
    if (JSON.stringify(had) === JSON.stringify(wanted.map((each) => declaredOf(rowOf(each))))) return false
    c.db.raw.prepare('delete from source_declared').run()
    const insert = c.db.raw.prepare('insert into source_declared (name, kind, channel, creates, ready, assignee, enabled, auth, at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    const at = c.now().getTime()
    for (const each of wanted) {
      const row = rowOf(each)
      insert.run(row.name, row.kind, row.channel, row.creates, row.ready, row.assignee, row.enabled, row.auth, at)
    }
    return true
  })
}

const rowOf = (each: Declared): DeclaredRow => ({ name: each.name, kind: each.kind, channel: each.channel, creates: each.creates, ready: each.ready ? 1 : 0, assignee: each.for, enabled: each.enabled ? 1 : 0, auth: each.auth })

/**
 * The declared sources whose channel the caller may read, in name order: whether a host holds each one's lease now,
 * and, for one failing, since when, how many failures in a row and its short code. Never a failure's own words: they
 * are outside text, kept for the owner's `mu sources`.
 */
export function list(c: Context, caller: Caller): { sources: Listed[] } {
  const rows = c.db.raw.prepare('select name, kind, channel, creates, ready, assignee, enabled, auth from source_declared order by name').all() as DeclaredRow[]
  const now = c.now().getTime()
  const lease = c.db.raw.prepare('select expires from leases where name = ? and holder is not null')
  const sources = rows
    .map(declaredOf)
    .filter((each) => allowed(caller, each.channel, 'read'))
    .map((each): Listed => {
      const held = each.kind !== 'webhook' && each.enabled ? (lease.get(`source:${each.name}`) as { expires: number } | undefined) : undefined
      const failing = each.kind === 'webhook' ? null : health(c, each.name)
      return { ...each, running: held !== undefined && held.expires > now, failing: failing ? { since: failing.since, looks: failing.looks, error: failing.error } : null }
    })
  return { sources }
}
