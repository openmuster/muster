import { misuse } from '../failure.ts'

/**
 * A cron expression, read: the minutes, hours, days, months and weekdays it fires on. `anyDay` and
 * `anyWeekday` say a field began with `*`: when neither does, a day matches if either field matches.
 */
export type Cron = { minutes: number[]; hours: number[]; days: Set<number>; months: Set<number>; weekdays: Set<number>; anyDay: boolean; anyWeekday: boolean }

const MACROS: Record<string, string> = { '@hourly': '0 * * * *', '@daily': '0 0 * * *', '@weekly': '0 0 * * 0', '@monthly': '0 0 1 * *' }
const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']
const WEEKDAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT']
/** The most days each month has, February in a leap year. */
const MONTH_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]

type Field = { name: string; min: number; max: number; names?: string[]; first?: number }
const FIELDS: Field[] = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day of the month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12, names: MONTHS, first: 1 },
  { name: 'day of the week', min: 0, max: 7, names: WEEKDAYS, first: 0 },
]

const MIN = 60_000
const DAY = 86_400_000
/** How far ahead a next fire is looked for: eight years, the longest gap between two 29 Februaries. */
const SEARCH_DAYS = 8 * 366

/** The longest cron expression and zone name taken: far more than any real one needs. */
export const CRON_MAX = 256
export const TZ_MAX = 64
/** How many zones keep a formatter at once. Only canonical names are kept, so one zone is one entry. */
export const ZONE_CACHE_MAX = 256

const HINT = "Five fields, minute hour day month weekday, such as '0 9 * * MON-FRI', or one of @hourly, @daily, @weekly, @monthly."
const bad = (expr: string, why: string, hint = HINT) => misuse('invalid_schedule', `"${expr}" isn't a cron expression: ${why}.`, hint)

/** Edits between two words, a swap of two letters being one, for a did-you-mean: the policy layer reads nothing from the CLI. */
function distance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)))
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1))
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 1)
    }
  }
  return d[a.length]![b.length]!
}

const meant = (said: string, known: readonly string[]) => known.find((name) => distance(said, name) <= 1)

function value(expr: string, field: Field, token: string): number {
  if (/^\d+$/.test(token)) {
    const n = Number(token)
    if (n < field.min || n > field.max) throw bad(expr, `${n} is not a ${field.name} (${field.min} to ${field.max})`)
    return n
  }
  const upper = token.toUpperCase()
  const at = field.names?.indexOf(upper) ?? -1
  if (at !== -1) return at + field.first!
  const close = field.names && meant(upper, field.names)
  throw bad(expr, `"${token}" is not a ${field.name}`, close ? `Did you mean ${close}?` : undefined)
}

function values(expr: string, field: Field, text: string): number[] {
  const out = new Set<number>()
  for (const part of text.split(',')) {
    const match = /^(\*|[a-z0-9]+(?:-[a-z0-9]+)?)(?:\/(\d+))?$/i.exec(part)
    if (!match) throw bad(expr, `"${part}" in the ${field.name} is not a value, a range or a step`)
    const step = match[2] === undefined ? 1 : Number(match[2])
    if (step < 1) throw bad(expr, `a step of ${match[2]} in the ${field.name}`)
    let low = field.min
    let high = field.max
    if (match[1] !== '*') {
      const [from, to] = match[1]!.split('-') as [string, string | undefined]
      low = value(expr, field, from)
      // `5/15` is from 5 to the end, every 15.
      high = to !== undefined ? value(expr, field, to) : match[2] !== undefined ? field.max : low
      if (low > high) throw bad(expr, `the range ${match[1]} in the ${field.name} runs backwards`)
    }
    for (let n = low; n <= high; n += step) out.add(n)
  }
  return [...out].sort((a, b) => a - b)
}

/**
 * Reads a five-field cron expression or one of its names, and refuses one it can't read, or one that
 * never fires (31 February), as `invalid_schedule`.
 */
export function parseCron(expr: string): Cron {
  if (expr.length > CRON_MAX) throw misuse('invalid_schedule', `A cron expression is at most ${CRON_MAX} characters.`, HINT)
  const trimmed = expr.trim()
  let text = trimmed
  if (trimmed.startsWith('@')) {
    const macro = MACROS[trimmed.toLowerCase()]
    if (!macro) {
      const close = meant(trimmed.toLowerCase(), Object.keys(MACROS))
      throw bad(expr, `there is no ${trimmed}`, close ? `Did you mean ${close}?` : undefined)
    }
    text = macro
  }
  const parts = text.split(/\s+/).filter(Boolean)
  if (parts.length !== 5) throw bad(expr, `it has ${parts.length} field${parts.length === 1 ? '' : 's'}, not 5`)
  const [minutes, hours, days, months, weekdays] = parts.map((part, i) => values(expr, FIELDS[i]!, part)) as [number[], number[], number[], number[], number[]]
  const cron: Cron = {
    minutes,
    hours,
    days: new Set(days),
    months: new Set(months),
    weekdays: new Set(weekdays.map((day) => day % 7)),
    anyDay: parts[2]!.startsWith('*'),
    anyWeekday: parts[4]!.startsWith('*'),
  }
  // With every weekday allowed, only the days of the month say when: one no month it names has never comes.
  if (cron.anyWeekday && !months.some((month) => days.some((day) => day <= MONTH_DAYS[month - 1]!))) throw bad(expr, 'it never fires: no month it names has that day', 'Check the day of the month against the months.')
  return cron
}

