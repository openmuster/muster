import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { isAbsolute, join, normalize } from 'node:path'
import { FILE_MAX } from '../core/files.ts'
import { Failure } from '../failure.ts'
import { channelPath, fileNameProblem, labelKey, labelValue, LIMITS, messageText, profileName } from '../model.ts'
import { calendarStart } from './calendar.ts'
import { execStart } from './exec.ts'
import { folderStart, globProblem } from './folder.ts'
import { HEADER_REF, pageStart, shownUrl } from './page.ts'
import { rssStart } from './rss.ts'
import { checkStream, declaredStream, streamStart, type StreamSourceOptions } from './stream.ts'

/**
 * Event sources: what happens outside the board (a command's output, a feed, a folder, anything the owner's
 * code watches) written onto it as messages or held tasks in one channel. A source is the owner's code in the
 * board module, like a watcher, never read from a board, so nothing anyone posts can start one. What it writes
 * is fixed by the module: the channel, a message or a task, and for whom. Its words are marked as from outside
 * (`untrusted: { via: 'source', source }`), mention nobody, and are 0 hops from a person.
 */

/** One thing a source saw, as it goes onto the board. */
export type SourceItem = {
  /**
   * What tells this item apart from every other the source will ever see: a feed entry's ID, a file's path with
   * its size and time. The board writes an item once per key, however often it is emitted, across restarts too.
   */
  key: string
  /** The first line of what is written: a message's first line, or a task's title. */
  title: string
  /** More text, after a blank line. */
  body?: string
  /** Labels it carries, besides `source`, which the board sets to the source's name. */
  labels?: Record<string, string>
  /**
   * A file it carries, put on the board with it, so whoever reads the item can read the file from any machine: its
   * name (no path, not starting with a dot), its bytes, up to the board's 25 MB for one file, and its type, else
   * read from the name. A file that can't be put on the board is a failure with the code `attach`, and nothing is
   * written: the item can be emitted again. A source stores at most 100 MB of files a day.
   */
  file?: { name: string; data: Uint8Array; type?: string }
}

/** What a source's `start` is given. */
export type SourceApi = {
  /** The source's name, as the module gives it. */
  readonly name: string
  /** Aborted when the source is to stop: the host stops, or another host took its lease. Stop looking then. */
  readonly signal: AbortSignal
  /**
   * Writes an item onto the board, once per key, and answers with the ID of the message or task it is. Over the
   * source's `perMinute` it writes nothing and answers `{ id: null }`: never a throw, so a source in a burst keeps
   * going, and the next item written carries how many were dropped (the label `dropped`). Once `signal` is
   * aborted it writes nothing and answers `{ id: null }` too: a timer the source left behind does no harm.
   */
  emit(item: SourceItem): Promise<{ id: number | null }>
  /** A line for the host's log, with the source's name before it. */
  log(line: string): void
  /**
   * Where the source has got to, kept on the board between looks (JSON, up to 1 MiB): `get()` is null until it
   * first `set`s one, so a source can take its first look as the baseline and report nothing. Kept across
   * restarts, and for whichever host runs it next. Once `signal` is aborted, `set` keeps nothing.
   */
  readonly cursor: { get(): Promise<unknown>; set(value: unknown): Promise<void> }
  /**
   * Says the source isn't working: a look failed, a connection dropped. It keeps running. The first failure in a
   * row writes `source.failing` in its channel, with a short code (`error.code` when it is one, the reason of a
   * muster `Failure`, or `error`); the words go to the host's log and `mu sources`, never into the log. Use it for
   * an error caught in the source's own timers and sockets: one it doesn't catch there stops the whole process.
   */
  failing(error: unknown): Promise<void>
  /** Says the source works again: after `failing`, writes `source.recovered`. Cheap when it was working anyway. */
  working(): Promise<void>
}

/** Where a source's items go, and what they make there. */
export type SourceTo = {
  /** One channel, by its full name. */
  channel: string
  /** What an item makes: a message (the default) or a task. */
  creates?: 'message' | 'task'
  /** A task it makes is held, as `source`, until someone unblocks it. `ready: true` makes it claimable at once. */
  ready?: boolean
  /** The profile a task it makes is for, so that profile's workers take it. */
  for?: string
}

/**
 * The most items a source writes in any minute: past it, what it emits is dropped, and the next item written
 * says how many were. 60 unless it says. Every emit counts, one of a key already written too.
 */
export const PER_MINUTE = 60
const PER_MINUTE_MAX = 10_000

/** What `source.custom()` takes. */
export type CustomSourceOptions = {
  to: SourceTo
  /** The most items it writes in any minute, 1 to 10,000. Default 60. */
  perMinute?: number
  /** False keeps it declared and runs it nowhere: for a source that is down for a while, without losing its cursor. Default true. */
  enabled?: boolean
  /**
   * The machine it runs on, by host name. Another host running the same module never runs it. For a source that
   * needs this machine's folder or programs, on a board whose file other machines open too.
   */
  on?: string
  /**
   * Starts looking, and returns once it is set up, or when it is done: the source runs until `api.signal` is
   * aborted. It may return a function, called once it stops. A throw is a failure: the host says so, waits, and
   * starts it again.
   */
  start: (api: SourceApi) => void | (() => void) | Promise<void | (() => void)>
}

