import type { FileStore } from '../store/files.ts'
import { createHash } from 'node:crypto'
import { Failure, misuse } from '../failure.ts'
import { actorId, hopsOf, inScope, LIMITS, type Attachment, type By, type Caller, type Cause, type Message, type Permission, type Untrusted } from '../model.ts'
import { append, type Draft } from '../store/log.ts'
import { blocksIn } from './blocks.ts'
import { readCause } from './causes.ts'
import type { Db } from '../store/sqlite.ts'

/** How many a read returns: what was asked, held to a ceiling. Anything but a whole number of at least 1 is refused, so no value slips past the ceiling. */
export function limitOf(limit: number | undefined, normally: number, most: number): number {
  if (limit === undefined || limit === null) return normally
  if (!Number.isInteger(limit) || limit < 1) throw misuse('invalid_limit', '--limit is a whole number of at least 1.')
  return Math.min(limit, most)
}

/** What every operation gets: the open file, the clock, and a way to check whether a process lives. */
export type Context = {
  db: Db
  now: () => Date
  /** Whether the process a claim recorded is still the one running. Injected in tests. */
  alive: (pid: number, start: string) => boolean
  /** Where the board keeps its files' bytes, when not the folder beside its file. */
  files?: FileStore
  /** The key this board makes cause handles with: only where the board's host is. */
  causeKey?: () => Buffer
  /** The keys it checks them with: the current one, then those from signing keys since retired. */
  causeKeys?: () => Buffer[]
}

export const byOf = (caller: Caller): By => ({ principal: caller.principal, profile: caller.profile })

/**
 * The run mark the policy stamps on what a caller writes (`data.run`): the run its token was made for, from the
 * board's record of the token. Nothing in a request sets it or clears it. Empty for any other caller.
 */
export const runStamp = (caller: Caller): { run?: { task: number; epoch: number } } => (caller.run ? { run: { task: caller.run.task, epoch: caller.run.epoch } } : {})

/** Whether `caller` may do `permission` in `channel`. A caller with no `can` may do everything. */
export function allowed(caller: Caller, channel: string, permission: Permission): boolean {
  if (!caller.can) return true
  // A private channel is reached only by a token that names it: `*` and a subtree above it don't.
  const exact = caller.privates?.includes(channel) === true
  for (const [pattern, permissions] of Object.entries(caller.can)) {
    if (exact && pattern !== channel) continue
    const matches = pattern === '*' || inScope(channel, pattern.endsWith('/') ? { path: pattern.slice(0, -1), tree: true } : { path: pattern, tree: false })
    if (matches && (permissions.includes(permission) || permissions.includes('manage'))) return true
  }
  return false
}

export function authorize(caller: Caller, channel: string, permission: Permission) {
  if (allowed(caller, channel, permission)) return
  // A channel a caller can't read doesn't exist for it.
  if (permission === 'read' || !allowed(caller, channel, 'read')) throw new Failure('not_found', `No channel "${channel}".`)
  throw new Failure('forbidden', `You can't ${permission} in "${channel}".`, { hint: 'Ask whoever runs the board for access.' })
}

type MessageRow = {
  id: number
  channel: string
  thread: number
  re: number | null
  reply_to: number | null
  principal: string
  profile: string | null
  text: string
  labels: string
  reactions: string
  attachments: string
  revision: number
  deleted: number
  no_sync: number
  at: string
  edited_at: string | null
  activity: number
  mentions: string
  untrusted: string | null
}

export const toMessage = (db: Db, row: MessageRow): Message => ({
  id: row.id,
  channel: row.channel,
  thread: row.thread,
  re: row.re,
  replyTo: row.reply_to,
  by: { principal: row.principal, profile: row.profile },
  text: row.text,
  labels: JSON.parse(row.labels) as Record<string, string>,
  reactions: JSON.parse(row.reactions) as Record<string, string[]>,
  attachments: JSON.parse(row.attachments) as Attachment[],
  blocks: row.deleted === 1 ? [] : blocksIn(db, row.text),
  mentions: JSON.parse(row.mentions) as string[],
  untrusted: row.untrusted === null ? null : (JSON.parse(row.untrusted) as Untrusted),
  revision: row.revision,
  deleted: row.deleted === 1,
  noSync: row.no_sync === 1,
  at: row.at,
  editedAt: row.edited_at,
})

export function findMessage(db: Db, id: number): Message | null {
  const row = db.raw.prepare('select * from messages where id = ?').get(id) as MessageRow | undefined
  return row ? toMessage(db, row) : null
}

/** The message with that ID, for a caller who may read its channel. Anything else is `not_found`. */
export function messageFor(ctx: Context, caller: Caller, id: number): Message {
  const message = Number.isSafeInteger(id) ? findMessage(ctx.db, id) : null
  if (!message || !allowed(caller, message.channel, 'read')) throw new Failure('not_found', `No message ${id}.`)
  return message
}

