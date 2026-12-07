import { Failure, misuse } from '../failure.ts'
import { channelPath, messageText, runMarkOf, type By, type Caller } from '../model.ts'
import { append } from '../store/log.ts'
import { checkBlocks } from './blocks.ts'
import { allowed, appendAs, authorize, byOf, findMessage, messageFor, runStamp, type Context } from './context.ts'
import { nextFire, parseCron, zoneOf, type Cron } from './cron.ts'

export type Schedule = {
  id: number
  by: By
  channel: string
  thread: number | null
  text: string
  every: number | null
  /** A cron expression, for a schedule that sends at the times it names, and the IANA zone it is read in. */
  cron: string | null
  tz: string | null
  times: number | null
  until: string | null
  fired: number
  next: string | null
  canceled: boolean
}

export const EVERY_MIN_S = 60
/** How far out a schedule reaches: its period, its first send and its stop. A year, and a day for a leap year. */
export const AHEAD_MAX_S = 366 * 86_400
/** The longest a slot may be late and still be sent. */
const GRACE_MAX_MS = 7_200_000
/** How late a slot may be and still be sent: half the period, between two minutes and two hours. A cron schedule's period is the gap to its next time. */
export const graceMs = (everyS: number | null) => Math.min(Math.max((everyS ?? 240) * 500, 120_000), GRACE_MAX_MS)
/** At most this many schedules catch up in one tick after downtime; the rest wait for the next. */
export const CATCH_UP_MAX = 5
/** How many schedules one token held to channels may have going at once. The board's owner has no such limit. */
export const SCHEDULES_MAX = 20

type Row = { id: number; principal: string; profile: string | null; channel: string; thread: number | null; text: string; every_s: number | null; times: number | null; until: string | null; fired: number; next_at: string | null; canceled: number; jti: string | null; no_sync: number; cron: string | null; tz: string | null; run: string | null }

const toSchedule = (row: Row): Schedule => ({
  id: row.id,
  by: { principal: row.principal, profile: row.profile },
  channel: row.channel,
  thread: row.thread,
  text: row.text,
  every: row.every_s,
  cron: row.cron,
  tz: row.tz,
  times: row.times,
  until: row.until,
  fired: row.fired,
  next: row.next_at,
  canceled: row.canceled === 1,
})

export type ScheduleRequest = {
  /** A channel to post in, or a thread to reply in. */
  channel?: string
  thread?: number
  text: string
  /** When the first one goes out. Default: one period from now, or now for a one-off. Not with `cron`. */
  at?: string
  /** Seconds between sends. */
  every?: number
  /** A five-field cron expression, or `@hourly`, `@daily`, `@weekly`, `@monthly`: it sends at each time it names. Not with `every`. */
  cron?: string
  /** The IANA zone `cron` is read in. Default: the zone of the machine that makes it. */
  tz?: string
  times?: number
  until?: string
  /** What it sends stays on the board, never mirrored to a synced platform, as a post's `noSync`. */
  noSync?: boolean
}