/** What `source.exec()` takes. */
export type ExecSourceOptions = {
  to: SourceTo
  /** The most items it writes in any minute, 1 to 10,000. Default 60. A line dropped over it is seen, and not written later. */
  perMinute?: number
  /** False keeps it declared and runs it nowhere. Default true. */
  enabled?: boolean
  /** The machine it runs on, by host name, as for `source.custom()`. */
  on?: string
  /** The command, as its words, the first the program: never a string a shell splits. */
  run: string[]
  /** How often it is run: milliseconds, or `'30s'`, `'5m'`, `'1h'`. At least a second. Not with `follow`. */
  every?: number | string
  /**
   * Run once and kept running: each line it prints is an item as it comes, with no baseline. A plain line is
   * written every time it comes; a line that is a JSON object with a `key` is written once per key, restarts
   * included. A command that ends, however it ends, is started again after a pause that doubles while it keeps
   * ending soon after it starts.
   */
  follow?: boolean
  /** How long one run may take before it is stopped and the look counts as failed. Default 60 seconds. Not with `follow`. */
  timeout?: number | string
  /** Names to pass on from this process's environment, beside PATH, HOME and the board's own. Nothing else is. */
  env?: string[]
}

/** What `source.page()` takes. */
export type PageSourceOptions = {
  to: SourceTo
  /** The most items it writes in any minute, 1 to 10,000. Default 60. */
  perMinute?: number
  /** False keeps it declared and runs it nowhere. Default true. */
  enabled?: boolean
  /** The machine it runs on, by host name, as for `source.custom()`. */
  on?: string
  /** The page: an http or https URL, with no user name or password in it. Only its origin and path are written anywhere: its query is sent, never shown. */
  url: string
  /** How often it is fetched: milliseconds, or `'30s'`, `'5m'`, `'1h'`. At least 10 seconds. Default 5 minutes. */
  every?: number | string
  /** A dotted path into the page's JSON, the value watched: `'status.indicator'`, `'items.0.version'`. Not with `match`. */
  path?: string
  /** A regular expression run on the page's text, the value watched: its first group when it has one, else what it matched. Not with `path`. */
  match?: string
  /** Headers to send. A value may read an environment variable that `env` lists, as `${NAME}`: `{ authorization: 'Bearer ${STATUS_TOKEN}' }`. */
  headers?: Record<string, string>
  /** The environment variables the headers read. Read at each look, sent only to the page's own origin, and never written anywhere. */
  env?: string[]
  /** How long one fetch may take, body and all, before the look counts as failed. Default 30 seconds. */
  timeout?: number | string
}

/** What `source.rss()` takes. */
export type RssSourceOptions = {
  to: SourceTo
  /** The most items it writes in any minute, 1 to 10,000. Default 60. An entry dropped over it is seen, and not written later. */
  perMinute?: number
  /** False keeps it declared and runs it nowhere. Default true. */
  enabled?: boolean
  /** The machine it runs on, by host name, as for `source.custom()`. */
  on?: string
  /** The feed: an http or https URL of an RSS 2.0, RSS 1.0, Atom or JSON Feed document. */
  url: string
  /** How often it is looked at: milliseconds, or `'30s'`, `'5m'`, `'1h'`. At least a second. Default 15 minutes. */
  every?: number | string
  /**
   * Headers sent with each look, such as `{ authorization: 'Bearer ${FEED_TOKEN}' }`. A `${NAME}` is read from the
   * environment at each look, and each name in one must be in `env`. They go to the feed's own origin only: a look
   * follows no redirect to another.
   */
  headers?: Record<string, string>
  /** The environment variables its headers may name with `${NAME}`. Nothing else is read. */
  env?: string[]
  /** How long one look may take, the whole body read included, before it counts as failed. Default 30 seconds. */
  timeout?: number | string
}

/** What `source.calendar()` takes. */
export type CalendarSourceOptions = {
  to: SourceTo
  /** The most items it writes in any minute, 1 to 10,000. Default 60. A change dropped over it is seen, and not written later. */
  perMinute?: number
  /** False keeps it declared and runs it nowhere. Default true. */
  enabled?: boolean
  /** The machine it runs on, by host name, as for `source.custom()`. */
  on?: string
  /** The calendar: an http, https or webcal URL of an iCalendar (.ics) document. `webcal://` is fetched as `https://`. */
  url: string
  /** How often it is looked at: milliseconds, or `'5m'`, `'1h'`. At least a second. Default 15 minutes. */
  every?: number | string
  /**
   * Headers sent with each look, such as `{ authorization: 'Bearer ${CAL_TOKEN}' }`. A `${NAME}` is read from the
   * environment at each look, and each name in one must be in `env`. They go to the calendar's own origin only.
   */
  headers?: Record<string, string>
  /** The environment variables its headers may name with `${NAME}`. Nothing else is read. */
  env?: string[]
  /** How long one look may take, the whole body read included, before it counts as failed. Default 30 seconds. */
  timeout?: number | string
}

