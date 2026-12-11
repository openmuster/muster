import { Failure } from '../failure.ts'
import { isEnv, nameOf, type Env } from '../config/env.ts'
import { KEY_ENV } from '../llm/anthropic.ts'
import { TRIAGE_MAX_INPUT_TOKENS, TRIAGE_MAX_TOKENS, TRIAGE_MODEL, TRIAGE_TIMEOUT } from '../llm/triage.ts'
import { channelScope, forName, kindsValid, labelFilter, profileName } from '../model.ts'
import type { Task } from '../core/tasks.ts'
import type { FeedEvent, Filter } from '../core/reads.ts'
import type { Board } from '../handle.ts'
import type { Message } from '../model.ts'

type MessageType = 'message.posted' | 'message.edited' | 'message.deleted'
type TaskType = 'task.created' | 'task.ready' | 'task.claimed' | 'task.renewed' | 'task.released' | 'task.expired' | 'task.blocked' | 'task.completed' | 'task.failed' | 'task.canceled' | 'task.reopened' | 'task.assigned' | 'task.needs_changed' | 'task.waiting' | 'task.extended'
type OtherType = 'channel.created' | 'labels.changed' | 'reaction.added' | 'reaction.removed' | 'schedule.created' | 'schedule.canceled' | 'schedule.skipped' | 'schema.registered' | 'budget.set' | 'actor.maker' | 'sync.delivered' | 'sync.failed' | 'sync.dropped' | 'sync.held' | 'sync.released' | 'sync.unheld' | 'source.failing' | 'source.recovered' | 'source.dropped'

/**
 * An event as a watcher gets it: exactly what `mu tail --json` prints for it, narrowed by `type`. A
 * message event carries its message as it is now (a tombstone once deleted), a task event its task.
 */
export type WatchEvent =
  | (Omit<FeedEvent, 'type' | 'message' | 'task'> & { type: MessageType; message: Message; task?: undefined })
  | (Omit<FeedEvent, 'type' | 'message' | 'task'> & { type: TaskType; task: Task; message?: undefined })
  | (Omit<FeedEvent, 'type' | 'message' | 'task'> & { type: OtherType; message?: undefined; task?: undefined })


/**
 * A model's look at a wake before it happens: declared beside the watcher, off unless given. The model
 * reads the events the run would stand for and your instructions, and answers whether to wake, how
 * urgently, why, and one of `labels` when there are some. No answer (an error, a timeout, the cap) wakes
 * as if there were no triage. The event text it reads can argue with it: it saves runs, it guards nothing.
 */
export type Triage = {
  /** What to wake for and what to skip, in your words: these are the model's instructions, and the board's text never is. */
  instructions: string
  /** The variable that holds the model key, named with `env()`: the one `mu judge` reads unless given. Read when the host starts. */
  key?: Env
  /** Default `claude-haiku-5-5`. */
  model?: string
  /** Labels the model picks one of, given to the run as `triage.label`. Up to 20. */
  labels?: string[]
  /** The most tokens one answer may use. Default 2048. */
  maxTokens?: number
  /** The most input tokens one call may send, estimated before it is sent. Default 20000. */
  maxInputTokens?: number
  /** The most tokens this watcher's triage may use in a day (UTC, on the board's clock), counted from its `model.used` records, so a restart keeps to it. Unset, no cap. */
  dailyTokens?: number
  /** How long one try may take. Default `30s`. */
  timeout?: Duration
}

/** What the triage said about the wake a run is for, when the watcher has one and it answered. */
export type TriageDecision = { priority: 'low' | 'normal' | 'high'; reason: string; label?: string }

/** A triage as `board()` checked it. */
export type CheckedTriage = { instructions: string; key: string; model: string; labels?: string[]; maxTokens: number; maxInputTokens: number; dailyTokens?: number; timeout: number }

/** A length of time: milliseconds, or `500ms`, `30s`, `5m`, `1h`. */
export type Duration = number | `${number}${'ms' | 's' | 'm' | 'h'}`

