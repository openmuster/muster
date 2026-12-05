import { closeSync, fchmodSync, fsyncSync, openSync, renameSync, rmSync, writeSync } from 'node:fs'
import { Failure, misuse } from '../failure.ts'
import type { Caller } from '../model.ts'
import { floorOf, writeCheckpoint } from '../store/checkpoint.ts'
import { appendAs, byOf, type Context } from './context.ts'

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
  if (cursor) out.push({ seq: cursor.seq, by: `cursor ${cursor.name}${cursor.profile ? ` of ${ownerOf(cursor.profile)}` : ''}` })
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

/** Who keeps a cursor, as an actor ID (`local:user:ada+reader`), or null for sync's own rows, which have no owner. */
const ownerOf = (profile: string) => (profile ? profile.replace(/\+$/, '') : null)

/** A stored cursor, as `mu board cursors` shows it. */
export type CursorInfo = {
  name: string
  /** Who keeps it, as an actor ID, or null for one the board's sync keeps for itself. */
  owner: string | null
  /** Its place: every event up to here has been read. */
  seq: number
  /** How many events the log holds after it. */
  behind: number
  /** When the first of those was written, or null when it is at the head: how long it has held compaction back. */
  since: string | null
}

/** Every cursor that holds compaction back, the furthest behind first, and the board's head. */
export function cursors(ctx: Context): { head: number; cursors: CursorInfo[] } {
  const raw = ctx.db.raw
  const head = (raw.prepare('select coalesce(max(seq), 0) as seq from events').get() as { seq: number }).seq
  const rows = raw.prepare(`select name, profile, seq from cursors where ${TIMES} order by seq, name, profile`).all() as { name: string; profile: string; seq: number }[]
  const count = raw.prepare('select count(*) as n from events where seq > ?')
  const first = raw.prepare('select at from events where seq > ? order by seq limit 1')
  return {
    head,
    cursors: rows.map((row) => {
      const since = (first.get(row.seq) as { at: string } | undefined)?.at ?? null
      return { name: row.name, owner: ownerOf(row.profile), seq: row.seq, behind: (count.get(row.seq) as { n: number }).n, since }
    }),
  }
}

/**
 * Forgets a stored cursor, so compaction may pass where it stood. The log keeps that it was dropped, by whom,
 * and where it stood, as `cursor.dropped`: a reader that comes back starts from the head, as a new one does,
 * and the event says why. `of` names the owner when two share the name.
 */
export function dropCursor(ctx: Context, caller: Caller, request: { name: string; of?: string }): { dropped: { name: string; owner: string | null; seq: number }; seq: number } {
  return ctx.db.write(() => {
    const raw = ctx.db.raw
    const rows = (raw.prepare(`select name, profile, seq from cursors where name = ? and ${TIMES} order by profile`).all(request.name) as { name: string; profile: string; seq: number }[]).filter(
      (row) => request.of === undefined || (ownerOf(row.profile) ?? '') === request.of,
    )
    if (rows.length === 0) throw new Failure('not_found', `No cursor named "${request.name}"${request.of === undefined ? '' : ` of ${request.of}`}.`, { hint: 'mu board cursors lists them.' })
    if (rows.length > 1) {
      const owners = rows.map((row) => ownerOf(row.profile) ?? '')
      throw new Failure('ambiguous_cursor', `${rows.length} owners keep a cursor named "${request.name}": ${owners.join(', ')}.`, {
        exit: 2,
        hint: `Say whose: ${owners.map((owner) => `--of ${owner}`).join(' or ')}.`,
        data: { owners },
      })
    }
    const row = rows[0]!
    raw.prepare('delete from cursors where name = ? and profile = ?').run(row.name, row.profile)
    // A watcher or a sync with no cursor starts from the head, so what it owed from before is never asked for
    // again: those rows go too, or they would hold compaction where the cursor did.
    // Deliveries are kept by watcher, not by owner: a twin left under another owner, as when the watcher's `as`
    // changed, goes alone, and the watcher still reading keeps what it delivered.
    const twin = raw.prepare(`select 1 from cursors where name = ? and ${TIMES}`).get(row.name)
    if (row.name.startsWith('watch:') && !twin) raw.prepare('delete from deliveries where watcher = ?').run(row.name.slice('watch:'.length))
    if (row.profile === '' && row.name.startsWith('sync:')) {
      for (const table of ['outbox_attempts', 'sending']) raw.prepare(`delete from ${table} where key = ?`).run(row.name.slice('sync:'.length))
    }
    const dropped = { name: row.name, owner: ownerOf(row.profile), seq: row.seq }
    const event = appendAs(ctx, caller, { type: 'cursor.dropped', by: byOf(caller), data: dropped }, ctx.now().toISOString())
    return { dropped, seq: event.seq }
  })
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