/** What `source.folder()` takes. */
export type FolderSourceOptions = {
  to: SourceTo
  /** The most items it writes in any minute, 1 to 10,000. Default 60. A file dropped over it is seen, and not written later. */
  perMinute?: number
  /** False keeps it declared and runs it nowhere. Default true. */
  enabled?: boolean
  /** The machine it runs on, by host name, as for `source.custom()`. A folder is on one machine: say which. */
  on?: string
  /** The folder: an absolute path, or one from the home folder, `'~/Downloads'`. */
  dir: string
  /**
   * Which files count, as globs: `'*.pdf'`, `['invoices/**', '*.csv']`. `*` and `?` stay within a folder's name, `**`
   * crosses folders. A glob with no `/` is matched against the file's name, at any depth. Default every file.
   */
  mask?: string | string[]
  /** Files and folders to leave out, as globs, besides those always left out: dotfiles, `.part`, `.crdownload`, `.tmp` and `~$` files. */
  ignore?: string | string[]
  /** Look in the folders inside it too. Default false. */
  recursive?: boolean
  /** How long a file's size and time must stay the same before it is written: milliseconds, or `'2s'`, up to an hour. 0 writes it at once. Default 2 seconds. */
  settle?: number | string
  /** Put the file on the board with its item, so an agent on another machine can read it. Default false. */
  attach?: boolean
  /** How often the whole folder is looked at, whatever the system says changed: milliseconds, or `'30s'`, `'5m'`, at least a second. Default a minute. */
  every?: number | string
}

const BUILT = Symbol.for('muster.source')

/** A source as a builder made it: what the board module's `sources` takes. */
export type Source = { readonly [BUILT]: true; readonly kind: string; readonly options: CustomSourceOptions | ExecSourceOptions | PageSourceOptions | RssSourceOptions | CalendarSourceOptions | StreamSourceOptions | FolderSourceOptions }

/** A source as `board()` checked it. */
export type CheckedSource = {
  name: string
  kind: string
  channel: string
  creates: 'message' | 'task'
  ready: boolean
  for: string | null
  on: string | null
  perMinute: number
  enabled: boolean
  /** An exec source's command, how often, and what it is passed: for `mu doctor` and `mu sources` to read. */
  exec?: { run: readonly string[]; follow: boolean; every: number; env: readonly string[] }
  /** A page source's URL without its query or fragment, how often, and the variables its headers read: never the headers themselves. */
  page?: { url: string; every: number; env: readonly string[] }
  /** An rss source's URL (its origin and path: never its query or fragment, which may hold a key), how often, and the names its headers read: never the headers themselves. */
  rss?: { url: string; every: number; env: readonly string[] }
  /** A calendar source's URL (its origin and path, `webcal://` read as `https://`), how often, and the names its headers read: never the headers themselves. */
  calendar?: { url: string; every: number; env: readonly string[] }
  /** A stream source's URL (its origin and path only) and the names its headers read: never the headers themselves. */
  stream?: { url: string; env: readonly string[] }
  /** A folder source's folder, as a full path, and how often it is looked at in full. */
  folder?: { dir: string; every: number }
  start: CustomSourceOptions['start']
}

/** The builders a board module's `sources` takes. */
export const source = {
  /** A source of your own: `start` watches whatever it likes and calls `api.emit` for each thing it sees. */
  custom: (options: CustomSourceOptions): Source => ({ [BUILT]: true, kind: 'custom', options }),
  /**
   * A command run every so often: each line it prints is an item, written once. A plain line is its own key and
   * title; a line that is a JSON object is an item, `{ key?, title, body?, labels? }`, its key the line itself when
   * it gives none. Its first look is the baseline: what it prints then is seen, and nothing is written. After that,
   * a line that wasn't there the look before is new. A run that fails, or takes longer than `timeout`, writes
   * nothing and leaves the cursor as it was.
   */
  exec: (options: ExecSourceOptions): Source => ({ [BUILT]: true, kind: 'exec', options }),
  /**
   * A URL fetched every so often, and one value on it watched: a field of its JSON (`path`), what a regular
   * expression finds in its text (`match`), or the whole body. Its first look is the baseline and writes nothing;
   * after that, each look whose value differs from the last one seen writes one item, `<name>: <was> → <now>`. A
   * status other than 2xx, no answer, a body over 1 MiB or a value that isn't there writes nothing.
   */
  page: (options: PageSourceOptions): Source => ({ [BUILT]: true, kind: 'page', options }),
  /**
   * A feed looked at every so often (RSS 2.0, RSS 1.0, Atom or JSON Feed): each entry it hasn't seen is an item,
   * written once, oldest first. Its key is the entry's guid or id, else its link, else its title and date. Its first
   * look is the baseline and writes nothing. A look that fails (an answer that isn't 2xx, no answer, longer than
   * `timeout`, more than 4 MiB, or no feed) writes nothing and leaves the cursor as it was.
   */
  rss: (options: RssSourceOptions): Source => ({ [BUILT]: true, kind: 'rss', options }),
  /**
   * An iCalendar (.ics) URL looked at every so often: an entry that is new, moved (its start, end, summary, location
   * or status changed) or gone (no longer there, or cancelled) is an item, labelled `change`. An entry is its UID and
   * RECURRENCE-ID: a recurring entry is one entry, and isn't expanded. Its first look is the baseline and writes
   * nothing. A look that fails, or that would find most of a calendar gone at once, writes nothing.
   */
  calendar: (options: CalendarSourceOptions): Source => ({ [BUILT]: true, kind: 'calendar', options }),
  /**
   * A connection held open to a stream of events, Server-Sent Events over http(s) or text messages over a ws(s)
   * WebSocket: each event is an item as it comes. Its key is the event's SSE `id`, else its JSON's `key` field (by
   * default `id`), else the event's data and its place in the stream, so an event without one is written each time it
   * comes. A connection that drops writes nothing and is opened again after a pause, an SSE stream with
   * `Last-Event-ID` set to the last ID it gave.
   */
  stream: (options: StreamSourceOptions): Source => ({ [BUILT]: true, kind: 'stream', options }),
  /**
   * A folder on this machine: each file that appears in it or changes is an item, written once its size and time
   * have stayed the same for `settle`, its title the file's path in the folder. Its key is that path with the size
   * and time, so a file changed is written again and one left alone never is. Its first look is the baseline and
   * writes nothing. Temporary files are left out, and a link is never followed.
   */
  folder: (options: FolderSourceOptions): Source => ({ [BUILT]: true, kind: 'folder', options }),
}