/** A formatter per zone, under its canonical name only: `europe/bucharest` and `US/Eastern` add no entry of their own. */
const formats = new Map<string, Intl.DateTimeFormat>()

/** How many zones have a formatter kept. */
export const zonesCached = () => formats.size

const ZONE_HINT = 'Give an IANA zone, such as Europe/Bucharest or America/New_York.'

/**
 * The IANA zone as Intl names it (`europe/bucharest` is `Europe/Bucharest`, `US/Eastern` is `America/New_York`),
 * or `invalid_schedule` for one it doesn't know. Checked with a formatter of its own, so what a caller types
 * never becomes a cache key: only the canonical name is kept and stored.
 */
export function zoneOf(tz: string): string {
  if (tz.length > TZ_MAX) throw misuse('invalid_schedule', `A time zone is at most ${TZ_MAX} characters.`, ZONE_HINT)
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: tz }).resolvedOptions().timeZone
  } catch {
    throw misuse('invalid_schedule', `"${tz}" isn't a time zone.`, ZONE_HINT)
  }
}

/** The formatter for a zone already made canonical by `zoneOf`. */
function formatFor(zone: string): Intl.DateTimeFormat {
  let format = formats.get(zone)
  if (!format) {
    // Held to a number of zones: the oldest goes first, and is made again if it is asked for.
    if (formats.size >= ZONE_CACHE_MAX) formats.delete(formats.keys().next().value!)
    format = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })
    formats.set(zone, format)
  }
  return format
}

/** The wall clock in `tz` at instant `at`, as if that wall time were UTC: what arithmetic on dates uses. */
function wallOf(at: number, tz: string): number {
  const parts: Record<string, number> = {}
  for (const part of formatFor(tz).formatToParts(new Date(at))) if (part.type !== 'literal') parts[part.type] = Number(part.value)
  return Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!, parts.second!)
}

/**
 * The instant a wall time in `tz` stands for. A time the clocks pass twice is the first of the two. One they
 * skip is the first minute after the gap, so a send due in it goes once, as the clocks come back.
 */
function instantOf(wall: number, tz: string): number {
  const offsets = [...new Set([wall - DAY, wall, wall + DAY].map((at) => wallOf(at, tz) - at))].sort((a, b) => b - a)
  const found = offsets.map((offset) => wall - offset).filter((at) => wallOf(at, tz) === wall)
  if (found.length) return Math.min(...found)
  // In a gap: the wall clock read before it at the first of these and after it at the second. The jump is between.
  let before = wall - offsets[0]!
  let after = wall - offsets.at(-1)!
  while (after - before > MIN) {
    const middle = before + Math.floor((after - before) / 2 / MIN) * MIN
    if (wallOf(middle, tz) > wall) after = middle
    else before = middle
  }
  return after
}

const matchesDay = (cron: Cron, day: Date) => {
  if (!cron.months.has(day.getUTCMonth() + 1)) return false
  const inMonth = cron.days.has(day.getUTCDate())
  const inWeek = cron.weekdays.has(day.getUTCDay())
  if (cron.anyDay && cron.anyWeekday) return true
  if (cron.anyDay) return inWeek
  if (cron.anyWeekday) return inMonth
  return inMonth || inWeek
}

/**
 * The first instant after `after` at which `cron` fires in `tz`, or null if it doesn't within eight years.
 * It walks the wall clock's days and times in order and turns each into an instant, so each wall time fires
 * once whatever the clocks do.
 */
export function nextFire(cron: Cron, given: string, after: number): number | null {
  const tz = zoneOf(given)
  const start = Math.floor(wallOf(after, tz) / MIN) * MIN + MIN
  const firstDay = Math.floor(start / DAY) * DAY
  for (let n = 0; n < SEARCH_DAYS; n++) {
    const day = firstDay + n * DAY
    if (!matchesDay(cron, new Date(day))) continue
    for (const hour of cron.hours) {
      if (day + (hour + 1) * 60 * MIN <= start) continue
      for (const minute of cron.minutes) {
        const wall = day + (hour * 60 + minute) * MIN
        if (wall < start) continue
        const at = instantOf(wall, tz)
        if (at > after) return at
      }
    }
  }
  return null
}
