// `source.calendar()`: an .ics URL looked at every so often, an item for each entry new, moved or gone. The calendar is
// served by a server in this process on 127.0.0.1, so nothing here goes out to the network; the board is a real one in
// a folder. The fixtures are shaped as Google Calendar's and Outlook's exports are.
import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { board, source } from '../src/index.ts'
import { calendarStart, ENTRIES_MAX, look } from '../src/sources/calendar.ts'
import { sourceApi } from '../src/sources/host.ts'
import type { CheckedCalendar, CheckedSource } from '../src/sources/source.ts'
import { tempDir } from './helpers.ts'

type Ev = { uid: string; summary?: string; start: string; end?: string; location?: string; status?: string; seq?: number; rid?: string; rrule?: string; url?: string }

const lines = (all: string[]) => `${all.join('\r\n')}\r\n`

/** A calendar as Google Calendar exports one: times with a TZID, a VTIMEZONE, folded long lines. */
const google = (events: Ev[]) => lines([
  'BEGIN:VCALENDAR', 'PRODID:-//Google Inc//Google Calendar 70.9054//EN', 'VERSION:2.0', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', 'X-WR-CALNAME:Team', 'X-WR-TIMEZONE:Europe/Berlin',
  'BEGIN:VTIMEZONE', 'TZID:Europe/Berlin', 'X-LIC-LOCATION:Europe/Berlin', 'BEGIN:STANDARD', 'TZOFFSETFROM:+0200', 'TZOFFSETTO:+0100', 'TZNAME:CET', 'DTSTART:19701025T030000', 'RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU', 'END:STANDARD', 'END:VTIMEZONE',
  ...events.flatMap((ev) => [
    'BEGIN:VEVENT',
    `DTSTART;TZID=Europe/Berlin:${ev.start}`,
    ...(ev.end ? [`DTEND;TZID=Europe/Berlin:${ev.end}`] : []),
    ...(ev.rrule ? [`RRULE:${ev.rrule}`] : []),
    'DTSTAMP:20261201T120000Z',
    `UID:${ev.uid}`,
    ...(ev.rid ? [`RECURRENCE-ID;TZID=Europe/Berlin:${ev.rid}`] : []),
    'CREATED:20261101T100000Z',
    'DESCRIPTION:Join with Google Meet: https://meet.google.com/abc-defg-hij\\nOr dial: +1 555',
    ' 0100',
    'LAST-MODIFIED:20261201T120000Z',
    `LOCATION:${ev.location ?? ''}`,
    `SEQUENCE:${ev.seq ?? 0}`,
    `STATUS:${ev.status ?? 'CONFIRMED'}`,
    ...(ev.summary === undefined ? [] : [`SUMMARY:${ev.summary}`]),
    ...(ev.url ? [`URL:${ev.url}`] : []),
    'TRANSP:OPAQUE',
    'BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:This is an event reminder', 'TRIGGER:-P0DT0H10M0S', 'END:VALARM',
    'END:VEVENT',
  ]),
  'END:VCALENDAR',
])

/** A calendar as Outlook publishes one: a Windows zone name with spaces, a long UID, Microsoft's own properties. */
const outlook = (events: Ev[]) => lines([
  'BEGIN:VCALENDAR', 'METHOD:PUBLISH', 'PRODID:Microsoft Exchange Server 2010', 'VERSION:2.0', 'X-WR-CALNAME:Calendar',
  'BEGIN:VTIMEZONE', 'TZID:W. Europe Standard Time', 'BEGIN:STANDARD', 'DTSTART:16010101T030000', 'TZOFFSETFROM:+0200', 'TZOFFSETTO:+0100', 'END:STANDARD', 'END:VTIMEZONE',
  ...events.flatMap((ev) => [
    'BEGIN:VEVENT',
    'DESCRIPTION:\\n',
    `UID:${ev.uid}`,
    ...(ev.summary === undefined ? [] : [`SUMMARY:${ev.summary}`]),
    `DTSTART;TZID=W. Europe Standard Time:${ev.start}`,
    ...(ev.end ? [`DTEND;TZID=W. Europe Standard Time:${ev.end}`] : []),
    'CLASS:PUBLIC', 'PRIORITY:5', 'DTSTAMP:20261210T090000Z', 'TRANSP:OPAQUE',
    `STATUS:${ev.status ?? 'CONFIRMED'}`,
    `SEQUENCE:${ev.seq ?? 0}`,
    `LOCATION:${ev.location ?? ''}`,
    'X-MICROSOFT-CDO-APPT-SEQUENCE:0', 'X-MICROSOFT-CDO-BUSYSTATUS:BUSY',
    'END:VEVENT',
  ]),
  'END:VCALENDAR',
])