/** Where a module's sources are, as their errors say. */
export const SOURCES_CODE = 'board({ sources })'
// No "." in a name: it is the last part of the principal `source:<name>`, a lease's name and a label's value.
const NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/
const TO_KEYS = new Set(['channel', 'creates', 'ready', 'for'])
const OPTION_KEYS: Record<string, Set<string>> = { custom: new Set(['to', 'on', 'perMinute', 'enabled', 'start']), exec: new Set(['to', 'on', 'perMinute', 'enabled', 'run', 'every', 'follow', 'timeout', 'env']), page: new Set(['to', 'on', 'perMinute', 'enabled', 'url', 'every', 'path', 'match', 'headers', 'env', 'timeout']), rss: new Set(['to', 'on', 'perMinute', 'enabled', 'url', 'every', 'headers', 'env', 'timeout']), calendar: new Set(['to', 'on', 'perMinute', 'enabled', 'url', 'every', 'headers', 'env', 'timeout']), stream: new Set(['to', 'on', 'perMinute', 'enabled', 'url', 'headers', 'env', 'path', 'key', 'title']), folder: new Set(['to', 'on', 'perMinute', 'enabled', 'dir', 'mask', 'ignore', 'recursive', 'settle', 'attach', 'every']) }
/** The shortest wait between two looks a source may ask for. */
export const EVERY_MIN = 1000
/** How long an exec source's run may take, unless it says. */
export const EXEC_TIMEOUT = 60_000
/** The shortest wait between two fetches of a page: it is someone else's server. */
export const PAGE_EVERY_MIN = 10_000
/** The longest wait between two fetches of a page a source may ask for: past about 24 days, a timer goes off at once. */
export const PAGE_EVERY_MAX = 7 * 86_400_000
/** The longest one fetch of a page may take. */
const PAGE_TIMEOUT_MAX = 10 * 60_000
/** How often a page is fetched, unless it says. */
export const PAGE_EVERY = 5 * 60_000
/** How long a page's fetch may take, unless it says. */
export const PAGE_TIMEOUT = 30_000
/** How often an rss source looks at its feed, unless it says. */
export const RSS_EVERY = 15 * 60_000
/** How long an rss source's look may take, unless it says. */
export const RSS_TIMEOUT = 30_000
/** How often a calendar source looks, unless it says. */
const CALENDAR_EVERY = 15 * 60_000
/** How often a folder source looks at its whole folder, unless it says. */
export const FOLDER_EVERY = 60_000
/** How long a file must stay the same before a folder source writes it, unless it says. */
export const FOLDER_SETTLE = 2000
/** The longest a folder source may wait for a file to settle. */
const SETTLE_MAX = 3_600_000

/** Milliseconds, from a number of them or from `'30s'`, `'5m'`, `'1h'`, `'1d'`; null for anything else. */
export function millis(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : null
  if (typeof value !== 'string') return null
  const match = /^([0-9]+(?:\.[0-9]+)?)(ms|s|m|h|d)$/.exec(value.trim())
  return match ? Number(match[1]) * { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2] as 'ms']! : null
}
/** The label every item carries, with the source's name: set by the board, after the item's own. */
export const SOURCE_LABEL = 'source'
/** The label the first item written after some were dropped carries: how many. */
export const DROPPED_LABEL = 'dropped'

/**
 * Checks the sources given to `board()` when it is called, so a bad one is the module's mistake, said once
 * with its name. `taken` is every other name the module gives (watchers, hooks, syncs, inbound webhooks):
 * one name is one thing, and an inbound webhook's name is on the same `source` label.
 */
