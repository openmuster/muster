import { createHash } from 'node:crypto'
import { keepSecret } from '../config/redact.ts'
import { Failure } from '../failure.ts'
import { lookAfter, sleep } from './exec.ts'
import { childNamed, childrenNamed, decodeEntities, localName, markupOf, parseXml, shown, textOf, type XmlElement } from './feed-xml.ts'
import type { CheckedRss, SourceApi, SourceItem } from './source.ts'

/**
 * `source.rss()`: an RSS 2.0, RSS 1.0, Atom or JSON Feed URL looked at every so often, each entry it hasn't seen
 * before an item. The keys of what it has seen are its cursor, kept on the board, so the first look ever, or the
 * first since its URL changed, is the baseline and writes nothing, and an entry that drops off the feed and comes
 * back is not new.
 */

/** The most one look may read. More is a failed look, never a cut one: an entry cut off would come back as new. */
export const BODY_MAX = 4 * 1024 * 1024
/** The entries one look reads, from the top of the feed: those past it are not looked at. */
export const ENTRIES_MAX = 1000
/** The most seen keys the cursor keeps, newest first: at least what one look reads, so what is in the feed is never forgotten. */
export const KEYS_MAX = 5000
/** The longest title an entry gives: longer is cut, with "…". */
export const TITLE_MAX = 200
/** The longest summary an entry's body carries. */
export const SUMMARY_MAX = 500
/** A link longer than this is left out of the body. */
const LINK_MAX = 2048
/** How many redirects one look follows. */
const REDIRECTS_MAX = 5

/** What an rss source keeps between looks: which URL, the keys it has seen (hashed, newest first), and the feed's validators. */
type Cursor = { feed: string; keys: string[]; etag?: string; modified?: string }

/** One entry, as the feed gives it, its text already plain. */
export type FeedEntry = { id?: string; link?: string; title: string; date?: string; summary?: string }

const hash = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 32)

/** A failure with a short code, which its `source.failing` event says: `status`, `network`, `timeout`, `size`, `redirect`, `env` or `parse`. */
const failed = (code: string, message: string) => Object.assign(new Error(message), { code })

// The named entities feeds put in HTML, beside XML's five. Others are left as they are.
const HTML_ENTITIES: Record<string, string> = {
  lt: '<', gt: '>', amp: '&', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
  laquo: '«', raquo: '»', copy: '©', reg: '®', trade: '™', bull: '•', middot: '·', deg: '°', times: '×', euro: '€', pound: '£', yen: '¥',
}

/** Text on one line: whitespace collapsed, control characters gone, trimmed. */
// eslint-disable-next-line no-control-regex
const oneLine = (text: string) => text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim()

/** Text cut to `max` characters, with "…" when it was. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text
  const chars = [...text]
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('').trimEnd()}…`
}

/** How much of an entry's text is read for its title or summary: only `SUMMARY_MAX` survives, so a hostile one costs little. */
export const FIELD_MAX = 4 * SUMMARY_MAX
// Tags that end a line of text: they become a space, any other tag nothing.
const BLOCK = new Set(['p', 'div', 'br', 'hr', 'li', 'ul', 'ol', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'tr', 'td', 'th', 'table', 'blockquote', 'pre', 'section', 'article', 'figure', 'figcaption'])
const TAG_NAME = /\/?([A-Za-z][A-Za-z0-9]*)/y

/**
 * HTML as plain text on one line: scripts, styles, comments and tags gone, entities decoded, whitespace collapsed.
 * One forward pass, no backtracking: a tag, comment, script or style with no end drops the rest. A `<` that starts
 * no tag is text.
 */
