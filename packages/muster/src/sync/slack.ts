import { Failure } from '../failure.ts'
import { channelPath } from '../model.ts'
import { fetchFile, noteOut, refused, sizeOf, withLines } from './files.ts'
import { declared, type Resolved, type SyncOptions } from './declare.ts'
import { SEND_MS, type Inbound, type Provider, type Remote, type WorkingStep } from './types.ts'
import { hmac, same, bad, send } from './provider-util.ts'

/** The metadata type a Slack message the board posted carries its marker under. */
const SLACK_MARKER = 'muster_message'

export type SlackOptions = SyncOptions & {
  /** The app's own bot ID, so its messages aren't imported back. */
  bot?: string
  /** A Slack channel ID to a board channel. Two-way unless `mirror: false`. */
  channels: Record<string, string | { channel: string; mirror?: boolean }>
  /**
   * The Slack app is declared an agent: a thread being worked on shows Slack's own "Working…" under it, in
   * place of a progress message. Needs the app's agent feature turned on in Slack, which can't be turned off again.
   */
  agent?: boolean
  api?: string
  now?: () => number
}

/** How often Slack is told a thread is still being worked on: it stops showing it an hour after it was last told. */
const SLACK_WORKING_TTL_MS = 50 * 60_000

/**
 * Requests one catch-up tick makes for what was posted while down, shared by the mapped channels, each getting at
 * least three. Ticks come a minute apart while a read is cut short: Slack allows an app made for its own
 * workspace 50 or more of these a minute.
 */
const SLACK_REQUESTS = 24
/** Threads started before the downtime, among the 200 messages before it, whose new replies a tick reads per channel. */
const SLACK_OLD_THREADS = 2
/** How far back from its start a catch-up looks for those threads. */
const SLACK_LOOKBACK_US = 7 * 24 * 3600 * 1_000_000
/** History is read oldest first, a stretch of time at a time: this long to begin with, longer while quiet. */
const SLACK_WINDOW_US = 30 * 60 * 1_000_000
/** The shortest stretch. One busier than a tick can read is gone past, and said to be. */
const SLACK_MIN_WINDOW_US = 60 * 1_000_000
/** Pages a stretch longer than the shortest may take before it is read as shorter ones. */
const SLACK_STRETCH_PAGES = 2

/** A Slack ts, `1700000000.000100`, as whole microseconds, and back. */
const fromTs = (ts: string) => {
  const [seconds = '0', fraction = ''] = String(ts).split('.')
  return Number(seconds) * 1_000_000 + Number(fraction.padEnd(6, '0').slice(0, 6))
}
const toTs = (us: number) => `${Math.floor(us / 1_000_000)}.${String(us % 1_000_000).padStart(6, '0')}`

type SlackPage = { messages?: Record<string, any>[]; has_more?: boolean; response_metadata?: { next_cursor?: string } }

/** Slack: messages in mapped channels come in as threads, and board replies go back into the Slack thread. */
export const slack = (options: SlackOptions): Provider => declared('slack', options, slackWith)

/**
 * Slack text with its broadcasts and group mentions (`<!channel>`, `<!here>`, `<!everyone>`, `<!subteam^S1>`)
 * broken by a word joiner, so they read the same and notify nobody. For text written on another platform: anyone
 * who can comment on a synced GitHub issue could otherwise ping a whole Slack channel. Code spans are not spared,
 * as Slack and a regex disagree on where code is. Follows `withoutBroadcasts` in @vercel/board's Slack provider
 * (Apache-2.0, Copyright Vercel, Inc.).
 */
const withoutBroadcasts = (text: string): string => text.replace(/<!(?=[a-z^])/gi, '<\u2060!')

