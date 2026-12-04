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
