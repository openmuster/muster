import { keepSecret } from '../config/redact.ts'

/**
 * The fetch a feed or calendar source looks with: Node's own `fetch`, a byte cap counted as the body comes, the
 * validators sent back, redirects followed within the URL's own origin only, and headers that read the environment
 * at each look and are never said.
 */

/** How many redirects one look follows. */
const REDIRECTS_MAX = 5

/** A failure with a short code, which its `source.failing` event says: `status`, `network`, `timeout`, `size`, `redirect`, `env` or `parse`. */
export const failed = (code: string, message: string) => Object.assign(new Error(message), { code })

/** What a look sends and how long it may take: the URL, the module's headers as written, and a timeout. */
type Target = { url: string; headers: Readonly<Record<string, string>>; timeout: number }

/** The headers a look sends: the module's, each `${NAME}` in them read from the environment now. A secret read is kept, so the log never says it. */
export function headersFor(spec: Pick<Target, 'headers'>, from: NodeJS.ProcessEnv = process.env): Record<string, string> {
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
/** Where a look went, as a failure says it: the host and path, or the host alone for a URL whose path may hold a key. */
const where = (url: URL, hidePath?: boolean) => (hidePath ? url.host : `${url.host}${url.pathname}`)

/** What a look got: the text and validators, or that it hasn't changed. */
export type Got = { unchanged: true } | { unchanged: false; body: string; url: string; etag?: string; modified?: string }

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
 * Fetches the URL once, following up to five redirects within its own origin, and answers with its text. A redirect
 * to another origin (another host, port or scheme, https down to http included) is a failed look: it could point at
 * this machine or its network, and what it answered would be written to the board. A body over `max` bytes is a
 * failed look, never a cut one. Null when `signal` stopped it.
 */
export async function fetchText(spec: Target, signal: AbortSignal, how: { accept: string; max: number; hidePath?: boolean }, validators: { etag?: string; modified?: string } = {}, from: NodeJS.ProcessEnv = process.env): Promise<Got | null> {
  if (signal.aborted) return null
  const own = headersFor(spec, from)
  const origin = new URL(spec.url).origin
  const timeout = AbortSignal.timeout(spec.timeout)
  const both = AbortSignal.any([signal, timeout])
  const sent: Record<string, string> = { accept: how.accept, 'user-agent': 'muster (event source)' }
  if (validators.etag) sent['if-none-match'] = validators.etag
  if (validators.modified) sent['if-modified-since'] = validators.modified
  const tooBig = () => failed('size', `GET ${where(url, how.hidePath)} is more than ${how.max / 1024 / 1024} MiB`)
  let url = new URL(spec.url)
  const trouble = (error: unknown): Error | null => {
    if (signal.aborted) return null
    if (timeout.aborted) return failed('timeout', `GET ${where(url, how.hidePath)} took longer than ${Math.round(spec.timeout / 1000)}s, and was stopped`)
    if ((error as { code?: unknown })?.code === 'size') return error as Error
    // fetch's own words may repeat a header: only the cause's code is said.
    const cause = (error as { cause?: { code?: unknown } })?.cause?.code
    return failed('network', `GET ${where(url, how.hidePath)} got no answer${typeof cause === 'string' && /^[A-Z0-9_]{1,40}$/.test(cause) ? ` (${cause})` : ''}`)
  }
  try {
    for (let hops = 0; ; hops++) {
      const response = await fetch(url, { headers: { ...sent, ...own }, redirect: 'manual', signal: both })
      const location = response.headers.get('location')
      if ([301, 302, 303, 307, 308].includes(response.status) && location) {
        await response.body?.cancel().catch(() => {})
        if (hops >= REDIRECTS_MAX) throw failed('redirect', `GET ${where(url, how.hidePath)} redirected more than ${REDIRECTS_MAX} times`)
        let next: URL
        try {
          next = new URL(location, url)
        } catch {
          throw failed('redirect', `GET ${where(url, how.hidePath)} redirected to something that isn't a URL`)
        }
        if (next.origin !== origin) throw failed('redirect', `GET ${where(url, how.hidePath)} redirected to another origin, which a source doesn't follow: give the URL it ends at`)
        url = next
        continue
      }
      if (response.status === 304) {
        await response.body?.cancel().catch(() => {})
        return { unchanged: true }
      }
      if (response.status < 200 || response.status > 299) {
        await response.body?.cancel().catch(() => {})
        throw failed('status', `GET ${where(url, how.hidePath)} answered ${response.status}`)
      }
      const length = Number(response.headers.get('content-length'))
      if (length > how.max) {
        await response.body?.cancel().catch(() => {})
        throw tooBig()
      }
      const chunks: Uint8Array[] = []
      let size = 0
      if (response.body) {
        const reader = response.body.getReader()
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          size += value.byteLength
          if (size > how.max) {
            await reader.cancel().catch(() => {})
            throw tooBig()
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
