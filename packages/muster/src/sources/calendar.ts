import { createHash, randomBytes } from 'node:crypto'
import { Failure } from '../failure.ts'
import { lookAfter, sleep } from './exec.ts'
import { failed, fetchText } from './fetch.ts'
import { type ICalEvent, readCalendar, shownTime } from './ical.ts'
import { clip, oneLine } from './rss.ts'
import type { CheckedCalendar, SourceApi, SourceItem } from './source.ts'

/**
 * `source.calendar()`: an iCalendar (.ics) URL looked at every so often, and an item written when an entry is new,
 * moved or gone. An entry is its UID, with its RECURRENCE-ID when it has one, so an override of one occurrence is an
 * entry of its own and a recurring entry is one. The first look is the baseline and writes nothing.
 */

/** The most one look may read. More is a failed look, never a cut one: a cut calendar would read as entries gone. */
export const BODY_MAX = 4 * 1024 * 1024
/** The most entries a calendar may have: more is a failed look (`size`), so the cursor stays under the board's 1 MiB. */
export const ENTRIES_MAX = 5000
/** A look that would find more than this many entries gone, and more than half of those known, is refused: a feed cut short looks like that. */
export const GONE_MIN = 10
/** The longest title an item has. */
const TITLE_MAX = 200
/** The longest summary the cursor keeps for an entry, in bytes of JSON, to say what went when it goes. */
const KEPT_SUMMARY = 80
/** The longest start the cursor keeps for an entry, in bytes of JSON, to say where it moved from. */
const KEPT_START = 48
/** A link longer than this is left out of the body. */
const LINK_MAX = 2048

/** What the cursor keeps of an entry: its SEQUENCE, its content hashed, and its start and summary, short, as items say them. */
type Kept = [sequence: number, hash: string, start: string, summary: string]

/**
 * What a calendar source keeps between looks: which URL, every entry it saw (by its id hashed), the feed's validators,
 * and how many looks wrote something, which is in each item's key so that an entry that goes and comes back, or moves
 * back and forth, is written each time while a look taken again is not.
 */
type Cursor = { feed: string; epoch: string; looks: number; entries: Record<string, Kept>; etag?: string; modified?: string }

/** What a look made of one entry in the feed. */
type Entry = { id: string; event: ICalEvent; hash: string; cancelled: boolean }

export type Change = 'new' | 'moved' | 'gone'

const hash = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16)

/** Text cut until its JSON is at most `max` bytes. */
function keptText(text: string, max: number): string {
  let chars = [...clip(text, max)]
  while (chars.length && Buffer.byteLength(JSON.stringify(chars.join(''))) > max) chars = chars.slice(0, -1)
  return chars.join('')
}

const time = (at: ICalEvent['start']) => (at ? [at.value, at.kind, at.tzid ?? null] : null)

/** An entry's id: its UID and RECURRENCE-ID, or, with no UID, its start and summary, so it is at least the same entry while unchanged. */
function entryId(event: ICalEvent): string {
  if (event.uid) return JSON.stringify(['uid', event.uid, time(event.recurrenceId)])
  return JSON.stringify(['nouid', time(event.start), event.summary ?? ''])
}

/** What, if it changes, makes an entry moved: its start, end, summary, location and status. */
const contentHash = (event: ICalEvent) => hash(JSON.stringify([time(event.start), time(event.end), event.summary ?? '', event.location ?? '', event.status ?? '']))

/** The entries in a feed by their hashed id: one an entry, the highest SEQUENCE winning, the later of two equal. */
function entriesOf(events: ICalEvent[]): Map<string, Entry> {
  const out = new Map<string, Entry>()
  for (const event of events) {
    const id = hash(entryId(event))
    const had = out.get(id)
    if (had && had.event.sequence > event.sequence) continue
    out.set(id, { id, event, hash: contentHash(event), cancelled: event.status === 'CANCELLED' })
  }
  return out
}

const summaryOf = (event: ICalEvent) => oneLine(event.summary ?? '') || '(no title)'

/** What the cursor keeps of an entry. */
const kept = (entry: Entry): Kept => [entry.event.sequence, entry.hash, keptText(shownTime(entry.event.start), KEPT_START), keptText(summaryOf(entry.event), KEPT_SUMMARY)]

/** The body of an item: where, when it ends, and the link. */
function details(event: ICalEvent, more: string[] = []): string {
  const location = oneLine(event.location ?? '')
  const url = event.url && /^https?:\/\//i.test(event.url) && event.url.length <= LINK_MAX ? event.url : ''
  return [...more, location ? `Where: ${clip(location, 500)}` : '', event.end ? `Ends: ${shownTime(event.end)}` : '', url].filter(Boolean).join('\n')
}