export function checkSources(sources: unknown, taken: ReadonlySet<string>): CheckedSource[] {
  if (sources === undefined) return []
  const fail = (why: string) => new Failure('invalid_source', why, { exit: 2 })
  if (sources === null || typeof sources !== 'object' || Array.isArray(sources)) throw fail(`\`sources\` is an object of sources by name: { releases: source.custom({ to: { channel }, start }) }.`)
  return Object.entries(sources).map(([name, entry]: [string, unknown]) => {
    if (!NAME.test(name)) throw fail(`"${name}" in ${SOURCES_CODE} isn't a source name: lowercase letters, numbers, "_" and "-", up to 64, starting with a letter or number.`)
    if (taken.has(name)) throw fail(`"${name}" in ${SOURCES_CODE} is also the name of a watcher, a hook, a sync or an inbound webhook. Rename one: a name is one thing.`)
    if (entry === null || typeof entry !== 'object' || !(entry as Record<symbol, unknown>)[BUILT]) throw fail(`Source "${name}" in ${SOURCES_CODE} isn't made by a builder: write source.custom({ to, start }).`)
    const { kind, options } = entry as Source
    const given = options as unknown as Record<string, unknown>
    const takes = OPTION_KEYS[kind]
    if (!takes) throw fail(`Source "${name}" in ${SOURCES_CODE} is of kind "${kind}", which this muster doesn't run. Update muster, or use source.custom().`)
    if (given === null || typeof given !== 'object') throw fail(`Source "${name}" in ${SOURCES_CODE} has no options.`)
    for (const key of Object.keys(given)) if (!takes.has(key)) throw fail(`Source "${name}" in ${SOURCES_CODE} has "${key}", which it doesn't take. It takes ${[...takes].join(', ')}.`)
    let start: CustomSourceOptions['start']
    let exec: CheckedSource['exec']
    let page: CheckedSource['page']
    let rss: CheckedSource['rss']
    let calendar: CheckedSource['calendar']
    let stream: CheckedSource['stream']
    let folder: CheckedSource['folder']
    if (kind === 'exec') {
      const spec = checkExec(name, given, fail)
      start = execStart(spec)
      exec = Object.freeze({ run: spec.run, follow: spec.follow, every: spec.every, env: spec.env })
    } else if (kind === 'page') {
      const spec = checkPage(name, given, fail)
      start = pageStart(spec)
      page = Object.freeze({ url: shownUrl(spec.url), every: spec.every, env: spec.env })
    } else if (kind === 'rss') {
      const spec = checkRss(name, given, fail)
      start = rssStart(spec)
      const url = new URL(spec.url)
      rss = Object.freeze({ url: `${url.origin}${url.pathname}`, every: spec.every, env: spec.env })
    } else if (kind === 'calendar') {
      const spec = checkCalendar(name, given, fail)
      start = calendarStart(spec)
      calendar = Object.freeze({ url: new URL(spec.url).origin, every: spec.every, env: spec.env })
    } else if (kind === 'stream') {
      const spec = checkStream(name, given, fail, SOURCES_CODE)
      start = streamStart(spec)
      stream = declaredStream(spec)
    } else if (kind === 'folder') {
      const spec = checkFolder(name, given, fail)
      start = folderStart(spec)
      folder = Object.freeze({ dir: spec.dir, every: spec.every })
    } else {
      if (typeof given.start !== 'function') throw fail(`Source "${name}" in ${SOURCES_CODE} needs "start": a function of the api, which calls api.emit for each thing it sees.`)
      start = given.start as CustomSourceOptions['start']
    }
    if (given.on !== undefined && (typeof given.on !== 'string' || given.on.trim() === '')) throw fail(`"on" of source "${name}" in ${SOURCES_CODE} is a host name.`)
    if (given.enabled !== undefined && typeof given.enabled !== 'boolean') throw fail(`"enabled" of source "${name}" in ${SOURCES_CODE} is true or false.`)
    const perMinute = given.perMinute ?? PER_MINUTE
    if (typeof perMinute !== 'number' || !Number.isInteger(perMinute) || perMinute < 1 || perMinute > PER_MINUTE_MAX) throw fail(`"perMinute" of source "${name}" in ${SOURCES_CODE} is how many items it writes in a minute at most: a whole number from 1 to ${PER_MINUTE_MAX.toLocaleString('en-US')}.`)
    const to = given.to as Record<string, unknown> | undefined
    if (to === null || typeof to !== 'object' || Array.isArray(to)) throw fail(`Source "${name}" in ${SOURCES_CODE} needs "to": { channel }, the one channel it writes to.`)
    for (const key of Object.keys(to)) if (!TO_KEYS.has(key)) throw fail(`"to" of source "${name}" in ${SOURCES_CODE} has "${key}", which it doesn't take. It takes ${[...TO_KEYS].join(', ')}.`)
    if (typeof to.channel !== 'string' || to.channel.endsWith('/')) throw fail(`Source "${name}" in ${SOURCES_CODE} needs a channel: one channel by its full name, such as "ops/alerts".`)
    let channel: string
    try {
      channel = channelPath(to.channel)
    } catch {
      throw fail(`"${to.channel}" of source "${name}" in ${SOURCES_CODE} isn't a channel name.`)
    }
    const creates = to.creates ?? 'message'
    if (creates !== 'message' && creates !== 'task') throw fail(`"creates" of source "${name}" in ${SOURCES_CODE} is "message" or "task".`)
    if (to.ready !== undefined && (typeof to.ready !== 'boolean' || creates !== 'task')) throw fail(`"ready" of source "${name}" in ${SOURCES_CODE} is true or false, and only for creates: 'task'.`)
    let assignee: string | null = null
    if (to.for !== undefined) {
      if (creates !== 'task' || typeof to.for !== 'string') throw fail(`"for" of source "${name}" in ${SOURCES_CODE} is a profile name, and only for creates: 'task'.`)
      try {
        assignee = profileName(to.for)
      } catch {
        throw fail(`"for" of source "${name}" in ${SOURCES_CODE} isn't a profile name: lowercase letters, numbers, ".", "_" and "-".`)
      }
    }
    return { name, kind, channel, creates, ready: to.ready === true, for: assignee, on: typeof given.on === 'string' ? given.on.trim() : null, perMinute, enabled: given.enabled !== false, ...(exec ? { exec } : {}), ...(page ? { page } : {}), ...(rss ? { rss } : {}), ...(calendar ? { calendar } : {}), ...(stream ? { stream } : {}), ...(folder ? { folder } : {}), start }
  })
}