export const fingerprintOf = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

/**
 * How a repeat with the same idempotency key is compared with the first. `exact` (the default): the
 * whole request, so a key used for something else is refused. `shape`: only what the write is and
 * where it lands (a reply and its thread, a label and its message), so a retry whose text came out
 * differently gets the first answer, and one that writes somewhere else is still refused. A watcher's
 * own writes are keyed this way.
 */
export type IdempotencyMatch = 'exact' | 'shape'

/** What a write's key is compared on: the whole request, or its shape when it asked for that. */
export const fingerprintBy = (request: { idempotencyMatch?: IdempotencyMatch }, whole: unknown, shape: Record<string, unknown>): unknown => (request.idempotencyMatch === 'shape' ? { shape } : whole)

/**
 * What the policy stamps on an event a caller writes: the event that woke the run writing it, and its hops,
 * one more than that event's as the log has it. The caller brings only a handle this board made when it woke
 * the run (`mintCause`), never a count: a handle the board didn't make, one that ran out, one naming an event
 * compaction removed or one in a channel the caller can't read stamps nothing, and what it writes is a
 * person's. So does a key that can't be read: the write goes ahead as a person's. The limit stops loops; it
 * never lets a caller keep its writes from a watcher. Called inside the write transaction.
 */
export function stampOf(ctx: Context, caller: Caller): Cause | null {
  if (caller.cause === undefined || !ctx.causeKeys) return null
  let seq: number | null = null
  try {
    for (const key of ctx.causeKeys()) if ((seq = readCause(key, caller.cause, ctx.now().getTime())) !== null) break
  } catch {
    return null
  }
  if (seq === null) return null
  const row = ctx.db.raw.prepare('select channel, data from events where seq = ?').get(seq) as { channel: string | null; data: string } | undefined
  if (!row || (row.channel !== null && !allowed(caller, row.channel, 'read'))) return null
  return { seq, hops: hopsOf({ data: JSON.parse(row.data) as Record<string, unknown> }) + 1 }
}

/** What the board appends when a write finds a claim that ran out: the lapse caused it, not the write that found it. */
const lapse = (draft: Draft) => draft.type === 'task.expired' || draft.type === 'task.extended' || (draft.type === 'task.blocked' && draft.data.kind === 'failing')

/**
 * Stamps a draft with its cause when the caller's write made it: what the caller wrote, and what the board
 * appends because of it (a task its completion readied, a hold its edit set off, a cancel its delete made),
 * so a loop that runs through the board's own events still counts. A lapsed claim the write happened to find
 * is the board's alone, and stamped with nothing.
 */
export function stamped(caller: Caller, cause: Cause | null, draft: Draft): Draft {
  if (cause === null) return draft
  const own = draft.by.principal === caller.principal && draft.by.profile === caller.profile
  if (!own && (draft.by.principal !== 'board' || lapse(draft))) return draft
  return { ...draft, data: { ...draft.data, cause } }
}

/** Appends what a caller writes, stamped with its cause. Runs inside a write transaction. */
export function appendAs(ctx: Context, caller: Caller, draft: Draft, at: string) {
  return append(ctx.db, stamped(caller, stampOf(ctx, caller), draft), at)
}

/**
 * Runs a write once per idempotency key. A repeat with the same request gets the first answer, read
 * again; the same key on a different request is refused.
 */
export function once<T>(
  ctx: Context,
  caller: Caller,
  key: string | undefined,
  request: unknown,
  run: (emit: (draft: Draft) => ReturnType<typeof append>) => { answer: T; ref: unknown },
  recall: (ref: any) => T,
): T {
  const at = ctx.now().toISOString()
  return ctx.db.write(() => {
    // Read once, on the first event the write appends: a write that appends nothing reads nothing.
    let cause: Cause | null | undefined
    const emit = (draft: Draft) => {
      if (cause === undefined) cause = stampOf(ctx, caller)
      return append(ctx.db, stamped(caller, cause, draft), at)
    }
    if (key === undefined) return run(emit).answer
    if (key.length === 0 || key.length > LIMITS.idempotencyKey) throw new Failure('invalid_idempotency_key', 'An idempotency key is 1 to 200 characters.', { exit: 2 })
    const scoped = `${actorId(byOf(caller))}\n${key}`
    const fingerprint = fingerprintOf(request)
    const seen = ctx.db.raw.prepare('select fingerprint, answer from idempotency where key = ?').get(scoped) as { fingerprint: string; answer: string } | undefined
    if (seen) {
      if (seen.fingerprint !== fingerprint) {
        throw new Failure('idempotency_mismatch', 'That idempotency key was used for a different request.', { hint: 'Use a new key for a new request.' })
      }
      return recall(JSON.parse(seen.answer))
    }
    const { answer, ref } = run(emit)
    emit({ type: 'idem.recorded', by: byOf(caller), data: { idem: { key: scoped, fingerprint, answer: ref } } })
    return answer
  })
}
