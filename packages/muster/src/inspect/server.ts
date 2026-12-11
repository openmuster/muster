import { randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Backend } from '../backend/types.ts'
import { Failure, misuse } from '../failure.ts'
import { actorId, profileName, type Caller } from '../model.ts'
import { readRunLog } from '../runner/transcripts.ts'
import { connecting } from './connect.ts'
import { COLOURS } from './tokens.ts'
import { ICON_SVG } from './mark.ts'
import { ROUTES, withoutPids } from '../serve/server.ts'

const ALLOWED = new Set<string>(ROUTES)
/** The page's own routes for connecting an agent: see `./connect.ts`. */
const CONNECTS = new Set(['connect', 'connectUrl', 'connectRevoke'])

const PAGE = (title: string) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="${COLOURS.dark.bg}">
<meta name="theme-color" media="(prefers-color-scheme: light)" content="${COLOURS.light.bg}">
<title>${title}</title>
<link rel="icon" href="data:image/svg+xml,${encodeURIComponent(ICON_SVG)}">
</head>
<body>
<div id="root"></div>
<script type="module" src="/app.js"></script>
</body>
</html>`

/** Where the built page bundle is: beside this file once built, or in `dist` when run from source. */
function bundlePath(): string {
  const here = dirname(fileURLToPath(import.meta.url))
  return [join(here, 'inspect', 'app.js'), join(here, 'app.js'), join(here, '..', '..', 'dist', 'inspect', 'app.js')].find((path) => {
    try {
      readFileSync(path, { flag: 'r' })
      return true
    } catch {
      return false
    }
  }) ?? join(here, '..', '..', 'dist', 'inspect', 'app.js')
}

export type InspectOptions = {
  backend: Backend
  port?: number
  bundle?: string
  title?: string
  /** Where an error that isn't the board's own answer is said: to whoever started the inspector, not to the page. */
  log?: (line: string) => void
  /** The folder this machine's runs are logged in, for a task's transcript. Left out, the page shows none. */
  runs?: string
  /** MUSTER_INSECURE_HTTP=1 where the inspector runs: a connected agent may be given a plain http URL to another host. */
  insecure?: boolean
}

/** The most of a run's stdout, and of its stderr, the page is sent: their ends. */
export const TRANSCRIPT_BYTES = 64 * 1024

/**
 * The inspector: a page, its bundle, and `/board/*`, a proxy that acts as you. Because it acts as you
 * it trusts nothing but its own page: it listens on 127.0.0.1, answers only for its own host name,
 * needs its token on every board request, and the page's own origin on writes.
 *
 * The token is never in anything the server sends: any process on this machine can ask 127.0.0.1 for
 * the page, another user's included. It is in `link`, after the `#`, which a browser keeps to itself:
 * so only whoever was handed the link, by `mu inspect` in their own terminal, has it.
 */