/** An exec source's options, checked: the command's words, how often, how long a run may take, and what it is passed. */
export type CheckedExec = { name: string; run: readonly string[]; follow: boolean; every: number; timeout: number; env: readonly string[] }

function checkExec(name: string, given: Record<string, unknown>, fail: (why: string) => Failure): CheckedExec {
  const run = given.run
  if (!Array.isArray(run) || run.length === 0 || !run.every((word) => typeof word === 'string') || run[0] === '') throw fail(`"run" of source "${name}" in ${SOURCES_CODE} is the command as its words, the first the program: ['gh', 'release', 'list'].`)
  if (given.follow !== undefined && typeof given.follow !== 'boolean') throw fail(`"follow" of source "${name}" in ${SOURCES_CODE} is true or false.`)
  const follow = given.follow === true
  if (follow && (given.every !== undefined || given.timeout !== undefined)) throw fail(`Source "${name}" in ${SOURCES_CODE} follows its command, which runs until it ends: "every" and "timeout" are for a command run every so often.`)
  const every = follow ? 0 : millis(given.every)
  if (every === null || (!follow && every < EVERY_MIN)) throw fail(`"every" of source "${name}" in ${SOURCES_CODE} is how often it runs: '30s', '5m', '1h', or milliseconds, at least a second. Or follow: true, for a command that keeps running.`)
  const timeout = given.timeout === undefined ? EXEC_TIMEOUT : millis(given.timeout)
  if (timeout === null) throw fail(`"timeout" of source "${name}" in ${SOURCES_CODE} is how long one run may take: '30s', '5m', or milliseconds.`)
  const env = given.env ?? []
  if (!Array.isArray(env) || !env.every((each) => typeof each === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(each))) throw fail(`"env" of source "${name}" in ${SOURCES_CODE} is a list of environment variable names to pass on.`)
  return { name, run: Object.freeze([...(run as string[])]), follow, every, timeout, env: Object.freeze([...(env as string[])]) }
}

/** A page source's options, checked: its URL, how often, what it watches, what it sends, and how long a fetch may take. */
export type CheckedPage = { name: string; url: string; every: number; path: string | null; match: string | null; headers: Readonly<Record<string, string>>; env: readonly string[]; timeout: number }

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/

function checkPage(name: string, given: Record<string, unknown>, fail: (why: string) => Failure): CheckedPage {
  const where = `of source "${name}" in ${SOURCES_CODE}`
  let url: URL | null = null
  try {
    if (typeof given.url === 'string') url = new URL(given.url)
  } catch {
    url = null
  }
  if (url === null || (url.protocol !== 'http:' && url.protocol !== 'https:')) throw fail(`"url" ${where} is the page to fetch: an http or https URL, such as 'https://www.githubstatus.com/api/v2/status.json'.`)
  if (url.username !== '' || url.password !== '') throw fail(`"url" ${where} has a user name or password in it, which would be written with each item. Send it in a header instead, read from env.`)
  const every = given.every === undefined ? PAGE_EVERY : millis(given.every)
  if (every === null || every < PAGE_EVERY_MIN || every > PAGE_EVERY_MAX) throw fail(`"every" ${where} is how often the page is fetched: '30s', '5m', '1h', or milliseconds, from 10 seconds to 7 days.`)
  const timeout = given.timeout === undefined ? PAGE_TIMEOUT : millis(given.timeout)
  if (timeout === null || timeout > PAGE_TIMEOUT_MAX) throw fail(`"timeout" ${where} is how long one fetch may take: '10s', '1m', or milliseconds, up to 10 minutes.`)
  if (given.path !== undefined && given.match !== undefined) throw fail(`Source "${name}" in ${SOURCES_CODE} has both "path" and "match": it watches one value, a field of the page's JSON or what a regular expression finds in its text.`)
  if (given.path !== undefined && (typeof given.path !== 'string' || !/^[^.]+(\.[^.]+)*$/.test(given.path))) throw fail(`"path" ${where} is a dotted path into the page's JSON: 'status.indicator', 'items.0.version'.`)
  if (given.match !== undefined) {
    if (typeof given.match !== 'string' || given.match === '') throw fail(`"match" ${where} is a regular expression, as text: 'Version ([0-9.]+)'.`)
    try {
      new RegExp(given.match)
    } catch (error) {
      throw fail(`"match" ${where} isn't a regular expression: ${(error as Error).message}`)
    }
  }
  const env = given.env ?? []
  if (!Array.isArray(env) || !env.every((each) => typeof each === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(each))) throw fail(`"env" ${where} is a list of the environment variable names its headers read.`)
  const headers = given.headers ?? {}
  if (headers === null || typeof headers !== 'object' || Array.isArray(headers)) throw fail(`"headers" ${where} is an object of header names and values: { accept: 'application/json' }.`)
  for (const [header, value] of Object.entries(headers)) {
    if (!HEADER_NAME.test(header)) throw fail(`"${header}" in "headers" ${where} isn't a header name.`)
    if (typeof value !== 'string') throw fail(`Header "${header}" ${where} is text. To send a secret, list its variable in env and write '\${NAME}' in the value: { authorization: 'Bearer \${STATUS_TOKEN}' }.`)
    if (/[\r\n\0]/.test(value)) throw fail(`Header "${header}" ${where} has a line break, which a header can't carry.`)
    for (const [, variable] of value.matchAll(HEADER_REF)) if (!env.includes(variable!)) throw fail(`Header "${header}" ${where} reads \${${variable}}, which "env" doesn't list. Add it: env: ['${variable}'].`)
  }
  return { name, url: url.href, every, path: (given.path as string | undefined) ?? null, match: (given.match as string | undefined) ?? null, headers: Object.freeze({ ...(headers as Record<string, string>) }), env: Object.freeze([...(env as string[])]), timeout }
}

