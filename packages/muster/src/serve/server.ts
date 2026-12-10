import { OIDC_LIVE_MAX, verifier, type Trust } from './oidc.ts'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Backend } from '../backend/types.ts'
import { VERSION } from '../version.ts'
import { cursorAhead, Failure, misuse } from '../failure.ts'
import { clientClaim, parseCause, profileName, runMarkOf, WORKFLOWS_PROFILE, type Caller, type Permission } from '../model.ts'
import { memoryRegistry, mintToken, PERMISSIONS, type MintRequest, type Registry } from './tokens.ts'
import { verify, type Claims } from './token.ts'
import { normalCode } from './joins.ts'
import { ROUTES, SANDBOX_ROUTES } from './routes.ts'
import { addressOf, clientOf, limiter, trustProxies, type LimitedRoute } from './limits.ts'
import { feedHub, type FeedTimer } from './feeds.ts'
import { randomBytes } from 'node:crypto'
import { armInbound, checkHeaders, decoyInbound, deliveryKey, INBOUND_MAX, isInboundName, refusal, written, type ArmedInbound, type InboundWebhook } from './inbound.ts'

export { ROUTES }
const ALLOWED = new Set<string>(ROUTES)
const SANDBOX = new Set<string>(SANDBOX_ROUTES)

/** Removes `pid` and `pidStart` from a request, at any depth. */
export function withoutPids(value: unknown, depth = 0): void {
  if (!value || typeof value !== 'object' || depth > 6) return
  if (!Array.isArray(value)) {
    delete (value as { pid?: unknown }).pid
    delete (value as { pidStart?: unknown }).pidStart
  }
  for (const inner of Object.values(value)) withoutPids(inner, depth + 1)
}

export const MOUNT = '/api/board'

/**
 * A request as `authenticate` is handed it: what it says, none of it checked yet. Never its body. `path` is the
 * path and query the request asked for; the host it came for is in `headers.host`.
 */
export type SignInRequest = { method: string; path: string; headers: Readonly<Record<string, string | undefined>> }

/**
 * Who signed in, as the owner's own code says. `id` becomes the principal `sso:<id>`, lowercased, so a sign-in
 * never speaks as the board, a token's subject or a synced author. `can` is required, as on a narrowed token:
 * `{ '*': [...] }` reaches every channel.
 */
export type SignedIn = { id: string; profile?: string | null; can: Readonly<Record<string, readonly Permission[]>>; noSync?: boolean }

/**
 * Says who a request with no token is from, for a board behind a sign-in such as an SSO proxy, or null for
 * nobody. Called for every such request. It is trusted with the board: if it reads a header a proxy sets, the
 * board must be reachable only through that proxy. Verify a signed assertion where the proxy gives one.
 */
export type Authenticate = (request: SignInRequest) => SignedIn | null | Promise<SignedIn | null>

// ASCII only, checked before it is lowercased: `\u212A` (the Kelvin sign) lowercases to `k`, and would sign in as someone
// else. No `+`, which joins a principal to its profile in an actor's ID.
const SIGN_IN_ID = /^[A-Za-z0-9][A-Za-z0-9_.@-]{0,127}$/

/** The caller a sign-in names, or why it can't be one: the owner's code got it wrong, which is theirs to read. */
function signInCaller(said: unknown): Caller | string {
  if (!said || typeof said !== 'object') return 'returned something other than a sign-in or null'
  const { id, profile, can, noSync } = said as Record<string, unknown>
  if (typeof id !== 'string' || !SIGN_IN_ID.test(id)) return 'returned an id that is not 1 to 128 ASCII letters, digits and _ . @ -'
  if (!can || typeof can !== 'object' || Array.isArray(can) || Object.keys(can).length === 0) return "returned no can: name the channels, or '*' for all"
  for (const [pattern, permissions] of Object.entries(can)) {
    if (!Array.isArray(permissions) || permissions.length === 0 || !permissions.every((permission) => PERMISSIONS.includes(permission))) return `returned permissions for "${pattern}" that are not some of ${PERMISSIONS.join(', ')}`
  }
  let named: string | null = null
  if (profile !== undefined && profile !== null) {
    try {
      named = profileName(String(profile))
    } catch {
      return `returned "${String(profile)}", which is not a profile name`
    }
    if (named === WORKFLOWS_PROFILE) return `returned the daemon's own profile, ${WORKFLOWS_PROFILE}`
  }
  const principal = `sso:${id.toLowerCase()}`
  return { principal, profile: named, can: can as Record<string, Permission[]>, meter: '', ...(noSync === true ? { noSync: true as const } : {}), ...(named ? { profileHeld: true as const } : {}) }
}
/**
 * A refusal that doesn't count against the caller's address: the board couldn't reach an issuer, or can't read an
 * inbound webhook's secret, which is not the caller's doing.
 */
const UNCOUNTED = new Set(['issuer_unreachable', 'inbound_unavailable'])
/** Room for one file, as base64, and its envelope. */
const BODY_MAX = 36 * 1024 * 1024
/** The most events one read for a feed takes; a feed with more to read reads again at once. */
const FEED_PAGE = 200
/** A webhook is read before anything can say who sent it, so it gets far less room than a request with a token. */
const WEBHOOK_MAX = 1024 * 1024

