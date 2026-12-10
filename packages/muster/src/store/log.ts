import { actorId, handleOf, runMarkOf, untrustedOf, type BoardEvent, type By } from '../model.ts'
import type { Db } from './sqlite.ts'

/** An event before the log has given it a place. */
export type Draft = {
  type: string
  by: By
  channel?: string | null
  /** The root it belongs to. `'self'` on a root's own `message.posted`: its thread is its own seq. */
  thread?: number | 'self' | null
  data: Record<string, unknown>
}

type Row = { seq: number; at: string; type: string; principal: string; profile: string | null; channel: string | null; thread: number | null; data: string }

export const toEvent = (row: Row): BoardEvent => ({
  seq: row.seq,
  at: row.at,
  type: row.type,
  by: { principal: row.principal, profile: row.profile },
  channel: row.channel,
  thread: row.thread,
  data: JSON.parse(row.data) as Record<string, unknown>,
})

/** The seq the next event gets. Called inside the write transaction, so nothing can take it first. */
export function nextSeq(db: Db): number {
  const row = db.raw.prepare("select seq from sqlite_sequence where name = 'events'").get() as { seq: number } | undefined
  return (row?.seq ?? 0) + 1
}

/** Appends one event and applies it to the tables. Runs inside a write transaction. */
export function append(db: Db, draft: Draft, at: string): BoardEvent {
  const seq = nextSeq(db)
  const event: BoardEvent = {
    seq,
    at,
    type: draft.type,
    by: draft.by,
    channel: draft.channel ?? null,
    thread: draft.thread === 'self' ? seq : (draft.thread ?? null),
    data: draft.data,
  }
  db.raw
    .prepare('insert into events (seq, at, type, principal, profile, channel, thread, data) values (?, ?, ?, ?, ?, ?, ?, ?)')
    .get(seq, at, event.type, event.by.principal, event.by.profile, event.channel, event.thread, JSON.stringify(event.data))
  apply(db, event)
  db.appended(seq)
  return event
}

const json = (value: unknown) => JSON.stringify(value)

/**
 * Who a posted or edited message mentions, as the event says muster settled it. Kept with the message, so a
 * read that looks for a mention never reads one from text: text muster didn't settle, such as what sync
 * imports, can spell out `@[actor-id]` and still mentions nobody.
 */
const settled = (data: Record<string, unknown>) => json(Array.isArray(data.mentions) ? data.mentions.filter((id) => typeof id === 'string') : [])

/**
 * Where a posted or edited message's words came from, as the event says (`untrustedOf`), for its row: JSON, or
 * null for words written on the board. An event from before the mark was written says it by its origin.
 */
const marked = (event: BoardEvent) => {
  const mark = untrustedOf(event)
  return mark === null ? null : json(mark)
}

/**
 * Takes a message out of the search index.
 *
 * Writes in this file step their statements with get(), never run(): once the search index has written
 * to its own tables, SQLite's last row ID is a number too large for run() to report, and it throws.
 */
function unindex(db: Db, id: unknown) {
  if (!Number.isSafeInteger(id)) return
  db.raw.exec(`delete from messages_fts where rowid = ${id as number}`)
}

/**
 * What one event does to the tables. The log is the only input: a fold of every event through this
 * function, into an empty file, gives the same tables a live board has.
 */
