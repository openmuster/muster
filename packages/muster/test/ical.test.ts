// The iCalendar reader a calendar source looks with: lines unfolded, parameters read, text unescaped, and only a
// VEVENT's own properties kept.
import { describe, expect, it } from 'vitest'
import { readCalendar, shownTime } from '../src/sources/ical.ts'

const ics = (...lines: string[]) => [...lines].join('\r\n') + '\r\n'

describe('readCalendar', () => {
  it('unfolds a line continued with a space or a tab, after CRLF or a bare LF', () => {
    const [event] = readCalendar(['BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'UID:a', 'SUMMARY:Quarterly plan', ' ning with the', '\t team', 'LOCATION:Room', ' 4', 'END:VEVENT', 'END:VCALENDAR'].map((line, at) => (at === 6 ? `${line}\n` : `${line}\r\n`)).join(''))
    expect(event!.summary).toBe('Quarterly planning with the team')
    expect(event!.location).toBe('Room4')
  })

  it('unescapes text in one pass: \\, \\; \\n \\N and \\\\', () => {
    const [event] = readCalendar(ics('BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'UID:a', 'SUMMARY:Lunch\\, then review\\; bring notes', 'LOCATION:Line one\\nLine two\\NThree \\\\n stays', 'END:VEVENT', 'END:VCALENDAR'))
    expect(event!.summary).toBe('Lunch, then review; bring notes')
    expect(event!.location).toBe('Line one\nLine two\nThree \\n stays')
  })

  it('reads a DATE, a UTC time, a floating time and one with a TZID, quoted or not', () => {
    const [a, b] = readCalendar(ics(
      'BEGIN:VCALENDAR',
      'BEGIN:VEVENT', 'UID:a', 'DTSTART;VALUE=DATE:20261214', 'DTEND;VALUE=DATE:20261215', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:b', 'DTSTART;TZID=Europe/Berlin:20261214T090000', 'DTEND;TZID="America/New_York";X-NOTE="a:b;c":20261214T100000', 'RECURRENCE-ID:20261214T080000Z', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:c', 'DTSTART:20261214T090000', 'END:VEVENT',
      'END:VCALENDAR',
    ))
    expect(a!.start).toEqual({ value: '20261214', kind: 'date', iso: '2026-12-14' })
    expect(b!.start).toEqual({ value: '20261214T090000', kind: 'zoned', tzid: 'Europe/Berlin', iso: '2026-12-14T09:00:00' })
    expect(b!.end).toEqual({ value: '20261214T100000', kind: 'zoned', tzid: 'America/New_York', iso: '2026-12-14T10:00:00' })
    expect(b!.recurrenceId).toEqual({ value: '20261214T080000Z', kind: 'utc', iso: '2026-12-14T08:00:00Z' })
    const all = readCalendar(ics('BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'UID:c', 'DTSTART:20261214T090000', 'END:VEVENT', 'END:VCALENDAR'))
    expect(all[0]!.start).toEqual({ value: '20261214T090000', kind: 'floating', iso: '2026-12-14T09:00:00' })
    expect([a!.start, b!.start, b!.recurrenceId, all[0]!.start, undefined].map(shownTime)).toEqual(['2026-12-14', '2026-12-14 09:00 (Europe/Berlin)', '2026-12-14 08:00 UTC', '2026-12-14 09:00', 'no time given'])
  })

  it('keeps an event\'s own properties, and skips VTIMEZONE and a VALARM inside it', () => {
    const events = readCalendar(ics(
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Example//EN',
      'BEGIN:VTIMEZONE', 'TZID:Europe/Berlin', 'BEGIN:STANDARD', 'DTSTART:19701025T030000', 'TZNAME:CET', 'END:STANDARD', 'END:VTIMEZONE',
      'BEGIN:VEVENT', 'UID:x@example.com', 'SEQUENCE:3', 'STATUS:confirmed', 'URL:https://example.com/e/x', 'SUMMARY:Standup', 'X-UNKNOWN;FOO=bar:baz',
      'BEGIN:VALARM', 'ACTION:DISPLAY', 'SUMMARY:Alarm text', 'DESCRIPTION:Reminder', 'END:VALARM',
      'LOCATION:Room 1', 'END:VEVENT',
      'BEGIN:VTODO', 'UID:todo', 'SUMMARY:Not an event', 'END:VTODO',
      'END:VCALENDAR',
    ))
    expect(events).toEqual([{ uid: 'x@example.com', sequence: 3, status: 'CONFIRMED', url: 'https://example.com/e/x', summary: 'Standup', location: 'Room 1' }])
  })

  it('refuses what is no calendar, or one cut short', () => {
    const code = (text: string) => {
      try {
        readCalendar(text)
        return 'ok'
      } catch (error) {
        return (error as { code?: string }).code
      }
    }
    expect(code('<html><body>Sign in</body></html>')).toBe('parse')
    expect(code('')).toBe('parse')
    expect(code(ics('BEGIN:VEVENT', 'UID:a', 'END:VEVENT'))).toBe('parse')
    expect(code(ics('BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'UID:a'))).toBe('parse')
    expect(code(ics('BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'END:VTODO', 'END:VCALENDAR'))).toBe('parse')
    expect(code(ics('BEGIN:VCALENDAR', 'END:VCALENDAR'))).toBe('ok')
  })
})
