// Watchers that tell a person something is waiting on them: `ntfy()` posts to an ntfy topic, `macos()`
// shows a notification on this Mac. Each is a watcher's `run`. What it says is muster's own wording, built
// from the event's type, task ID, channel and hold kind, never from anything written on the board: a phone
// shows what a stranger's agent can't steer.
import { execFile } from 'node:child_process'
import { platform } from 'node:os'
import { isEnv, nameOf, type Env } from '../config/env.ts'
import { Failure } from '../failure.ts'
import { KIND } from '../model.ts'
import type { WatchContext, WatchEvent } from './watch.ts'

/** Where a notice points, for a `link` of yours to build a URL from. */
export type NoticeAt = { thread: number; channel: string }

/** What both notifiers take. */
export type NotifyOptions = {
  /** The hold kinds a block is sent for, and the reasons a message sync held is: default `needs_input`, `awaiting_approval` and `untrusted_run`. */
  kinds?: string[]
  /** A URL to open the thread at, such as your inspector or app: `({ thread, channel }) => ...`. */
  link?: (at: NoticeAt) => string
}

/** A notice in muster's wording: a title, a line or two, and the link of yours if there is one. */
type Notice = { title: string; message: string; click?: string }

const DEFAULT_KINDS = ['needs_input', 'awaiting_approval', 'untrusted_run']
const SEND_TIMEOUT = 10_000
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])
const TOPIC = /^[A-Za-z0-9_-]{1,64}$/

const misuse = (why: string) => new Failure('invalid_notify', why, { exit: 2 })

function checkKinds(kinds: unknown): Set<string> {
  if (kinds === undefined) return new Set(DEFAULT_KINDS)
  if (!Array.isArray(kinds) || kinds.length === 0 || !kinds.every((kind) => typeof kind === 'string' && KIND.test(kind))) {
    throw misuse('"kinds" is a list of hold kinds, such as ["needs_input", "awaiting_approval"].')
  }
  return new Set(kinds as string[])
}

function checkLink(link: unknown): NotifyOptions['link'] {
  if (link !== undefined && typeof link !== 'function') throw misuse('"link" is a function of { thread, channel } that returns a URL.')
  return link as NotifyOptions['link']
}

/**
 * What to say about an event, or null for one that asks nothing of anyone: a block of a kind you named, or
 * a message that mentions the person the watcher's tail is `for`. A mention of anyone else is not yours. The kind is the one the event carries,
 * what the task was blocked as then, and only a kind you named is ever written out.
 */
function noticeOf(event: WatchEvent, kinds: Set<string>, link: NotifyOptions['link']): Notice | null {
  if (event.channel === null) return null
  const thread = event.thread ?? event.seq
  const read = `Read it: mu read ${thread}`
  let notice: Notice
  if (event.type === 'task.blocked') {
    const kind = (event.data as { kind?: unknown }).kind
    if (typeof kind !== 'string' || !kinds.has(kind)) return null
    notice = { title: `Task ${thread} is blocked on you`, message: `Kind: ${kind}. Channel: ${event.channel}. ${read}` }
  } else if (event.type === 'sync.held') {
    // Sync held a message back from a platform until a person releases it: why, by its code, and where.
    const { reason, key, id } = event.data as { reason?: unknown; key?: unknown; id?: unknown }
    if (typeof reason !== 'string' || !kinds.has(reason) || typeof key !== 'string' || !Number.isSafeInteger(id)) return null
    notice = { title: `A message is held from ${key}`, message: `Reason: ${reason}. Channel: ${event.channel}. Message: ${id as number}. Read it in mu sync held, then release it there.` }
  } else if (event.type === 'message.posted') {
    // Whose mention it is, the board says: a tail `for` a person marks the messages that mention them.
    if (event.for !== 'mention') return null
    notice = { title: 'You were mentioned', message: `Channel: ${event.channel}. Thread: ${thread}. ${read}` }
  } else {
    return null
  }
  if (link) {
    const url = link({ thread, channel: event.channel })
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      throw new Error(`The notifier's link gave ${JSON.stringify(String(url))}, which isn't a URL.`)
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error("The notifier's link gave a URL that isn't http or https.")
    notice.message += `\nOpen: ${parsed.href}`
    notice.click = parsed.href
  }
  return notice
}

/** Reads a variable an `env()` named, when the notifier first needs it. */
function read(value: Env, what: string): string {
  const name = nameOf(value)
  const got = process.env[name]
  if (!got) throw new Failure('invalid_config', `${name} isn't set, and the ntfy notifier reads its ${what} from it.`)
  return got
}