export function apply(db: Db, event: BoardEvent) {
  const { raw } = db
  const data = event.data as Record<string, any>

  raw
    .prepare(
      `insert into actors (principal, profile, handle, first_seq, last_seq) values (?, ?, ?, ?, ?)
       on conflict (principal, profile) do update set last_seq = excluded.last_seq`,
    )
    .get(event.by.principal, event.by.profile ?? '', handleOf(event.by), event.seq, event.seq)
  if (event.channel !== null) raw.prepare('insert or ignore into actor_channels (principal, profile, channel) values (?, ?, ?)').get(event.by.principal, event.by.profile ?? '', event.channel)

  if (data.idem) {
    raw.prepare('insert or ignore into idempotency (key, fingerprint, answer, seq) values (?, ?, ?, ?)').get(data.idem.key, data.idem.fingerprint, json(data.idem.answer ?? null), event.seq)
  }

  switch (event.type) {
    case 'channel.created':
      raw.prepare('insert or ignore into channels (path, created_seq, private) values (?, ?, ?)').get(data.path, event.seq, data.private ? 1 : 0)
      break

    case 'message.posted': {
      raw.prepare('insert or ignore into channels (path, created_seq, private) values (?, ?, 0)').get(event.channel, event.seq)
      raw
        .prepare(
          `insert into messages (id, channel, thread, re, reply_to, principal, profile, text, labels, attachments, no_sync, at, activity, mentions, untrusted)
           values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .get(
          event.seq,
          event.channel,
          event.thread,
          data.re ?? null,
          data.replyTo ?? null,
          event.by.principal,
          event.by.profile,
          data.text,
          json(data.labels ?? {}),
          json(data.attachments ?? []),
          data.noSync ? 1 : 0,
          event.at,
          event.seq,
          settled(data),
          marked(event),
        )
      raw.prepare('insert into messages_fts (rowid, text) values (?, ?)').get(event.seq, data.text)
      if (data.origin) {
        raw.prepare('insert or ignore into links (message, key, external, thread_external, place) values (?, ?, ?, ?, ?)').get(event.seq, data.origin.key, data.origin.external, data.origin.thread ?? null, data.origin.place ?? null)
      }
      if (data.schedule) {
        raw.prepare('insert into slots (schedule, slot, message) values (?, ?, ?)').get(data.schedule.id, data.schedule.slot, event.seq)
        raw.prepare('update schedules set fired = fired + 1, next_at = ? where id = ?').get(data.schedule.next ?? null, data.schedule.id)
      }
      break
    }

    case 'message.edited':
      // An edit from outside marks the message; one written on the board leaves its mark as it was.
      raw.prepare('update messages set text = ?, revision = ?, edited_at = ?, mentions = ?, untrusted = coalesce(?, untrusted) where id = ?').get(data.text, data.revision, event.at, settled(data), marked(event), data.id)
      unindex(db, data.id)
      raw.prepare('insert into messages_fts (rowid, text) values (?, ?)').get(data.id, data.text)
      break

    case 'message.deleted':
      raw
        .prepare("update messages set text = '', labels = '{}', reactions = '{}', attachments = '[]', mentions = '[]', deleted = 1, revision = revision + 1, edited_at = ? where id = ?")
        .get(event.at, data.id)
      unindex(db, data.id)
      break

    case 'labels.changed': {
      const row = raw.prepare('select labels from messages where id = ?').get(data.id) as { labels: string } | undefined
      if (!row) break
      const labels = JSON.parse(row.labels) as Record<string, string>
      for (const key of (data.unset ?? []) as string[]) delete labels[key]
      Object.assign(labels, data.set ?? {})
      raw.prepare('update messages set labels = ? where id = ?').get(json(labels), data.id)
      for (const [key, value] of Object.entries((data.set ?? {}) as Record<string, unknown>)) {
        if (value === null) continue
        raw.prepare('insert into label_times (message, key, at) values (?, ?, ?) on conflict (message, key) do update set at = max(at, excluded.at)').get(data.id, key, event.at)
      }
      break
    }

    case 'reaction.added':
    case 'reaction.removed': {
      const row = raw.prepare('select reactions from messages where id = ?').get(data.id) as { reactions: string } | undefined
      if (!row) break
      const reactions = JSON.parse(row.reactions) as Record<string, string[]>
      const who = actorId(event.by)
      const current = reactions[data.emoji] ?? []
      const next = event.type === 'reaction.added' ? (current.includes(who) ? current : [...current, who]) : current.filter((actor) => actor !== who)
      if (next.length) reactions[data.emoji] = next
      else delete reactions[data.emoji]
      raw.prepare('update messages set reactions = ? where id = ?').get(json(reactions), data.id)
      break
    }

    case 'sync.delivered':
      raw.prepare('insert or ignore into links (message, key, external, thread_external, place) values (?, ?, ?, ?, ?)').get(data.id, data.key, data.external, data.thread ?? null, data.place ?? null)
      // Files the board put on the platform with it, under a key of their own, so a lookup by message never finds
      // one: their copy coming back is known by its ID and not imported.
      for (const id of (data.files ?? []) as string[]) raw.prepare('insert or ignore into links (message, key, external, thread_external, place) values (?, ?, ?, null, null)').get(data.id, `${data.key}/files`, `file:${id}`)
      break

    // What sync holds back from a platform until a person releases it, and the end of a hold once its release went out.
    case 'sync.held':
      // Held again when what a person released changed before it went: their release was for the words they read.
      raw
        .prepare('insert into sync_holds (key, seq, message, kind, reason, at) values (?, ?, ?, ?, ?, ?) on conflict (key, seq) do update set released = 0, revision = null, reason = excluded.reason')
        .get(data.key, data.seq, data.id, data.kind, data.reason, data.at)
      break

    case 'sync.released':
      raw.prepare('update sync_holds set released = 1, revision = ? where message = ? and released = 0').get(data.revision ?? null, data.id)
      break

    case 'sync.unheld':
      raw.prepare('delete from sync_holds where key = ? and seq = ?').get(data.key, data.seq)
      break

    case 'actor.maker': {
      // The board's owner confirmed an actor's maker, or cleared it (null) back to what the actor claims.
      if (typeof data.principal !== 'string') break
      const profile = typeof data.profile === 'string' ? data.profile : ''
      if (typeof data.maker === 'string') {
        raw
          .prepare('insert into actor_makers (principal, profile, maker, confirmed_by, at) values (?, ?, ?, ?, ?) on conflict (principal, profile) do update set maker = excluded.maker, confirmed_by = excluded.confirmed_by, at = excluded.at')
          .get(data.principal, profile, data.maker, actorId(event.by), event.at)
      } else raw.prepare('delete from actor_makers where principal = ? and profile = ?').get(data.principal, profile)
      break
    }

    case 'budget.set':
      if (data.usd === null) raw.prepare('delete from budgets where channel = ?').get(data.channel)
      else raw.prepare('insert into budgets (channel, usd) values (?, ?) on conflict (channel) do update set usd = excluded.usd').get(data.channel, data.usd)
      break

    case 'schema.registered':
      raw.prepare('insert or ignore into schemas (name, version, schema) values (?, ?, ?)').get(data.name, data.version, json(data.schema))
      break

    case 'schedule.created':
      raw
        .prepare('insert into schedules (id, principal, profile, channel, thread, text, every_s, times, until, next_at, jti, no_sync, cron, tz, run) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .get(event.seq, event.by.principal, event.by.profile, event.channel, data.thread ?? null, data.text, data.every ?? null, data.times ?? null, data.until ?? null, data.first, data.jti ?? null, data.noSync ? 1 : 0, data.cron ?? null, data.tz ?? null, runMarkOf(data.run) ? json(runMarkOf(data.run)) : null)
      break

    case 'schedule.canceled':
      raw.prepare('update schedules set canceled = 1, next_at = null where id = ?').get(data.id)
      break

    case 'schedule.skipped':
      raw.prepare('update schedules set next_at = ? where id = ?').get(data.next ?? null, data.id)
      break

    default:
      if (event.type.startsWith('task.')) applyTask(db, event)
  }

  if (event.thread !== null) raw.prepare('update messages set activity = ? where id = ?').get(event.seq, event.thread)
}

/** Sets or clears the label the board keeps a task's state in, on the task's root. */
function taskLabel(db: Db, id: number, state: string) {
  const row = db.raw.prepare('select labels from messages where id = ?').get(id) as { labels: string } | undefined
  if (!row) return
  const labels = JSON.parse(row.labels) as Record<string, string>
  labels['board.task'] = state
  db.raw.prepare('update messages set labels = ? where id = ?').get(json(labels), id)
}

function applyTask(db: Db, event: BoardEvent) {
  const { raw } = db
  const data = event.data as Record<string, any>
  const id = data.id as number
  const touch = (sets: string, ...values: unknown[]) =>
    raw.prepare(`update tasks set ${sets}, updated_seq = ?, updated_at = ? where id = ?`).get(...(values as never[]), event.seq, event.at, id)
  // A claim's end ends what it was waiting on: a check still to answer is answered by no one now.
  const clearClaim = 'claim_principal = null, claim_profile = null, claim_until = null, claim_token = null, claim_renewed = null, claim_pid = null, claim_pid_start = null, claim_alive = null, claim_verifier = null, verifying = 0, pending_result = null'
  const state = (next: string) => taskLabel(db, id, next)

  switch (event.type) {
    case 'task.created':
      raw
        .prepare('insert into tasks (id, owner, owner_profile, for_profile, state, created_seq, updated_seq, updated_at, check_spec) values (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .get(id, event.by.principal, event.by.profile, data.for ?? null, data.state, event.seq, event.seq, event.at, data.check ? json(data.check) : null)
      for (const need of (data.needs ?? []) as number[]) raw.prepare('insert or ignore into needs (task, needs) values (?, ?)').get(id, need)
      state(data.state)
      break
    case 'task.ready':
      touch(`state = 'ready', hold_kind = null, hold_reason = null, ${clearClaim}`)
      state('ready')
      break
    case 'task.waiting':
      touch(`state = 'waiting', hold_kind = null, hold_reason = null, ${clearClaim}`)
      state('waiting')
      break
    case 'task.claimed':
      touch(
        "state = 'claimed', epoch = ?, claim_principal = ?, claim_profile = ?, claim_until = ?, claim_token = ?, claim_renewed = ?, claim_pid = ?, claim_pid_start = ?, claim_alive = ?, claim_verifier = ?, verifying = 0, pending_result = null, workspace = max(workspace, ?)",
        data.epoch,
        event.by.principal,
        event.by.profile,
        data.until,
        data.token,
        event.at,
        data.pid ?? null,
        data.pidStart ?? null,
        data.whileAlive ? 1 : null,
        data.verifier ?? null,
        data.workspace ? 1 : 0,
      )
      state('claimed')
      break
    case 'task.renewed':
      touch('claim_until = ?, claim_renewed = ?', data.until, event.at)
      break
    case 'task.extended':
      // A sleep's extension of a while-alive claim moves its last renewal too, so the sleep doesn't count toward its 12 hours.
      touch('claim_until = ?, claim_renewed = coalesce(?, claim_renewed)', data.until, data.renewed ?? null)
      break
    case 'task.released':
      touch(`state = 'ready', ${clearClaim}`)
      state('ready')
      break
    case 'task.expired':
      touch(`state = 'ready', attempts = attempts + 1, ${clearClaim}`)
      state('ready')
      break
    case 'task.blocked':
      touch(`state = 'blocked', hold_kind = ?, hold_reason = ?, ${clearClaim}`, data.kind, data.reason ?? null)
      raw.prepare('insert into task_holds (task, kind, times) values (?, ?, 1) on conflict (task, kind) do update set times = times + 1').get(id, data.kind ?? '')
      state('blocked')
      break
    case 'task.verifying':
      touch('verifying = 1, pending_result = ?', data.result ?? null)
      break
    case 'task.verified':
      touch('verifying = 0, pending_result = null, check_failed = check_failed + ?', data.pass ? 0 : 1)
      break
    case 'task.completed':
      // Its branch came in, or there was none: a workspace's mark ends with the work.
      touch(`state = 'completed', result = ?, workspace = 0, ${clearClaim}`, data.result ?? null)
      state('completed')
      break
    case 'task.failed':
      touch(`state = 'failed', reason = ?, fail_kind = ?, attempts = attempts + ?, ${clearClaim}`, data.reason ?? null, data.kind ?? null, data.counts === false ? 0 : 1)
      state('failed')
      break
    case 'task.canceled':
      touch(`state = 'canceled', ${clearClaim}`)
      state('canceled')
      break
    case 'task.reopened':
      touch(`state = ?, result = null, reason = null, fail_kind = null, check_failed = 0, attempts = 0, rounds = rounds + ?, ${clearClaim}`, data.state, data.round ? 1 : 0)
      state(data.state)
      break
    case 'task.assigned':
      touch('for_profile = ?', data.for ?? null)
      break
    case 'task.workspace_dropped':
      touch('workspace = 0')
      break
    case 'task.needs_changed':
      raw.prepare('delete from needs where task = ?').get(id)
      for (const need of (data.needs ?? []) as number[]) raw.prepare('insert or ignore into needs (task, needs) values (?, ?)').get(id, need)
      break
  }
}