/** What a watcher is handed each time it runs. */
export type WatchContext = {
  /** The event that woke it. With `coalesce`, the newest of its thread's events since the last run. */
  event: WatchEvent
  /**
   * The board, writing as the watcher's `as` profile when it has one. Its writes are keyed by the event,
   * so a retry after a throw doesn't write them twice; once the run is aborted it refuses to write.
   */
  board: Board
  /** Aborts when the run's `timeout` is up: stop, and write nothing more. */
  signal: AbortSignal
  /** Which watcher this is, and the profile it writes as. */
  watcher: { name: string; as: string | null }
  /** Which try this is for this event: 1, then up to 5. */
  attempt: number
  /**
   * The cause handle for this run: what it writes with is stamped one hop further from a person than `event`.
   * `board` writes with it already, and `command()` starts its command with it as `MUSTER_CAUSE`.
   */
  cause: string
  /**
   * With `coalesce` or `debounceMs`: the events this run stands for, as a pointer, never their text. `key` is
   * the thread's ID or the channel's path, as `by` says; `first` and `last` are the seqs of the oldest and the
   * newest, and `count` how many matched between them. `board.events({ after: first - 1, through: last,
   * filter })` reads them.
   */
  batch?: Batch
  /**
   * With `triage`, what the model said about this wake when it said to wake: how urgent, why, and one of the
   * watcher's labels. Undefined when the watcher has no triage, or the triage gave no answer. The reason is the
   * model's words about text anyone may have written: read it as such.
   */
  triage?: TriageDecision
}

/** What one gathered run stands for: how many events, the first and last of them, and what they were gathered by. */
export type Batch = { by: 'thread' | 'channel'; key: string; count: number; first: number; last: number }

/**
 * A watcher declared in code beside the board: what it listens for, and what it does. It runs where
 * the board's file is, one host at a time, from the moment it is first started: what was on the board
 * before wakes nothing.
 */
export type Watch = {
  /** What to listen for: a filter like `mu tail`'s. */
  tail: Filter
  /** Called once for each event that matches. A throw is a failed delivery, tried again. */
  run: (context: WatchContext) => unknown
  /** The profile it writes as. Its own writes never wake it; a message it scheduled does. */
  as?: string
  /** How long one run may take before it is aborted and counted as failed. Default `60s`. */
  timeout?: Duration
  /**
   * Gathers a thread's events: once its oldest undelivered event is this old, the run gets the newest
   * of them, once, standing for the rest. For a watcher that wakes an agent who reads the thread itself.
   */
  coalesce?: Duration
  /**
   * Gathers events into one run once they stop coming: once no new event has matched in a thread (or a
   * channel, with `batchBy`) for this long, the run gets the newest, with `batch` saying how many it
   * stands for. A steady stream still wakes it at `maxWaitMs`, and a full batch at once.
   */
  debounceMs?: Duration
  /** What `coalesce` and `debounceMs` gather by: each thread on its own (a task's events are on its thread), or each channel. Default `thread`. */
  batchBy?: 'thread' | 'channel'
  /** The most events one gathered run stands for, from 1 to 500: a batch this full wakes at once. Default 500. */
  batchMax?: number
  /** With `debounceMs`: the longest the oldest event in a batch waits, however steady the stream. Default ten times `debounceMs`. */
  maxWaitMs?: Duration
  /**
   * How many hops from a person an event may be and still wake this watcher: the board module's `hopLimit`
   * unless given. `Infinity` wakes it for every event, for a watcher that only tells a person or keeps a record.
   */
  hopLimit?: number
  /**
   * A cheap model's look before each run: whether to wake, how urgently, and a label. Off unless given; see
   * `Triage`. A skip is recorded as a `wake.skipped` event; no answer wakes as if there were no triage.
   */
  triage?: Triage
}

/** A watcher as `board()` checked it: its name beside it, its lengths of time in milliseconds. */
export type Watcher = Omit<Watch, 'timeout' | 'coalesce' | 'debounceMs' | 'maxWaitMs' | 'triage'> & { name: string; timeout: number; coalesce?: number; debounceMs?: number; maxWaitMs?: number; triage?: CheckedTriage }

export const DEFAULT_TIMEOUT = 60_000
const DAY = 86_400_000
const UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }

/** A length of time in milliseconds, or null when it isn't one. */
export function millis(value: unknown): number | null {
  if (typeof value === 'number') return Number.isInteger(value) && value >= 0 ? value : null
  const match = typeof value === 'string' ? /^(\d+)(ms|s|m|h)$/.exec(value) : null
  return match ? Number(match[1]) * UNITS[match[2]!]! : null
}

const NAME = /^[a-z0-9][a-z0-9_.-]{0,63}$/
const WATCH_KEYS = new Set(['tail', 'run', 'as', 'timeout', 'coalesce', 'debounceMs', 'batchBy', 'batchMax', 'maxWaitMs', 'hopLimit', 'triage'])
/** The most events one gathered run stands for. */
export const MAX_BATCH = 500
const FILTER_KEYS = new Set(['channel', 're', 'labels', 'by', 'mentions', 'text', 'types', 'kinds', 'for', 'root'])

const wrong = (name: string, why: string) => new Failure('invalid_watch', `Watcher "${name}" ${why}`, { exit: 2 })
const wrongWatch = wrong

const TRIAGE_KEYS = new Set(['instructions', 'key', 'model', 'labels', 'maxTokens', 'maxInputTokens', 'dailyTokens', 'timeout'])
const LABEL = /^[a-z0-9][a-z0-9_-]{0,31}$/
const MODEL = /^[a-z0-9][a-z0-9._-]{0,99}$/
const whole = (value: unknown, least: number, most: number) => typeof value === 'number' && Number.isSafeInteger(value) && value >= least && value <= most

function checkTriage(name: string, given: unknown): CheckedTriage {
  if (given === null || typeof given !== 'object' || Array.isArray(given)) throw wrong(name, 'has a "triage" that isn\'t an object: { instructions, key?, model?, labels? }.')
  const triage = given as Record<string, unknown>
  for (const key of Object.keys(triage)) if (!TRIAGE_KEYS.has(key)) throw wrong(name, `has "${key}" in its triage, which it doesn't take. It takes ${[...TRIAGE_KEYS].join(', ')}.`)
  if (typeof triage.instructions !== 'string' || !triage.instructions.trim()) throw wrong(name, 'has a triage with no "instructions": what to wake for and what to skip, in your words.')
  if (triage.key !== undefined && !isEnv(triage.key)) throw wrong(name, `has a triage "key" that isn't named with env(): key: env('${KEY_ENV}'). The key itself is never in the module.`)
  if (triage.model !== undefined && !(typeof triage.model === 'string' && MODEL.test(triage.model))) throw wrong(name, 'has a triage "model" that isn\'t a model ID, such as "claude-haiku-5-5".')
  const labels = triage.labels
  if (labels !== undefined && !(Array.isArray(labels) && labels.length >= 1 && labels.length <= 20 && labels.every((label) => typeof label === 'string' && LABEL.test(label)) && new Set(labels).size === labels.length))
    throw wrong(name, 'has triage "labels" that aren\'t a list of 1 to 20 different labels, each lowercase letters, numbers, "_" and "-", up to 32.')
  if (triage.maxTokens !== undefined && !whole(triage.maxTokens, 1, 64_000)) throw wrong(name, 'has a triage "maxTokens" that isn\'t a whole number from 1 to 64000.')
  if (triage.maxInputTokens !== undefined && !whole(triage.maxInputTokens, 100, 1_000_000)) throw wrong(name, 'has a triage "maxInputTokens" that isn\'t a whole number from 100 to 1000000.')
  if (triage.dailyTokens !== undefined && !whole(triage.dailyTokens, 1, Number.MAX_SAFE_INTEGER)) throw wrong(name, 'has a triage "dailyTokens" that isn\'t a whole number of 1 or more.')
  const timeout = triage.timeout === undefined ? TRIAGE_TIMEOUT : millis(triage.timeout)
  if (timeout === null || timeout < 1 || timeout > 10 * 60_000) throw wrong(name, 'has a triage "timeout" that isn\'t a length of time from 1ms to 10m, such as "30s".')
  return {
    instructions: triage.instructions,
    key: triage.key === undefined ? KEY_ENV : nameOf(triage.key as Env),
    model: (triage.model as string | undefined) ?? TRIAGE_MODEL,
    ...(labels !== undefined ? { labels: [...(labels as string[])] } : {}),
    maxTokens: (triage.maxTokens as number | undefined) ?? TRIAGE_MAX_TOKENS,
    maxInputTokens: (triage.maxInputTokens as number | undefined) ?? TRIAGE_MAX_INPUT_TOKENS,
    ...(triage.dailyTokens !== undefined ? { dailyTokens: triage.dailyTokens as number } : {}),
    timeout,
  }
}


