import { createHash, createHmac } from 'node:crypto'
import { isEnv, nameOf, type Env } from '../config/env.ts'
import { keepSecret } from '../config/redact.ts'
import { misuse } from '../failure.ts'
import type { FileStore } from '../store/files.ts'

/** A secret written out, or named with `env()` and read the first time a file is stored or read. */
type Secret = string | Env

export type S3Options = {
  bucket: string
  /** Default `us-east-1`. Cloudflare R2 takes `auto`. */
  region?: string
  /**
   * Where the S3 API is, for anything but AWS: `https://<account>.r2.cloudflarestorage.com` for R2. With one,
   * a file's URL is `<endpoint>/<bucket>/<key>`; without, it is AWS's `https://<bucket>.s3.<region>.amazonaws.com/<key>`.
   */
  endpoint?: string
  /** Put before each file's ID: `board/` keeps them under `board/<id>`. */
  prefix?: string
  accessKeyId: Secret
  secretAccessKey: Secret
  /** For temporary credentials. */
  sessionToken?: Secret
  fetch?: typeof fetch
}

const EMPTY = createHash('sha256').update('').digest('hex')
const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/
const PREFIX = /^([A-Za-z0-9._-]+\/)*$/
/** How long one request may take, so a store that hangs fails a file instead of holding the board. */
const S3_MS = 30_000

const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')
const hmac = (key: string | Buffer, data: string) => createHmac('sha256', key).update(data).digest()

/** A path as SigV4 signs it for S3: each segment encoded as RFC 3986 says, the slashes kept. */
const canonicalPath = (path: string) => path.split('/').map((part) => encodeURIComponent(decodeURIComponent(part)).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)).join('/')

/**
 * Signs a request with AWS Signature Version 4, as its headers: what every S3-compatible store checks. Exported
 * for its test against AWS's own test suite. `headers` are the ones signed, `host` and `x-amz-date` among them.
 */
export function signV4(request: { method: string; url: URL; headers: Record<string, string>; payloadHash: string; region: string; service: string; accessKeyId: string; secretAccessKey: string }) {
  const names = Object.keys(request.headers).map((name) => name.toLowerCase()).sort()
  const lower = Object.fromEntries(Object.entries(request.headers).map(([name, value]) => [name.toLowerCase(), value.trim().replace(/\s+/g, ' ')]))
  const amzDate = lower['x-amz-date']!
  const scope = `${amzDate.slice(0, 8)}/${request.region}/${request.service}/aws4_request`
  const signedHeaders = names.join(';')
  const query = [...request.url.searchParams].map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).sort().join('&')
  const canonical = [request.method, canonicalPath(request.url.pathname), query, names.map((name) => `${name}:${lower[name]}\n`).join(''), signedHeaders, request.payloadHash].join('\n')
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n')
  let key = hmac(`AWS4${request.secretAccessKey}`, amzDate.slice(0, 8))
  for (const part of [request.region, request.service, 'aws4_request']) key = hmac(key, part)
  const signature = createHmac('sha256', key).update(toSign).digest('hex')
  return { canonical, toSign, authorization: `AWS4-HMAC-SHA256 Credential=${request.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}` }
}

const isLoopback = (host: string) => host === '127.0.0.1' || host === 'localhost' || host === '[::1]'

/**
 * A board's files in an S3 bucket, or any store that speaks S3's API: Cloudflare R2, MinIO, Backblaze B2,
 * Google Cloud Storage's interoperability mode. Each file is one object, `<prefix><id>`, written once.
 * Secrets named with `env()` are read on first use, never when the module is imported.
 */