/** An rss source's options, checked: the feed's URL, how often, how long a look may take, its headers as written and the names they read. */
export type CheckedRss = { name: string; url: string; every: number; timeout: number; headers: Readonly<Record<string, string>>; env: readonly string[] }


function checkRss(name: string, given: Record<string, unknown>, fail: (why: string) => Failure, calendar = false): CheckedRss {
  const what = `of source "${name}" in ${SOURCES_CODE}`
  let url: URL | null = null
  try {
    // A webcal URL is an https one that calendar apps open: it is fetched as https.
    url = typeof given.url === 'string' ? new URL(calendar ? given.url.trim().replace(/^webcals?:\/\//i, 'https://') : given.url) : null
  } catch {
    url = null
  }
  if (url === null || (url.protocol !== 'https:' && url.protocol !== 'http:')) throw fail(calendar ? `"url" ${what} is the calendar's http, https or webcal URL: 'https://calendar.example.com/team.ics'.` : `"url" ${what} is the feed's http or https URL: 'https://github.com/nodejs/node/releases.atom'.`)
  if (url.username || url.password) throw fail(`"url" ${what} has a user name or password in it: send them in "headers", with the secret named by \${NAME} and listed in "env".`)
  const every = given.every === undefined ? (calendar ? CALENDAR_EVERY : RSS_EVERY) : millis(given.every)
  if (every === null || every < EVERY_MIN) throw fail(`"every" ${what} is how often it looks: '15m', '1h', or milliseconds, at least a second.`)
  const timeout = given.timeout === undefined ? RSS_TIMEOUT : millis(given.timeout)
  if (timeout === null) throw fail(`"timeout" ${what} is how long one look may take: '30s', '1m', or milliseconds.`)
  const env = given.env ?? []
  if (!Array.isArray(env) || !env.every((each) => typeof each === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(each))) throw fail(`"env" ${what} is a list of environment variable names its headers may read.`)
  const headers = given.headers ?? {}
  if (headers === null || typeof headers !== 'object' || Array.isArray(headers)) throw fail(`"headers" ${what} is an object of header names and text: { authorization: 'Bearer \${FEED_TOKEN}' }.`)
  const kept: Record<string, string> = {}
  for (const [header, value] of Object.entries(headers as Record<string, unknown>)) {
    if (!HEADER_NAME.test(header)) throw fail(`"${header}" in "headers" ${what} isn't a header name.`)
    // The value is never said: it may be a secret written out.
    if (typeof value !== 'string' || /[\r\n\0]/.test(value)) throw fail(`The header "${header}" ${what} is text on one line.`)
    for (const [, variable] of value.matchAll(/\$\{([^}]*)\}/g)) {
      if (!(env as string[]).includes(variable!)) throw fail(`The header "${header}" ${what} reads \${${variable}}, which isn't in "env": list each name it reads there.`)
    }
    kept[header.toLowerCase()] = value
  }
  return { name, url: url.href, every, timeout, headers: Object.freeze(kept), env: Object.freeze([...(env as string[])]) }
}

/** A calendar source's options, checked: as an rss source's, its URL https when it was given as webcal. */
export type CheckedCalendar = CheckedRss

const checkCalendar = (name: string, given: Record<string, unknown>, fail: (why: string) => Failure): CheckedCalendar => checkRss(name, given, fail, true)
/** A folder source's options, checked: the folder as a full path, which files count, and how long it waits. */
export type CheckedFolder = { name: string; dir: string; mask: readonly string[]; ignore: readonly string[]; recursive: boolean; settle: number; attach: boolean; every: number }

function checkFolder(name: string, given: Record<string, unknown>, fail: (why: string) => Failure): CheckedFolder {
  const what = `of source "${name}" in ${SOURCES_CODE}`
  const raw = given.dir
  if (typeof raw !== 'string' || raw.trim() === '' || raw.includes('\0')) throw fail(`"dir" ${what} is the folder to watch: an absolute path, or one from the home folder, '~/Downloads'.`)
  const home = raw === '~' || raw.startsWith('~/')
  if (!home && !isAbsolute(raw)) throw fail(`"dir" ${what} is "${raw}", which isn't a full path: the daemon may run from anywhere. Write it from / or from ~/.`)
  // The folder as the source looks at it: no trailing separator, so a cursor made for '~/Scans/' is one for '~/Scans'.
  const dir = normalize(home ? join(homedir(), raw.slice(1)) : raw).replace(/(.)[\\/]+$/, '$1')
  const globs = (key: 'mask' | 'ignore'): string[] => {
    const value = given[key]
    if (value === undefined) return []
    const list = typeof value === 'string' ? [value] : value
    if (!Array.isArray(list) || list.length === 0) throw fail(`"${key}" ${what} is a glob, or a list of them: '*.pdf', ['invoices/**', '*.csv'].`)
    for (const glob of list) {
      const problem = typeof glob === 'string' ? globProblem(glob) : 'it is not text'
      if (problem) throw fail(`${JSON.stringify(glob)} in "${key}" ${what} isn't a glob it takes: ${problem}.`)
    }
    return list as string[]
  }
  const mask = globs('mask')
  const ignore = globs('ignore')
  for (const key of ['recursive', 'attach'] as const) if (given[key] !== undefined && typeof given[key] !== 'boolean') throw fail(`"${key}" ${what} is true or false.`)
  const settle = given.settle === undefined ? FOLDER_SETTLE : given.settle === 0 ? 0 : millis(given.settle)
  if (settle === null || settle > SETTLE_MAX) throw fail(`"settle" ${what} is how long a file must stay the same before it is written: '2s', '1m', or milliseconds, from 0 to an hour.`)
  const every = given.every === undefined ? FOLDER_EVERY : millis(given.every)
  if (every === null || every < EVERY_MIN || every > PAGE_EVERY_MAX) throw fail(`"every" ${what} is how often the whole folder is looked at: '30s', '5m', '1h', or milliseconds, from a second to 7 days.`)
  return { name, dir, mask: Object.freeze(mask), ignore: Object.freeze(ignore), recursive: given.recursive === true, settle, attach: given.attach === true, every }
}

/** The file an item carries, checked, or null when it carries none. A bad one is the source code's mistake. */
export function itemFile(name: string, item: SourceItem): { name: string; data: Uint8Array; type?: string } | null {
  const file = (item as { file?: unknown }).file
  if (file === undefined) return null
  const fail = (why: string) => new Failure('invalid_item', `Source "${name}" emitted an item whose file ${why}`, { exit: 2 })
  if (file === null || typeof file !== 'object' || Array.isArray(file)) throw fail('is not { name, data, type? }.')
  const { name: called, data, type } = file as Record<string, unknown>
  if (typeof called !== 'string') throw fail('has no name.')
  const problem = fileNameProblem(called)
  if (problem) throw fail(`the board won't take: ${problem}`)
  if (!(data instanceof Uint8Array)) throw fail('has no bytes: data is a Uint8Array, such as a Buffer.')
  if (data.byteLength > FILE_MAX) throw fail(`is ${data.byteLength} bytes: the board takes at most 25 MB in one file.`)
  if (type !== undefined && (typeof type !== 'string' || type === '')) throw fail('has a type that is not text.')
  return { name: called, data, ...(type === undefined ? {} : { type }) }
}

/** The idempotency key an item's key becomes: the source's name, and the key hashed, so a key of any length or shape is one key. */
export const itemKey = (name: string, key: string) => `source:${name}:${createHash('sha256').update(key).digest('hex')}`

/**
 * What an item writes: its title, a blank line and its body, and its labels with the source's name last. A bad item
 * is the source code's mistake, refused before anything is written.
 */
export function itemText(name: string, item: unknown): { key: string; text: string; labels: Record<string, string> } {
  const fail = (why: string) => new Failure('invalid_item', `Source "${name}" emitted ${why}`, { exit: 2 })
  if (item === null || typeof item !== 'object' || Array.isArray(item)) throw fail('something that is not an item: { key, title, body?, labels? }.')
  const { key, title, body, labels } = item as Record<string, unknown>
  if (typeof key !== 'string' || key === '') throw fail('an item with no key: each needs one, so the board writes it once.')
  if (typeof title !== 'string' || title.trim() === '') throw fail(`an item with no title (key ${JSON.stringify(key.slice(0, 80))}).`)
  if (body !== undefined && typeof body !== 'string') throw fail('an item whose body is not text.')
  const kept: Record<string, string> = {}
  if (labels !== undefined) {
    if (labels === null || typeof labels !== 'object' || Array.isArray(labels)) throw fail('an item whose labels are not an object of text.')
    for (const [label, value] of Object.entries(labels)) {
      if (label === SOURCE_LABEL) throw fail(`an item labelled "${SOURCE_LABEL}", which the board sets to the source's name.`)
      if (label === DROPPED_LABEL) throw fail(`an item labelled "${DROPPED_LABEL}", which the board sets on the first item after some were dropped.`)
      try {
        labelKey(label)
      } catch {
        throw fail(`an item labelled "${label}", which isn't a label key it can set.`)
      }
      if (typeof value !== 'string') throw fail(`an item whose label "${label}" is not text.`)
      try {
        labelValue(label, value)
      } catch (error) {
        throw fail(`an item whose label "${label}" the board won't take: ${(error as Error).message}`)
      }
      kept[label] = value
    }
    if (Object.keys(kept).length > LIMITS.labels - 2) throw fail(`an item with ${Object.keys(kept).length} labels: a message carries at most ${LIMITS.labels}, and the board keeps two for "${SOURCE_LABEL}" and "${DROPPED_LABEL}".`)
  }
  const more = typeof body === 'string' ? body.trim() : ''
  const text = more ? `${title.trim()}\n\n${more}` : title.trim()
  try {
    messageText(text)
  } catch (error) {
    throw fail(`an item the board won't write (key ${JSON.stringify(key.slice(0, 80))}): ${(error as Error).message}`)
  }
  return { key, text, labels: { ...kept, [SOURCE_LABEL]: name } }
}