/** Runs a check that throws a misuse, and says which watcher it was about. */
function namedWith<T>(name: string, what: string, check: () => T, fail: (name: string, why: string) => Failure = wrong): T {
  try {
    return check()
  } catch (error) {
    throw fail(name, `has ${what}: ${(error as Error).message}`)
  }
}

/** Checks a filter given in code. `fail` says whose it is: a watcher's unless told otherwise (a hook's, in `board({ hooks })`). */
export function checkFilter(name: string, tail: unknown, fail?: (why: string) => Failure): Filter {
  const wrong = fail ? (_name: string, why: string) => fail(why) : wrongWatch
  const named = <T>(name: string, what: string, check: () => T) => namedWith(name, what, check, wrong)
  if (tail === null || typeof tail !== 'object' || Array.isArray(tail)) throw wrong(name, 'needs a "tail": what to listen for, such as { channel: "work/" }.')
  const filter = tail as Record<string, unknown>
  for (const key of Object.keys(filter)) if (!FILTER_KEYS.has(key)) throw wrong(name, `has "${key}" in its tail, which isn't a filter. A filter takes ${[...FILTER_KEYS].join(', ')}.`)
  const string = (key: string) => {
    if (filter[key] !== undefined && (typeof filter[key] !== 'string' || filter[key] === '')) throw wrong(name, `has a "${key}" that isn't text.`)
    return filter[key] as string | undefined
  }
  const channel = string('channel')
  if (channel !== undefined) named(name, 'a channel that is not one', () => channelScope(channel))
  if (filter.re !== undefined && !(typeof filter.re === 'number' && Number.isSafeInteger(filter.re) && filter.re > 0)) throw wrong(name, 'has an "re" that isn\'t a message ID.')
  for (const key of ['labels', 'types'] as const) {
    const list = filter[key]
    if (list !== undefined && !(Array.isArray(list) && list.every((item) => typeof item === 'string' && item !== ''))) throw wrong(name, `has "${key}" that isn't a list of text.`)
  }
  for (const label of (filter.labels as string[] | undefined) ?? []) named(name, 'a label filter that is not one', () => labelFilter(label))
  string('by')
  string('mentions')
  string('text')
  const target = string('for')
  if (target !== undefined) named(name, 'a "for" that isn\'t a profile name or an actor ID', () => forName(target))
  if (filter.root !== undefined && typeof filter.root !== 'boolean') throw wrong(name, 'has a "root" that isn\'t true or false.')
  if (filter.kinds !== undefined && !kindsValid(filter.kinds)) throw wrong(name, 'has "kinds" that aren\'t a list of hold kinds, each with "!" in front to leave it out.')
  return { ...(filter as Filter) }
}

/**
 * Checks every watcher when `board()` is called, so a bad one is a mistake in the module, said once with
 * its name, and never a loop that fails each pass and holds up the rest.
 */