export function s3Files(options: S3Options): FileStore {
  if (typeof options.bucket !== 'string' || !BUCKET.test(options.bucket)) throw misuse('invalid_files', `"${String(options.bucket)}" isn't a bucket name.`, 'A bucket is 3 to 63 lowercase letters, numbers, "." and "-".')
  // AWS's certificate for <bucket>.s3.<region>.amazonaws.com covers one name before .s3: a dotted bucket fails https.
  if (options.endpoint === undefined && options.bucket.includes('.')) {
    throw misuse('invalid_files', `"${options.bucket}" has a ".", which AWS's https addresses for a bucket don't take.`, `Give endpoint: 'https://s3.${options.region ?? 'us-east-1'}.amazonaws.com', and it is reached by path instead.`)
  }
  const prefix = options.prefix ?? ''
  if (!PREFIX.test(prefix)) throw misuse('invalid_files', `"${prefix}" isn't a prefix: folders of letters, numbers, ".", "_" and "-", each ending in "/".`)
  const region = options.region ?? 'us-east-1'
  let base: URL
  try {
    base = new URL(options.endpoint ?? `https://${options.bucket}.s3.${region}.amazonaws.com`)
  } catch {
    throw misuse('invalid_files', `"${options.endpoint}" isn't a URL.`)
  }
  // Signed requests carry the file's bytes: never over plain http, except to this machine, as a test store is.
  if (base.protocol !== 'https:' && !(base.protocol === 'http:' && isLoopback(base.hostname))) throw misuse('invalid_files', `The S3 endpoint must be https: ${base.href}`)
  const pathStyle = options.endpoint !== undefined
  const at = (id: string) => new URL(`${base.origin}${base.pathname.replace(/\/$/, '')}${pathStyle ? `/${options.bucket}` : ''}/${prefix}${id}`)
  const reveal = (secret: Secret | undefined, field: string): string | undefined => {
    if (secret === undefined) return undefined
    if (!isEnv(secret)) return secret
    const value = process.env[nameOf(secret)]
    if (!value) throw new Error(`${nameOf(secret)} ${value === undefined ? "isn't set" : 'is empty'}, and the S3 store's ${field} names it`)
    keepSecret(value)
    return value
  }
  const doFetch = options.fetch ?? fetch

  const send = async (method: 'GET' | 'PUT', id: string, body?: Uint8Array): Promise<Response> => {
    if (!/^[0-9a-f]{64}$/.test(id)) throw new Error(`"${id}" isn't a file's ID`)
    const url = at(id)
    const amzDate = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')
    // A PUT's body is the file, whose sha256 is its ID: the store refuses bytes that came changed.
    const payloadHash = body ? id : EMPTY
    const token = reveal(options.sessionToken, 'sessionToken')
    const headers: Record<string, string> = { host: url.host, 'x-amz-date': amzDate, 'x-amz-content-sha256': payloadHash, ...(token ? { 'x-amz-security-token': token } : {}) }
    const { authorization } = signV4({ method, url, headers, payloadHash, region, service: 's3', accessKeyId: reveal(options.accessKeyId, 'accessKeyId')!, secretAccessKey: reveal(options.secretAccessKey, 'secretAccessKey')! })
    const { host: _host, ...sent } = headers
    return doFetch(url, { method, headers: { ...sent, authorization }, ...(body ? { body: body as BodyInit } : {}), redirect: 'manual', signal: AbortSignal.timeout(S3_MS) })
  }
  /** What S3 said went wrong, by its error code where it gave one: never the request, which is signed. */
  const refused = async (response: Response, what: string) => {
    const text = await response.text().catch(() => '')
    const code = /<Code>([^<]{1,64})<\/Code>/.exec(text)?.[1]
    return new Error(`S3 answered ${response.status}${code ? ` ${code}` : ''} to ${what}`)
  }

  return {
    name: `s3://${pathStyle ? `${base.host}/` : ''}${options.bucket}/${prefix}`,
    async put(id, bytes) {
      const response = await send('PUT', id, bytes)
      if (!response.ok) throw await refused(response, `storing ${id.slice(0, 12)}`)
      await response.body?.cancel()
    },
    async get(id) {
      const response = await send('GET', id)
      // Only a 404 is a file that isn't there. A 403 can be one, to a key that may not list the bucket, but it
      // can as well be a key that may not read it: that is a store that can't be reached, not a missing file.
      if (response.status === 404) {
        await response.body?.cancel()
        return null
      }
      if (!response.ok) throw await refused(response, `reading ${id.slice(0, 12)}`)
      return new Uint8Array(await response.arrayBuffer())
    },
  }
}

