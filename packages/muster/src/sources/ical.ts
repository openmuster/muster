import { failed } from './fetch.ts'

/**
 * A small iCalendar (RFC 5545) reader: enough of a `.ics` feed to tell its entries apart and see when one moves.
 * It unfolds lines, reads property parameters and escaped text, and keeps each `VEVENT`'s UID, SEQUENCE,
 * RECURRENCE-ID, DTSTART, DTEND, SUMMARY, LOCATION, STATUS and URL. Every other component (`VTIMEZONE`, a `VALARM`
 * inside an event, `VTODO`) and property is skipped. A time is kept as written, with a best-effort ISO string: no
 * time zone is converted, and no RRULE is expanded, so a recurring entry is one entry.
 */

/** A DATE or DATE-TIME as the calendar wrote it. */
export type ICalTime = {
  /** The value as written: `20261214`, `20261214T090000Z`. */
  value: string
  /** A whole day, a UTC time, a time with no zone (floating), or a time in the zone `tzid` names. */
  kind: 'date' | 'utc' | 'floating' | 'zoned'
  tzid?: string
  /** `2026-12-14`, `2026-12-14T09:00:00Z`, or `2026-12-14T09:00:00` (local to `tzid`, or floating): the value as written when it doesn't read. */
  iso: string
}

/** One VEVENT: what a calendar source compares from look to look. */
export type ICalEvent = {
  uid?: string
  sequence: number
  recurrenceId?: ICalTime
  start?: ICalTime
  end?: ICalTime
  summary?: string
  location?: string
  status?: string
  url?: string
}

/** How much of a text value is read: more is cut, so a hostile one costs little. */
const VALUE_MAX = 4000
/** The highest SEQUENCE kept: past it, the number is this. */
const SEQUENCE_MAX = 1_000_000_000

/** One content line: `NAME;PARAM=value;PARAM="quoted":value`. Null when it isn't one. */
export function contentLine(line: string): { name: string; params: Record<string, string>; value: string } | null {
  const named = /^[A-Za-z0-9-]+/.exec(line)
  if (!named) return null
  const name = named[0].toUpperCase()
  const params: Record<string, string> = {}
  let at = named[0].length
  while (line[at] === ';') {
    const eq = line.indexOf('=', at + 1)
    if (eq === -1) return null
    const param = line.slice(at + 1, eq).toUpperCase()
    let value = ''
    at = eq + 1
    // A parameter value may be a list, and any part of it quoted: a ":" or ";" in quotes is the value's.
    for (;;) {
      if (line[at] === '"') {
        const close = line.indexOf('"', at + 1)
        if (close === -1) return null
        value += line.slice(at + 1, close)
        at = close + 1
      } else {
        const stop = line.slice(at).search(/[;:,]/)
        if (stop === -1) return null
        value += line.slice(at, at + stop)
        at += stop
      }
      if (line[at] !== ',') break
      value += ','
      at += 1
    }
    params[param] = value
  }
  if (line[at] !== ':') return null
  return { name, params, value: line.slice(at + 1) }
}

/** A TEXT value unescaped in one pass: `\,` `\;` `\\` and `\n` (or `\N`) as a comma, semicolon, backslash and line break. */
export const unescapeText = (value: string) => value.slice(0, VALUE_MAX).replace(/\\([\\,;nN])/g, (_, char: string) => (char === 'n' || char === 'N' ? '\n' : char))

/** A DATE or DATE-TIME value, with its parameters. */
export function readTime(value: string, params: Record<string, string>): ICalTime {
  const written = value.trim().slice(0, 64)
  const tzid = params.TZID?.trim().slice(0, 64) || undefined
  const date = /^(\d{4})(\d{2})(\d{2})$/.exec(written)
  if (date) return { value: written, kind: 'date', iso: `${date[1]}-${date[2]}-${date[3]}` }
  const time = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/i.exec(written)
  const iso = time ? `${time[1]}-${time[2]}-${time[3]}T${time[4]}:${time[5]}:${time[6]}` : written
  if (time?.[7]) return { value: written, kind: 'utc', iso: `${iso}Z` }
  if (tzid) return { value: written, kind: 'zoned', tzid, iso }
  return { value: written, kind: 'floating', iso }
}

