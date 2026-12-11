import { misuse } from '../failure.ts'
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
