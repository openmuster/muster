import { createHash, randomBytes } from 'node:crypto'
import { Failure } from '../failure.ts'
import { lookAfter, sleep } from './exec.ts'
import type { CheckedPage, SourceApi } from './source.ts'

/**
 * `source.page()`: a URL fetched every so often, and one value on it watched: a field of its JSON (`path`), what a
 * regular expression finds in its text (`match`), or the whole body. The first look is the baseline and writes
 * nothing; after that, each look whose value differs from the last one seen writes one item, `<name>: <was> → <now>`.
 * What it saw last is its cursor, kept on the board as a hash and a short copy, never the body itself.
 */

/** The most a page may send. More is a failed look, never a cut one: a cut body would read as a change. */
export const BODY_MAX = 1024 * 1024
/** How much of a value the title shows, each side of the arrow. */
const SHOWN_MAX = 80
/** How much of a value the cursor keeps, and the item's body says when the title had to cut it. */
const KEPT_MAX = 1000
/** How many redirects a look follows before it counts as failed. */
const REDIRECTS_MAX = 5

/** What a page source keeps between looks: which page and value it watched, the value hashed, a short copy, and how many changes it has written. */
type Cursor = { page: string; hash: string; kept: string; epoch: string; changes: number }

const hash = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 32)
/** The page and value a cursor was made for: a cursor made for another is no baseline for this one. Headers aren't in it: they may hold a secret. */
const pagePrint = (spec: Pick<CheckedPage, 'url' | 'path' | 'match'>) => hash(JSON.stringify([spec.url, spec.path, spec.match]))

/** A page's URL as it is written anywhere: its origin and path, never its query or fragment, which may hold a token. */
export const shownUrl = (url: string) => {
  const parsed = new URL(url)
  return `${parsed.origin}${parsed.pathname}`
}

/** A failure with a short code, which its `source.failing` event says: `status`, `network`, `timeout`, `size`, `json`, `path`, `match`, `redirect` or `env`. */
const failed = (code: string, message: string) => Object.assign(new Error(message), { code })

/** `${NAME}` in a header's value: an environment variable `env` lists, read at each look. */
export const HEADER_REF = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g

/** The headers a look sends, each `${NAME}` read from the environment now. An unset name, or one a header can't carry, is a failed look that names it and never says its value. */
export function pageHeaders(spec: Pick<CheckedPage, 'headers'>, from: NodeJS.ProcessEnv = process.env): { headers: Record<string, string>; secrets: string[] } {
  const headers: Record<string, string> = {}
  const secrets: string[] = []
  for (const [name, template] of Object.entries(spec.headers)) {
    headers[name] = template.replace(HEADER_REF, (_, variable: string) => {
      const value = from[variable]
      if (value === undefined || value === '') throw failed('env', `${variable}, which header ${name} reads, isn't set`)
      // A header carries tabs and bytes 0x20 to 0xFF, nothing else: said here, so fetch never quotes the value.
      if (/[^\t\x20-\x7e\x80-\xff]/.test(value)) throw failed('env', `${variable}, which header ${name} reads, has a character a header can't carry`)
      secrets.push(value)
      return value
    })
  }
  return { headers, secrets }
}

/** Reads a response's body, refusing one over `BODY_MAX` as it comes rather than after. */
async function bodyOf(response: Response): Promise<string> {
  const length = Number(response.headers.get('content-length'))
  if (Number.isFinite(length) && length > BODY_MAX) {
    await response.body?.cancel().catch(() => {})
    throw failed('size', `sent ${length} bytes: a look reads at most ${BODY_MAX / 1024 / 1024} MiB`)
  }
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > BODY_MAX) {
      await reader.cancel().catch(() => {})
      throw failed('size', `sent more than ${BODY_MAX / 1024 / 1024} MiB: a look reads at most that`)
    }
    chunks.push(value)
  }
  return new TextDecoder().decode(Buffer.concat(chunks))
}

/**
 * Fetches the page once and answers with its body. Redirects are followed, up to 5, within the page's own origin
 * only: one to another host, port or scheme is a failure, so a page can't send a look to a loopback, private or
 * metadata address and have what is there written on the board. A status other than 2xx, no answer, an answer slower than
 * `timeout`, or a body over `BODY_MAX` is a failure. Null when `signal` stopped it: there is nothing to look at.
 */
async function fetchPage(spec: Pick<CheckedPage, 'url' | 'headers' | 'timeout'>, signal: AbortSignal, from: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  if (signal.aborted) return null
  const { headers, secrets } = pageHeaders(spec, from)
  const origin = new URL(spec.url).origin
  const timeout = AbortSignal.timeout(spec.timeout)
  const both = AbortSignal.any([signal, timeout])
  // Words a failure says never carry a header's value, whatever the error was made of.
  const scrub = (text: string) => secrets.reduce((said, secret) => said.split(secret).join('[REDACTED]'), text)
  try {
    let url = spec.url
    for (let hop = 0; ; hop++) {
      const response = await fetch(url, { headers, signal: both, redirect: 'manual' })
      if (response.status >= 300 && response.status < 400 && response.headers.has('location')) {
        await response.body?.cancel().catch(() => {})
        if (hop >= REDIRECTS_MAX) throw failed('redirect', `redirected more than ${REDIRECTS_MAX} times`)
        const next = new URL(response.headers.get('location')!, url)
        // Only the origin is said: the rest of where it pointed may hold a token.
        if (next.origin !== origin) throw failed('redirect', `redirected to ${next.protocol === 'http:' || next.protocol === 'https:' ? next.origin : `a ${next.protocol} URL`}, another origin, which a page source doesn't follow`)
        url = next.href
        continue
      }
      if (response.status < 200 || response.status >= 300) {
        await response.body?.cancel().catch(() => {})
        throw failed('status', `answered ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`)
      }
      return await bodyOf(response)
    }
  } catch (error) {
    if (signal.aborted) return null
    if (timeout.aborted) throw failed('timeout', `took longer than ${Math.round(spec.timeout / 1000)}s, and was stopped`)
    const coded = (error as { code?: unknown }).code
    if (error instanceof Error && typeof coded === 'string' && /^[a-z]+$/.test(coded)) throw failed(coded, scrub(error.message))
    // A fetch that failed says why in its cause: a refused connection, a name not found. Never the request's headers.
    const cause = (error as { cause?: { code?: unknown; message?: unknown } }).cause
    const why = typeof cause?.code === 'string' ? cause.code : typeof cause?.message === 'string' ? cause.message : (error as Error).message
    throw failed('network', `couldn't be reached: ${scrub(String(why))}`)
  }
}