/** The item a change is. Its key is the look it was found in, the entry, its SEQUENCE, its content and the change. */
export function changeItem(change: Change, look: string, id: string, now: Entry | undefined, was: Kept | undefined): SourceItem {
  const labels = { change }
  if (change === 'new') {
    const event = now!.event
    const body = details(event)
    return { key: `${look}|${id}|${event.sequence}|${now!.hash}|new`, title: clip(`New: ${summaryOf(event)} — ${shownTime(event.start)}`, TITLE_MAX), ...(body ? { body } : {}), labels }
  }
  if (change === 'moved') {
    const event = now!.event
    const start = shownTime(event.start)
    const from = was![2]
    const body = details(event)
    // The cursor keeps a start cut short: compared as it would be kept, so a long zone's name isn't a move.
    return { key: `${look}|${id}|${event.sequence}|${now!.hash}|moved`, title: clip(`Moved: ${summaryOf(event)} — ${from === keptText(start, KEPT_START) ? start : `${from} → ${start}`}`, TITLE_MAX), ...(body ? { body } : {}), labels }
  }
  // Gone: no longer in the feed, or there and cancelled.
  const body = now ? details(now.event, [`Was: ${shownTime(now.event.start)}`, 'Cancelled.']) : `Was: ${was![2]}\nNo longer in the calendar.`
  const summary = now ? summaryOf(now.event) : was![3]
  return { key: `${look}|${id}|${now?.event.sequence ?? was![0]}|${now?.hash ?? was![1]}|gone`, title: clip(`Gone: ${summary}`, TITLE_MAX), body, labels }
}

/**
 * One look: fetches the calendar and compares its entries with the last look's. The first look, or the first since
 * the URL changed, writes nothing. After that, an entry it hasn't seen is new; one whose start, end, summary,
 * location or status changed is moved; one no longer there, or cancelled, is gone. A look that would find more
 * than half the entries it knew gone, and more than `GONE_MIN`, is refused as `parse`: a feed briefly empty or cut
 * short looks like that. Items are written before the cursor moves, so a look cut short is taken again with the same
 * keys, and the board writes none twice.
 */
export async function look(spec: CheckedCalendar, api: SourceApi, from: NodeJS.ProcessEnv = process.env): Promise<{ written: number; baseline: boolean } | null> {
  const before = (await api.cursor.get()) as Cursor | null
  const feed = hash(spec.url)
  const valid = before !== null && typeof before === 'object' && typeof before.epoch === 'string' && Number.isInteger(before.looks) && before.entries !== null && typeof before.entries === 'object'
  const baseline = !valid || before.feed !== feed
  const got = await fetchText(spec, api.signal, { accept: 'text/calendar, */*;q=0.5', max: BODY_MAX, hidePath: true }, baseline ? {} : { etag: before.etag, modified: before.modified }, from)
  if (got === null) return null
  if (got.unchanged) return { written: 0, baseline: false }
  const entries = entriesOf(readCalendar(got.body))
  const live = [...entries.values()].filter((entry) => !entry.cancelled)
  if (live.length > ENTRIES_MAX) throw failed('size', `the calendar has ${live.length} entries: a calendar source keeps at most ${ENTRIES_MAX.toLocaleString('en-US')}`)
  const epoch = valid ? before.epoch : randomBytes(6).toString('hex')
  let looks = valid ? before.looks : 0
  let written = 0
  if (!baseline) {
    const known = Object.keys(before.entries)
    const missing = known.filter((id) => !entries.has(id))
    if (missing.length > GONE_MIN && missing.length * 2 > known.length) throw failed('parse', `the calendar lost ${missing.length} of its ${known.length} entries at once, which looks like a feed cut short: nothing written. If they are gone, give the source a new url to take a new baseline`)
    const changes: { change: Change; id: string; now?: Entry; was?: Kept }[] = []
    for (const entry of entries.values()) {
      const was = Object.hasOwn(before.entries, entry.id) ? before.entries[entry.id] : undefined
      if (entry.cancelled) {
        if (was) changes.push({ change: 'gone', id: entry.id, now: entry, was })
      } else if (!was) changes.push({ change: 'new', id: entry.id, now: entry })
      else if (was[1] !== entry.hash) changes.push({ change: 'moved', id: entry.id, now: entry, was })
    }
    for (const id of missing) changes.push({ change: 'gone', id, was: before.entries[id] })
    const at = `${epoch}.${looks}`
    for (const { change, id, now, was } of changes) {
      try {
        if ((await api.emit(changeItem(change, at, id, now, was))).id !== null) written += 1
      } catch (error) {
        if (!(error instanceof Failure) || error.reason !== 'invalid_item') throw error
        api.log(`skipped a change: ${error.message}`)
      }
    }
    if (changes.length) looks += 1
  }
  const next: Record<string, Kept> = {}
  for (const entry of live) next[entry.id] = kept(entry)
  await api.cursor.set({ feed, epoch, looks, entries: next, ...(got.etag ? { etag: got.etag } : {}), ...(got.modified ? { modified: got.modified } : {}) } satisfies Cursor)
  if (baseline) api.log(`first look: ${live.length} entries seen, none written. What is new, moved or gone from now on is.`)
  return { written, baseline }
}

/** What a calendar source starts: a look, then a wait, until it is stopped. A look that fails is said, and the next waits longer. */
export function calendarStart(spec: CheckedCalendar, random: () => number = Math.random, from: NodeJS.ProcessEnv = process.env) {
  return async (api: SourceApi): Promise<void> => {
    let failures = 0
    while (!api.signal.aborted) {
      try {
        if ((await look(spec, api, from)) !== null) await api.working()
        failures = 0
      } catch (error) {
        if (api.signal.aborted) break
        failures += 1
        await api.failing(error)
      }
      await sleep(lookAfter(spec.every, failures, random), api.signal)
    }
  }
}