export function checkWatchers(watch: unknown): Watcher[] {
  if (watch === undefined) return []
  if (watch === null || typeof watch !== 'object' || Array.isArray(watch)) throw new Failure('invalid_watch', '`watch` is an object of watchers by name: { lead: { tail, run } }.', { exit: 2 })
  return Object.entries(watch as Record<string, unknown>).map(([name, entry]) => {
    if (!NAME.test(name)) throw new Failure('invalid_watch', `"${name}" isn't a watcher name: lowercase letters, numbers, ".", "_" and "-", up to 64.`, { exit: 2 })
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) throw wrong(name, 'is not an object: { tail, run }.')
    const given = entry as Record<string, unknown>
    for (const key of Object.keys(given)) if (!WATCH_KEYS.has(key)) throw wrong(name, `has "${key}", which a watcher doesn't take. It takes ${[...WATCH_KEYS].join(', ')}.`)
    const tail = checkFilter(name, given.tail)
    if (typeof given.run !== 'function') throw wrong(name, 'needs "run": a function, or command([...]).')
    if (given.as !== undefined && typeof given.as !== 'string') throw wrong(name, 'has an "as" that isn\'t a profile name.')
    if (given.as !== undefined) namedWith(name, 'an "as" that is not a profile name', () => profileName(given.as as string))
    const timeout = given.timeout === undefined ? DEFAULT_TIMEOUT : millis(given.timeout)
    if (timeout === null || timeout < 1 || timeout > DAY) throw wrong(name, 'has a "timeout" that isn\'t a length of time from 1ms to 24h, such as "60s".')
    const coalesce = given.coalesce === undefined ? undefined : millis(given.coalesce)
    if (coalesce === null || (coalesce !== undefined && coalesce > DAY)) throw wrong(name, 'has a "coalesce" that isn\'t a length of time up to 24h, such as "30s".')
    const debounceMs = given.debounceMs === undefined ? undefined : millis(given.debounceMs)
    if (debounceMs === null || (debounceMs !== undefined && (debounceMs < 1 || debounceMs > DAY))) throw wrong(name, 'has a "debounceMs" that isn\'t a length of time from 1ms to 24h, such as 5000 or "5s".')
    if (coalesce !== undefined && debounceMs !== undefined) throw wrong(name, 'has both "coalesce" and "debounceMs": it gathers with "coalesce" or "debounceMs", not both.')
    const gathers = coalesce !== undefined || debounceMs !== undefined
    for (const key of ['batchBy', 'batchMax'] as const) if (given[key] !== undefined && !gathers) throw wrong(name, `has "${key}", which it takes only with "coalesce" or "debounceMs".`)
    if (given.maxWaitMs !== undefined && debounceMs === undefined) throw wrong(name, 'has "maxWaitMs", which it takes only with "debounceMs".')
    const batchBy = given.batchBy
    if (batchBy !== undefined && batchBy !== 'thread' && batchBy !== 'channel') throw wrong(name, 'has a "batchBy" that isn\'t "thread" or "channel".')
    const batchMax = given.batchMax
    if (batchMax !== undefined && !(typeof batchMax === 'number' && Number.isSafeInteger(batchMax) && batchMax >= 1 && batchMax <= MAX_BATCH)) throw wrong(name, `has a "batchMax" that isn't a whole number from 1 to ${MAX_BATCH}.`)
    const maxWaitMs = debounceMs === undefined ? undefined : given.maxWaitMs === undefined ? Math.min(DAY, debounceMs * 10) : millis(given.maxWaitMs)
    if (maxWaitMs === null || (maxWaitMs !== undefined && debounceMs !== undefined && (maxWaitMs < debounceMs || maxWaitMs > DAY))) throw wrong(name, 'has a "maxWaitMs" that isn\'t a length of time from its "debounceMs" to 24h.')
    const hopLimit = given.hopLimit
    if (hopLimit !== undefined && !(hopLimit === Infinity || (typeof hopLimit === 'number' && Number.isSafeInteger(hopLimit) && hopLimit >= 0))) throw wrong(name, 'has a "hopLimit" that isn\'t a whole number of 0 or more, or Infinity.')
    const triage = given.triage === undefined ? undefined : checkTriage(name, given.triage)
    return {
      name,
      tail,
      run: given.run as Watch['run'],
      timeout,
      ...(coalesce !== undefined ? { coalesce } : {}),
      ...(debounceMs !== undefined ? { debounceMs, maxWaitMs: maxWaitMs! } : {}),
      ...(batchBy !== undefined ? { batchBy } : {}),
      ...(batchMax !== undefined ? { batchMax: batchMax as number } : {}),
      ...(given.as !== undefined ? { as: given.as as string } : {}),
      ...(hopLimit !== undefined ? { hopLimit: hopLimit as number } : {}),
      ...(triage !== undefined ? { triage } : {}),
    }
  })
}
