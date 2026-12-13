import { AsyncLocalStorage } from 'node:async_hooks'
import { Failure } from '../failure.ts'
import { keepSecret } from '../config/redact.ts'
import type { Caller } from '../model.ts'
import { ROUTES } from '../serve/server.ts'
import type { MintRequest, TokenRecord } from '../serve/tokens.ts'
import type { JoinRecord } from '../serve/joins.ts'
import type { Backend } from './types.ts'

export type HttpOptions = {
  /** The board's URL, as `mu serve` prints it: `http://127.0.0.1:4100/api/board`. */
  url: string | Promise<string>
  token: string
  fetch?: typeof fetch
  /** What a redirect does. Default `error`: what a request carries is for the board's own URL, and nowhere a redirect points. */
  redirect?: 'follow' | 'error'
  /**
   * Lets a token cross plain http to a host that isn't this machine. Only for a network that is private
   * some other way, such as a tailnet: anywhere else, whoever is on the path reads the token. `false`
   * says it never may, whatever the caller's environment says: a job's own token, on its way to be exchanged.
   */
  insecure?: boolean
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])

/** Refuses a board URL a token would cross in the clear: anything but https, or plain http to this machine. */
export function secureUrl(url: string, what: string, insecure?: boolean): void {
  let parsed: URL | null = null
  try {
    parsed = new URL(url)
  } catch {
    // Refused below.
  }
  if (parsed?.protocol === 'https:' || (parsed?.protocol === 'http:' && (insecure === true || LOOPBACK.has(parsed.hostname)))) return
  throw new Failure('insecure_url', `${what} goes over https: ${url} isn't.`, { exit: 2, hint: insecure === false ? 'Plain http is only for this machine.' : 'Plain http is only for this machine. On a network that is private some other way, such as a tailnet, set MUSTER_INSECURE_HTTP=1.' })
}

/** The signal that ends the requests made inside `bounded`, whichever board they go to. */
const requestSignal = new AsyncLocalStorage<AbortSignal>()

/**
 * Runs `work` with every request it makes to a board at a URL ended when `signal` aborts: the request itself, not only the wait
 * for it, so nothing is left open to keep the process alive. A board in a file answers in this process and takes no signal.
 */
export const bounded = <T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> => requestSignal.run(signal, work)

/** A board at a URL, answered by a `mu serve`. The token says who you are and what you may do. */
export function http(options: HttpOptions): Backend {
  // The token is a secret this process holds: an agent it starts may print it, and its log must not keep it.
  keepSecret(options.token)
  const doFetch = options.fetch ?? fetch
  let shown = typeof options.url === 'string' ? options.url : '(starting)'
  const base = async () => (shown = (await options.url).replace(/\/$/, ''))

  async function call(route: string, caller: Caller | { profile: string | null }, init: { method: 'GET' | 'POST'; args?: unknown[] }): Promise<unknown> {
    const to = await base()
    // Checked before anything is sent: the token, and what a board answers a request to join with.
    secureUrl(to, 'A token for a board', options.insecure)
    let response: Response
    try {
      response = await doFetch(`${to}/${route}`, {
        method: init.method,
        redirect: options.redirect ?? 'error',
        ...(requestSignal.getStore() ? { signal: requestSignal.getStore()! } : {}),
        headers: {
          // Synchronous clone setup can outlast the local server’s idle timeout. Avoid stale sockets without replaying writes.
          ...(to.startsWith("http://127.0.0.1:") ? { connection: "close" } : {}),
          // Asking to join is the one thing done with no token yet.
          ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
          ...(caller.profile ? { 'x-muster-profile': caller.profile } : {}),
          // What woke the run making this request: the server stamps what it writes with one more hop.
          ...('cause' in caller && caller.cause ? { 'x-muster-cause': caller.cause } : {}),
          // What client the caller says it is: noted beside its presence, never checked or acted on.
          ...('client' in caller && caller.client ? { 'x-muster-client': caller.client.name, 'x-muster-client-source': caller.client.source } : {}),
          ...(init.method === 'POST' ? { 'content-type': 'application/json' } : {}),
        },
        ...(init.method === 'POST' ? { body: JSON.stringify({ args: init.args ?? [] }) } : {}),
      })
    } catch (error) {
      throw new Failure('network_error', `Couldn't reach the board at ${shown}.`, { hint: String((error as Error).cause ?? (error as Error).message) })
    }
    let body: { ok?: unknown; error?: { reason: string; message: string; hint?: string; next?: string[]; data?: Record<string, unknown> }; exit?: 1 | 2 }
    try {
      body = (await response.json()) as typeof body
    } catch {
      throw new Failure('bad_answer', `The board at ${shown} answered ${response.status} with something that isn't JSON.`)
    }
    if (body.error) {
      throw new Failure(body.error.reason, body.error.message, {
        ...(body.error.hint ? { hint: body.error.hint } : {}),
        ...(body.error.next ? { next: body.error.next } : {}),
        ...(body.error.data ? { data: body.error.data } : {}),
        exit: body.exit ?? 1,
      })
    }
    return body.ok
  }

  const post = (route: string, request: unknown) => call(route, { profile: null }, { method: 'POST', args: [request] })

  const backend = {
    kind: 'http',
    get where() {
      return shown
    },
    async self(profile: string | null) {
      return (await call('whoami', { profile }, { method: 'GET' })) as Caller
    },
    tokens: {
      create: (request: MintRequest) => post('tokenCreate', request) as Promise<{ token: string; record: TokenRecord }>,
      list: () => post('tokenList', {}) as Promise<{ tokens: TokenRecord[] }>,
      revoke: (request: { id: string }) => post('tokenRevoke', request) as Promise<{ revoked: string }>,
      exchange: (request: { token: string }) => post('tokenExchange', request) as Promise<{ token: string; record: TokenRecord; trust: string }>,
    },
    joins: {
      ask: (request: { profile: string; note?: string }) => post('joinAsk', request) as Promise<{ code: string; secret: string; expires: number }>,
      poll: (request: { code: string; secret: string }) => post('joinPoll', request) as Promise<{ state: 'pending' } | { state: 'approved'; token: string } | { state: 'denied' }>,
      list: () => post('joinList', {}) as Promise<{ joins: JoinRecord[] }>,
      approve: (request: { code: string; can: Record<string, string[]>; ttl: number; noSync?: boolean }) => post('joinApprove', request) as Promise<{ join: JoinRecord; record: TokenRecord }>,
      deny: (request: { code: string }) => post('joinDeny', request) as Promise<{ join: JoinRecord }>,
    },
    scheduleTick: async () => {
      throw new Failure('forbidden', 'The board itself sends what is due.')
    },
    syncReceive: async () => ({ status: 404, body: 'the board itself takes webhooks' }),
    syncTick: async () => ({ imported: 0, delivered: 0, failed: 0 }),
    backup: async () => {
      throw new Failure('forbidden', 'A backup is made on the machine the board is on.')
    },
    compact: async () => {
      throw new Failure('forbidden', 'A board is compacted on the machine the board is on.')
    },
    cursors: async () => {
      throw new Failure('forbidden', "A board's cursors are listed on the machine the board is on.")
    },
    dropCursor: async () => {
      throw new Failure('forbidden', "A board's cursors are dropped on the machine the board is on.")
    },
    close() {},
  } as Record<string, unknown>
  for (const route of ROUTES) backend[route] = (caller: Caller, ...args: unknown[]) => call(route, caller, { method: 'POST', args })
  return backend as unknown as Backend
}
