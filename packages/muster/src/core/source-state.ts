import { misuse } from '../failure.ts'
import { append } from '../store/log.ts'
import type { Context } from './context.ts'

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