/** The value a dotted path names in parsed JSON: `status.indicator`, `items.0.version`. Undefined when it isn't there. */
export function atPath(value: unknown, path: string): unknown {
  let here = value
  for (const step of path.split('.')) {
    if (here === null || typeof here !== 'object') return undefined
    if (Array.isArray(here)) {
      if (!/^(0|[1-9][0-9]*)$/.test(step)) return undefined
      here = here[Number(step)]
    } else {
      if (!Object.hasOwn(here, step)) return undefined
      here = (here as Record<string, unknown>)[step]
    }
  }
  return here
}

/**
 * The value a look watches, from the page's body: the field `path` names, as text (a string as it is, anything else
 * as JSON); what `match` finds, its first group when it has one; or the whole body.
 */
function pageValue(spec: Pick<CheckedPage, 'path' | 'match'>, body: string): string {
  if (spec.path !== null) {
    let parsed: unknown
    try {
      parsed = JSON.parse(body)
    } catch {
      throw failed('json', `didn't send JSON, so "${spec.path}" can't be read`)
    }
    const value = atPath(parsed, spec.path)
    if (value === undefined) throw failed('path', `has nothing at "${spec.path}"`)
    return typeof value === 'string' ? value : JSON.stringify(value)
  }
  if (spec.match !== null) {
    const found = new RegExp(spec.match).exec(body)
    if (found === null) throw failed('match', `has nothing that /${spec.match}/ matches`)
    return found.length > 1 ? (found[1] ?? '') : found[0]
  }
  return body
}

/** A value on one line, cut to `max` with an ellipsis. */
const oneLine = (value: string, max: number) => {
  const flat = value.replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`
}

/**
 * One look: fetches the page and reads its value. The first look, or the first since the URL, `path` or `match`
 * changed, writes nothing. After that, a value other than the last one seen writes one item, keyed by the change's
 * number and the new value, so a value that goes back to one seen before is written again. The item is written before
 * the cursor moves: a look cut short by a failed write is taken again, and the board's record of its key keeps it
 * from being written twice.
 */
export async function look(spec: CheckedPage, api: SourceApi, from: NodeJS.ProcessEnv = process.env): Promise<{ written: number; baseline: boolean } | null> {
  const body = await fetchPage(spec, api.signal, from)
  if (body === null) return null
  const value = pageValue(spec, body)
  const page = pagePrint(spec)
  const now = hash(value)
  const before = (await api.cursor.get()) as Cursor | null
  const whole = spec.path === null && spec.match === null
  const kept = whole ? '' : value.slice(0, KEPT_MAX)
  const valid = before !== null && typeof before === 'object' && typeof before.hash === 'string' && typeof before.epoch === 'string' && Number.isInteger(before.changes)
  if (!valid || before.page !== page) {
    // A new baseline counts on from the old cursor's changes, so no key it writes is one already written.
    const epoch = valid ? before.epoch : randomBytes(6).toString('hex')
    await api.cursor.set({ page, hash: now, kept, epoch, changes: valid ? before.changes : 0 } satisfies Cursor)
    api.log(`first look: ${whole ? 'the page' : JSON.stringify(oneLine(value, SHOWN_MAX))} seen, none written. A change from now on is.`)
    return { written: 0, baseline: true }
  }
  if (before.hash === now) return { written: 0, baseline: false }
  const changes = before.changes + 1
  const title = whole ? `${api.name}: the page changed` : `${api.name}: ${oneLine(before.kept, SHOWN_MAX) || '(empty)'} → ${oneLine(value, SHOWN_MAX) || '(empty)'}`
  // When the title had to cut or flatten either value, the body has both, as far as the cursor keeps them.
  const cut = !whole && (oneLine(before.kept, SHOWN_MAX) !== before.kept || oneLine(value, SHOWN_MAX) !== value)
  const item = { key: `${before.epoch}.${changes}.${now}`, title, body: cut ? `${shownUrl(spec.url)}\n\nWas: ${before.kept}\nNow: ${kept}` : shownUrl(spec.url) }
  let written = 0
  try {
    if ((await api.emit(item)).id !== null) written = 1
  } catch (error) {
    if (!(error instanceof Failure) || error.reason !== 'invalid_item') throw error
    api.log(`skipped a change: ${error.message}`)
  }
  await api.cursor.set({ page, hash: now, kept, epoch: before.epoch, changes } satisfies Cursor)
  return { written, baseline: false }
}

/** What a page source starts: a look, then a wait, until it is stopped. A failed look is said, and the wait after it grows while looks keep failing. */
export function pageStart(spec: CheckedPage, random: () => number = Math.random, from: NodeJS.ProcessEnv = process.env) {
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
