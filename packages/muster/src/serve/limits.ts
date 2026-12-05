import { BlockList, isIP } from 'node:net'
import { misuse } from '../failure.ts'

/**
 * What one client may do on the routes that take no token. Anyone who can reach the board can call them, so each
 * address gets an allowance on each: `burst` at once, and one more every `every` milliseconds. Asking to join
 * spends it on every request, since each one takes a place in a list all askers share. Picking up an answer,
 * signing in as a workload and a delivery to an inbound webhook spend it only on a refusal, so a client whose
 * allowance is used up still gets in with a good request. Kept in memory: a restart gives every address its full
 * allowance again.
 */
export type Limit = { burst: number; every: number }

export const LIMITS = {
  // Every request. A request waits 15 minutes, so one address has at most 10 waiting, half of `JOINS_MAX`: it
  // can't fill the list and keep everyone else from asking.
  joinAsk: { burst: 5, every: 180_000 },
  // A pickup is refused for a code or secret that isn't one. The agent that asked holds both, and is never refused.
  joinPoll: { burst: 20, every: 3_000 },
  // A platform's token is refused when it isn't one this board takes. A job's own is taken.
  tokenExchange: { burst: 20, every: 3_000 },
  // An inbound webhook is refused for a name the board doesn't have, a body too large, or a signature that isn't
  // the webhook's. A delivery the board takes is never refused for the allowance.
  inbound: { burst: 20, every: 3_000 },
} as const satisfies Record<string, Limit>

export type LimitedRoute = keyof typeof LIMITS

/** How many clients the board keeps an allowance for. Past it, the one heard from longest ago is forgotten. */
export const CLIENTS_MAX = 10_000
/** How often, in milliseconds of the board's clock, allowances that have filled up again are forgotten. */
const SWEEP = 10_000

/**
 * Who a request is from, for its allowance: the address its connection came from. IPv4 as it is, IPv4 written as
 * IPv6 as IPv4, and IPv6 by its first 64 bits, since one machine is given at least that many addresses. Null for a
 * request with no connection of its own, as `team.fetch` hands one: the web server in front knows who sent it.
 */
export function clientOf(address: string | undefined): string | null {
  if (!address) return null
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address)
  if (mapped) return mapped[1]!
  if (!address.includes(':')) return address
  const plain = address.replace(/%.*$/, '').toLowerCase()
  const [head = '', tail] = plain.split('::') as [string, string | undefined]
  const groups = (part: string) => (part ? part.split(':').flatMap((group) => (group.includes('.') ? ['0', '0'] : [group])) : [])
  const before = groups(head)
  const after = tail === undefined ? [] : groups(tail)
  const full = [...before, ...Array.from({ length: Math.max(0, 8 - before.length - after.length) }, () => '0'), ...after]
  return `${full.slice(0, 4).map((group) => Number.parseInt(group, 16).toString(16)).join(':')}::/64`
}

/**
 * An address as one family writes it, with what a proxy or a socket adds taken off: brackets, a port, an IPv6
 * zone. IPv4 written as IPv6, dotted or in hex, is IPv4, so a rule and an address written either way match. Null
 * for anything that isn't an address.
 */
function plainAddress(raw: string): { address: string; family: 'ipv4' | 'ipv6' } | null {
  let text = raw.trim()
  const bracketed = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(text)
  if (bracketed) text = bracketed[1]!
  else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d{1,5}$/.test(text)) text = text.slice(0, text.lastIndexOf(':'))
  text = text.replace(/%[\w.-]+$/, '')
  const family = isIP(text)
  if (family === 4) return { address: text, family: 'ipv4' }
  if (family !== 6) return null
  // The URL parser writes IPv6 one way: lower case, zeros compressed, IPv4 inside it as two hex groups.
  const address = new URL(`http://[${text}]/`).hostname.slice(1, -1)
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(address)
  if (!mapped) return { address, family: 'ipv6' }
  const [high, low] = [Number.parseInt(mapped[1]!, 16), Number.parseInt(mapped[2]!, 16)]
  return { address: [high >> 8, high & 255, low >> 8, low & 255].join('.'), family: 'ipv4' }
}

/** Which addresses the owner trusts to say, in `X-Forwarded-For`, who a request is from. */
type Proxies = { trusts(address: string): boolean; readonly size: number }

/**
 * The reverse proxies the owner names (`--trust-proxy`, `MUSTER_TRUST_PROXIES`): addresses, or ranges as
 * `<address>/<bits>`. Anything else is refused before the board listens, and so is a range of every address,
 * which would let each client name the allowance it spends.
 */