const statusOf = (failure: Failure) =>
  failure.reason === 'rate_limited' ? 429 : failure.reason === 'unauthorized' ? 401 : failure.reason === 'forbidden' ? 403 : failure.reason === 'not_found' ? 404 : failure.exit === 2 ? 400 : failure.reason === 'internal' ? 500 : 409

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store', ...headers })
  res.end(text)
}

async function bodyOf(req: IncomingMessage, max = BODY_MAX): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > max) throw misuse('body_too_large', `A request body here is at most ${max >= 1024 * 1024 ? `${Math.round(max / 1024 / 1024)} MB` : `${max} bytes`}.`)
    chunks.push(chunk as Buffer)
  }
  if (size === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw misuse('invalid_json', "The request body isn't JSON.")
  }
}

export type ServeOptions = {
  backend: Backend
  key: Buffer
  /** Keys the board signed with before `key`, whose tokens are still good. */
  retired?: readonly Buffer[]
  now?: () => number
  /** The board's list of tokens it made. Default: the backend's own. */
  tokens?: Registry
  /** Host names requests may come for, beside the address it listens on. */
  hosts?: readonly string[]
  /**
   * Reverse proxies whose `X-Forwarded-For` names the client a request is from, for its allowance on the routes
   * that take no token: addresses, or ranges such as `10.0.0.0/8`. None unless the owner names some, and from any
   * other peer the header is ignored.
   */
  proxies?: readonly string[]
  /**
   * Milliseconds between looks at the board's head for events another process wrote, shared by every open feed.
   * A write this server makes wakes its feeds at once. Default 2000.
   */
  feedInterval?: number
  /** Milliseconds between checks of an open feed's token, or its sign-in, rounded to looks at the head. Default 4000. */
  feedRecheck?: number
  /** Times the feeds' looks at the head. For tests, which run them by hand. */
  feedTimer?: FeedTimer
  /**
   * MCP over HTTP at `/api/board/mcp`, for agents on other machines. It is handed one JSON-RPC message
   * and the caller's own token and profile, so the tool can do exactly what that token can, and no more.
   */
  mcp?: (message: unknown, as: { token: string; profile: string | null }, signal: AbortSignal, notify: (note: object) => void) => Promise<object | null>
  /** Checks a request's routing headers against its body before it runs: a refusal and its HTTP status, or null. */
  mcpHeaders?: (message: unknown, header: (name: string) => string | undefined) => { status: number; body: object } | null
  /** Whether an agent with no token may ask to join. Off unless the owner says so. */
  allowJoins?: boolean
  /** The workloads the owner trusts to sign in with their platform's token. None unless the owner names some. */
  oidc?: readonly Trust[]
  /** How the board reaches an issuer for its keys. Default: `fetch`. */
  fetch?: typeof fetch
  /** Where the board says what only its owner should read, such as why an issuer's keys couldn't be fetched. */
  log?: (line: string) => void
  /** Who a request with no token is from, for a board behind a sign-in. None unless the owner's module gives one. */
  authenticate?: Authenticate
  /** The inbound webhooks the owner's module declares, at `/api/board/inbound/<name>`. None unless it declares some. */
  inbound?: readonly InboundWebhook[]
  /** Where the inbound webhooks' secrets are read from. Default: `process.env`. */
  env?: NodeJS.ProcessEnv
  /** The variables the module's outgoing hooks sign with: an inbound webhook's secret must not hold the same value. */
  outgoing?: readonly string[]
}

/** An inbound webhook's answers: what its sender can act on, and nothing about why a signature failed. */
const inboundStatus = (failure: Failure) =>
  failure.reason === 'body_too_large' ? 413 : failure.reason === 'inbound_unavailable' ? 503 : statusOf(failure)

/**
 * The board over HTTP. Every request names its caller with a token this board signed: the token fixes
 * the principal and what it may do, and nothing in a request body can change either.
 */