function slackWith(options: Resolved<SlackOptions>): Provider {
  const now = options.now ?? (() => Date.now())
  const base = options.api ?? 'https://slack.com/api'
  /** The files on a message. One Slack only links to, or no longer offers, is named and not fetched. */
  const filesOf = (files: unknown): Remote[] | undefined => {
    if (!Array.isArray(files) || files.length === 0) return undefined
    return files.map((file: Record<string, any>) => {
      const url = String(file.url_private_download ?? file.url_private ?? '')
      const outside = file.mode === 'external' || file.is_external === true || file.filetype === 'remote'
      const skip = outside ? 'a link to somewhere outside Slack' : !url || file.mode === 'tombstone' || file.mode === 'hidden_by_limit' ? 'Slack does not offer it' : undefined
      return { url, id: String(file.id ?? ''), name: String(file.name ?? file.title ?? file.id ?? 'file'), ...(file.mimetype ? { type: String(file.mimetype) } : {}), ...(typeof file.size === 'number' ? { size: file.size } : {}), ...(skip ? { skip } : {}) }
    })
  }
  const isSelf = (message: Record<string, any>) => message.bot_id !== undefined && (options.bot === undefined || message.bot_id === options.bot)
  /** A Web API read. Slack says no with a 200 and `ok: false`, which is a failure here too, never "nothing new". */
  const api = async (fetcher: typeof fetch, method: string, query: Record<string, string>): Promise<SlackPage> => {
    const body = await send(fetcher, `${base}/${method}?${new URLSearchParams(query)}`, { headers: { authorization: `Bearer ${options.token}` } })
    if (body.ok !== true) throw new Failure(`slack_${body.error ?? 'error'}`, `Slack refused ${method}: ${body.error ?? 'unknown'}.`)
    return body as SlackPage
  }
  /** A message read back, as the webhook for it would have made it. */
  const inbound = (channel: string, each: Record<string, any>, thread: string, parent?: Inbound['parent']): Inbound => ({
    id: `catchup:${channel}:${each.ts}`,
    author: String(each.user ?? each.bot_id ?? 'unknown'),
    place: channel,
    self: isSelf(each),
    kind: thread === each.ts ? 'root' : 'reply',
    thread: `${channel}:${thread}`,
    external: `${channel}:${each.ts}`,
    text: String(each.text ?? ''),
    ...(parent ? { parent } : {}),
    ...(filesOf(each.files) ? { files: filesOf(each.files)! } : {}),
  })
  // Joins, topic changes and replies also sent to the channel: what a webhook ignores, this does too.
  const isPlain = (each: Record<string, any>) => (each.subtype === undefined || each.subtype === 'file_share') && (each.thread_ts === undefined || each.thread_ts === each.ts)
  /** Whether a thread may have had replies after a point. A parent that doesn't say when its last came is read to find out. */
  const repliedAfter = (each: Record<string, any>, from: number) => Number(each.reply_count) > 0 && (each.latest_reply === undefined || fromTs(each.latest_reply) > from)
  /** A thread's replies after a point, oldest first, in up to `pages` requests; `done` is false if there were more. */
  const repliesOf = async (fetcher: typeof fetch, channel: string, parent: Record<string, any>, from: number, pages: number) => {
    // A reply whose thread the board never saw starts it from the thread's first message.
    const opener = isSelf(parent) ? undefined : { author: String(parent.user ?? parent.bot_id ?? 'unknown'), text: String(parent.text ?? ''), labels: {} }
    const out: Inbound[] = []
    let cursor = ''
    let used = 0
    while (used < pages) {
      const got = await api(fetcher, 'conversations.replies', { channel, ts: parent.ts, oldest: toTs(from), limit: '200', ...(cursor ? { cursor } : {}) })
      used++
      for (const reply of got.messages ?? []) {
        if (reply.ts !== parent.ts && fromTs(reply.ts) > from && (reply.subtype === undefined || reply.subtype === 'file_share')) out.push(inbound(channel, reply, parent.ts, opener))
      }
      cursor = got.has_more ? (got.response_metadata?.next_cursor ?? '') : ''
      if (!cursor) return { events: out, used, done: true }
    }
    return { events: out, used, done: false }
  }
  /**
   * What was posted in a stretch of time, and the replies in threads started in it, in up to `pages` history pages
   * and `budget` requests in all. Not `done` when there was more: what it did read is kept in `events`, newest
   * history first if it was the history that ran over.
   */
  const stretch = async (fetcher: typeof fetch, channel: string, lo: number, hi: number, from: number, pages: number, budget: number) => {
    const messages: Record<string, any>[] = []
    let cursor = ''
    let used = 0
    let done = true
    for (;;) {
      // From lo up to hi, not including it: Slack leaves out both ends, and a ts is a whole microsecond.
      const got = await api(fetcher, 'conversations.history', { channel, oldest: toTs(lo - 1), latest: toTs(hi), limit: '200', ...(cursor ? { cursor } : {}) })
      used++
      messages.push(...(got.messages ?? []))
      cursor = got.has_more ? (got.response_metadata?.next_cursor ?? '') : ''
      if (!cursor) break
      if (used >= Math.min(pages, budget)) {
        done = false
        break
      }
    }
    const historyPages = used
    // Ran over, and not to be kept: read as shorter stretches instead.
    if (!done && used < budget) return { events: [], used, pages: historyPages, done }
    messages.sort((a, b) => fromTs(a.ts) - fromTs(b.ts))
    const events: Inbound[] = []
    for (const each of messages) {
      if (!isPlain(each)) continue
      events.push(inbound(channel, each, each.ts))
      if (!repliedAfter(each, from)) continue
      if (used >= budget) {
        done = false
        continue
      }
      const replies = await repliesOf(fetcher, channel, each, from, budget - used)
      used += replies.used
      events.push(...replies.events)
      if (!replies.done) done = false
    }
    return { events, used, pages: historyPages, done }
  }
  return {
    type: 'slack',
    verify({ headers, body }) {
      const stamp = headers['x-slack-request-timestamp'] ?? ''
      // An old request replayed is refused, however well it is signed.
      if (!/^\d+$/.test(stamp) || Math.abs(now() / 1000 - Number(stamp)) > 300) throw bad()
      if (!same(headers['x-slack-signature'] ?? '', `v0=${hmac(options.secret, `v0:${stamp}:${body}`)}`)) throw bad()
    },
    challenge({ body }) {
      const payload = JSON.parse(body) as { type?: string; challenge?: string }
      return payload.type === 'url_verification' ? String(payload.challenge) : null
    },
    parse({ body }) {
      const payload = JSON.parse(body) as Record<string, any>
      const event = payload.event ?? {}
      if (payload.type !== 'event_callback' || event.type !== 'message') return []
      const self = (message: Record<string, any>) => message.bot_id !== undefined && (options.bot === undefined || message.bot_id === options.bot)
      if (event.subtype === 'message_changed' && event.message) {
        return [{ id: String(payload.event_id ?? `${event.channel}:${event.ts}`), author: String(event.message.user ?? 'unknown'), place: String(event.channel), self: self(event.message), kind: 'edit', thread: `${event.channel}:${event.message.thread_ts ?? event.message.ts}`, external: `${event.channel}:${event.message.ts}`, text: String(event.message.text ?? '') }]
      }
      if (event.subtype === 'message_deleted') {
        return [{ id: String(payload.event_id ?? `${event.channel}:${event.ts}`), author: String(event.previous_message?.user ?? 'unknown'), place: String(event.channel), self: false, kind: 'delete', thread: `${event.channel}:${event.previous_message?.thread_ts ?? event.deleted_ts}`, external: `${event.channel}:${event.deleted_ts}` }]
      }
      // A message with files is a `file_share`; any other subtype is Slack's own.
      if (event.subtype !== undefined && event.subtype !== 'file_share') return []
      const root = event.thread_ts === undefined || event.thread_ts === event.ts
      return [{
        id: String(payload.event_id ?? `${event.channel}:${event.ts}`),
        author: String(event.user ?? event.bot_id ?? 'unknown'),
        place: String(event.channel),
        self: event.bot_id !== undefined && (options.bot === undefined || event.bot_id === options.bot),
        kind: root ? 'root' : 'reply',
        thread: `${event.channel}:${event.thread_ts ?? event.ts}`,
        external: `${event.channel}:${event.ts}`,
        text: String(event.text ?? ''),
        ...(filesOf(event.files) ? { files: filesOf(event.files)! } : {}),
      }]
    },
    channelFor(place) {
      const to = options.channels[place]
      const channel = typeof to === 'string' ? to : to?.channel
      return channel ? channelPath(channel) : null
    },
    placeFor(channel) {
      for (const [id, to] of Object.entries(options.channels)) if ((typeof to === 'string' ? to : to.channel) === channel) return id
      return null
    },
    async update(external, text, _place, fetcher, from) {
      const [channel, ts] = external.split(':')
      await send(fetcher, `${base}/chat.update`, { method: 'POST', headers: { authorization: `Bearer ${options.token}`, 'content-type': 'application/json; charset=utf-8' }, body: JSON.stringify({ channel, ts, text: from?.external ? withoutBroadcasts(text) : text }) })
    },
    ...(options.agent
      ? {
          workingTtl: SLACK_WORKING_TTL_MS,
          /**
           * Slack's agent session for the thread, which it makes on the first call and finds again by the channel
           * and the thread's first message: `processing` shows "Working…", told again whenever the work says
           * something new, so the hour Slack shows it for starts over, and `active` ends it. Slack shows no
           * words of ours there, and a message the app posts doesn't end it, so the end is always said.
           */
          async working(target: { place: string; threadExternal: string }, step: WorkingStep, _now: { text: string; state: unknown }, fetcher: typeof fetch) {
            const [channel, ts] = target.threadExternal.split(':')
            const answer = await send(fetcher, `${base}/agents.sessions.setStatus`, {
              method: 'POST',
              headers: { authorization: `Bearer ${options.token}`, 'content-type': 'application/json; charset=utf-8' },
              body: JSON.stringify({ channel_id: channel, thread_ts: ts, status: step === 'end' ? 'active' : 'processing' }),
            })
            if (answer.ok !== true) throw new Failure(`slack_${answer.error ?? 'error'}`, `Slack refused the status: ${answer.error ?? 'unknown'}.`)
            return null
          },
        }
      : {}),
    async remove(external, _place, fetcher) {
      const [channel, ts] = external.split(':')
      await send(fetcher, `${base}/chat.delete`, { method: 'POST', headers: { authorization: `Bearer ${options.token}`, 'content-type': 'application/json; charset=utf-8' }, body: JSON.stringify({ channel, ts }) })
    },
    /**
     * Each mapped channel's history since a point, oldest first, and the new replies in its threads. A tick that
     * stops short says where the next goes on from: the channel furthest behind. Each channel moves on at least
     * the shortest stretch a tick, so a read never stalls: one busier than that is gone past, and said to be.
     * Replies in threads started before the point are read for a few threads, best effort. A refusal, a rate
     * limit included, throws: the board asks again from the same point later.
     */
    async catchUp(since, fetcher) {
      if (!options.token) return []
      const channels = Object.keys(options.channels)
      const start = Date.parse(since) * 1000
      const end = now() * 1000
      const events: Inbound[] = []
      let resume = end
      let skipped: number | undefined
      for (const channel of channels) {
        const before = await api(fetcher, 'conversations.history', { channel, oldest: toTs(Math.max(0, start - SLACK_LOOKBACK_US)), latest: toTs(start), limit: '200' })
        for (const parent of (before.messages ?? []).filter((each) => isPlain(each) && repliedAfter(each, start)).slice(0, SLACK_OLD_THREADS)) {
          events.push(...(await repliesOf(fetcher, channel, parent, start, 1)).events)
        }
        let lo = start
        let width = SLACK_WINDOW_US
        let budget = Math.max(3, Math.floor(SLACK_REQUESTS / channels.length))
        let moved = false
        while (lo < end && budget > 0) {
          // The last request or two of a tick that hasn't moved this channel on read the shortest stretch, whatever it holds.
          if (!moved && budget <= 2) width = SLACK_MIN_WINDOW_US
          const shortest = width <= SLACK_MIN_WINDOW_US
          const hi = Math.min(lo + width, end)
          // Two requests are kept back for that, until it has moved on.
          const read = await stretch(fetcher, channel, lo, hi, start, shortest ? budget : SLACK_STRETCH_PAGES, shortest || moved ? budget : budget - 2)
          budget -= read.used
          if (read.done || shortest) {
            if (!read.done) skipped = Math.min(skipped ?? lo, lo)
            events.push(...read.events)
            lo = hi
            moved = true
            if (read.done && read.pages === 1) width *= 2
            continue
          }
          width = Math.max(SLACK_MIN_WINDOW_US, Math.floor(width / 4))
        }
        resume = Math.min(resume, lo)
      }
      if (resume >= end && skipped === undefined) return events
      const at = (point: number) => new Date(Math.floor(point / 1000)).toISOString()
      return { events, resume: at(resume), ...(skipped !== undefined ? { skipped: at(skipped) } : {}) }
    },
    mirrors(place) {
      const to = options.channels[place]
      return options.token !== undefined && to !== undefined && !(typeof to === 'object' && to.mirror === false)
    },
    async download(file, fetcher, limit) {
      if (!options.token) throw refused('no token to fetch it with')
      const got = await fetchFile(fetcher, file.url, { hosts: ['files.slack.com'], headers: { authorization: `Bearer ${options.token}` }, limit, ...(file.size !== undefined ? { size: file.size } : {}) })
      // A web page in place of a file that isn't one is likely Slack's sign-in page: the token can't read files.
      if ((got.type ?? '').startsWith('text/html') && !(file.type ?? '').startsWith('text/html')) throw refused('Slack sent a page, not the file: does the app have files:read?')
      if (file.size !== undefined && got.bytes.length !== file.size) throw refused(`Slack sent ${sizeOf(got.bytes.length)}, not the ${sizeOf(file.size)} it named`)
      return got
    },
    async deliver(message, target, fetcher, read, marker) {
      const [channel, ts] = (target.threadExternal ?? target.place).split(':')
      const auth = { authorization: `Bearer ${options.token}` }
      // Each file's bytes go up first, so a retry never posts the text twice; they are shared into the thread last.
      const uploaded: { id: string; title: string }[] = []
      const lines: string[] = []
      for (const file of message.attachments) {
        const bytes = await read(file.id)
        if (!bytes) {
          lines.push(noteOut(file.name, 'the board no longer has it'))
          continue
        }
        try {
          const got = await send(fetcher, `${base}/files.getUploadURLExternal`, { method: 'POST', headers: { ...auth, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ filename: file.name, length: String(bytes.length) }).toString() })
          const to = new URL(String(got.upload_url ?? 'about:blank'))
          // The bytes go only to Slack's own file host.
          if (got.ok !== true || to.protocol !== 'https:' || to.hostname !== 'files.slack.com') throw new Failure('platform_refused', 'Slack gave no upload URL.')
          const put = await fetcher(to.href, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: new Uint8Array(bytes), redirect: 'manual', signal: AbortSignal.timeout(SEND_MS) })
          if (!put.ok) throw new Failure(`platform_${put.status}`, `Slack answered ${put.status}.`)
          uploaded.push({ id: String(got.file_id), title: file.name })
        } catch {
          lines.push(noteOut(file.name, 'Slack did not take it'))
        }
      }
      const written = withLines(message.text, lines)
      const text = target.external ? withoutBroadcasts(written) : written
      const made = await send(fetcher, `${base}/chat.postMessage`, {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json; charset=utf-8' },
        // The marker goes in the message's metadata, which Slack shows nobody, and a later try asks for.
        body: JSON.stringify({ channel, thread_ts: ts, text, ...(marker ? { metadata: { event_type: SLACK_MARKER, event_payload: { marker } } } : {}) }),
      })
      if (made.ok !== true) throw new Failure(`slack_${made.error ?? 'error'}`, `Slack refused the message: ${made.error ?? 'unknown'}.`)
      if (uploaded.length) {
        try {
          const shared = await send(fetcher, `${base}/files.completeUploadExternal`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json; charset=utf-8' }, body: JSON.stringify({ files: uploaded, channel_id: channel, thread_ts: ts ?? made.ts }) })
          if (shared.ok !== true) throw new Failure(`slack_${shared.error ?? 'error'}`, 'Slack did not share the files.')
        } catch {
          // The text is posted and is the record: it says which files didn't follow. Best effort.
          await send(fetcher, `${base}/chat.update`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json; charset=utf-8' }, body: JSON.stringify({ channel, ts: made.ts, text: withLines(text, uploaded.map((file) => noteOut(file.title, 'Slack did not take it'))) }) }).catch(() => undefined)
          uploaded.length = 0
        }
      }
      return { external: `${channel}:${made.ts}`, ...(target.threadExternal === null ? { thread: `${channel}:${made.ts}` } : {}), ...(uploaded.length ? { files: uploaded.map((file) => file.id) } : {}) }
    },
    async find(marker, message, target, fetcher) {
      const [channel, ts] = (target.threadExternal ?? target.place).split(':') as [string, string | undefined]
      const oldest = toTs((Date.parse(message.at) - 600_000) * 1000)
      const got = ts === undefined ? await api(fetcher, 'conversations.history', { channel, oldest, limit: '200', include_all_metadata: 'true' }) : await api(fetcher, 'conversations.replies', { channel, ts, oldest, limit: '200', include_all_metadata: 'true' })
      // Only the board's own bot's message counts: anyone can put metadata on a message of theirs. With no `bot`,
      // the board can't tell which bot is its own.
      if (options.bot === undefined) throw new Failure('unconfirmed', 'The sync names no bot, so the board cannot tell its own messages on Slack.')
      const made = (got.messages ?? []).find((each: any) => isSelf(each) && each?.metadata?.event_type === SLACK_MARKER && each.metadata.event_payload?.marker === marker)
      if (!made) return null
      return { external: `${channel}:${made.ts}`, ...(ts === undefined ? { thread: `${channel}:${made.ts}` } : {}) }
    },
  }
}
