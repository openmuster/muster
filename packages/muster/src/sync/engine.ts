import { createHash } from 'node:crypto'
import { Failure } from '../failure.ts'
import type { Context } from '../core/context.ts'
import { findMessage } from '../core/context.ts'
import { readBytes } from '../core/files.ts'
import { head } from '../core/reads.ts'
import { holdIfEdited } from '../core/tasks.ts'
import { LIMITS, PROGRESS, labelKey, labelValue, type BoardEvent, type By, type Message, type Untrusted } from '../model.ts'
import { append, toEvent } from '../store/log.ts'
import { FILTERED, withLines } from './files.ts'
import { holdReason, recordHold, type HoldKind } from './holds.ts'
import { DELIVERY_ATTEMPTS, IMPORT_ATTEMPTS, OUTAGE_MS, OUTAGE_PAUSE_MS, SEND_MS, isOutage, type Delivery, type Inbound, type Provider, type Received } from './types.ts'

export type Sync = Record<string, Provider>

const board: By = { principal: 'board', profile: null }

/**
 * A platform's labels, held to what a person's own are held to: a key or a value the board wouldn't take
 * from `mu label` is left out, and so is whatever comes after the most a message carries. So nothing
 * sync writes is a label a person can't then change or take off.
 */
function taken(labels: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(labels)) {
    if (Object.keys(out).length >= LIMITS.labels) break
    try {
      out[labelKey(name)] = labelValue(name, value)
    } catch {
      // Not a label the board keeps: the rest of the event still is.
    }
  }
  return out
}

/**
 * Platforms that answered as if down, and when each may be asked again: rows in the board (`sync_outages`), so a
 * restart, or another process syncing the same board, waits out the pause too instead of asking at once. Each
 * outage in a row doubles the pause, up to OUTAGE_PAUSE_MS.
 */
type Outage = { times: number; since: number; last: number; until: number }

/**
 * An outage nobody has asked about for this long is out of date: a host that runs asks again within
 * OUTAGE_PAUSE_MS, so the host was off. The next failure starts a new outage rather than adding the time it
 * was off to the old one, which would give up on everything waiting after a single failure.
 */
const OUTAGE_STALE_MS = 2 * OUTAGE_PAUSE_MS

const outageOf = (ctx: Context, key: string) => ctx.db.raw.prepare('select times, since, last, until from sync_outages where key = ?').get(key) as Outage | undefined
const stale = (ctx: Context, state: Outage) => ctx.now().getTime() - state.last > OUTAGE_STALE_MS

function isDown(ctx: Context, key: string) {
  const state = outageOf(ctx, key)
  return state !== undefined && ctx.now().getTime() < state.until
}

/** Notes how a platform answered: an outage pauses it, anything else ends the pause. */
function answered(ctx: Context, key: string, error?: unknown) {
  if (!error || !isOutage(error)) {
    // Most answers find no outage to end, and write nothing.
    if (outageOf(ctx, key)) ctx.db.write(() => ctx.db.raw.prepare('delete from sync_outages where key = ?').get(key))
    return
  }
  ctx.db.write(() => {
    const now = ctx.now().getTime()
    const was = outageOf(ctx, key)
    const going = was && !stale(ctx, was) ? was : undefined
    const times = (going?.times ?? 0) + 1
    const until = now + Math.min(OUTAGE_PAUSE_MS, 1000 * 2 ** Math.min(times - 1, 30))
    ctx.db.raw
      .prepare('insert into sync_outages (key, times, since, last, until) values (?, ?, ?, ?, ?) on conflict (key) do update set times = excluded.times, since = excluded.since, last = excluded.last, until = excluded.until')
      .get(key, times, going?.since ?? now, now, until)
  })
}

/**
 * Whether a platform has been down so long that what waits on it is given up: counted from its first failure in a
 * row, never from how old the message is, which may have waited for other reasons. The count survives a restart,
 * but not a host that was off: see OUTAGE_STALE_MS.
 */
const tooLong = (ctx: Context, key: string) => {
  const state = outageOf(ctx, key)
  return state !== undefined && !stale(ctx, state) && ctx.now().getTime() - state.since > OUTAGE_MS
}

/** The platforms a sync on this board last found down, for `mu daemon status` and `mu doctor`. */
export function outages(ctx: Context): { key: string; times: number; since: string; until: string }[] {
  const rows = ctx.db.raw.prepare('select key, times, since, until from sync_outages order by key').all() as ({ key: string } & Outage)[]
  return rows.map((row) => ({ key: row.key, times: row.times, since: new Date(row.since).toISOString(), until: new Date(row.until).toISOString() }))
}

/** A short, fixed word for why something failed: never the platform's own text, which the log would keep for good. */
export const failureOf = (error: unknown): string => (error instanceof Failure ? error.reason : error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError') ? 'timeout' : error instanceof TypeError && error.message === 'fetch failed' ? 'unreachable' : 'error')

/**
 * Whether a failed send may have reached the platform all the same: no answer in time, a 5xx other than 503, or a
 * connection that broke once made. A refused connection, an unknown host and any 4xx never sent anything.
 */
function mayHaveLanded(error: unknown): boolean {
  if (error instanceof Failure) {
    const status = /^platform_(\d+)$/.exec(error.reason)
    return status !== null && Number(status[1]) >= 500 && Number(status[1]) !== 503
  }
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) return true
  const code = ((error as { cause?: { code?: string } })?.cause?.code ?? '') as string
  return error instanceof TypeError && error.message === 'fetch failed' && !['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'].includes(code)
}