export function plainText(html: string): string {
  const input = html.slice(0, FIELD_MAX)
  const lower = input.toLowerCase()
  const out: string[] = []
  let at = 0
  while (at < input.length) {
    const open = input.indexOf('<', at)
    if (open === -1) {
      out.push(input.slice(at))
      break
    }
    out.push(input.slice(at, open))
    if (input.startsWith('<!--', open)) {
      const end = input.indexOf('-->', open + 4)
      if (end === -1) break
      out.push(' ')
      at = end + 3
      continue
    }
    TAG_NAME.lastIndex = open + 1
    const name = TAG_NAME.exec(input)
    if (!name) {
      out.push('<')
      at = open + 1
      continue
    }
    const close = input.indexOf('>', TAG_NAME.lastIndex)
    if (close === -1) break
    const tag = name[1]!.toLowerCase()
    if ((tag === 'script' || tag === 'style') && !name[0].startsWith('/')) {
      const end = lower.indexOf(`</${tag}`, close + 1)
      const ended = end === -1 ? -1 : input.indexOf('>', end)
      if (ended === -1) break
      out.push(' ')
      at = ended + 1
      continue
    }
    out.push(BLOCK.has(tag) ? ' ' : '')
    at = close + 1
  }
  return oneLine(decodeEntities(out.join(''), HTML_ENTITIES))
}

/** Text that may still carry HTML entities, as plain text: a title, which feeds escape twice as often as not. */
const plainTitle = (text: string) => oneLine(decodeEntities(text.slice(0, FIELD_MAX), HTML_ENTITIES))

/** An absolute URL from a link and the URL it was found at, or the link as it is when it isn't one. */
function absolute(link: string, base: string): string {
  try {
    return new URL(link, base).href
  } catch {
    return link
  }
}

const text = (element: XmlElement | undefined) => (element ? textOf(element).trim() : '')

/** An RSS 2.0 or 1.0 item. */
function rssEntry(item: XmlElement, base: string): FeedEntry {
  const link = text(childNamed(item, 'link'))
  const body = text(childNamed(item, 'description')) || text(childNamed(item, 'content:encoded'))
  return {
    id: text(childNamed(item, 'guid')) || undefined,
    link: link ? absolute(link, base) : undefined,
    title: plainTitle(text(childNamed(item, 'title'))),
    date: text(childNamed(item, 'pubDate')) || text(childNamed(item, 'dc:date')) || undefined,
    summary: body ? plainText(body) : undefined,
  }
}

/** An Atom text construct as plain text: `type="html"` and `"xhtml"` are markup, anything else is text. */
function atomText(element: XmlElement | undefined): string {
  if (!element) return ''
  const type = element.attrs.type
  if (type === 'html') return plainText(textOf(element))
  if (type === 'xhtml') return plainText(markupOf(element))
  return oneLine(textOf(element).slice(0, FIELD_MAX))
}

/** An Atom entry, its names under the prefix the feed's root has. */
function atomEntry(entry: XmlElement, prefix: string, base: string): FeedEntry {
  const links = childrenNamed(entry, `${prefix}link`).filter((link) => link.attrs.href)
  const link = links.find((each) => each.attrs.rel === undefined || each.attrs.rel === 'alternate') ?? links[0]
  const date = text(childNamed(entry, `${prefix}published`)) || text(childNamed(entry, `${prefix}updated`))
  const summary = atomText(childNamed(entry, `${prefix}summary`)) || atomText(childNamed(entry, `${prefix}content`))
  return {
    id: text(childNamed(entry, `${prefix}id`)) || undefined,
    link: link ? absolute(link.attrs.href!.trim(), base) : undefined,
    title: atomText(childNamed(entry, `${prefix}title`)),
    date: date || undefined,
    summary: summary || undefined,
  }
}