/** A time as an item says it: `2026-12-14`, `2026-12-14 09:00 UTC`, `2026-12-14 09:00 (Europe/Berlin)`, or `2026-12-14 09:00` when floating. */
export function shownTime(time: ICalTime | undefined): string {
  if (!time) return 'no time given'
  const at = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(time.iso)
  if (!at) return time.iso
  if (time.kind === 'utc') return `${at[1]} ${at[2]} UTC`
  if (time.kind === 'zoned') return `${at[1]} ${at[2]} (${time.tzid})`
  return `${at[1]} ${at[2]}`
}

/**
 * The VEVENTs of a calendar, in the order it gives them. Throws a `parse` failure for what is no calendar: no
 * `BEGIN:VCALENDAR` first, an `END` that closes nothing open, or a component left open at the end, which is what a
 * cut-off download looks like.
 */
export function readCalendar(text: string): ICalEvent[] {
  // Unfolding: a line break followed by a space or tab continues the line before it. Bare LF is taken as CRLF.
  const lines = text.replace(/^﻿/, '').replace(/\r?\n[ \t]/g, '').split(/\r?\n|\r/)
  const open: string[] = []
  const events: ICalEvent[] = []
  let event: ICalEvent | null = null
  let seen = false
  for (const raw of lines) {
    if (raw.trim() === '') continue
    const line = contentLine(raw)
    if (line === null) {
      if (!seen) throw failed('parse', 'not a calendar: it does not start with BEGIN:VCALENDAR')
      continue
    }
    if (line.name === 'BEGIN') {
      const component = line.value.trim().toUpperCase()
      if (!seen && component !== 'VCALENDAR') throw failed('parse', 'not a calendar: it does not start with BEGIN:VCALENDAR')
      seen = true
      open.push(component)
      if (component === 'VEVENT' && open.length === 2 && open[0] === 'VCALENDAR') event = { sequence: 0 }
      continue
    }
    if (!seen) throw failed('parse', 'not a calendar: it does not start with BEGIN:VCALENDAR')
    if (line.name === 'END') {
      const component = line.value.trim().toUpperCase()
      if (open.at(-1) !== component) throw failed('parse', `not a calendar: END:${component.slice(0, 40)} closes ${open.length ? `${open.at(-1)!.slice(0, 40)}` : 'nothing'}`)
      open.pop()
      if (component === 'VEVENT' && event !== null && open.length === 1) {
        events.push(event)
        event = null
      }
      continue
    }
    // Only an event's own properties: an alarm's SUMMARY inside it is the alarm's.
    if (event === null || open.at(-1) !== 'VEVENT') continue
    switch (line.name) {
      case 'UID':
        event.uid = line.value.trim().slice(0, VALUE_MAX) || undefined
        break
      case 'SEQUENCE': {
        const number = Number.parseInt(line.value.trim(), 10)
        event.sequence = Number.isFinite(number) && number > 0 ? Math.min(number, SEQUENCE_MAX) : 0
        break
      }
      case 'RECURRENCE-ID':
        event.recurrenceId = readTime(line.value, line.params)
        break
      case 'DTSTART':
        event.start = readTime(line.value, line.params)
        break
      case 'DTEND':
        event.end = readTime(line.value, line.params)
        break
      case 'SUMMARY':
        event.summary = unescapeText(line.value)
        break
      case 'LOCATION':
        event.location = unescapeText(line.value)
        break
      case 'STATUS':
        event.status = line.value.trim().toUpperCase().slice(0, 40)
        break
      case 'URL':
        event.url = line.value.trim().slice(0, VALUE_MAX)
        break
    }
  }
  if (!seen) throw failed('parse', 'not a calendar: it does not start with BEGIN:VCALENDAR')
  if (open.length) throw failed('parse', `not a calendar: it ends with ${open.at(-1)!.slice(0, 40)} still open, as a download cut short does`)
  return events
}