export function create(ctx: Context, caller: Caller, request: ScheduleRequest): Schedule {
  const text = messageText(request.text)
  if (request.every !== undefined && (!Number.isFinite(request.every) || request.every < EVERY_MIN_S)) throw misuse('invalid_schedule', `--every is at least ${EVERY_MIN_S} seconds.`)
  if (request.times !== undefined && (!Number.isInteger(request.times) || request.times < 1)) throw misuse('invalid_schedule', '--times is a whole number of at least 1.')
  if (request.every !== undefined && request.every > AHEAD_MAX_S) throw misuse('invalid_schedule', '--every is at most a year.')
  for (const [name, given] of [['--cron', request.cron], ['--tz', request.tz]] as const) if (given !== undefined && typeof given !== 'string') throw misuse('invalid_schedule', `${name} is text.`)
  if (request.cron !== undefined && request.every !== undefined) throw misuse('invalid_schedule', 'A schedule sends on --every or on --cron, not both.')
  if (request.cron !== undefined && request.at !== undefined) throw misuse('invalid_schedule', "A cron schedule's first send is the next time it names: it takes no --at or --in.")
  if (request.tz !== undefined && request.cron === undefined) throw misuse('invalid_schedule', '--tz is the zone a --cron expression is read in: give it with --cron.')
  for (const instant of [request.at, request.until]) if (instant !== undefined && Number.isNaN(Date.parse(instant))) throw misuse('invalid_schedule', `"${instant}" isn't a time.`)
  return ctx.db.write(() => {
    let channel: string
    let thread: number | null = null
    if (request.thread !== undefined) {
      const target = messageFor(ctx, caller, request.thread)
      channel = target.channel
      thread = target.thread
    } else if (request.channel !== undefined) channel = channelPath(request.channel)
    else throw misuse('invalid_schedule', 'Name a channel or a thread.')
    authorize(caller, channel, 'post')
    // Read only once the caller may post here: an expression or zone from someone who may not is never parsed.
    const cron = request.cron === undefined ? null : { text: request.cron.trim(), parsed: parseCron(request.cron) }
    // Settled now and kept: the zone it was made in, so moving the board to another machine changes nothing.
    const tz = cron === null ? null : zoneOf(request.tz ?? new Intl.DateTimeFormat().resolvedOptions().timeZone)
    const now = ctx.now()
    // Held to a year out, so every date a schedule computes is one a Date can hold: one that can't would stop every tick.
    const horizon = now.getTime() + AHEAD_MAX_S * 1000
    const fires = cron === null ? null : nextFire(cron.parsed, tz!, now.getTime())
    if (cron !== null && fires === null) throw misuse('invalid_schedule', `"${cron.text}" never fires.`)
    const first = fires !== null ? new Date(fires) : request.at !== undefined ? new Date(request.at) : new Date(now.getTime() + (request.every ?? 0) * 1000)
    if (first.getTime() > horizon || (request.until !== undefined && Date.parse(request.until) > horizon)) {
      throw misuse('invalid_schedule', 'A schedule reaches at most a year out: its first send and its stop.')
    }
    // What a schedule sends is a message like any other, so its data is checked like any other's, now: nobody is there to refuse it when it goes out.
    checkBlocks(ctx, text)
    if (caller.can && caller.token) {
      const going = (ctx.db.raw.prepare('select count(*) as n from schedules where canceled = 0 and next_at is not null and jti = ?').get(caller.token) as { n: number }).n
      if (going >= SCHEDULES_MAX) throw new Failure('too_many_schedules', `This token has ${SCHEDULES_MAX} schedules going, which is the most it may.`, { hint: 'Cancel one with mu schedule cancel, or ask whoever runs the board.' })
    }
    const event = appendAs(
      ctx,
      caller,
      { type: 'schedule.created', by: byOf(caller), channel, thread, data: { thread, text, first: first.toISOString(), every: request.every ?? null, ...(cron ? { cron: cron.text, tz } : {}), times: request.every === undefined && cron === null ? 1 : (request.times ?? null), until: request.until ?? null, ...(caller.token ? { jti: caller.token } : {}), ...(request.noSync === true || caller.noSync === true ? { noSync: true } : {}), ...runStamp(caller) } },
      now.toISOString(),
    )
    return find(ctx, event.seq)!
  })
}

/** Whether `caller` made the schedule: the same principal, and as a profile only that profile's own. */
const mine = (caller: Caller, schedule: Schedule) => caller.principal === schedule.by.principal && (caller.profile === null || caller.profile === schedule.by.profile)

const find = (ctx: Context, id: number) => {
  const row = ctx.db.raw.prepare('select * from schedules where id = ?').get(id) as Row | undefined
  return row ? toSchedule(row) : null
}

export function list(ctx: Context, caller: Caller): { schedules: Schedule[] } {
  const rows = ctx.db.raw.prepare('select * from schedules where canceled = 0 and next_at is not null order by id').all() as Row[]
  return { schedules: rows.map(toSchedule).filter((schedule) => allowed(caller, schedule.channel, 'read') && (mine(caller, schedule) || caller.can === undefined || allowed(caller, schedule.channel, 'manage'))) }
}

export function cancel(ctx: Context, caller: Caller, request: { id: number }): Schedule {
  return ctx.db.write(() => {
    const schedule = find(ctx, request.id)
    if (!schedule) throw new Failure('not_found', `No schedule ${request.id}.`)
    // One a caller can't see doesn't exist for it; one it can see is its own to cancel, or its channel's manager's.
    if (!allowed(caller, schedule.channel, 'read')) throw new Failure('not_found', `No schedule ${request.id}.`)
    const manages = caller.can !== undefined && allowed(caller, schedule.channel, 'manage')
    if (!mine(caller, schedule) && !manages) throw new Failure('not_yours', `Schedule ${request.id} isn't yours to cancel.`)
    // Its own to cancel, and canceling is a write: it takes what making the schedule took.
    if (!manages) authorize(caller, schedule.channel, 'post')
    if (!schedule.canceled) appendAs(ctx, caller, { type: 'schedule.canceled', by: byOf(caller), channel: schedule.channel, thread: schedule.thread, data: { id: schedule.id } }, ctx.now().toISOString())
    return find(ctx, request.id)!
  })
}

/**
 * Sends what is due. Each send is one transaction that also records its slot, so a slot is sent once
 * however many processes tick, and a crash between two sends loses neither. After downtime a schedule
 * sends one message for all the slots it missed, if the latest of them is within its grace.
 *
 * A schedule made with a token is that token's doing: once the board's owner stops the token, `stopped`
 * says so, and the schedule is canceled here instead of sent. It writes as the token's profile, and
 * would otherwise go on doing so for as long as it repeats.
 */