/** A JSON Feed's items. */
function jsonFeed(body: string, base: string): FeedEntry[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    throw failed('parse', 'not a feed: JSON that does not parse')
  }
  const feed = parsed as { version?: unknown; items?: unknown } | null
  if (feed === null || typeof feed !== 'object' || typeof feed.version !== 'string' || !feed.version.startsWith('https://jsonfeed.org/version/') || !Array.isArray(feed.items)) throw failed('parse', 'not a feed: JSON that is not a JSON Feed (no version, or no items)')
  const string = (value: unknown) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined)
  return feed.items
    .filter((item): item is Record<string, unknown> => item !== null && typeof item === 'object' && !Array.isArray(item))
    .map((item) => {
      const id = typeof item.id === 'number' && Number.isFinite(item.id) ? String(item.id) : string(item.id)
      const link = string(item.url) ?? string(item.external_url)
      const summary = string(item.summary) ?? string(item.content_text)
      const html = string(item.content_html)
      return {
        id,
        link: link ? absolute(link, base) : undefined,
        title: string(item.title) ? plainTitle(item.title as string) : '',
        date: string(item.date_published) ?? string(item.date_modified),
        summary: summary ? oneLine(summary.slice(0, FIELD_MAX)) : html ? plainText(html) : undefined,
      }
    })
}

/** A feed's entries, in the order the feed gives them. Throws a `parse` failure for what is no feed. */
export function readFeed(body: string, base: string): FeedEntry[] {
  if (body.trimStart().startsWith('{')) return jsonFeed(body.trimStart(), base)
  let root: XmlElement
  try {
    root = parseXml(body)
  } catch (error) {
    throw failed('parse', (error as Error).message)
  }
  const local = localName(root.name)
  const prefix = root.name.includes(':') ? root.name.slice(0, root.name.indexOf(':') + 1) : ''
  if (local === 'rss') {
    const channel = childNamed(root, 'channel')
    if (!channel) throw failed('parse', 'not a feed: <rss> with no <channel>')
    return childrenNamed(channel, 'item').map((item) => rssEntry(item, base))
  }
  if (local === 'RDF') return childrenNamed(root, 'item').map((item) => rssEntry(item, base))
  if (local === 'feed') return childrenNamed(root, `${prefix}entry`).map((entry) => atomEntry(entry, prefix, base))
  throw failed('parse', `not a feed: its root element is <${shown(root.name)}>, not <rss>, <feed> or <rdf:RDF>`)
}

/**
 * The item an entry is. Its key is its guid or id, else its link, else its title and date hashed. Its title is the
 * entry's, cut to `TITLE_MAX`, or the start of its summary, or its link, when it has none. Its body is the link and
 * a short summary.
 */
export function entryItem(entry: FeedEntry): SourceItem {
  const key = entry.id || entry.link || `hash:${hash(`${entry.title}\n${entry.date ?? ''}`)}`
  const summary = entry.summary ? clip(entry.summary, SUMMARY_MAX) : ''
  const link = entry.link && entry.link.length <= LINK_MAX ? entry.link : ''
  const title = clip(entry.title || clip(summary, 80) || link || 'An entry with no title', TITLE_MAX)
  const body = [link, summary].filter(Boolean).join('\n\n')
  return body ? { key, title, body } : { key, title }
}

/** The headers a look sends: the module's, each `${NAME}` in them read from the environment now. A secret read is kept, so the log never says it. */
export function headersFor(spec: Pick<CheckedRss, 'headers'>, from: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(spec.headers)) {
    out[name] = value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, variable: string) => {
      const read = from[variable]
      if (!read) throw failed('env', `${variable} ${read === undefined ? "isn't set" : 'is empty'}, and the header "${name}" needs it`)
      if (/[\r\n\0]/.test(read)) throw failed('env', `${variable} has a line break in it, which no header can carry`)
      keepSecret(read)
      return read
    })
  }
  return out
}

/** A URL as the log says it: its host and path, never its query, which may hold a key. */
const where = (url: URL) => `${url.host}${url.pathname}`

/** What a look got: the feed's text and validators, or that it hasn't changed. */
type Got = { unchanged: true } | { unchanged: false; body: string; url: string; etag?: string; modified?: string }