export function createHandler(options: ServeOptions) {
  const now = options.now ?? (() => Date.now())
  const extra = new Set((options.hosts ?? []).map((host) => host.toLowerCase()))

  // The board's own list where it keeps one, so a token stopped with `mu token revoke` is stopped here too.
  // Asked for on first use, not here: the backend's list is in the board's file, and the server listens, and answers
  // its health check, before that file is open.
  let kept: Registry | undefined
  const registry = () => (kept ??= options.tokens ?? options.backend.registry?.() ?? memoryRegistry())
  const tokens: Registry = {
    record: (token) => registry().record(token),
    revoke: (id) => registry().revoke(id),
    revoked: (id) => registry().revoked(id),
    stopped: (id) => registry().stopped(id),
    list: (at) => registry().list(at),
    run: (id) => registry().run?.(id) ?? null,
  }
  const claimsOf = (req: IncomingMessage): Claims => {
    const header = req.headers.authorization
    const claims = verify([options.key, ...(options.retired ?? [])], header?.startsWith('Bearer ') ? header.slice(7) : undefined, now())
    // A token the board's owner stopped is refused like one that ran out.
    if (claims.jti && tokens.revoked(claims.jti)) throw new Failure('unauthorized', 'That token was revoked.', { hint: 'Get a new one from whoever runs the board.' })
    return claims
  }
  // Every open feed waits here, so N idle feeds cost one look at the head per interval, not N reads of the log.
  const feeds = feedHub({
    head: () => options.backend.head({ principal: 'board', profile: null }),
    onAppend: options.backend.onAppend ? (listener) => options.backend.onAppend!(listener) : undefined,
    onRevoke: options.backend.onRevoke ? (listener) => options.backend.onRevoke!(listener) : undefined,
    interval: options.feedInterval,
    recheck: options.feedRecheck,
    timer: options.feedTimer,
  })
  // The routes that take no token are open to anyone who reaches the board: each address gets an allowance on each.
  const limits = limiter({ now })
  const proxies = options.proxies?.length ? trustProxies(options.proxies) : null
  /** Takes one from the address's allowance, or says how long to wait for it. */
  const spend = (req: IncomingMessage, route: LimitedRoute, what: string) => {
    // A request handed over with no connection of its own, as team.fetch hands one, has no address to go by.
    // Behind a proxy the owner trusts, the client it names; from anyone else, what the header says is ignored.
    const client = clientOf(addressOf(req.socket?.remoteAddress, req.headers['x-forwarded-for'], proxies))
    const wait = client === null ? 0 : limits.take(route, client)
    if (wait === 0) return
    const seconds = Math.max(1, Math.ceil(wait / 1000))
    throw new Failure('rate_limited', `Too many ${what} to ${route} from this address.`, { hint: `Try again in ${seconds} second${seconds === 1 ? '' : 's'}.`, data: { retryAfter: seconds } })
  }
  // Spends the allowance only on a refusal, so a stranger at the same address, or behind the same proxy, who uses it
  // up can't keep out a request that is good: that one is answered whatever is left.
  const limited = async (req: IncomingMessage, route: LimitedRoute, work: () => Promise<void>) => {
    try {
      await work()
    } catch (error) {
      if (!(error instanceof Failure) || UNCOUNTED.has(error.reason)) throw error
      // Past it, every refusal reads the same, so guessing learns nothing more until the allowance comes back.
      spend(req, route, 'refused requests')
      throw error
    }
  }
  const workloads = options.oidc?.length ? verifier(options.oidc, { now, ...(options.fetch ? { fetch: options.fetch } : {}), ...(options.log ? { log: options.log } : {}) }) : null
  // When each workload's board tokens run out, so one job in a loop can't use up what the board keeps.
  const live = new Map<string, number[]>()
  // A workload's file allowance is its trust's, not one for each token it trades for: a job can't sign in again for more room.
  const callerOf = (req: IncomingMessage): Caller => {
    const claims = claimsOf(req)
    const asked = req.headers['x-muster-profile']
    // A token held to a profile writes as that profile, whatever the request asks for.
    const profile = claims.profile ?? (typeof asked === 'string' && asked.length > 0 ? profileName(asked) : null)
    // The daemon's own profile: what it writes as marks a workflow's run, so only the board itself writes as it.
    if (profile === WORKFLOWS_PROFILE && claims.can) throw new Failure('forbidden', `Only the board itself writes as ${WORKFLOWS_PROFILE}.`, { hint: 'Use another profile.' })
    // What woke the run making the request, as its header says. The policy reads the event again, and
    // ignores one the caller can't read: the most a caller can do is leave it out, and write as a person.
    const cause = parseCause(typeof req.headers['x-muster-cause'] === 'string' ? req.headers['x-muster-cause'] : null)
    // The run the token was made for, as the board recorded it: never from the request, so the agent can't drop it.
    const run = claims.jti ? tokens.run!(claims.jti) : null
    // What client the caller says it is, as its headers say: noted for actors() and nothing else. One that isn't a
    // client's name, or comes without its source, is left out, never refused: the claim is no part of the request.
    const client = clientClaim(req.headers['x-muster-client'], req.headers['x-muster-client-source'])
    return { principal: claims.sub, profile, ...(cause ? { cause } : {}), ...(client ? { client } : {}), ...(run ? { run } : {}), ...(claims.can ? { can: claims.can, meter: claims.sub.startsWith('oidc:') ? '' : (claims.jti ?? claims.profile ?? '') } : {}), ...(claims.noSync ? { noSync: true as const } : {}), ...(claims.profile ? { profileHeld: true as const } : {}), ...(claims.jti ? { token: claims.jti } : {}) }
  }
  /**
   * The caller the owner's `authenticate` names for a request with no token. Nobody, or a hook that fails, is
   * answered as a request with no token is; why is the owner's to read, as it can name their identity provider.
   */
  const signIn = async (req: IncomingMessage, url: URL): Promise<Caller> => {
    const headers: Record<string, string | undefined> = {}
    for (const [name, value] of Object.entries(req.headers)) headers[name] = Array.isArray(value) ? value.join(', ') : value
    let said: unknown
    try {
      said = await options.authenticate!({ method: req.method ?? 'GET', path: url.pathname + url.search, headers })
    } catch (error) {
      options.log?.(`sign-in  authenticate threw: ${error instanceof Error ? error.message : String(error)}`)
      said = null
    }
    if (said === null || said === undefined) return callerOf(req)
    const caller = signInCaller(said)
    if (typeof caller === 'string') {
      options.log?.(`sign-in  authenticate ${caller}`)
      return callerOf(req)
    }
    return caller
  }

  // The inbound webhooks' secrets are read together on the first delivery, and kept: a problem with one is said once,
  // and stops them all, as it stops `mu serve` before it listens.
  const inbound = new Map((options.inbound ?? []).map((hook) => [hook.name, hook]))
  let armed: Map<string, ArmedInbound> | null | undefined
  // A name the module doesn't declare is checked against a key nobody holds, so it costs what a declared one does.
  const decoy = decoyInbound(randomBytes(32))
  /**
   * A delivery to an inbound webhook. Its sender holds no token: the webhook's secret is what proves it, and until
   * it has, every refusal reads the same and counts against the address. A name the module doesn't declare goes
   * through the same checks, in the same order, and is refused as a bad signature is, so nobody without a
   * secret can tell which names the board has. What it writes is the owner's choice, from the module: the
   * channel, a message or a task, and which fields of the payload go where.
   */
  const deliver = async (req: IncomingMessage, res: ServerResponse, name: string) => {
    await limited(req, 'inbound', async () => {
      // A module that declares none has no names to find: the route is one the board doesn't have.
      if (inbound.size === 0) throw new Failure('not_found', 'No such route.')
      if (req.method !== 'POST') throw misuse('method_not_allowed', 'An inbound webhook takes POST.')
      if (armed === undefined) {
        try {
          armed = new Map(armInbound([...inbound.values()], options.env, options.outgoing).map((hook) => [hook.name, hook]))
        } catch (error) {
          options.log?.(`error  inbound: ${error instanceof Error ? error.message : String(error)}`)
          armed = null
        }
      }
      if (armed === null) throw new Failure('inbound_unavailable', "This webhook can't take deliveries now. Whoever runs the board can see why in its output.")
      // The body is capped before anything else is done with it, and read as bytes: the signature is over those.
      const tooLarge = () => misuse('body_too_large', `A delivery is at most ${INBOUND_MAX / 1024} KB.`)
      if (Number(req.headers['content-length'] ?? 0) > INBOUND_MAX) throw tooLarge()
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of req) {
        size += (chunk as Buffer).length
        if (size > INBOUND_MAX) throw tooLarge()
        chunks.push(chunk as Buffer)
      }
      const body = Buffer.concat(chunks)
      checkHeaders(req.headers)
      const key = armed.get(name)
      const hook = inbound.get(name)
      // Checked whether or not the name is declared: refusal() always does all its work, and is always called.
      const why = refusal(key ?? decoy, req.headers, body, now())
      if (!key || !hook || why !== null) {
        // Why is the owner's to read: told to the sender, it would help someone without the secret more than one with it.
        options.log?.(`refused inbound ${isInboundName(name) ? name : 'a name no webhook can have'}: ${key && hook ? why : 'no inbound webhook has that name'}`)
        throw new Failure('unauthorized', "This webhook couldn't verify the request.")
      }
      let payload: unknown
      try {
        payload = JSON.parse(body.toString('utf8'))
      } catch {
        throw misuse('invalid_json', "The delivery's body isn't JSON.")
      }
      const message = written(hook, payload)
      const delivery = req.headers['muster-delivery']
      // A retry carries the same ID and gets the first answer, whatever its body says now: nothing is written twice.
      const once = typeof delivery === 'string' && delivery.length > 0 ? { idempotencyKey: deliveryKey(delivery), idempotencyMatch: 'shape' as const } : {}
      const caller: Caller = { principal: `inbound:${name}`, profile: null, can: { [hook.channel]: ['post'] }, meter: '', inbound: name }
      const request = { channel: hook.channel, ...message, ...once }
      if (hook.creates === 'message') return send(res, 200, { ok: { id: (await options.backend.post(caller, request)).id } })
      // Held unless the owner said otherwise: its brief is a stranger's words, and somebody looks before an agent works on it.
      const hold = hook.ready ? {} : { hold: { kind: 'inbound', reason: `From the inbound webhook "${name}".` } }
      return send(res, 200, { ok: { id: (await options.backend.taskCreate(caller, { ...request, ...hold })).message.id } })
    })
  }

  return async function handle(req: IncomingMessage, res: ServerResponse) {
    try {
      const host = (req.headers.host ?? '').toLowerCase()
      const name = host.replace(/:\d+$/, '')
      // A page on another site can make a browser send requests here under a name it controls.
      if (name !== '127.0.0.1' && name !== 'localhost' && name !== '[::1]' && !extra.has(name) && !extra.has(host)) throw new Failure('forbidden', `This board doesn't answer for "${host}".`)
      const url = new URL(req.url ?? '/', 'http://board')
      // For a container's health check and a load balancer: no token, and nothing about the board.
      if (url.pathname === MOUNT + '/health' && req.method === 'GET') {
        // A sync that can't run is a board that isn't healthy: said without naming what it lacks, which is the owner's to read.
        try {
          options.backend.syncCheck?.()
        } catch (error) {
          options.log?.(`error  GET ${url.pathname}: ${error instanceof Error ? error.message : String(error)}`)
          return send(res, 503, { error: { reason: 'unhealthy', message: "The board's sync isn't running. Whoever runs it can see why in its output." }, exit: 1 })
        }
        return send(res, 200, { ok: { version: VERSION } })
      }
      if (!url.pathname.startsWith(MOUNT + '/')) throw new Failure('not_found', 'No such route.')
      // Everything past here may read the board: its file is opened without blocking this thread, so a writer that
      // holds it in another process keeps this request waiting, and nothing else.
      await options.backend.ready?.()
      if (url.pathname.startsWith(MOUNT + '/webhooks/') && req.method === 'POST') {
        // A platform can't hold a token of ours: its own signature, checked by the provider, is what proves it.
        const chunks: Buffer[] = []
        let size = 0
        for await (const chunk of req) {
          size += (chunk as Buffer).length
          if (size > WEBHOOK_MAX) throw misuse('body_too_large', 'A webhook body is at most 1 MB.')
          chunks.push(chunk as Buffer)
        }
        const headers: Record<string, string | undefined> = {}
        for (const [name, value] of Object.entries(req.headers)) headers[name] = Array.isArray(value) ? value[0] : value
        let answer: Awaited<ReturnType<Backend['syncReceive']>>
        try {
          answer = await options.backend.syncReceive(url.pathname.slice((MOUNT + '/webhooks/').length), { headers, body: Buffer.concat(chunks).toString('utf8') })
        } catch (error) {
          // Whoever sent it is unauthenticated: they get a plain 503 and send it again later; why is the owner's to read.
          options.log?.(`error  POST ${url.pathname}: ${error instanceof Error ? error.message : String(error)}`)
          res.writeHead(503, { 'content-type': 'text/plain' })
          return res.end('sync unavailable')
        }
        for (const note of answer.skipped ?? []) options.log?.(`skipped sync ${note}`)
        res.writeHead(answer.status, { 'content-type': 'text/plain' })
        return res.end(answer.body)
      }
      if (url.pathname.startsWith(MOUNT + '/inbound/')) {
        try {
          return await deliver(req, res, url.pathname.slice((MOUNT + '/inbound/').length))
        } catch (error) {
          if (!(error instanceof Failure)) throw error
          if (error.cause instanceof Error) options.log?.(`error  ${req.method} ${url.pathname}: ${error.reason}: ${error.cause.message}`)
          const wait = error.reason === 'rate_limited' ? error.data?.retryAfter : undefined
          return send(res, inboundStatus(error), { error: error.toJSON(), exit: error.exit }, wait === undefined ? {} : { 'retry-after': String(wait) })
        }
      }
      const route = url.pathname.slice(MOUNT.length + 1)
      // A token made for a sandbox reads and writes the board and does nothing else with it, whatever the
      // network around the sandbox lets through: some can match a host and not a path. It is checked here,
      // before the routes that take no token, so that such a token opens none of them either.
      const bearer = req.headers.authorization
      if (bearer?.startsWith('Bearer ') && !(SANDBOX.has(route) && req.method === 'POST') && !(route === 'whoami' && req.method === 'GET')) {
        let held: Claims | null = null
        try {
          held = verify([options.key, ...(options.retired ?? [])], bearer.slice(7), now())
        } catch {
          // Not a token of this board's: the route decides what that means.
        }
        if (held?.sandbox) throw new Failure('forbidden', "A sandbox's token reads and writes the board, and this isn't part of that.", { hint: 'Ask whoever runs the board to do it, or use a token that was not made for a sandbox.' })
      }
      // Asking to join, and picking up the answer, are the only routes with no token: the asker has none yet.
      if (route === 'joinAsk' || route === 'joinPoll') {
        if (req.method !== 'POST') throw misuse('method_not_allowed', 'Board routes take POST.')
        const store = options.allowJoins ? options.backend.joinStore?.() : undefined
        if (!store) throw new Failure('joins_closed', "This board doesn't take requests to join.", { hint: 'Ask whoever runs it for a token.' })
        // Every request to join takes a place in the list all askers share, so each one spends the allowance, before
        // its body is read. Only a pickup's refusals do: the agent that asked must never be kept from its answer.
        const answer = async () => {
          // The body is capped before anything else is done with it.
          const [request] = ((await bodyOf(req, 4096)) as { args?: unknown[] }).args ?? []
          const given = (request ?? {}) as Record<string, unknown>
          if (route === 'joinAsk') {
            if (typeof given.profile !== 'string') throw misuse('invalid_profile', 'Say the name to join under.')
            return send(res, 200, { ok: store.ask({ profile: given.profile, ...(typeof given.note === 'string' ? { note: given.note } : {}) }) })
          }
          if (typeof given.code !== 'string' || typeof given.secret !== 'string') throw misuse('invalid_code', 'Send the code and the secret the request answered with.')
          return send(res, 200, { ok: store.poll(given.code, given.secret) })
        }
        if (route === 'joinPoll') return await limited(req, route, answer)
        spend(req, route, 'requests')
        return await answer()
      }
      // A workload signs in with its platform's token, which is all it has: it is checked against the
      // owner's trusts, and what it gets is a board token like any other, held to what the trust says.
      if (route === 'tokenExchange') {
        if (req.method !== 'POST') throw misuse('method_not_allowed', 'Board routes take POST.')
        if (!workloads) throw new Failure('exchange_closed', "This board takes no workload's token.", { hint: 'Ask whoever runs it for a token, or to name your workload in its oidc.json.' })
        return await limited(req, route, async () => {
          // The body is capped before anything else is done with it.
          const [request] = ((await bodyOf(req, 16 * 1024)) as { args?: unknown[] } | null)?.args ?? []
          const { trust, release } = await workloads((request as { token?: unknown } | null)?.token)
          try {
            const at = Math.floor(now() / 1000)
            const held = (live.get(trust.name) ?? []).filter((exp) => exp > at)
            if (held.length >= OIDC_LIVE_MAX) throw new Failure('too_many_tokens', `"${trust.name}" holds ${OIDC_LIVE_MAX} tokens that still work, which is the most one workload has at once.`, { hint: 'They run out on their own. A job needs one, and can use it for every command.' })
            const made = mintToken(options.key, tokens, { principal: `oidc:${trust.name}`, claims: null, workload: true }, { profile: trust.as, can: trust.can, ttl: trust.ttl, ...(trust.noSync ? { noSync: true } : {}) }, now())
            live.set(trust.name, [...held, made.record.exp])
            return send(res, 200, { ok: { token: made.token, record: made.record, trust: trust.name } })
          } catch (error) {
            // No board token came of it, so the job's token isn't spent.
            release()
            throw error
          }
        })
      }
      // A request with a token is checked as one, always: only one with none is the owner's sign-in to name.
      const signedIn = bearer === undefined && options.authenticate !== undefined
      const caller = signedIn ? await signIn(req, url) : callerOf(req)
      if (signedIn) {
        // A browser sends a signed-in person's cookies with a request another site makes. A form can't send JSON,
        // and a script elsewhere can't send it here without a preflight the board never answers; an Origin, when a
        // browser sends one, must be a name the board is reached by.
        const origin = req.headers.origin
        let from: string | null = null
        try {
          from = origin === undefined ? null : new URL(origin).host.toLowerCase()
        } catch {
          from = ''
        }
        if (origin !== undefined && from !== host && from !== name && !extra.has(from ?? '')) throw new Failure('forbidden', `This board doesn't take requests from "${origin}".`)
        if (req.method !== 'GET' && !/^application\/json\b/i.test(req.headers['content-type'] ?? '')) throw new Failure('forbidden', 'A request from a sign-in is sent as application/json.')
        // Tokens and MCP are a token's business: one made by a sign-in would outlive it.
        // A schedule too: it goes on sending as them after they lose access, and only a token's revocation stops one.
        if (['tokenCreate', 'tokenList', 'tokenRevoke', 'joinList', 'joinApprove', 'joinDeny', 'mcp', 'scheduleCreate'].includes(route)) {
          throw new Failure('forbidden', 'This takes a token, and this request came through the sign-in.', { hint: 'Ask whoever runs the board.' })
        }
      }
      if (route === 'whoami' && req.method === 'GET') {
        const held = signedIn ? null : claimsOf(req)
        return send(res, 200, { ok: { principal: caller.principal, profile: caller.profile, can: caller.can ?? null, exp: held?.exp ?? null, ...(held?.sandbox ? { sandbox: true } : {}) } })
      }
      // Tokens are the board's own business, not a backend's: the key is here. None of these is a route a
      // sandbox's policy lets through, and a token held to channels, or made from another, can't use them.
      // One held to a profile speaks only as that profile, as it makes tokens only for it: it sees and stops
      // only that profile's tokens. Another's, the owner's among them, isn't there for it, as an unknown ID.
      if (route === 'tokenCreate' || route === 'tokenList' || route === 'tokenRevoke') {
        if (req.method !== 'POST') throw misuse('method_not_allowed', 'Board routes take POST.')
        const held = claimsOf(req)
        if (held.can || held.minted) throw new Failure('forbidden', "A token that is held to channels, or was made from another, can't manage tokens.", { hint: 'Ask whoever runs the board.' })
        // A run's token can't make one without its mark, through which what the run writes would go out unheld.
        if (held.jti && tokens.run!(held.jti)) throw new Failure('forbidden', "A run's token can't manage tokens.", { hint: 'Ask whoever runs the board.' })
        const [request] = ((await bodyOf(req)) as { args?: unknown[] }).args ?? []
        const visible = () => tokens.list(now()).filter((token) => held.profile === null || token.profile === held.profile)
        if (route === 'tokenList') return send(res, 200, { ok: { tokens: visible() } })
        if (route === 'tokenRevoke') {
          const id = (request as { id?: unknown } | undefined)?.id
          if (typeof id !== 'string' || (held.profile !== null && !visible().some((token) => token.id === id)) || !tokens.revoke(id)) throw new Failure('not_found', 'No such token.')
          // Revoked here, so its feeds end now rather than at their next check.
          feeds.revoked(id)
          return send(res, 200, { ok: { revoked: id } })
        }
        const asked = (request ?? {}) as MintRequest
        // Who holds the run's claim, read before the token is made: a run's token is made only by its holder.
        const run = runMarkOf(asked.run)
        const live = run && options.backend.liveClaim ? await options.backend.liveClaim(run.task) : null
        return send(res, 200, { ok: mintToken(options.key, tokens, { principal: held.sub, claims: held, run: held.jti ? tokens.run!(held.jti) : null, claimOf: () => live }, asked, now()) })
      }
      if (route === 'mcp' && options.mcp) {
        // A page in a browser can't hold a token, but refuse one that came from another site all the same.
        const origin = req.headers.origin
        if (origin !== undefined && origin !== 'null') {
          let from = ''
          try {
            from = new URL(origin).hostname.toLowerCase()
          } catch {
            // Not a URL: refused below.
          }
          if (from !== '127.0.0.1' && from !== 'localhost' && !extra.has(from)) throw new Failure('forbidden', `This board doesn't take MCP requests from "${origin}".`)
        }
        // One message per POST, answered in its response: there is no stream to open with GET.
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' })
          return res.end()
        }
        const message = await bodyOf(req)
        const header = (name: string) => {
          const value = req.headers[name]
          return Array.isArray(value) ? value.join(',') : value
        }
        const problem = options.mcpHeaders?.(message, header)
        if (problem) return send(res, problem.status, problem.body)
        // A client that closes the connection has given up on the request: what it was waiting for stops.
        const gaveUp = new AbortController()
        res.on('close', () => {
          if (!res.writableFinished) gaveUp.abort()
        })
        // A request answered with a stream (events/stream) becomes server-sent events at its first notification,
        // and its answer is the last event before the stream ends.
        let streaming = false
        const frame = (message: object) => res.write(`data: ${JSON.stringify(message)}\n\n`)
        const notify = (note: object) => {
          if (!streaming) {
            res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' })
            streaming = true
          }
          frame(note)
        }
        const response = await options.mcp(message, { token: (req.headers.authorization ?? '').slice(7), profile: caller.profile }, gaveUp.signal, notify)
        if (gaveUp.signal.aborted) return
        if (streaming) {
          if (response) frame(response)
          return res.end()
        }
        if (response === null) {
          res.writeHead(202)
          return res.end()
        }
        return send(res, 200, response)
      }
      // Answering a request to join makes a token, so it takes what making one takes. A token held to a
      // profile makes tokens only for that profile, so it sees and answers only requests under it: another's
      // is refused as a code with no request, before anything says whether it was answered.
      if (route === 'joinList' || route === 'joinApprove' || route === 'joinDeny') {
        if (req.method !== 'POST') throw misuse('method_not_allowed', 'Board routes take POST.')
        const held = claimsOf(req)
        if (held.can || held.minted) throw new Failure('forbidden', "A token that is held to channels, or was made from another, can't answer requests to join.", { hint: 'Ask whoever runs the board.' })
        if (held.jti && tokens.run!(held.jti)) throw new Failure('forbidden', "A run's token can't answer requests to join: the token it makes wouldn't carry the run's mark.", { hint: 'Ask whoever runs the board.' })
        const store = options.backend.joinStore?.()
        if (!store) throw new Failure('joins_closed', "This board doesn't keep requests to join.")
        const [request] = ((await bodyOf(req)) as { args?: unknown[] }).args ?? []
        const given = (request ?? {}) as { code?: unknown; can?: Record<string, string[]>; ttl?: unknown; noSync?: unknown }
        const visible = () => store.list().filter((join) => held.profile === null || join.profile === held.profile)
        if (route === 'joinList') return send(res, 200, { ok: { joins: visible() } })
        if (typeof given.code !== 'string') throw misuse('invalid_code', 'Say which request: its code.')
        if (held.profile !== null) {
          const code = normalCode(given.code)
          if (!visible().some((join) => join.code === code)) throw new Failure('unknown_join', `No request is waiting under ${given.code}.`, { hint: 'A request lasts 15 minutes: ask again.' })
        }
        if (route === 'joinDeny') return send(res, 200, { ok: { join: store.answer(given.code, null) } })
        const join = store.pending(given.code)
        const made = mintToken(options.key, tokens, { principal: held.sub, claims: held, run: held.jti ? tokens.run!(held.jti) : null }, { profile: join.profile, can: given.can ?? {}, ttl: Number(given.ttl), ...(given.noSync === true ? { noSync: true } : {}) }, now())
        return send(res, 200, { ok: { join: store.answer(join.code, made.token), record: made.record } })
      }
      if (route === 'feed' && req.method === 'GET') {
        // Listened for before anything is awaited: a client that leaves while the feed is opening ends it too.
        let open = true
        let feed: ReturnType<typeof feeds.open> | null = null
        req.on('close', () => {
          open = false
          if (feed) feeds.close(feed)
        })
        // A live feed: every matching event after a cursor, as it happens. `id:` is the cursor to come back with.
        const filter: Record<string, unknown> = {}
        for (const key of ['channel', 'by', 'mentions', 'text'] as const) if (url.searchParams.get(key)) filter[key] = url.searchParams.get(key)
        if (url.searchParams.get('re')) filter.re = Number(url.searchParams.get('re'))
        if (url.searchParams.getAll('label').length) filter.labels = url.searchParams.getAll('label')
        if (url.searchParams.getAll('type').length) filter.types = url.searchParams.getAll('type')
        if (url.searchParams.get('root') === 'true') filter.root = true
        if (url.searchParams.getAll('kind').length) filter.kinds = url.searchParams.getAll('kind')
        const resume = req.headers['last-event-id'] ?? url.searchParams.get('after')
        const last = await options.backend.head(caller)
        let after = resume !== null && resume !== undefined && /^\d+$/.test(String(resume)) ? Number(resume) : last
        // A reader that comes back with a cursor past the last event would be skipped past whatever is written next.
        if (after > last) throw cursorAhead(after, last)
        // Checked once before the stream opens, so a bad filter is an error and not an empty feed.
        await options.backend.events(caller, { after, filter, limit: 1 })
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' })
        if (!open) return res.end()
        res.write(`: connected\n\n`)
        // It reads when something was appended past it, and checks its caller on a timer: see feedHub.
        const watching = feeds.open(caller.token ?? null, after)
        feed = watching
        let quiet = 0
        let reader = caller
        try {
          while (open) {
            await feeds.wait(watching)
            if (!open || watching.done) break
            if (watching.check) {
              watching.check = false
              // A feed ends when its token is revoked or runs out, found at this check.
              try {
                if (signedIn) {
                  // Asked again at each check, as a token is: a feed ends when its person signs out, and reads with what they may do now.
                  const fresh = await signIn(req, url)
                  if (fresh.principal !== caller.principal || fresh.profile !== caller.profile) break
                  reader = fresh
                } else claimsOf(req)
              } catch {
                break
              }
              // A comment now and then keeps a quiet connection from being closed by whatever sits between.
              if (++quiet % 4 === 0) res.write(`: ${after}\n\n`)
            }
            if (watching.data) {
              watching.data = false
              // Checked before every read, not only on the timer: a token that ran out, or was revoked by another
              // process, reads nothing more, however soon a write wakes it. A sign-in is asked on the timer.
              if (!signedIn) {
                try {
                  claimsOf(req)
                } catch {
                  break
                }
              }
              const page = await options.backend.events(reader, { after, filter, limit: FEED_PAGE })
              after = watching.after = page.cursor
              // Written without waiting for a slow reader to drain: what it hasn't read yet is held in memory, unbounded.
              for (const event of page.events) res.write(`id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
              if (page.events.length) quiet = 0
              // A full page means there may be more: it reads on.
              if (page.events.length === FEED_PAGE) watching.data = true
            }
          }
        } finally {
          feeds.close(watching)
        }
        res.end()
        return
      }
      if (!ALLOWED.has(route)) throw new Failure('not_found', 'No such route.')
      if (req.method !== 'POST') throw misuse('method_not_allowed', 'Board routes take POST.')
      const body = (await bodyOf(req)) as { args?: unknown[] }
      const args = Array.isArray(body.args) ? body.args : []
      // A process ID is checked on this machine, and the caller's process is on another: one sent over HTTP
      // could only ever name a process here, and keep a lapsed claim alive by it.
      // Wherever one rides in a request: a claim, or a task made already claimed.
      withoutPids(args)
      const result = await (options.backend[route as (typeof ROUTES)[number]] as (caller: Caller, ...rest: unknown[]) => Promise<unknown>)(caller, ...args)
      send(res, 200, { ok: result === undefined ? null : result })
    } catch (error) {
      if (error instanceof Failure) {
        // Why, where the caller is told only what: for the owner, in the board's output, never in the answer.
        if (error.cause instanceof Error) options.log?.(`error  ${req.method} ${(req.url ?? '').split('?')[0]}: ${error.reason}: ${error.cause.message}`)
        const wait = error.reason === 'rate_limited' ? error.data?.retryAfter : undefined
        return send(res, statusOf(error), { error: error.toJSON(), exit: error.exit }, wait === undefined ? {} : { 'retry-after': String(wait) })
      }
      // Not the board's own answer: a bug, or the machine's (a full disk, a file it can't open). What it says can
      // name paths and users on this machine, so it goes to the owner, in the board's output, and not to the caller.
      options.log?.(`error  ${req.method} ${(req.url ?? '').split('?')[0]}: ${error instanceof Error ? error.message : String(error)}`)
      send(res, 500, { error: { reason: 'internal', message: 'The board failed to answer. Whoever runs it can see why in its output.' }, exit: 1 })
    }
  }
}

/** Whether an address to listen on is this machine only. */
export const isLoopback = (host: string) => host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'

export function listen(options: ServeOptions & { port?: number; host?: string }): Promise<{ server: Server; url: string; close(): Promise<void> }> {
  const host = options.host ?? '127.0.0.1'
  // Listening beyond this machine without naming the hosts it answers for would refuse every request but
  // its own; worse, it would mean whoever set it up hasn't thought about which name the board is reached by.
  if (!isLoopback(host) && (options.hosts ?? []).length === 0) {
    throw misuse('allow_host_required', `Listening on ${host} needs the name the board is reached by: pass --allow-host.`)
  }
  // How this process reaches itself: loopback when it listens everywhere, or the one address it listens on.
  const self = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
  const hosts = isLoopback(self) ? options.hosts : [...(options.hosts ?? []), self]
  const server = createServer(createHandler({ ...options, ...(hosts ? { hosts } : {}) }))
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port ?? 0, host, () => {
      const address = server.address() as { port: number }
      resolve({
        server,
        url: `http://${self}:${address.port}${MOUNT}`,
        close: () => new Promise((done) => { server.closeAllConnections?.(); server.close(() => done()) }),
      })
    })
  })
}