export function tick(ctx: Context, stopped?: (token: string) => boolean): { sent: number[]; skipped: number[]; canceled: number[] } {
  const now = ctx.now().getTime()
  const due = (ctx.db.raw.prepare('select id from schedules where canceled = 0 and next_at is not null and next_at <= ? order by next_at').all(new Date(now).toISOString()) as { id: number }[]).slice(0, CATCH_UP_MAX)
  const sent: number[] = []
  const skipped: number[] = []
  const canceled: number[] = []
  for (const { id } of due) {
    try {
      sendDue(ctx, id, now, stopped, { sent, skipped, canceled })
    } catch (error) {
      // One schedule the board can't send, such as one made before schedules were held to a year, is canceled
      // in a write of its own: left due, it would be tried, and fail, before every other schedule on every tick.
      ctx.db.write(() => {
        const row = ctx.db.raw.prepare('select channel, thread from schedules where id = ?').get(id) as { channel: string; thread: number | null }
        append(ctx.db, { type: 'schedule.canceled', by: { principal: 'board', profile: null }, channel: row.channel, thread: row.thread, data: { id, why: 'unsendable', error: (error as Error).message } }, new Date(now).toISOString())
      })
      canceled.push(id)
    }
  }
  return { sent, skipped, canceled }
}

/** Sends, skips or cancels one due schedule, in one write. */
function sendDue(ctx: Context, id: number, now: number, stopped: ((token: string) => boolean) | undefined, { sent, skipped, canceled }: { sent: number[]; skipped: number[]; canceled: number[] }): void {
  ctx.db.write(() => {
    const row = ctx.db.raw.prepare('select * from schedules where id = ?').get(id) as Row
    if (row.canceled === 1 || row.next_at === null || Date.parse(row.next_at) > now) return
    // What token made it, whether it stays off every platform, and the run that set it, as the event that made it said.
    const made = { jti: row.jti, no_sync: row.no_sync, run: row.run === null ? null : runMarkOf(JSON.parse(row.run)) }
    if (stopped && made.jti && stopped(made.jti)) {
      append(ctx.db, { type: 'schedule.canceled', by: { principal: 'board', profile: null }, channel: row.channel, thread: row.thread, data: { id, why: 'token_revoked' } }, new Date(now).toISOString())
      canceled.push(id)
      return
    }
    const by: By = { principal: row.principal, profile: row.profile }
    // The slot to send is the latest one due: the ones before it were missed, and one message stands for them.
    let slot = Date.parse(row.next_at)
    let following: number | null
    let period = row.every_s
    if (row.cron !== null) {
      ;({ slot, following } = cronSlot(parseCron(row.cron), row.tz!, slot, now))
      period = following === null ? null : (following - slot) / 1000
    } else {
      if (row.every_s !== null) slot += Math.floor((now - slot) / (row.every_s * 1000)) * row.every_s * 1000
      following = row.every_s === null ? null : slot + row.every_s * 1000
    }
    const fired = row.fired + 1
    const over = following === null || (row.times !== null && fired >= row.times) || (row.until !== null && following > Date.parse(row.until))
    const next = over ? null : new Date(following!).toISOString()
    const at = new Date(now).toISOString()
    const root = row.thread === null ? null : findMessage(ctx.db, row.thread)
    if (now - slot > graceMs(period) || (row.thread !== null && (!root || root.deleted))) {
      append(ctx.db, { type: 'schedule.skipped', by: { principal: 'board', profile: null }, channel: row.channel, thread: row.thread, data: { id, slot: new Date(slot).toISOString(), next } }, at)
      skipped.push(id)
      return
    }
    if (ctx.db.raw.prepare('select 1 from slots where schedule = ? and slot = ?').get(id, new Date(slot).toISOString())) return
    append(
      ctx.db,
      {
        type: 'message.posted',
        by,
        channel: row.channel,
        thread: row.thread ?? 'self',
        // Kept off every platform as the token or request that made it said, or as its thread is, as a reply would be.
        // Its words are the board's: whoever set the schedule wrote them. A run that set it marks it, as what it posts itself.
        data: { re: row.thread, replyTo: null, text: row.text, labels: {}, attachments: [], noSync: made.no_sync === 1 || root?.noSync === true, mentions: [], untrusted: null, ...(made.run ? { run: made.run } : {}), schedule: { id, n: fired, slot: new Date(slot).toISOString(), next } },
      },
      at,
    )
    sent.push(id)
  })
}

/**
 * A cron schedule's latest slot due by `now`, from the one it was waiting for, and the time after it. Only the
 * last two hours, the longest grace, are walked: a slot before them is skipped whichever it is, so a schedule
 * that fires each minute and was asleep a month costs a hundred and twenty steps, not forty thousand.
 */
function cronSlot(cron: Cron, tz: string, due: number, now: number): { slot: number; following: number | null } {
  let slot = due
  const floor = now - GRACE_MAX_MS - 60_000
  if (slot < floor) {
    const probe = nextFire(cron, tz, floor)
    if (probe === null || probe > now) return { slot, following: probe }
    slot = probe
  }
  for (;;) {
    const following = nextFire(cron, tz, slot)
    if (following === null || following > now) return { slot, following }
    slot = following
  }
}
