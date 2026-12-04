import { closeSync, fchmodSync, fsyncSync, openSync, renameSync, rmSync, writeSync } from 'node:fs'
import { Failure, misuse } from '../failure.ts'
import { floorOf, writeCheckpoint } from '../store/checkpoint.ts'
import type { Context } from './context.ts'

/** How old an event must be, in days, before `mu board compact` removes it, when no `--older-than` is given. */
export const COMPACT_DAYS = 30

/** What holds compaction back: the highest seq it may remove because of it, and what it is, in words. */
export type Hold = { seq: number; by: string }

export type Compacted = {
  /** How many events were removed: 0 when nothing could be. */
  removed: number
  /** The first and last seq removed, or null when none was. */
  from: number | null
  to: number | null
  /** The last seq removed from the log, ever: events after it are all there. */
  floor: number
  /** The seq of the checkpoint the tables were kept at, or null when nothing was removed and there is none. */
  checkpoint: number | null
  /** The file the removed events were written to, or null with no archive. */
  archive: string | null
  /** What stopped compaction going further. */
  held: Hold
}

/** Sync's own rows in `cursors` whose value is a time, not a place in the log. A reader's cursor always has a profile. */
const TIMES = "not (profile = '' and (name like 'catchup:%' or name like 'catchup-wait:%' or name glob 'sync:*:applied:*'))"

/**
 * What everything that reads the log still needs, each as the highest seq compaction may remove for it. The
 * lowest wins. Every one of these is a rule SPEC.md section 3 lists: change one there too.
 */
function holds(ctx: Context, days: number): Hold[] {
  const raw = ctx.db.raw
  const out: Hold[] = []
  const head = (raw.prepare('select coalesce(max(seq), 0) as seq from events').get() as { seq: number }).seq
  // The newest event stays, so the board's head, and every cursor at it, still means the same.
  out.push({ seq: head - 1, by: 'the newest event, which is always kept' })
  const cutoff = new Date(ctx.now().getTime() - days * 86_400_000).toISOString()
  const young = raw.prepare('select min(seq) as seq from events where at >= ?').get(cutoff) as { seq: number | null }
  if (young.seq !== null) out.push({ seq: young.seq - 1, by: `events from the last ${days} days` })
  // A reader's stored place: what it has been shown may go, what it hasn't may not.
  const cursor = raw.prepare(`select name, profile, seq from cursors where ${TIMES} order by seq limit 1`).get() as { name: string; profile: string; seq: number } | undefined
  if (cursor) out.push({ seq: cursor.seq, by: `cursor ${cursor.name}${cursor.profile ? ` of ${cursor.profile.replace(/\+$/, '')}` : ''}` })
  // A watcher's event not delivered yet, and a sync's message not sent yet, above where each has read to.
  const delivery = raw.prepare('select watcher, seq from deliveries where done = 0 order by seq limit 1').get() as { watcher: string; seq: number } | undefined
  if (delivery) out.push({ seq: delivery.seq - 1, by: `watcher ${delivery.watcher}, which has not delivered event ${delivery.seq}` })
  for (const table of ['outbox_attempts', 'sending']) {
    const pending = raw
      .prepare(`select key, seq from ${table} t where seq > coalesce((select seq from cursors where name = 'sync:' || t.key and profile = ''), 0) order by seq limit 1`)
      .get() as { key: string; seq: number } | undefined
    if (pending) out.push({ seq: pending.seq - 1, by: `sync ${pending.key}, which has not sent event ${pending.seq}` })
  }
  // A workflow run is read back from its request and the events that made its tasks, for as long as one of
  // its tasks may be reopened: that has no end, so nothing from the first request on is removed.
  const request = raw.prepare("select min(seq) as seq from events where type = 'workflow.requested'").get() as { seq: number | null }
  if (request.seq !== null) out.push({ seq: request.seq - 1, by: `workflow request ${request.seq}, which the daemon reads back` })
  return out
}