/**
 * What a board message carries to a platform, unseen, so a later try can find it there: the same on every try,
 * and unlike any other board's, since it hashes when the message was written as well as where it sits in the log.
 * Shaped as a UUID, which is what Linear takes for an ID chosen by the caller.
 */
export function markerOf(key: string, event: { seq: number; at: string }): string {
  const hex = createHash('sha256').update(`${key}:${event.seq}:${event.at}`).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${'89ab'[parseInt(hex[16]!, 16) % 4]}${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

/** A delivery older than this is from a process that died mid-send, and no longer holds imports. */
const SENDING_STALE_MS = 2 * SEND_MS

/** Whether a delivery to this platform is out, from this process or another on the same board. */
function isSending(ctx: Context, key: string) {
  const after = new Date(ctx.now().getTime() - SENDING_STALE_MS).toISOString()
  // A send whose outcome is unknown (`since` set to the epoch) holds them too, until it is looked for: its echo
  // would otherwise come in as new before the board knows that the post there is its own.
  // Only one the outbox hasn't moved past: a message deleted meanwhile is never looked for, and its claim holds nothing.
  return ctx.db.raw.prepare("select 1 from sending where key = ? and (since > ? or (since = ? and seq > coalesce((select seq from cursors where name = 'sync:' || ? and profile = ''), 0)))").get(key, after, new Date(0).toISOString(), key) !== undefined
}

/**
 * Takes a platform's webhook: checks it is the platform's, stores what it carried, and only then
 * answers. A stored event is imported right away, and again by the ticker if that fails.
 */
export function receive(ctx: Context, sync: Sync, key: string, received: Received): { status: number; body: string; skipped?: string[] } {
  const provider = sync[key]
  if (!provider) return { status: 404, body: 'no such sync' }
  try {
    provider.verify(received)
  } catch {
    return { status: 401, body: 'bad signature' }
  }
  const challenge = provider.challenge?.(received)
  if (challenge) return { status: 200, body: challenge }
  let events: Inbound[]
  try {
    events = provider.parse(received)
  } catch {
    // Something this board doesn't read. Saying so again won't help the platform.
    return { status: 200, body: 'ignored' }
  }
  try {
    ctx.db.write(() => {
      for (const event of events) {
        ctx.db.raw.prepare('insert or ignore into inbox (key, id, received, payload) values (?, ?, ?, ?)').get(key, event.id, ctx.now().toISOString(), JSON.stringify(event))
      }
    })
  } catch {
    // Not stored: the platform must send it again.
    return { status: 500, body: 'not stored' }
  }
  const { stale } = importPending(ctx, sync, key)
  return { status: 200, body: 'ok', ...(stale.length ? { skipped: stale } : {}) }
}

/** Imports what is in the inbox, oldest first, a platform thread at a time: one bad event holds only its own thread. */
export function importPending(ctx: Context, sync: Sync, only?: string): { imported: number; failed: number; stale: string[] } {
  let imported = 0
  let failed = 0
  const stale: string[] = []
  // What a board imported before it stopped keeping payloads: emptied once, the first time it is looked at.
  if (ctx.db.raw.prepare("select 1 from inbox where done = 1 and payload != '{}' limit 1").get()) ctx.db.write(() => ctx.db.raw.prepare("update inbox set payload = '{}' where done = 1 and payload != '{}'").get())
  const rows = ctx.db.raw.prepare('select key, id, payload, attempts from inbox where done = 0 order by received, id').all() as { key: string; id: string; payload: string; attempts: number }[]
  const stuck = new Set<string>()
  for (const row of rows) {
    if (only !== undefined && row.key !== only) continue
    const provider = sync[row.key]
    if (!provider || isSending(ctx, row.key)) continue
    const event = JSON.parse(row.payload) as Inbound
    const lane = `${row.key}\n${event.thread}`
    if (stuck.has(lane)) continue
    // Read from the platform, or its files fetched, on the ticker first; the rest of its thread waits for it.
    if (event.unread || event.files?.length) {
      stuck.add(lane)
      continue
    }
    try {
      ctx.db.write(() => {
        const late = importOne(ctx, provider, row.key, event)
        if (late) stale.push(late)
        // On the board now, or not for it: the row stays, so the same delivery is never taken twice, and what it
        // carried goes. The inbox is bookkeeping, not a second copy of what people wrote.
        ctx.db.raw.prepare("update inbox set done = 1, payload = '{}' where key = ? and id = ?").get(row.key, row.id)
      })
      imported++
    } catch (error) {
      failed++
      const attempts = row.attempts + 1
      if (attempts >= IMPORT_ATTEMPTS) drop(ctx, sync, row, error)
      else {
        ctx.db.write(() => ctx.db.raw.prepare('update inbox set attempts = ? where key = ? and id = ?').get(attempts, row.key, row.id))
        stuck.add(lane)
      }
    }
  }
  return { imported, failed, stale }
}

/**
 * Gives up on a platform event: its row is done and what it carried goes, as an import's would, and the log says
 * so, so the board's account of what it was sent has no silent gap.
 */
function drop(ctx: Context, sync: Sync, row: { key: string; id: string; payload: string }, error: unknown) {
  const event = JSON.parse(row.payload) as Inbound
  // On the thread it was about, where the board has it; else in the channel its place maps to.
  const link = ctx.db.raw.prepare('select message from links where key = ? and external = ?').get(row.key, event.thread) as { message: number } | undefined
  const root = link ? findMessage(ctx.db, link.message) : null
  const channel = root?.channel ?? sync[row.key]?.channelFor(event.place, event.kind) ?? null
  ctx.db.write(() => {
    ctx.db.raw.prepare("update inbox set done = 1, payload = '{}' where key = ? and id = ? and done = 0").get(row.key, row.id)
    append(ctx.db, { type: 'sync.dropped', by: board, channel, thread: root?.thread ?? null, data: { key: row.key, id: row.id, error: failureOf(error) } }, ctx.now().toISOString())
  })
}

/**
 * Reads what `unread` events are about from their platforms, on the ticker, before they are imported: each is
 * replaced by what its provider read, in its place in the inbox, or dropped when that is nothing. One that can't
 * be read now is tried again on a later tick, and given up after IMPORT_ATTEMPTS, as an import is.
 */
export async function readPending(ctx: Context, sync: Sync, fetcher: typeof fetch): Promise<void> {
  const rows = ctx.db.raw.prepare("select key, id, received, payload, attempts from inbox where done = 0 and payload like '%\"unread\":true%' order by received, id").all() as { key: string; id: string; received: string; payload: string; attempts: number }[]
  for (const row of rows) {
    const provider = sync[row.key]
    const event = JSON.parse(row.payload) as Inbound
    if (!provider?.read || !event.unread || isDown(ctx, row.key)) continue
    let read: Inbound[]
    try {
      read = (await provider.read(event, fetcher)).map(({ unread: _, ...each }) => each)
      answered(ctx, row.key)
    } catch (error) {
      answered(ctx, row.key, error)
      // A platform that is down says nothing about this event: it waits, without using a try, unless it has waited too long.
      const outage = isOutage(error)
      const attempts = outage ? row.attempts : row.attempts + 1
      if (attempts >= IMPORT_ATTEMPTS || (outage && tooLong(ctx, row.key))) drop(ctx, sync, row, error)
      else if (!outage) ctx.db.write(() => ctx.db.raw.prepare('update inbox set attempts = ? where key = ? and id = ? and done = 0').get(attempts, row.key, row.id))
      continue
    }
    ctx.db.write(() => {
      if (read.length === 0) {
        ctx.db.raw.prepare("update inbox set done = 1, payload = '{}' where key = ? and id = ? and done = 0").get(row.key, row.id)
        return
      }
      // The first takes the row's place; the rest follow it, in the same place in the inbox's order.
      ctx.db.raw.prepare('update inbox set payload = ? where key = ? and id = ? and done = 0').get(JSON.stringify({ ...read[0]!, id: row.id }), row.key, row.id)
      read.slice(1).forEach((each, index) => {
        const id = `${row.id}#${index + 1}`
        ctx.db.raw.prepare('insert or ignore into inbox (key, id, received, payload) values (?, ?, ?, ?)').get(row.key, id, row.received, JSON.stringify({ ...each, id }))
      })
    })
  }
}

/**
 * Where the newest change applied to a platform thing (an issue, a comment) is kept: when the platform says it was
 * made, in ms. A cursor, so it is bookkeeping in the board's file and outlasts a restart; under `sync:`, so a caller
 * held to channels can't move it.
 */
const appliedCursor = (key: string, thing: string) => `sync:${key}:applied:${thing}`

const timeOf = (updated: string | undefined) => {
  const time = updated === undefined ? Number.NaN : Date.parse(updated)
  return Number.isNaN(time) ? null : time
}

/** A line saying why an event is skipped, when one no older than it has been applied to the same thing. */
function late(ctx: Context, key: string, thing: string, updated: string | undefined): string | null {
  const time = timeOf(updated)
  if (time === null) return null
  const row = ctx.db.raw.prepare("select seq from cursors where name = ? and profile = ''").get(appliedCursor(key, thing)) as { seq: number } | undefined
  if (!row || row.seq < time) return null
  return `${key} ${thing}: a change made at ${new Date(time).toISOString()} came after one made at ${new Date(row.seq).toISOString()}, and was not applied`
}

/** Notes that a change the platform made at `updated` is applied to a thing: one no newer that comes later is late. */
function applied(ctx: Context, key: string, thing: string, updated: string | undefined) {
  const time = timeOf(updated)
  if (time === null) return
  ctx.db.raw.prepare("insert into cursors (name, profile, seq) values (?, '', ?) on conflict (name, profile) do update set seq = max(seq, excluded.seq)").get(appliedCursor(key, thing), time)
}

/**
 * Whether the board set this label on a message after a time: a catch-up read before a webhook imported a newer
 * state would otherwise put the older one back. The thread's first message counts, since it carries its labels.
 */
function changedSince(ctx: Context, message: number, name: string, at: string | undefined) {
  if (at === undefined || Number.isNaN(Date.parse(at))) return false
  const latest = ctx.db.raw
    .prepare('select max(at) as at from (select at from messages where id = ? union all select at from label_times where message = ? and key = ?)')
    .get(message, message, name) as { at: string | null }
  return latest.at !== null && Date.parse(latest.at) > Date.parse(at)
}

/**
 * The trust mark on what sync writes: the platform's words, from the sync by this name, by its author when the
 * platform said one. Set here, as the message is written, and never by anyone after.
 */
const untrustedBy = (key: string, author: string | undefined): Untrusted => ({ via: 'sync', source: key, ...(author ? { author } : {}) })

/** Imports one event. Returns a line saying so when it is late, and skipped. */
function importOne(ctx: Context, provider: Provider, key: string, event: Inbound): string | undefined {
  // The app's own writes come back as webhooks; so does what the board itself delivered.
  if (event.self) return
  // A platform resends what wasn't answered, later, and a webhook can be held up: one that says less than what the
  // board already applied for the same issue or comment would put an older state back. Removals stay final, so a
  // delete is never late.
  // A thread's first message and its labels are ordered apart: one delivery can change both at once, at one time.
  const thing = event.kind === 'labels' ? event.thread : event.kind === 'edit' && event.external === event.thread ? `${event.thread}:text` : event.external
  if (event.kind === 'labels' || event.kind === 'edit') {
    const skip = late(ctx, key, thing, event.updated)
    if (skip) return skip
  }
  // What its files gave: those that came, and a line for each that didn't, so none is lost without a word.
  let attachments = event.fetched?.attachments ?? []
  if (event.text !== undefined) event = { ...event, text: withLines(event.text, event.fetched?.notes ?? []) }
  if (event.text !== undefined && provider.filter) {
    // The filter sees the text and the lines about files, never the files: one that drops or changes the
    // message can't vouch for them, so none of them is kept, and the message says so in words the filter can't touch.
    const kept = provider.filter(event.text)
    if (kept === null) return
    if (kept.trimEnd() !== event.text.trimEnd() && (attachments.length > 0 || event.fetched?.withheld)) {
      attachments = []
      event = { ...event, text: withLines(kept, [FILTERED]) }
    } else event = { ...event, text: kept }
  }
  if (event.kind === 'edit' || event.kind === 'delete') {
    const link = ctx.db.raw.prepare('select message from links where key = ? and external = ?').get(key, event.external) as { message: number } | undefined
    const target = link ? findMessage(ctx.db, link.message) : null
    if (!target || target.deleted) return
    const who: By = { principal: `${key}:user:${event.author}`, profile: null }
    const when = ctx.now().toISOString()
    if (event.kind === 'delete') append(ctx.db, { type: 'message.deleted', by: who, channel: target.channel, thread: target.thread, data: { id: target.id, origin: { key } } }, when)
    else if (event.text !== undefined && event.text !== target.text) {
      append(ctx.db, { type: 'message.edited', by: who, channel: target.channel, thread: target.thread, data: { id: target.id, text: event.text, revision: target.revision + 1, mentions: [], untrusted: untrustedBy(key, event.author), origin: { key } } }, when)
      // A task's brief changed from outside is instructions nobody on the board wrote: its owner looks first.
      holdIfEdited(ctx, who, target, (draft) => append(ctx.db, draft, when))
    }
    if (event.kind === 'edit') applied(ctx, key, thing, event.updated)
    return
  }
  if (ctx.db.raw.prepare('select 1 from links where key = ? and external = ?').get(key, event.external) && event.kind !== 'labels') return
  const text = event.text ?? ''
  const at = ctx.now().toISOString()
  const by: By = { principal: event.author ? `${key}:user:${event.author}` : key, profile: null }
  let root = ctx.db.raw.prepare('select message from links where key = ? and external = ?').get(key, event.thread) as { message: number } | undefined

  // About a platform thread the board never saw, and carrying it: start the thread from it, as its opener wrote it.
  if (!root && event.kind !== 'root' && event.parent) {
    const channel = provider.channelFor(event.place, 'root')
    if (!channel) return
    const text = provider.filter ? provider.filter(event.parent.text) : event.parent.text
    if (text === null) return
    append(
      ctx.db,
      {
        type: 'message.posted',
        // A platform that doesn't say who opened it: the thread is put down to the sync itself.
        by: { principal: event.parent.author ? `${key}:user:${event.parent.author}` : key, profile: null },
        channel,
        thread: 'self',
        data: { re: null, replyTo: null, text, labels: { ...taken({ source: key, ...event.parent.labels }), source: key }, attachments: [], noSync: false, mentions: [], untrusted: untrustedBy(key, event.parent.author), origin: { key, external: event.thread, thread: event.thread, place: event.place } },
      },
      at,
    )
    root = ctx.db.raw.prepare('select message from links where key = ? and external = ?').get(key, event.thread) as { message: number }
  }

  if (event.kind === 'labels') {
    if (!root) return
    const message = findMessage(ctx.db, root.message)
    if (!message) return
    const wanted = taken(event.labels ?? {})
    // What the platform thread no longer has: a property it names, and any key under a prefix it owns.
    const unset = new Set((event.unset ?? []).filter((name) => name in message.labels))
    for (const prefix of event.owns ?? []) for (const name of Object.keys(message.labels)) if (name.startsWith(prefix) && !(name in wanted)) unset.add(name)
    for (const name of unset) if (name.startsWith('board.') || name in wanted) unset.delete(name)
    const set: Record<string, string> = {}
    let count = Object.keys(message.labels).length - unset.size
    // On catching up, a label the board has changed since the platform's own change is the newer, and stays.
    for (const name of unset) if (changedSince(ctx, message.id, name, event.at)) unset.delete(name)
    for (const [name, value] of Object.entries(wanted)) {
      if (message.labels[name] === value || changedSince(ctx, message.id, name, event.at)) continue
      if (!(name in message.labels) && ++count > LIMITS.labels) continue
      set[name] = value
    }
    if (Object.keys(set).length || unset.size) append(ctx.db, { type: 'labels.changed', by, channel: message.channel, thread: message.thread, data: { id: message.id, set, unset: [...unset], before: message.labels } }, at)
    // Noted even when it changed nothing here: an older one after it would still say less than this one did.
    applied(ctx, key, thing, event.updated)
    return
  }

  if (event.kind === 'root' || !root) {
    const channel = provider.channelFor(event.place, event.kind)
    if (!channel) return
    // A reply whose root the board never saw starts the thread here.
    append(
      ctx.db,
      {
        type: 'message.posted',
        by,
        channel,
        thread: 'self',
        data: { re: null, replyTo: null, text: event.kind === 'root' ? text : (event.text ?? ''), labels: { ...taken({ source: key, ...(event.labels ?? {}) }), source: key }, attachments: event.kind === 'root' ? attachments : [], noSync: false, mentions: [], untrusted: untrustedBy(key, event.author), origin: { key, external: event.kind === 'root' ? event.external : event.thread, thread: event.thread, place: event.place } },
      },
      at,
    )
    if (event.kind === 'root') return
  }
  const linked = ctx.db.raw.prepare('select message from links where key = ? and external = ?').get(key, event.thread) as { message: number }
  const parent = findMessage(ctx.db, linked.message)!
  append(
    ctx.db,
    {
      type: 'message.posted',
      by,
      channel: parent.channel,
      thread: parent.thread,
      data: { re: parent.thread, replyTo: null, text, labels: {}, attachments, noSync: false, mentions: [], untrusted: untrustedBy(key, event.author), origin: { key, external: event.external, thread: event.thread, place: event.place } },
    },
    at,
  )
  // A comment read with its latest edit: an older edit's webhook, after it, is late.
  applied(ctx, key, event.external, event.updated)
}

/**
 * Sends board replies in synced threads back to their platform, where the mapping mirrors. Each
 * message goes out once: a delivery is recorded with the ID the platform gave, and after five failed
 * tries the failure is recorded on the thread and the next message goes. With `hold` (the default), a
 * write a run made after its task's thread held untrusted text is held instead (`holdReason`), and goes
 * out, once and as it then stands, after a person releases it: released holds go first, then the log.
 */
export async function deliverPending(ctx: Context, sync: Sync, fetcher: typeof fetch = fetch, hold = true): Promise<{ delivered: number; failed: number; stale: string[] }> {
  let delivered = 0
  let failed = 0
  const stale: string[] = []
  for (const [key, provider] of Object.entries(sync)) {
    if (isDown(ctx, key)) continue
    const name = `sync:${key}`
    const stored = ctx.db.raw.prepare("select seq from cursors where name = ? and profile = ''").get(name) as { seq: number } | undefined
    let cursor = stored?.seq ?? head(ctx)
    if (!stored) ctx.db.write(() => ctx.db.raw.prepare("insert or ignore into cursors (name, profile, seq) values (?, '', ?)").get(name, cursor))

    /**
     * Sends one message to this platform: claimed first, looked for there when a try nobody heard back from may
     * have landed, and recorded once sent. `settle` is what else the write that records the outcome does: move
     * the cursor past it, or end its hold. Says whether this platform's queue goes on.
     */
    const send = async (event: BoardEvent, message: Message, at: { place: string; isRoot: boolean; threadExternal: string | null; external: boolean }, done: () => boolean, settle: () => void): Promise<'next' | 'stop'> => {
      // Claimed before it goes, in one write: a sender on this board that got here first is sending it, or has
      // sent it, and this one leaves it to them. A claim older than a send can take is from a sender that died.
      const claim = ctx.db.write(() => {
        if (done()) return { done: true }
        const held = ctx.db.raw.prepare('select since from sending where key = ? and seq = ?').get(key, event.seq) as { since: string } | undefined
        if (held && Date.parse(held.since) > ctx.now().getTime() - SENDING_STALE_MS) return { held: true }
        ctx.db.raw.prepare('insert or replace into sending (key, seq, since) values (?, ?, ?)').get(key, event.seq, ctx.now().toISOString())
        // A claim left behind is a send whose outcome nobody knows: its sender died, or the platform never said.
        return held ? { unsure: true } : {}
      })
      if ('done' in claim) return 'next'
      // Later messages in this platform's queue wait behind it, as they wait behind a failure.
      if ('held' in claim) return 'stop'
      const marker = markerOf(key, event)
      // Whether the platform may have this message already, from a try nobody heard back from.
      let unsure = 'unsure' in claim
      try {
        let sent: Delivery | null = null
        if (unsure) {
          // Looked for before it is sent again, by the marker every try carries. A platform with no way to look
          // isn't sent it twice: the person sees it may not have gone, and sends it again if it didn't.
          if (!provider.find) throw new Failure('unconfirmed', 'The platform never said whether it took the message.')
          sent = await provider.find(marker, message, { place: at.place, threadExternal: at.threadExternal }, fetcher)
          unsure = false
        }
        // Text that came from another platform: this one may treat some of it as more than text.
        sent ??= await provider.deliver(message, { place: at.place, threadExternal: at.threadExternal, external: at.external }, fetcher, (id) => readBytes(ctx, id), marker)
        answered(ctx, key)
        ctx.db.write(() => {
          // Recorded and released at once: a webhook for it, imported after this, finds the link.
          ctx.db.raw.prepare('delete from sending where key = ? and seq = ?').get(key, event.seq)
          const now = ctx.now().toISOString()
          append(ctx.db, { type: 'sync.delivered', by: board, channel: message.channel, thread: message.thread, data: { id: message.id, key, external: sent.external, thread: sent.thread ?? at.threadExternal, place: at.place, ...(sent.files?.length ? { files: sent.files } : {}) } }, now)
          if (at.isRoot && sent.labels) {
            // The labels an imported thread would have had, so a reader can't tell where a thread started.
            const current = findMessage(ctx.db, message.id)!
            const set: Record<string, string> = {}
            for (const [label, value] of Object.entries({ ...sent.labels, source: key })) if (current.labels[label] !== value) set[label] = value
            if (Object.keys(set).length) append(ctx.db, { type: 'labels.changed', by: board, channel: current.channel, thread: current.thread, data: { id: current.id, set, unset: [], before: current.labels } }, now)
          }
          settle()
        })
        delivered++
        return 'next'
      } catch (error) {
        const unconfirmed = error instanceof Failure && error.reason === 'unconfirmed'
        // A try the platform may have taken stays claimed, as from long ago: the next one looks for it first.
        if (!unconfirmed && (unsure || mayHaveLanded(error))) ctx.db.write(() => ctx.db.raw.prepare('update sending set since = ? where key = ? and seq = ?').get(new Date(0).toISOString(), key, event.seq))
        else ctx.db.write(() => ctx.db.raw.prepare('delete from sending where key = ? and seq = ?').get(key, event.seq))
        failed++
        answered(ctx, key, error)
        // A platform that is down says nothing about this message: it waits its turn, without using a try, for a day.
        if (isOutage(error) && !tooLong(ctx, key)) return 'stop'
        const attempts = isOutage(error) || unconfirmed ? DELIVERY_ATTEMPTS : ((ctx.db.raw.prepare('select attempts from outbox_attempts where key = ? and seq = ?').get(key, event.seq) as { attempts: number } | undefined)?.attempts ?? 0) + 1
        if (attempts < DELIVERY_ATTEMPTS) {
          ctx.db.write(() => ctx.db.raw.prepare('insert into outbox_attempts (key, seq, attempts) values (?, ?, ?) on conflict (key, seq) do update set attempts = excluded.attempts').get(key, event.seq, attempts))
          // Later messages in this platform's queue wait their turn behind it.
          return 'stop'
        }
        ctx.db.write(() => {
          ctx.db.raw.prepare('delete from sending where key = ? and seq = ?').get(key, event.seq)
          append(ctx.db, { type: 'sync.failed', by: board, channel: message.channel, thread: message.thread, data: { id: message.id, key, error: failureOf(error) } }, ctx.now().toISOString())
          settle()
        })
        return 'next'
      }
    }

    /** Where a reply goes on this platform, or a thread started on the board: null when it doesn't go there. */
    const placeOf = (message: Message, isRoot: boolean) => {
      const rootLink = isRoot ? undefined : (ctx.db.raw.prepare('select external, thread_external, place from links where message = ? and key = ?').get(message.thread, key) as { external: string; thread_external: string | null; place: string | null } | undefined)
      // A reply goes where its thread already is; a thread started on the board goes where its channel mirrors to.
      const place = isRoot ? provider.placeFor(message.channel) : (rootLink?.place ?? null)
      if (!place || !provider.mirrors(place) || (isRoot ? ctx.db.raw.prepare('select 1 from links where message = ? and key = ?').get(message.id, key) !== undefined : !rootLink)) return null
      return { place, isRoot, threadExternal: isRoot ? null : (rootLink!.thread_external ?? rootLink!.external) }
    }

    // What a person released: each goes once, at the revision they released, and its hold ends with it. One whose
    // message changed since, by an edit a run made after the release, say, is held again for a person to read.
    let stopped = false
    const released = ctx.db.raw.prepare('select seq, message, kind, reason, at, revision from sync_holds where key = ? and released = 1 order by seq').all(key) as { seq: number; message: number; kind: HoldKind; reason: string; at: string; revision: number | null }[]
    for (const row of released) {
      // Read once: what is checked against the release is what is sent.
      const message = findMessage(ctx.db, row.message)
      if (message && !message.deleted && row.kind !== 'deleted' && message.revision !== row.revision) {
        ctx.db.write(() => recordHold(ctx, key, { seq: row.seq, at: row.at, type: 'message.posted' }, message, row.reason, row.kind))
        continue
      }
      const unheld = () => {
        ctx.db.raw.prepare('delete from sending where key = ? and seq = ?').get(key, row.seq)
        append(ctx.db, { type: 'sync.unheld', by: board, channel: message?.channel ?? null, thread: message?.thread ?? null, data: { key, seq: row.seq, id: row.message } }, ctx.now().toISOString())
      }
      const gone = () => ctx.db.write(() => unheld())
      if (row.kind === 'posted') {
        const at = message && !message.deleted ? placeOf(message, message.re === null) : null
        if (!message || !at) {
          gone()
          continue
        }
        const event: BoardEvent = { seq: row.seq, at: row.at, type: 'message.posted', by: message.by, channel: message.channel, thread: message.thread, data: {} }
        const still = () => ctx.db.raw.prepare('select 1 from sync_holds where key = ? and seq = ? and released = 1').get(key, row.seq) === undefined
        if ((await send(event, message, { ...at, external: false }, still, unheld)) === 'stop') {
          stopped = true
          break
        }
        continue
      }
      // A change to a copy this platform has follows it there, once, with no retry: the message as it stands now.
      const copy = ctx.db.raw.prepare('select external, place from links where message = ? and key = ?').get(row.message, key) as { external: string; place: string | null } | undefined
      const rootCopy = message ? (ctx.db.raw.prepare('select place from links where message = ? and key = ?').get(message.thread, key) as { place: string | null } | undefined) : undefined
      const where = copy?.place ?? rootCopy?.place ?? null
      if (copy && where && provider.mirrors(where)) {
        try {
          if (row.kind === 'edited' && message && !message.deleted) await provider.update?.(copy.external, message.text, where, fetcher, { external: false })
          else if (row.kind === 'deleted') await provider.remove?.(copy.external, where, fetcher)
        } catch {
          // Best effort, as any change: the board's copy is the record.
        }
      }
      gone()
    }
    if (stopped) {
      stale.push(...importPending(ctx, sync, key).stale)
      continue
    }

    const rows = ctx.db.raw.prepare("select * from events where seq > ? and type in ('message.posted', 'message.edited', 'message.deleted') order by seq limit 200").all(cursor) as Parameters<typeof toEvent>[0][]
    for (const row of rows) {
      const event = toEvent(row)
      const data = event.data as Record<string, any>
      const advance = (held?: { reason: string; message: { id: number; channel: string; thread: number } }) => {
        cursor = event.seq
        ctx.db.write(() => {
          ctx.db.raw.prepare("update cursors set seq = ? where name = ? and profile = ''").get(cursor, name)
          // A claim left by a try nobody heard back from, for a message that no longer goes: nothing waits on it.
          ctx.db.raw.prepare('delete from sending where key = ? and seq = ?').get(key, event.seq)
          // Held: recorded in the write that moves past it, so it is never both held and lost.
          if (held) recordHold(ctx, key, event, held.message, held.reason)
        })
      }
      const reason = hold ? holdReason(ctx, event) : null
      if (event.type !== 'message.posted') {
        // A change to something this platform has a copy of follows it there, once, with no retry.
        const copy = ctx.db.raw.prepare('select external, place from links where message = ? and key = ?').get(data.id, key) as { external: string; place: string | null } | undefined
        const rootCopy = event.thread === null ? undefined : (ctx.db.raw.prepare('select place from links where message = ? and key = ?').get(event.thread, key) as { place: string | null } | undefined)
        const where = copy?.place ?? rootCopy?.place ?? null
        // A change by a caller held to the board stays on the board, like what that caller posts.
        if (copy && where && data.origin?.key !== key && !data.noSync && provider.mirrors(where)) {
          if (reason !== null) {
            advance({ reason, message: { id: data.id as number, channel: event.channel!, thread: event.thread! } })
            continue
          }
          try {
            if (event.type === 'message.edited') await provider.update?.(copy.external, String(data.text ?? ''), where, fetcher, { external: data.origin !== undefined })
            else await provider.remove?.(copy.external, where, fetcher)
          } catch {
            // Best effort: the board's copy is the record.
          }
        }
        advance()
        continue
      }
      const isRoot = data.re === null
      const message = findMessage(ctx.db, event.seq)
      const at = message && !data.noSync && data.origin?.key !== key ? placeOf(message, isRoot) : null
      if (!message || message.deleted || !at) {
        advance()
        continue
      }
      // A message that says where work is, on a platform with its own way to show that: shown that way
      // (`workingPending`), not as a comment. With no copy there, its edits have nowhere to go either.
      if (provider.working && !isRoot && typeof data.labels?.[PROGRESS] === 'string') {
        advance()
        continue
      }
      if (reason !== null) {
        advance({ reason, message })
        continue
      }
      const done = () => {
        const moved = ctx.db.raw.prepare("select seq from cursors where name = ? and profile = ''").get(name) as { seq: number } | undefined
        return moved !== undefined && moved.seq >= event.seq
      }
      const settle = () => ctx.db.raw.prepare("update cursors set seq = ? where name = ? and profile = ''").get(event.seq, name)
      const next = await send(event, message, { ...at, external: data.origin !== undefined }, done, settle)
      // Another sender moved past it, or this one sent it or gave up on it: the cursor is where the board has it.
      cursor = (ctx.db.raw.prepare("select seq from cursors where name = ? and profile = ''").get(name) as { seq: number }).seq
      if (next === 'stop') break
    }
    // What the platform sent while it was being written to waited; its answers are recorded now.
    stale.push(...importPending(ctx, sync, key).stale)
  }
  return { delivered, failed, stale }
}

/**
 * Asks each platform that can say what happened while the board wasn't listening, and puts it in the
 * inbox like any webhook. An event already imported changes nothing, so asking twice is safe.
 */
/**
 * Notes where each platform's catch-up starts, the last event received, unless one is noted already. A process
 * calls it before it takes a webhook or catches up, so a webhook that comes first doesn't move it past the gap.
 * It stays until a catch-up from it reads to the end; one that fails leaves it.
 */
export function holdCatchUp(ctx: Context, sync: Sync) {
  for (const [key, provider] of Object.entries(sync)) {
    if (!provider.catchUp) continue
    const last = ctx.db.raw.prepare('select max(received) as at from inbox where key = ?').get(key) as { at: string | null }
    // Nothing ever received means nothing to catch up from: a new sync starts with what comes next. The board's
    // clock and the platform's may disagree a little: it starts a few minutes back, and what it reads again is known.
    if (last.at) ctx.db.write(() => ctx.db.raw.prepare("insert or ignore into cursors (name, profile, seq) values (?, '', ?)").get(`catchup:${key}`, Date.parse(last.at!) - CATCHUP_SKEW_MS))
  }
}

/** How far before the last event received a catch-up starts, for the board's clock and the platform's to differ. */
export const CATCHUP_SKEW_MS = 5 * 60_000
/** How long a platform that refused a catch-up is left before it is asked again; one cut short goes on sooner. */
const CATCHUP_REFUSED_WAIT_MS = 5 * 60_000
const CATCHUP_MORE_WAIT_MS = 60_000

export async function catchUp(ctx: Context, sync: Sync, fetcher: typeof fetch = fetch): Promise<{ fetched: number; skipped: string[] }> {
  let fetched = 0
  const skipped: string[] = []
  for (const [key, provider] of Object.entries(sync)) {
    if (!provider.catchUp) continue
    const name = `catchup:${key}`
    const pending = ctx.db.raw.prepare("select seq from cursors where name = ? and profile = ''").get(name) as { seq: number } | undefined
    if (!pending) continue
    // Deadlines are stored: a wait set by another process, or before a restart, holds too.
    const wait = `catchup-wait:${key}`
    const until = ctx.db.raw.prepare("select seq from cursors where name = ? and profile = ''").get(wait) as { seq: number } | undefined
    if (until && until.seq > ctx.now().getTime()) continue
    const waitFor = (ms: number) => ctx.db.raw.prepare("insert into cursors (name, profile, seq) values (?, '', ?) on conflict (name, profile) do update set seq = excluded.seq").get(wait, ctx.now().getTime() + ms)
    const last = { at: new Date(pending.seq).toISOString() }
    let events: Inbound[]
    let resume: number | undefined
    try {
      const read = await provider.catchUp(last.at, fetcher)
      events = Array.isArray(read) ? read : read.events
      if (!Array.isArray(read)) {
        resume = Date.parse(read.resume)
        if (read.skipped) skipped.push(`${key}: changes made at ${read.skipped} may not have been read`)
        // A start point only moves on: one that wouldn't is the provider's fault, and is kept rather than read again forever.
        if (Number.isNaN(resume) || resume <= pending.seq) {
          skipped.push(`${key}: catch-up from ${last.at} could not move on`)
          resume = pending.seq
        }
      }
    } catch {
      ctx.db.write(() => waitFor(CATCHUP_REFUSED_WAIT_MS))
      continue
    }
    ctx.db.write(() => {
      for (const event of events) ctx.db.raw.prepare('insert or ignore into inbox (key, id, received, payload) values (?, ?, ?, ?)').get(key, event.id, ctx.now().toISOString(), JSON.stringify(event))
      // Cut short, a later tick goes on from where this one got to; read to the end, it is done. Only from the point
      // it read from: another process on the board may have moved it meanwhile.
      if (resume !== undefined) {
        ctx.db.raw.prepare("update cursors set seq = ? where name = ? and profile = '' and seq = ?").get(resume, name, pending.seq)
        waitFor(CATCHUP_MORE_WAIT_MS)
      } else {
        ctx.db.raw.prepare("delete from cursors where name = ? and profile = '' and seq = ?").get(name, pending.seq)
        ctx.db.raw.prepare("delete from cursors where name = ? and profile = ''").get(wait)
      }
    })
    fetched += events.length
  }
  if (fetched) skipped.push(...importPending(ctx, sync).stale)
  return { fetched, skipped }
}
