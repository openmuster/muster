// Who is listening: when each actor last called the board, and whether it has a wait open now. Kept in the
// `presence` table as bookkeeping, like cursors: it isn't board history, so nothing here is an event, a fold doesn't
// rebuild it, and sync never sends it.
import { misuse } from '../failure.ts'
import type { Caller } from '../model.ts'
import type { Context } from './context.ts'

/** A caller's calls are written down at most once in this long (ms), unless a wait opens or closes. */
export const HEARD_EVERY = 15_000

/** The longest wait the board notes, in seconds: a longer one reads as waiting for a day. */
const LONGEST_WAIT = 86_400

/** How long a presence write waits for another writer that holds the file, in ms: it is skipped after that. */
const PRESENCE_BUSY = 100

/**
 * Runs one presence write and says whether it was written. It never throws: presence is a note about the call, never
 * part of it, so a file that is busy, read-only or full leaves the note unwritten and the call goes on as if nothing
 * were there. It waits for a busy file only briefly, so a reader is never held up behind a writer for its sake.
 */
function quietly(ctx: Context, write: (now: Date) => void): boolean {
  const raw = ctx.db.raw
  // Inside another write's transaction it would be part of that write: it is left out instead.
  if (raw.isTransaction) return false
  let before: number | null = null
  try {
    before = (raw.prepare('pragma busy_timeout').get() as { timeout: number }).timeout
    raw.exec(`pragma busy_timeout = ${PRESENCE_BUSY}`)
    write(ctx.now())
    return true
  } catch {
    return false
  } finally {
    try {
      if (before !== null) raw.exec(`pragma busy_timeout = ${before}`)
    } catch {
      // Setting a pragma takes no lock: nothing to do if it somehow fails.
    }
  }
}

/** The board's own principal, which writes what a schedule sends: not an actor anyone waits on. */
const unnoted = (caller: Caller) => caller.principal === 'board'

/**
 * Notes that `caller` called the board, when its last note is `HEARD_EVERY` old or more, and what client it says it
 * is (`caller.client`) whenever that differs from the last claim noted. The latest claim replaces the one before; a
 * call that claims nothing leaves it as it was. The note is read first, and written only then, so most calls write
 * nothing. Never throws: see `quietly`.
 *
 * The claim is the caller's own word. Nothing reads it but `actors()`: it decides no permission, claim, route or limit.
 */
export function heard(ctx: Context, caller: Caller): void {
  if (unnoted(caller)) return
  const claim = caller.client ?? null
  try {
    const row = ctx.db.raw.prepare('select at, client, client_source from presence where principal = ? and profile = ?').get(caller.principal, caller.profile ?? '') as
      | { at: string; client: string | null; client_source: string | null }
      | undefined
    if (row) {
      const age = ctx.now().getTime() - Date.parse(row.at)
      const sameClaim = claim === null || (row.client === claim.name && row.client_source === claim.source)
      if (age >= 0 && age < HEARD_EVERY && sameClaim) return
      if (claim !== null && sameClaim) return void noteAt(ctx, caller)
    }
  } catch {
    // Unread, so written below; that write is as quiet.
  }
  if (claim === null) return void noteAt(ctx, caller)
  quietly(ctx, (now) => {
    const at = now.toISOString()
    ctx.db.raw
      .prepare(
        `insert into presence (principal, profile, at, client, client_source, client_at) values (?, ?, ?, ?, ?, ?)
         on conflict (principal, profile) do update set at = excluded.at, client = excluded.client, client_source = excluded.client_source,
           client_at = case when presence.client is excluded.client and presence.client_source is excluded.client_source then presence.client_at else excluded.client_at end`,
      )
      .run(caller.principal, caller.profile ?? '', at, claim.name, claim.source, at)
  })
}

/** Notes only when `caller` called: its claim, if any, stays as it was. */
function noteAt(ctx: Context, caller: Caller): boolean {
  return quietly(ctx, (now) => {
    ctx.db.raw
      .prepare('insert into presence (principal, profile, at) values (?, ?, ?) on conflict (principal, profile) do update set at = excluded.at')
      .run(caller.principal, caller.profile ?? '', now.toISOString())
  })
}

/**
 * Notes that `caller` has a wait open for the next `waiting` seconds, or that its wait closed (`null` or 0). Written
 * at once, whenever the last note was. A wait that never says it closed, because its process was stopped or its
 * connection dropped, reads as closed once its time is up. Only a malformed request throws.
 */
export function presence(ctx: Context, caller: Caller, request: { waiting: number | null }): void {
  const seconds = request?.waiting
  if (seconds !== null && (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0)) {
    throw misuse('invalid_waiting', '`waiting` is how many seconds the wait is open for, or null once it closed.')
  }
  if (unnoted(caller)) return
  quietly(ctx, (now) => {
    const until = seconds ? now.getTime() + Math.min(seconds, LONGEST_WAIT) * 1000 : null
    ctx.db.raw
      .prepare('insert into presence (principal, profile, at, waiting_until) values (?, ?, ?, ?) on conflict (principal, profile) do update set at = excluded.at, waiting_until = excluded.waiting_until')
      .run(caller.principal, caller.profile ?? '', now.toISOString(), until)
  })
}