export function inspect(options: InspectOptions): Promise<{ url: string; link: string; token: string; close(): Promise<void> }> {
  const token = randomBytes(24).toString('base64url')
  let origin = ''
  // Connecting an agent from the page: a write like any other, behind the page's token and origin.
  const connects = connecting(options.backend, options.insecure === true)
  const send = (res: ServerResponse, status: number, body: unknown) => {
    const text = JSON.stringify(body)
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    res.end(text)
  }
  const sameToken = (given: string | undefined) => {
    if (!given) return false
    const a = Buffer.from(given)
    const b = Buffer.from(token)
    return a.length === b.length && timingSafeEqual(a, b)
  }

  /**
   * The end of the latest run's log of a task, as this machine logged it for this board, or null. Only for a task
   * the caller may read, as the board says: a log tells no one more than the board would.
   */
  const transcript = async (caller: Caller, request: unknown) => {
    const task = (request as { id?: unknown } | null)?.id
    if (typeof task !== 'number' || !Number.isSafeInteger(task) || task < 1) throw misuse('invalid_id', 'A transcript is asked for by a task ID.')
    if (options.runs === undefined) return null
    const readable = await options.backend.task(caller, task).catch(() => null)
    if (readable === null) return null
    const log = readRunLog(options.runs, { board: options.backend.where, task, limit: TRANSCRIPT_BYTES })
    return log && { task, started: log.started, agent: log.agent, runs: log.runs, bytes: log.bytes, limit: TRANSCRIPT_BYTES, cut: log.cut, models: log.models.map((model) => model.model), stdout: log.stdout, stderr: log.stderr }
  }

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const host = (req.headers.host ?? '').toLowerCase()
      if (`http://${host}` !== origin && `http://${host.replace('localhost', '127.0.0.1')}` !== origin) throw new Failure('forbidden', `The inspector doesn't answer for "${host}".`)
      const url = new URL(req.url ?? '/', origin)
      if (req.method === 'GET' && url.pathname === '/app.js') {
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' })
        return res.end(readFileSync(options.bundle ?? bundlePath()))
      }
      if (url.pathname.startsWith('/board/')) {
        if (!sameToken(req.headers['x-muster-inspect'] as string | undefined)) throw new Failure('unauthorized', 'That request is not from this inspector page.')
        if (req.method !== 'POST') throw new Failure('not_found', 'No such route.')
        // Another site can't read the token, but check the origin too: writes come from this page or not at all.
        if (req.headers.origin !== origin) throw new Failure('forbidden', 'Writes come from the inspector page.')
        const route = url.pathname.slice('/board/'.length)
        // Who the page belongs to, as the board names them: what a mention of them reads as, for its notifications.
        if (route === 'whoami') return send(res, 200, { ok: actorId(await options.backend.self(null)) })
        const answering = route === 'joinList' || route === 'joinApprove' || route === 'joinDeny'
        if (!ALLOWED.has(route) && !answering && !CONNECTS.has(route) && route !== 'caller' && route !== 'transcript') throw new Failure('not_found', 'No such route.')
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(chunk as Buffer)
        const body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { args?: unknown[]; as?: string | null }) : {}
        // Requests to join are answered as you, the board's owner, the way `mu join approve` would.
        if (answering) {
          const joins = options.backend.joins
          const [request] = (body.args ?? []) as [never]
          const result = route === 'joinList' ? await joins.list() : route === 'joinDeny' ? await joins.deny(request) : await joins.approve(request)
          return send(res, 200, { ok: result })
        }
        // An agent is connected as you, the board's owner, the way `mu connect` would, under the name the page gives it.
        if (route === 'connectUrl') return send(res, 200, { ok: connects.url() })
        if (route === 'connect') return send(res, 200, { ok: await connects.connect((body.args ?? [])[0]) })
        if (route === 'connectRevoke') return send(res, 200, { ok: await connects.revoke((body.args ?? [])[0]) })
        const caller: Caller = await options.backend.self(body.as ? profileName(body.as) : null)
        // What the page may do, so it offers only what the board would take: who it acts as, and what by channel.
        if (route === 'caller') return send(res, 200, { ok: { principal: caller.principal, profile: caller.profile, can: caller.can ?? null } })
        if (route === 'transcript') return send(res, 200, { ok: await transcript(caller, (body.args ?? [])[0]) })
        // A page can't name a process to keep a claim by: the page isn't one, and any pid it sent would be one it guessed.
        const args = Array.isArray(body.args) ? body.args : []
        withoutPids(args)
        const result = await (options.backend[route as (typeof ROUTES)[number]] as (caller: Caller, ...rest: unknown[]) => Promise<unknown>)(caller, ...args)
        return send(res, 200, { ok: result === undefined ? null : result })
      }
      if (req.method === 'GET') {
        // Every path is the page: the view is in the URL.
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src 'self' data: blob:" })
        return res.end(PAGE(options.title ?? 'muster'))
      }
      throw new Failure('not_found', 'No such route.')
    } catch (error) {
      if (error instanceof Failure) return send(res, error.reason === 'unauthorized' ? 401 : error.reason === 'forbidden' ? 403 : error.reason === 'not_found' ? 404 : error.exit === 2 ? 400 : 409, { error: error.toJSON() })
      options.log?.(`error  ${error instanceof Error ? error.message : String(error)}`)
      send(res, 500, { error: { reason: 'internal', message: 'The board failed to answer. The terminal that started the inspector says why.' } })
    }
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port ?? 0, '127.0.0.1', () => {
      origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
      resolve({ url: origin, link: `${origin}/#k=${token}`, token, close: () => new Promise((done) => { server.closeAllConnections?.(); server.close(() => done()) }) })
    })
  })
}
