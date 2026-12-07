import { Failure } from '../failure.ts'
import { allowed, findMessage, messageFor, type Context } from '../core/context.ts'
import { holdsLiveClaim } from '../core/tasks.ts'
import { runMarkOf, SUMMARY_LABEL, UNTRUSTED_RUN, WORKFLOWS_PROFILE, type BoardEvent, type Caller } from '../model.ts'
import { append } from '../store/log.ts'

/** What a hold is of: the message's post, an edit of a copy a platform has, or a delete of one. */
export type HoldKind = 'posted' | 'edited' | 'deleted'

/** A message held from one platform, as a person reads it before releasing it. */
export type Held = { id: number; key: string; kind: HoldKind; reason: string; channel: string; thread: number; at: string; released: boolean }

/** Whether a thread held a message from outside the board (`untrusted`) before a place in the log. */
const untrustedBefore = (ctx: Context, thread: number, seq: number) => ctx.db.raw.prepare('select 1 from messages where thread = ? and id < ? and untrusted is not null limit 1').get(thread, seq) !== undefined

/**
 * Whether a workflow run's summary quotes words that may be steered: the thread it answers held untrusted text before
 * `seq`, or so did one of the run's own tasks' threads, whose results it quotes. The run's tasks are those labelled
 * with its request (`request=<seq>`), as the daemon made them; the summary's label names that request.
 */
function summaryUntrusted(ctx: Context, thread: number, request: string, seq: number): boolean {
  if (untrustedBefore(ctx, thread, seq)) return true
  const tasks = ctx.db.raw.prepare("select m.id from tasks t join messages m on m.id = t.id where json_extract(m.labels, '$.request') = ?").all(request) as { id: number }[]
  return tasks.some((task) => untrustedBefore(ctx, task.id, seq))
}

/**
 * Why sync holds a message event back from every platform, or null when it goes as before. A run's write (`data.run`,
 * stamped by the board from the run's token) is held once its task's thread held untrusted text before it: what the
 * run read there may be steering it. This is the least the board can tell: reads aren't logged, so what the run read
 * anywhere else doesn't count. A workflow run's summary, and any edit of one, quotes what the run's agents said, so it
 * is held the same way when the thread it answers, or any of the run's tasks' threads, held untrusted text.
 */
export function holdReason(ctx: Context, event: Pick<BoardEvent, 'seq' | 'type' | 'by' | 'thread' | 'data'>): string | null {
  const run = runMarkOf(event.data.run)
  if (run !== null && untrustedBefore(ctx, run.task, event.seq)) return UNTRUSTED_RUN
  let summary: { by: string | null; labels: Record<string, unknown> } | null = null
  if (event.type === 'message.posted') summary = { by: event.by.profile, labels: (event.data.labels ?? {}) as Record<string, unknown> }
  else if (event.type === 'message.edited') {
    // An edit of a summary is the summary's words too, whoever edits it.
    const message = typeof event.data.id === 'number' ? findMessage(ctx.db, event.data.id) : null
    if (message) summary = { by: message.by.profile, labels: message.labels }
  }
  const request = summary?.labels[SUMMARY_LABEL]
  if (summary !== null && summary.by === WORKFLOWS_PROFILE && typeof request === 'string' && event.thread !== null && summaryUntrusted(ctx, event.thread, request, event.seq)) return UNTRUSTED_RUN
  return null
}

/**
 * Records that sync held this event back from a platform: when it moves its cursor past it, in the same write, or
 * again when the message changed after a person released it (`kind` then given), so what goes is what they read.
 */
export function recordHold(ctx: Context, key: string, event: Pick<BoardEvent, 'seq' | 'at' | 'type'>, message: { id: number; channel: string; thread: number }, reason: string, kind: HoldKind = event.type === 'message.posted' ? 'posted' : event.type === 'message.edited' ? 'edited' : 'deleted') {
  append(ctx.db, { type: 'sync.held', by: { principal: 'board', profile: null }, channel: message.channel, thread: message.thread, data: { id: message.id, seq: event.seq, key, kind, reason, at: event.at } }, ctx.now().toISOString())
}

type Row = { key: string; seq: number; message: number; kind: HoldKind; reason: string; at: string; released: number }

/** What sync holds now that the caller may read, oldest first, with whether a person released it yet. */
export function heldList(ctx: Context, caller: Caller): { held: Held[] } {
  const rows = ctx.db.raw.prepare('select * from sync_holds order by seq, key').all() as Row[]
  const held: Held[] = []
  for (const row of rows) {
    const message = findMessage(ctx.db, row.message)
    if (!message || !allowed(caller, message.channel, 'read')) continue
    held.push({ id: row.message, key: row.key, kind: row.kind, reason: row.reason, channel: message.channel, thread: message.thread, at: row.at, released: row.released === 1 })
  }
  return { held }
}

/**
 * A person lets what sync holds of a message go out: its post, edits and delete, to every platform that held them.
 * The release is for the message at the revision they read: sync sends each once, at that revision, and holds it
 * again if it changed in between. Refused to a token held to channels, to a profile, and to a
 * caller whose principal holds a live claim: each of them may be the run whose words are held, or share its principal.
 */
export function release(ctx: Context, caller: Caller, request: { id: number }): { released: { key: string; kind: HoldKind }[] } {
  return ctx.db.write(() => {
    // A message the caller can't read doesn't exist for it, whoever it is.
    const message = messageFor(ctx, caller, request.id)
    if (caller.can !== undefined) throw refused("A token held to channels can't release what sync holds: a run's agent holds one.")
    if (caller.profile !== null) throw refused(`A profile can't release what sync holds: ${caller.profile} may be the run that wrote it.`)
    if (holdsLiveClaim(ctx, caller.principal)) throw refused("Your principal holds a claim now, as a run's agent does: nothing held is released from inside a run.")
    const rows = ctx.db.raw.prepare('select * from sync_holds where message = ? order by seq, key').all(message.id) as Row[]
    if (rows.length === 0) throw new Failure('not_found', `Sync holds nothing of message ${message.id}.`, { hint: 'See what it holds with mu sync held.' })
    if (rows.some((row) => row.released === 0)) append(ctx.db, { type: 'sync.released', by: { principal: caller.principal, profile: null }, channel: message.channel, thread: message.thread, data: { id: message.id, revision: message.revision } }, ctx.now().toISOString())
    return { released: rows.map((row) => ({ key: row.key, kind: row.kind })) }
  })
}

const refused = (message: string) => new Failure('release_refused', message, { hint: 'A person releases it, outside any run: mu sync release <id>.' })