export function trustProxies(entries: readonly string[]): Proxies {
  const list = new BlockList()
  let size = 0
  for (const entry of entries.map((each) => each.trim()).filter(Boolean)) {
    const refused = (why: string) => misuse('invalid_proxy', `"${entry}" isn't a proxy to trust: ${why}.`, 'Name each proxy by its address, such as 10.0.0.5, or a range, such as 10.0.0.0/8 or fd00::/8.')
    const [head = '', bits, extra] = entry.split('/')
    if (extra !== undefined) throw refused('it has more than one "/"')
    const plain = plainAddress(head)
    if (!plain || /[[\]]/.test(head) || /^\d+(?:\.\d+){3}:/.test(head)) throw refused('it is not an IP address')
    const widest = plain.family === 'ipv4' ? 32 : 128
    let prefix = widest
    if (bits !== undefined) {
      if (!/^\d{1,3}$/.test(bits)) throw refused('what follows "/" is not a number of bits')
      prefix = Number(bits)
      // A range written as IPv6 around IPv4 is the IPv4 range it covers, as the addresses it is checked against are.
      if (plain.family === 'ipv4' && isIP(head.replace(/%.*$/, '')) === 6) {
        if (prefix < 96) throw refused('a range of IPv4 written as IPv6 needs at least 96 bits: write it as IPv4')
        prefix -= 96
      }
      if (prefix > widest) throw refused(`an ${plain.family === 'ipv4' ? 'IPv4' : 'IPv6'} range has at most ${widest} bits`)
    }
    if (prefix === 0) throw misuse('invalid_proxy', `"${entry}" trusts every address: any client could name itself anyone, and spend whichever allowance it liked.`, 'Name only the addresses your proxies connect from.')
    list.addSubnet(plain.address, prefix, plain.family)
    size++
  }
  return {
    trusts(address) {
      const plain = plainAddress(address)
      return plain !== null && list.check(plain.address, plain.family)
    },
    size,
  }
}

/**
 * The address a request is from, for its allowance. The socket's peer, unless the owner trusts that peer as a
 * proxy: then `X-Forwarded-For` is read right to left, past every proxy the owner trusts, and the first address
 * that isn't one is the client. What a client wrote itself sits to the left of what its proxy added, so it is
 * never reached. An entry that isn't an address stops the walk at the proxy that passed it on, which is then
 * the client: garbage buys nothing an honest request wouldn't. Every hop trusted: the furthest one.
 */
export function addressOf(peer: string | undefined, forwarded: string | readonly string[] | undefined, proxies: Proxies | null): string | undefined {
  if (!peer || !proxies?.size) return peer
  const trusted = plainAddress(peer)
  if (!trusted || !proxies.trusts(trusted.address)) return peer
  let client = trusted.address
  if (forwarded === undefined) return client
  const hops = (typeof forwarded === 'string' ? forwarded : forwarded.join(',')).split(',')
  for (let i = hops.length - 1; i >= 0; i--) {
    const hop = plainAddress(hops[i]!)
    if (!hop) break
    client = hop.address
    if (!proxies.trusts(client)) break
  }
  return client
}

type Bucket = { route: LimitedRoute; left: number; at: number }

/**
 * Each client's allowance on each limited route. Nothing runs on a timer: a request tops its bucket up for the
 * time that passed, and now and then a request forgets the buckets that are full again, which a new one would be.
 */
export function limiter(options: { now: () => number; max?: number }) {
  const max = options.max ?? CLIENTS_MAX
  const buckets = new Map<string, Bucket>()
  let swept = options.now()
  const fill = (bucket: Bucket, at: number) => Math.min(LIMITS[bucket.route].burst, bucket.left + Math.max(0, at - bucket.at) / LIMITS[bucket.route].every)
  return {
    /** Takes one from `client`'s allowance on `route`: 0 when there was one, or the milliseconds until there is. */
    take(route: LimitedRoute, client: string): number {
      const at = options.now()
      if (at - swept >= SWEEP || at < swept) {
        swept = at
        for (const [key, bucket] of buckets) if (fill(bucket, at) >= LIMITS[bucket.route].burst) buckets.delete(key)
      }
      const key = `${route} ${client}`
      const found = buckets.get(key)
      const left = found ? fill(found, at) : LIMITS[route].burst
      // Taken out and put back, so the map's order is the order clients were last heard from.
      buckets.delete(key)
      if (left < 1) {
        buckets.set(key, { route, left, at })
        return Math.ceil((1 - left) * LIMITS[route].every)
      }
      while (buckets.size >= max) buckets.delete(buckets.keys().next().value!)
      buckets.set(key, { route, left: left - 1, at })
      return 0
    },
    /** How many allowances it holds. */
    get size() {
      return buckets.size
    },
  }
}