type Handler = (res: ServerResponse, headers: IncomingHttpHeaders) => void
const servers: { close(): void }[] = []
afterEach(() => {
  for (const server of servers.splice(0)) server.close()
})

/** A server on 127.0.0.1, port 0, whose answer each test sets. Every request's headers are kept. */
async function serve() {
  let handler: Handler = (res) => res.end()
  const seen: IncomingHttpHeaders[] = []
  const server = createServer((req, res) => {
    seen.push(req.headers)
    handler(res, req.headers)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  servers.push({
    close: () => {
      server.closeAllConnections()
      server.close()
    },
  })
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return {
    url: `${base}/team.ics`,
    base,
    seen,
    answer: (next: Handler) => {
      handler = next
    },
    calendar: (body: string, headers: Record<string, string> = {}) => {
      handler = (res) => res.writeHead(200, { 'content-type': 'text/calendar; charset=utf-8', ...headers }).end(body)
    },
  }
}

type Cursor = { feed: string; epoch: string; looks: number; entries: Record<string, [number, string, string, string]>; etag?: string }

async function setup(more: Partial<CheckedCalendar> = {}, env: NodeJS.ProcessEnv = {}) {
  const server = await serve()
  const dir = tempDir()
  const team = board({ dir: join(dir, 'board'), principal: 'local:user:ada' })
  const logged: string[] = []
  const spec: CheckedCalendar = { name: 'cal', url: server.url, every: 1000, timeout: 5000, headers: {}, env: [], ...more }
  const checked: CheckedSource = { name: 'cal', kind: 'calendar', channel: 'ops/cal', creates: 'message', ready: false, for: null, on: null, perMinute: 1000, enabled: true, start: () => {} }
  const api = (signal = new AbortController().signal) => sourceApi(team, checked, signal, (line) => logged.push(line))
  const once = (signal?: AbortSignal, over: Partial<CheckedCalendar> = {}) => look({ ...spec, ...over }, api(signal), env)
  const messages = async () => (await team.readChannel({ channel: 'ops/cal', limit: 200 })).threads.map((thread) => thread.message).reverse()
  const texts = async () => (await messages()).map((message) => message.text)
  const titles = async () => (await texts()).map((text) => text.split('\n')[0])
  const cursor = () => team.backend.sourceState!.get('cal') as Promise<Cursor | null>
  return { server, team, logged, spec, checked, api, once, messages, texts, titles, cursor }
}

const standup: Ev = { uid: 'standup@google.com', summary: 'Standup', start: '20261214T090000', end: '20261214T091500', rrule: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR' }
const review: Ev = { uid: 'review@google.com', summary: 'Design review', start: '20261215T140000', end: '20261215T150000', location: 'Room 4' }

describe('source.calendar in the board module', () => {
  it('is checked when board() is called, and takes a webcal URL as https', () => {
    const bad = (options: Record<string, unknown>, why: RegExp) => expect(() => board({ memory: true, sources: { cal: source.calendar({ to: { channel: 'ops/cal' }, url: 'https://calendar.example.com/team.ics', ...options } as never) } })).toThrow(why)
    bad({ url: 'not a url' }, /the calendar's http, https or webcal URL/)
    bad({ url: 'file:///etc/hosts' }, /the calendar's http, https or webcal URL/)
    bad({ url: 7 }, /the calendar's http, https or webcal URL/)
    bad({ url: 'https://me:secret@calendar.example.com/team.ics' }, /user name or password in it/)
    bad({ url: 'webcal://me:secret@calendar.example.com/team.ics' }, /user name or password in it/)
    bad({ every: '0.5s' }, /at least a second/)
    bad({ timeout: 'soon' }, /how long one look may take/)
    bad({ env: ['NOT OK'] }, /environment variable names/)
    bad({ headers: { 'bad name': 'x' } }, /isn't a header name/)
    bad({ headers: { authorization: 'Bearer ${CAL_TOKEN}' } }, /reads \$\{CAL_TOKEN\}, which isn't in "env"/)
    bad({ path: 'a.b' }, /has "path", which it doesn't take/)
    const team = board({ memory: true, sources: { cal: source.calendar({ to: { channel: 'ops/cal' }, url: 'webcal://calendar.example.com/team.ics?key=hunter2', headers: { Authorization: 'Bearer ${CAL_TOKEN}' }, env: ['CAL_TOKEN'] }) } })
    expect(team.sources).toEqual([{ name: 'cal', kind: 'calendar', channel: 'ops/cal', creates: 'message', ready: false, for: null, on: null, perMinute: 60, enabled: true, calendar: { url: 'https://calendar.example.com', every: 900_000, env: ['CAL_TOKEN'] } }])
    expect(JSON.stringify(team.sources)).not.toMatch(/Bearer|hunter2/)
  })
})

describe('a look at a calendar', () => {
  it('takes its first look as the baseline, then writes new, moved and gone each once', async () => {
    const s = await setup()
    s.server.calendar(google([standup, review]))
    expect(await s.once()).toEqual({ written: 0, baseline: true })
    expect(await s.texts()).toEqual([])
    expect(s.logged.at(-1)).toMatch(/first look: 2 entries seen, none written/)
    // New.
    const offsite = { uid: 'offsite@google.com', summary: 'Offsite\\, day one', start: '20261217', location: 'Lisbon', url: 'https://example.com/offsite' }
    s.server.calendar(google([standup, review, { ...offsite, start: '20261217T000000' }]))
    expect(await s.once()).toEqual({ written: 1, baseline: false })
    expect(await s.once()).toEqual({ written: 0, baseline: false })
    // Moved: a later start, and SEQUENCE bumped as Google does.
    const moved = { ...review, start: '20261215T160000', end: '20261215T170000', seq: 1 }
    s.server.calendar(google([standup, moved, { ...offsite, start: '20261217T000000' }]))
    expect(await s.once()).toEqual({ written: 1, baseline: false })
    expect(await s.once()).toEqual({ written: 0, baseline: false })
    // Gone.
    s.server.calendar(google([standup, moved]))
    expect(await s.once()).toEqual({ written: 1, baseline: false })
    expect(await s.once()).toEqual({ written: 0, baseline: false })
    const messages = await s.messages()
    expect(messages.map((message) => [message.text, message.labels])).toEqual([
      ['New: Offsite, day one — 2026-12-17 00:00 (Europe/Berlin)\n\nWhere: Lisbon\nhttps://example.com/offsite', { change: 'new', source: 'cal' }],
      ['Moved: Design review — 2026-12-15 14:00 (Europe/Berlin) → 2026-12-15 16:00 (Europe/Berlin)\n\nWhere: Room 4\nEnds: 2026-12-15 17:00 (Europe/Berlin)', { change: 'moved', source: 'cal' }],
      ['Gone: Offsite, day one\n\nWas: 2026-12-17 00:00 (Europe/Berlin)\nNo longer in the calendar.', { change: 'gone', source: 'cal' }],
    ])
    s.team.close()
  })

  it('counts a change of summary, location or status as moved, and a SEQUENCE bump alone as nothing', async () => {
    const s = await setup()
    s.server.calendar(google([review]))
    await s.once()
    s.server.calendar(google([{ ...review, seq: 4 }]))
    expect(await s.once()).toEqual({ written: 0, baseline: false })
    s.server.calendar(google([{ ...review, seq: 4, location: 'Room 5' }]))
    expect(await s.once()).toEqual({ written: 1, baseline: false })
    s.server.calendar(google([{ ...review, seq: 4, location: 'Room 5', summary: 'Design review (moved rooms)' }]))
    expect(await s.once()).toEqual({ written: 1, baseline: false })
    s.server.calendar(google([{ ...review, seq: 4, location: 'Room 5', summary: 'Design review (moved rooms)', status: 'TENTATIVE' }]))
    expect(await s.once()).toEqual({ written: 1, baseline: false })
    expect(await s.titles()).toEqual(['Moved: Design review — 2026-12-15 14:00 (Europe/Berlin)', 'Moved: Design review (moved rooms) — 2026-12-15 14:00 (Europe/Berlin)', 'Moved: Design review (moved rooms) — 2026-12-15 14:00 (Europe/Berlin)'])
    s.team.close()
  })

  it('counts STATUS:CANCELLED as gone, and an entry cancelled and restored, or moved and back, writes each time', async () => {
    const s = await setup()
    s.server.calendar(google([standup, review]))
    await s.once()
    s.server.calendar(google([standup, { ...review, status: 'CANCELLED', seq: 1 }]))
    expect(await s.once()).toEqual({ written: 1, baseline: false })
    expect(await s.once()).toEqual({ written: 0, baseline: false })
    s.server.calendar(google([standup, review]))
    expect(await s.once()).toEqual({ written: 1, baseline: false })
    s.server.calendar(google([standup, { ...review, status: 'CANCELLED', seq: 1 }]))
    expect(await s.once()).toEqual({ written: 1, baseline: false })
    s.server.calendar(google([standup, review]))
    expect(await s.once()).toEqual({ written: 1, baseline: false })
    // Moved and back, and moved again: three changes, each written.
    s.server.calendar(google([standup, { ...review, start: '20261216T140000' }]))
    expect(await s.once()).toEqual({ written: 1, baseline: false })
    s.server.calendar(google([standup, review]))
    expect(await s.once()).toEqual({ written: 1, baseline: false })
    s.server.calendar(google([standup, { ...review, start: '20261216T140000' }]))
    expect(await s.once()).toEqual({ written: 1, baseline: false })
    const messages = await s.messages()
    expect(messages.map((message) => [message.text.split('\n')[0], message.labels.change])).toEqual([
      ['Gone: Design review', 'gone'],
      ['New: Design review — 2026-12-15 14:00 (Europe/Berlin)', 'new'],
      ['Gone: Design review', 'gone'],
      ['New: Design review — 2026-12-15 14:00 (Europe/Berlin)', 'new'],
      ['Moved: Design review — 2026-12-15 14:00 (Europe/Berlin) → 2026-12-16 14:00 (Europe/Berlin)', 'moved'],
      ['Moved: Design review — 2026-12-16 14:00 (Europe/Berlin) → 2026-12-15 14:00 (Europe/Berlin)', 'moved'],
      ['Moved: Design review — 2026-12-15 14:00 (Europe/Berlin) → 2026-12-16 14:00 (Europe/Berlin)', 'moved'],
    ])
    expect(messages[0]!.text).toBe('Gone: Design review\n\nWas: 2026-12-15 14:00 (Europe/Berlin)\nCancelled.\nWhere: Room 4\nEnds: 2026-12-15 15:00 (Europe/Berlin)')
    // An entry cancelled before the source first saw it is never written.
    s.server.calendar(google([standup, { ...review, start: '20261216T140000' }, { uid: 'never@google.com', summary: 'Never', start: '20261220T100000', status: 'CANCELLED' }]))
    expect(await s.once()).toEqual({ written: 0, baseline: false })
    s.team.close()
  })

  it('a look taken again after one cut short writes nothing twice', async () => {
    const s = await setup()
    s.server.calendar(google([standup, review]))
    await s.once()
    const before = await s.cursor()
    s.server.calendar(google([{ ...review, start: '20261216T140000' }, { uid: 'n@google.com', summary: 'N', start: '20261218T100000' }]))
    expect(await s.once()).toEqual({ written: 3, baseline: false })
    // As if the cursor had never moved: the same look again, the same keys, so the board writes nothing more.
    await s.team.backend.sourceState!.set('cal', before)
    await s.once()
    expect(await s.titles()).toHaveLength(3)
    expect(await s.once()).toEqual({ written: 0, baseline: false })
    s.team.close()
  })

  it('an unchanged recurring entry is quiet, look after look', async () => {
    const s = await setup()
    s.server.calendar(google([standup]))
    await s.once()
    for (let i = 0; i < 3; i++) expect(await s.once()).toEqual({ written: 0, baseline: false })
    expect(await s.texts()).toEqual([])
    expect(Object.keys((await s.cursor())!.entries)).toHaveLength(1)
    s.team.close()
  })

  it('a RECURRENCE-ID override is an entry of its own', async () => {
    const s = await setup()
    s.server.calendar(google([standup]))
    await s.once()
    // One Wednesday's standup moved to 10:00: a new entry, the series untouched.
    const wednesday = { uid: standup.uid, summary: 'Standup', start: '20261216T100000', end: '20261216T101500', rid: '20261216T090000', seq: 1 }
    s.server.calendar(google([standup, wednesday]))
    expect(await s.once()).toEqual({ written: 1, baseline: false })
    s.server.calendar(google([standup, { ...wednesday, start: '20261216T110000' }]))
    expect(await s.once()).toEqual({ written: 1, baseline: false })
    s.server.calendar(google([standup]))
    expect(await s.once()).toEqual({ written: 1, baseline: false })
    expect(await s.titles()).toEqual(['New: Standup — 2026-12-16 10:00 (Europe/Berlin)', 'Moved: Standup — 2026-12-16 10:00 (Europe/Berlin) → 2026-12-16 11:00 (Europe/Berlin)', 'Gone: Standup'])
    s.team.close()
  })

  it('reads an Outlook calendar, an entry with no summary, a DATE and a UTC time', async () => {
    const s = await setup()
    s.server.calendar(outlook([{ uid: '040000008200E00074C5B7101A82E00800000000', summary: 'Board review', start: '20261215T140000' }]))
    await s.once()
    s.server.calendar(outlook([{ uid: '040000008200E00074C5B7101A82E00800000000', summary: 'Board review', start: '20261215T140000' }, { uid: '040000008200E00074C5B7101A82E00800000001', start: '20261216T080000', end: '20261216T090000', location: 'Teams' }]))
    expect(await s.once()).toEqual({ written: 1, baseline: false })
    s.server.calendar(lines(['BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'UID:d', 'SUMMARY:Holiday', 'DTSTART;VALUE=DATE:20261224', 'END:VEVENT', 'BEGIN:VEVENT', 'UID:u', 'SUMMARY:Call', 'DTSTART:20261218T150000Z', 'END:VEVENT', 'END:VCALENDAR']))
    await s.once(undefined, { url: `${s.server.base}/other.ics` })
    s.server.calendar(lines(['BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'UID:d', 'SUMMARY:Holiday', 'DTSTART;VALUE=DATE:20261225', 'END:VEVENT', 'BEGIN:VEVENT', 'UID:u', 'SUMMARY:Call', 'DTSTART:20261218T160000Z', 'END:VEVENT', 'END:VCALENDAR']))
    expect(await s.once(undefined, { url: `${s.server.base}/other.ics` })).toEqual({ written: 2, baseline: false })
    expect(await s.texts()).toEqual([
      'New: (no title) — 2026-12-16 08:00 (W. Europe Standard Time)\n\nWhere: Teams\nEnds: 2026-12-16 09:00 (W. Europe Standard Time)',
      'Moved: Holiday — 2026-12-24 → 2026-12-25',
      'Moved: Call — 2026-12-18 15:00 UTC → 2026-12-18 16:00 UTC',
    ])
    s.team.close()
  })

  it('a start in a zone with a long name, its location changed, is not said to have moved in time', async () => {
    const s = await setup()
    const entry = { uid: '040000008200E00074C5B7101A82E00800000002', summary: 'Planning', start: '20261215T140000', location: 'Room 1' }
    const long = (events: Ev[]) => outlook(events).replaceAll('W. Europe Standard Time', 'Central Europe Standard Time')
    s.server.calendar(long([entry]))
    await s.once()
    s.server.calendar(long([{ ...entry, location: 'Room 2' }]))
    expect(await s.once()).toEqual({ written: 1, baseline: false })
    expect(await s.titles()).toEqual(['Moved: Planning — 2026-12-15 14:00 (Central Europe Standard Time)'])
    s.team.close()
  })

  it('sends the ETag back, and a 304 is a good look with nothing new', async () => {
    const s = await setup()
    const body = google([standup])
    s.server.answer((res, headers) => {
      if (headers['if-none-match'] === '"v1"') return void res.writeHead(304).end()
      res.writeHead(200, { etag: '"v1"', 'last-modified': 'Mon, 14 Dec 2026 10:00:00 GMT' }).end(body)
    })
    await s.once()
    expect(s.server.seen[0]!['if-none-match']).toBeUndefined()
    expect(s.server.seen[0]!.accept).toMatch(/^text\/calendar/)
    const before = await s.cursor()
    expect(before).toMatchObject({ etag: '"v1"' })
    expect(await s.once()).toEqual({ written: 0, baseline: false })
    expect(s.server.seen[1]).toMatchObject({ 'if-none-match': '"v1"', 'if-modified-since': 'Mon, 14 Dec 2026 10:00:00 GMT' })
    expect(await s.cursor()).toEqual(before)
    s.team.close()
  })
})

describe('a calendar that comes back empty or cut short', () => {
  const many = (count: number) => Array.from({ length: count }, (_, i) => ({ uid: `e${i}@google.com`, summary: `Event ${i}`, start: `202612${String(10 + (i % 18)).padStart(2, '0')}T090000` }))

  it('refuses a look that would find more than half the entries, and more than 10, gone, and writes nothing', async () => {
    const s = await setup()
    s.server.calendar(google(many(12)))
    await s.once()
    const before = await s.cursor()
    s.server.calendar(google([]))
    await expect(s.once()).rejects.toMatchObject({ code: 'parse', message: expect.stringMatching(/lost 12 of its 12 entries at once/) })
    s.server.calendar(google(many(1)))
    await expect(s.once()).rejects.toMatchObject({ code: 'parse', message: expect.stringMatching(/lost 11 of its 12/) })
    expect(await s.cursor()).toEqual(before)
    expect(await s.texts()).toEqual([])
    // Ten gone at once is a real change: written.
    s.server.calendar(google(many(2)))
    expect(await s.once()).toEqual({ written: 10, baseline: false })
    s.team.close()
  })

  it('a few entries all gone is written, and a body cut off mid-entry is refused as parse', async () => {
    const s = await setup()
    s.server.calendar(google(many(3)))
    await s.once()
    const full = google(many(3))
    s.server.calendar(full.slice(0, full.lastIndexOf('END:VEVENT')))
    await expect(s.once()).rejects.toMatchObject({ code: 'parse', message: expect.stringMatching(/still open/) })
    s.server.calendar('<html><body>Sign in to continue</body></html>')
    await expect(s.once()).rejects.toMatchObject({ code: 'parse' })
    s.server.calendar(google([]))
    expect(await s.once()).toEqual({ written: 3, baseline: false })
    s.team.close()
  })

  it(`keeps at most ${ENTRIES_MAX} entries, under the board's 1 MiB however long their words, and refuses more as size`, async () => {
    const s = await setup()
    // As little as an entry can be, but for a long UID, start and summary: what the cursor keeps of each is the most it can be.
    const zone = 'America/Argentina/ComodRivadavia/With/A/Long/Name'
    const zoned = (events: number[]) => lines(['BEGIN:VCALENDAR', ...events.flatMap((i) => ['BEGIN:VEVENT', `UID:${'u'.repeat(200)}${i}`, `SEQUENCE:${999_999_999}`, `DTSTART;TZID=${zone}:20261214T090000`, `SUMMARY:${'🗓️"\\\\'.repeat(25)}${i}`, 'END:VEVENT']), 'END:VCALENDAR'])
    s.server.calendar(zoned(Array.from({ length: ENTRIES_MAX }, (_, i) => i)))
    expect(await s.once()).toEqual({ written: 0, baseline: true })
    expect(Object.keys((await s.cursor())!.entries)).toHaveLength(ENTRIES_MAX)
    s.server.calendar(zoned(Array.from({ length: ENTRIES_MAX + 1 }, (_, i) => i)))
    await expect(s.once()).rejects.toMatchObject({ code: 'size', message: expect.stringMatching(/5001 entries/) })
    s.team.close()
  }, 30_000)
})

describe('a look that fails', () => {
  it('a 503 then a 200 says source.failing, then source.recovered', async () => {
    const s = await setup()
    s.server.answer((res) => res.writeHead(503).end())
    const stop = new AbortController()
    const running = calendarStart({ ...s.spec, every: 1000 }, () => 0.5, {})(s.api(stop.signal))
    const types = async () => (await s.team.events({ after: 0, filter: { types: ['source.failing', 'source.recovered'] } })).events.map((event) => [event.type, event.data.error ?? null])
    await vi.waitFor(async () => expect(await types()).toEqual([['source.failing', 'status']]), { timeout: 8000 })
    // The host alone: a calendar's private address keeps its key, and often its owner's email, in the path.
    expect(s.logged.some((line) => /^failing +cal {2}GET 127\.0\.0\.1:\d+ answered 503$/.test(line))).toBe(true)
    expect(s.logged.join('\n')).not.toContain('team.ics')
    s.server.calendar(google([standup]))
    await vi.waitFor(async () => expect(await types()).toEqual([['source.failing', 'status'], ['source.recovered', null]]), { timeout: 8000 })
    stop.abort()
    await running
    s.team.close()
  })

  it("shows only a calendar URL's host: a private address keeps its key in the path", async () => {
    const url = 'https://calendar.example.com/calendar/ical/ada%40example.com/private-0123456789abcdef/basic.ics'
    const team = board({ memory: true, principal: 'local:user:ada', sources: { cal: source.calendar({ url, to: { channel: 'ops/cal' } }) } })
    expect(team.sources[0]!.calendar!.url).toBe('https://calendar.example.com')
    expect(JSON.stringify(team.sources)).not.toContain('private-0123456789abcdef')
    team.close()
  })

  it('refuses a redirect to another origin, and sends it nothing', async () => {
    const s = await setup()
    const other = await serve()
    other.calendar(google([standup]))
    s.server.answer((res) => res.writeHead(302, { location: `${other.url}?key=abc` }).end())
    await expect(s.once()).rejects.toMatchObject({ code: 'redirect', message: expect.stringMatching(/redirected to another origin/) })
    expect(other.seen).toEqual([])
    expect(await s.cursor()).toBeNull()
    s.team.close()
  })

  it('a header secret is sent at each look, and never on the board or in the log', async () => {
    const SECRET = 'cal-token-0123456789abcdef'
    const s = await setup({ headers: { authorization: 'Bearer ${CAL_TOKEN}' }, env: ['CAL_TOKEN'] }, { CAL_TOKEN: SECRET })
    let fail = false
    s.server.answer((res, headers) => {
      if (headers.authorization !== `Bearer ${SECRET}`) return void res.writeHead(401).end()
      if (fail) return void res.writeHead(500).end(`bad token ${SECRET}`)
      res.writeHead(200).end(google(s.server.seen.length > 1 ? [standup, review] : [standup]))
    })
    await s.once()
    expect(await s.once()).toEqual({ written: 1, baseline: false })
    fail = true
    await s.api().failing(await s.once().catch((error: unknown) => error))
    const everything = JSON.stringify([(await s.team.events({ after: 0 })).events, await s.team.backend.sourceState!.health('cal'), await s.cursor(), await s.texts(), s.logged])
    expect(everything).not.toContain(SECRET)
    expect(everything).not.toContain('Bearer')
    // A name that isn't set is a failed look, and nothing is sent.
    const unset = await setup({ headers: { authorization: 'Bearer ${CAL_TOKEN}' }, env: ['CAL_TOKEN'] }, {})
    await expect(unset.once()).rejects.toMatchObject({ code: 'env' })
    expect(unset.server.seen).toEqual([])
    unset.team.close()
    s.team.close()
  })
})