/** The charset a response is in: its Content-Type's, the XML declaration's, or UTF-8. */
function decode(bytes: Uint8Array, contentType: string | null): string {
  const declared = /charset\s*=\s*"?([A-Za-z0-9._:-]+)/i.exec(contentType ?? '')?.[1] ?? /^\s*<\?xml[^>]*encoding\s*=\s*["']([A-Za-z0-9._:-]+)["']/.exec(Buffer.from(bytes.subarray(0, 200)).toString('latin1'))?.[1]
  try {
    return new TextDecoder(declared ?? 'utf-8').decode(bytes)
  } catch {
    return new TextDecoder('utf-8').decode(bytes)
  }
}

/**
 * Fetches the feed once, following up to five redirects within the URL's own origin, and answers with its text. A
 * redirect to another origin (another host, port or scheme, https down to http included) is a failed look: it could
 * point at this machine or its network, and what it answered would be written to the board. Null when `signal`
 * stopped it.
 */
export async function fetchFeed(spec: CheckedRss, signal: AbortSignal, validators: { etag?: string; modified?: string } = {}, from: NodeJS.ProcessEnv = process.env): Promise<Got | null> {
  if (signal.aborted) return null
  const own = headersFor(spec, from)
  const origin = new URL(spec.url).origin
  const timeout = AbortSignal.timeout(spec.timeout)
  const both = AbortSignal.any([signal, timeout])
  const sent: Record<string, string> = { accept: 'application/rss+xml, application/atom+xml, application/feed+json, application/xml;q=0.9, text/xml;q=0.9, */*;q=0.5', 'user-agent': 'muster (event source)' }
  if (validators.etag) sent['if-none-match'] = validators.etag
  if (validators.modified) sent['if-modified-since'] = validators.modified
  let url = new URL(spec.url)
  const trouble = (error: unknown): Error | null => {
    if (signal.aborted) return null
    if (timeout.aborted) return failed('timeout', `GET ${where(url)} took longer than ${Math.round(spec.timeout / 1000)}s, and was stopped`)
    if ((error as { code?: unknown })?.code === 'size') return error as Error
    // fetch's own words may repeat a header: only the cause's code is said.
    const cause = (error as { cause?: { code?: unknown } })?.cause?.code
    return failed('network', `GET ${where(url)} got no answer${typeof cause === 'string' && /^[A-Z0-9_]{1,40}$/.test(cause) ? ` (${cause})` : ''}`)
  }
  try {
    for (let hops = 0; ; hops++) {
      const response = await fetch(url, { headers: { ...sent, ...own }, redirect: 'manual', signal: both })
      const location = response.headers.get('location')
      if ([301, 302, 303, 307, 308].includes(response.status) && location) {
        await response.body?.cancel().catch(() => {})
        if (hops >= REDIRECTS_MAX) throw failed('redirect', `GET ${where(url)} redirected more than ${REDIRECTS_MAX} times`)
        let next: URL
        try {
          next = new URL(location, url)
        } catch {
          throw failed('redirect', `GET ${where(url)} redirected to something that isn't a URL`)
        }
        if (next.origin !== origin) throw failed('redirect', `GET ${where(url)} redirected to another origin, which a feed source doesn't follow: give the URL it ends at`)
        url = next
        continue
      }
      if (response.status === 304) {
        await response.body?.cancel().catch(() => {})
        return { unchanged: true }
      }
      if (response.status < 200 || response.status > 299) {
        await response.body?.cancel().catch(() => {})
        throw failed('status', `GET ${where(url)} answered ${response.status}`)
      }
      const length = Number(response.headers.get('content-length'))
      if (length > BODY_MAX) {
        await response.body?.cancel().catch(() => {})
        throw failed('size', `GET ${where(url)} is more than ${BODY_MAX / 1024 / 1024} MiB`)
      }
      const chunks: Uint8Array[] = []
      let size = 0
      if (response.body) {
        const reader = response.body.getReader()
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          size += value.byteLength
          if (size > BODY_MAX) {
            await reader.cancel().catch(() => {})
            throw failed('size', `GET ${where(url)} is more than ${BODY_MAX / 1024 / 1024} MiB`)
          }
          chunks.push(value)
        }
      }
      const body = decode(Buffer.concat(chunks), response.headers.get('content-type'))
      return { unchanged: false, body, url: url.href, etag: response.headers.get('etag') ?? undefined, modified: response.headers.get('last-modified') ?? undefined }
    }
  } catch (error) {
    const code = (error as { code?: unknown })?.code
    if (code === 'redirect' || code === 'status') throw error
    const said = trouble(error)
    if (said === null) return null
    throw said
  }
}