/** One event as a line of the archive: its row, with its data as it was written. */
const line = (row: { seq: number; at: string; type: string; principal: string; profile: string | null; channel: string | null; thread: number | null; data: string }) =>
  `{"seq":${row.seq},"at":${JSON.stringify(row.at)},"type":${JSON.stringify(row.type)},"principal":${JSON.stringify(row.principal)},"profile":${JSON.stringify(row.profile)},"channel":${JSON.stringify(row.channel)},"thread":${JSON.stringify(row.thread)},"data":${row.data}}\n`

/**
 * Removes the events older than `days` that nothing still needs, after keeping the tables as a checkpoint, so
 * a fold starts from there and what the board shows doesn't change. With `archive`, the removed events are
 * written to that file first, one JSON object a line, readable only by its owner. All in one write
 * transaction: a failure anywhere, the archive's included, leaves the board as it was.
 */
export function compact(ctx: Context, request: { days?: number; archive: ((range: { from: number; to: number }) => string) | null }): Compacted {
  const days = request.days ?? COMPACT_DAYS
  if (!Number.isInteger(days) || days < 1) throw misuse('invalid_days', '--older-than is a whole number of days, at least 1.')
  let written: string | null = null
  try {
    return ctx.db.write(() => {
      const raw = ctx.db.raw
      const before = floorOf(ctx.db)
      const all = holds(ctx, days)
      const held = all.reduce((low, hold) => (hold.seq < low.seq ? hold : low))
      const range = raw.prepare('select min(seq) as "from", max(seq) as "to", count(*) as n from events where seq > ? and seq <= ?').get(before, held.seq) as { from: number | null; to: number | null; n: number }
      if (range.n === 0) {
        const kept = raw.prepare('select seq from checkpoints').get() as { seq: number } | undefined
        return { removed: 0, from: null, to: null, floor: before, checkpoint: kept?.seq ?? null, archive: null, held }
      }
      const from = range.from!
      const to = range.to!
      const head = (raw.prepare('select max(seq) as seq from events').get() as { seq: number }).seq
      writeCheckpoint(ctx.db, { seq: head, floor: to, at: ctx.now().toISOString() })
      const archive = request.archive ? request.archive({ from, to }) : null
      // Anything that goes wrong with the file is said as data, and the transaction rolls back.
      const failed = (error: unknown) => new Failure('archive_failed', `Couldn't write the removed events to ${archive}.`, { hint: `${(error as Error).message}. Nothing was removed.` })
      if (archive) {
        const temporary = `${archive}.partial`
        try {
          const fd = openSync(temporary, 'w', 0o600)
          written = temporary
          try {
            // A file left by a run that crashed keeps the mode it had: made the owner's alone again.
            fchmodSync(fd, 0o600)
            let chunk = ''
            for (const row of raw.prepare('select * from events where seq >= ? and seq <= ? order by seq').iterate(from, to) as Iterable<Parameters<typeof line>[0]>) {
              chunk += line(row)
              if (chunk.length > 1 << 20) {
                writeSync(fd, chunk)
                chunk = ''
              }
            }
            if (chunk) writeSync(fd, chunk)
            fsyncSync(fd)
          } finally {
            closeSync(fd)
          }
        } catch (error) {
          throw failed(error)
        }
      }
      raw.prepare('delete from events where seq >= ? and seq <= ?').get(from, to)
      const removed = (raw.prepare('select changes() as n').get() as { n: number }).n
      if (archive) {
        try {
          renameSync(written!, archive)
        } catch (error) {
          throw failed(error)
        }
        written = archive
      }
      return { removed, from, to, floor: to, checkpoint: head, archive, held }
    })
  } catch (error) {
    // The transaction rolled back, so the archive names events still in the log: it goes too.
    if (written) rmSync(written, { force: true })
    throw error
  }
}
