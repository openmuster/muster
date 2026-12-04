/**
 * How fast one client may call the routes that take no token. Anyone who can reach the board can call them, so
 * each address gets an allowance: `burst` requests at once, and one more every `every` milliseconds. Kept in
 * memory: a restart gives every address its full allowance again.
 */
export type Limit = { burst: number; every: number }

export const LIMITS = {
  // `JOINS_MAX` caps what waits in all. One address asks 10 at once, then one a minute.
  joinAsk: { burst: 10, every: 60_000 },
  // `mu join` asks every 2 seconds for up to 15 minutes. Behind a proxy all of them share one address, and 20
  // waiting at once ask 10 times a second: this is twice that.
  joinPoll: { burst: 60, every: 50 },
  // A job signs in once. One workload holds 50 board tokens at most, so a matrix that big signs in at once.
  tokenExchange: { burst: 60, every: 500 },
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
    /** Takes one request from `client`'s allowance on `route`: 0 when it may go ahead, or the milliseconds until it may. */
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