/** New entries, oldest first: by their dates when every one has a date that reads, else the feed's order reversed. */
function oldestFirst(entries: { entry: FeedEntry; at: number }[]) {
  const reversed = [...entries].reverse()
  if (!reversed.every(({ entry }) => entry.date && Number.isFinite(Date.parse(entry.date)))) return reversed.map(({ entry }) => entry)
  return reversed.map(({ entry }) => ({ entry, time: Date.parse(entry.date!) })).sort((a, b) => a.time - b.time).map(({ entry }) => entry)
}

/**
 * One look: fetches the feed, and writes each entry whose key it hasn't seen, oldest first. The first look, or the
 * first since the URL changed, writes nothing. A feed that hasn't changed (304) writes nothing and keeps the
 * cursor. Items are written before the cursor moves, so a look cut short by a failed write is taken again, and the
 * board's own record of each key keeps it from being written twice. An entry the board won't take is said in the
 * log and counted as seen.
 */
export async function look(spec: CheckedRss, api: SourceApi, from: NodeJS.ProcessEnv = process.env): Promise<{ written: number; baseline: boolean } | null> {
  const before = (await api.cursor.get()) as Cursor | null
  const feed = hash(spec.url)
  const baseline = before === null || typeof before !== 'object' || before.feed !== feed || !Array.isArray(before.keys)
  const got = await fetchFeed(spec, api.signal, baseline ? {} : { etag: before.etag, modified: before.modified }, from)
  if (got === null) return null
  if (got.unchanged) return { written: 0, baseline: false }
  const entries = readFeed(got.body, got.url).slice(0, ENTRIES_MAX)
  const keyed = entries.map((entry) => ({ entry, key: hash(entryItem(entry).key) }))
  const keys = [...new Set(keyed.map(({ key }) => key))]
  let written = 0
  if (!baseline) {
    const seen = new Set(before.keys)
    const fresh: { entry: FeedEntry; at: number }[] = []
    keyed.forEach(({ entry, key }, at) => {
      if (seen.has(key)) return
      seen.add(key)
      fresh.push({ entry, at })
    })
    for (const entry of oldestFirst(fresh)) {
      try {
        if ((await api.emit(entryItem(entry))).id !== null) written += 1
      } catch (error) {
        if (!(error instanceof Failure) || error.reason !== 'invalid_item') throw error
        api.log(`skipped an entry: ${error.message}`)
      }
    }
  }
  // What the feed has now first, then what it had before, newest first: an entry that dropped off is still seen.
  const current = new Set(keys)
  const kept = [...keys, ...(baseline ? [] : before.keys.filter((key) => !current.has(key)))].slice(0, KEYS_MAX)
  await api.cursor.set({ feed, keys: kept, ...(got.etag ? { etag: got.etag } : {}), ...(got.modified ? { modified: got.modified } : {}) } satisfies Cursor)
  if (baseline) api.log(`first look: ${keys.length} entries seen, none written. What the feed has from now on that is new is.`)
  return { written, baseline }
}

/** What an rss source starts: a look, then a wait, until it is stopped. A look that fails is said, and the next waits longer. */
export function rssStart(spec: CheckedRss, random: () => number = Math.random) {
  return async (api: SourceApi): Promise<void> => {
    let failures = 0
    while (!api.signal.aborted) {
      try {
        if ((await look(spec, api)) !== null) await api.working()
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