export type NtfyOptions = NotifyOptions & {
  /** The topic to publish to, or `env('NAME')` for one kept out of the module. On ntfy.sh, anyone who knows it can subscribe. */
  topic: string | Env
  /** The ntfy server. Default `https://ntfy.sh`. Plain http is only for this machine. */
  server?: string
  /** `env('NAME')`: an access token, sent as `Authorization: Bearer`, for a topic that needs one. */
  token?: Env
}

/**
 * A watcher's `run` that publishes to an ntfy topic: a task blocked with a kind you named
 * (`needs_input` and `awaiting_approval` unless you say), or a message that mentions you. It sends
 * muster's wording (task ID, kind, channel, your link) and nothing written on the board. An answer that
 * isn't 2xx is a failed try, and the watcher tries again.
 */
export function ntfy(options: NtfyOptions): (context: WatchContext) => Promise<void> {
  if (options === null || typeof options !== 'object') throw misuse('ntfy() takes { topic, server?, token?, kinds?, link? }.')
  const { topic, token } = options
  if (!isEnv(topic) && !(typeof topic === 'string' && TOPIC.test(topic))) throw misuse('ntfy() needs a "topic": letters, numbers, "_" and "-", up to 64, or env(\'NAME\').')
  if (token !== undefined && !isEnv(token)) throw misuse("ntfy()'s \"token\" is named with env('NAME'), never written in the module.")
  let server: URL
  try {
    server = new URL(options.server ?? 'https://ntfy.sh')
  } catch {
    throw misuse('ntfy()\'s "server" is a URL, such as https://ntfy.sh.')
  }
  if (server.protocol !== 'https:' && !(server.protocol === 'http:' && LOOPBACK.has(server.hostname))) throw misuse('ntfy() needs an https server. Plain http is only for this machine.')
  if (server.username || server.password) throw misuse('ntfy()\'s "server" has a password in it. Name a token with env(\'NAME\') instead.')
  const kinds = checkKinds(options.kinds)
  const link = checkLink(options.link)
  const url = new URL('./', server.href.endsWith('/') ? server : `${server.href}/`).href
  return async ({ event, signal }) => {
    const notice = noticeOf(event, kinds, link)
    if (!notice) return
    const to = isEnv(topic) ? read(topic, 'topic') : topic
    if (!TOPIC.test(to)) throw new Failure('invalid_config', `${nameOf(topic as Env)} isn't an ntfy topic: letters, numbers, "_" and "-", up to 64.`)
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (token) headers.authorization = `Bearer ${read(token, 'token')}`
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ topic: to, title: notice.title, message: notice.message, tags: ['muster'], ...(notice.click ? { click: notice.click } : {}) }),
      redirect: 'manual',
      signal: AbortSignal.any([signal, AbortSignal.timeout(SEND_TIMEOUT)]),
    })
    await response.body?.cancel()
    if (response.status < 200 || response.status > 299) throw new Error(`ntfy answered HTTP ${response.status}`)
  }
}

// The script is fixed. What changes is passed as the words its run handler gets, never written into it.
const SCRIPT = ['-e', 'on run argv', '-e', 'display notification (item 1 of argv) with title "muster" subtitle (item 2 of argv)', '-e', 'end run']

/**
 * A watcher's `run` that shows a notification on this Mac, through `osascript`: the same blocks and
 * mentions as `ntfy()`, in the same wording. The host has to run in your login session to show one, as
 * `mu daemon install` does.
 */
export function macos(options: NotifyOptions = {}): (context: WatchContext) => Promise<void> {
  if (options === null || typeof options !== 'object') throw misuse('macos() takes { kinds?, link? }.')
  const kinds = checkKinds(options.kinds)
  const link = checkLink(options.link)
  return async ({ event, signal }) => {
    const notice = noticeOf(event, kinds, link)
    if (!notice) return
    const program = process.env.MUSTER_OSASCRIPT ?? '/usr/bin/osascript'
    if (process.env.MUSTER_OSASCRIPT === undefined && platform() !== 'darwin') throw new Error('macos() shows notifications on macOS only.')
    await new Promise<void>((resolve, reject) => {
      execFile(program, [...SCRIPT, notice.message, notice.title], { signal, timeout: SEND_TIMEOUT }, (error) => (error ? reject(new Error(`osascript failed: ${error.message}`)) : resolve()))
    })
  }
}
