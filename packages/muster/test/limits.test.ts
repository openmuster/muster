import { randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { describe, expect, it } from 'vitest'
import { file, listen } from '../src/index.ts'
import { createHandler } from '../src/serve/server.ts'
import { clientOf, LIMITS, limiter, trustProxies } from '../src/serve/limits.ts'
import { cli, cliStart, clock, tempDir } from './helpers.ts'

const OIDC = [{ name: 'ci', issuer: 'https://issuer.example', audience: 'https://board.example', sub: 'repo:acme/api:ref:refs/heads/main', as: 'ci', can: { 'ci/': ['read' as const] }, ttl: 900 }]

/** What each route that takes no token is refused for. */
const REFUSED = {
  joinAsk: { args: [{ profile: 'Not A Name!' }] },
  joinPoll: { args: [{ code: 'K7Q4-M2XD', secret: 'guessed' }] },
  tokenExchange: { args: [{ token: 'not-a-token' }] },
} as const

async function served() {
  const time = clock()
  const backend = file({ memory: true, principal: 'local:user:ada', now: time.now })
  const serving = await listen({ backend, key: randomBytes(32), now: () => time.now().getTime(), allowJoins: true, oidc: OIDC })
  const send = (route: string, body: object) => fetch(`${serving.url}/${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return { time, serving, send }
}

describe('the routes that take no token limit how often one address is refused', () => {
  for (const [route, body] of Object.entries(REFUSED) as [keyof typeof REFUSED, object][]) {
    it(`${route}: a refusal past the allowance is 429 with Retry-After, and is answered again once that has passed`, async () => {
      const { time, serving, send } = await served()
      const { burst, every } = LIMITS[route]
      const answered = (await send(route, body)).status
      expect(answered).not.toBe(429)
      for (let i = 1; i < burst; i++) expect((await send(route, body)).status).toBe(answered)
      const refused = await send(route, body)
      const wait = Math.ceil(every / 1000)
      expect([refused.status, refused.headers.get('retry-after')]).toEqual([429, String(wait)])
      expect(await refused.json()).toEqual({ error: { reason: 'rate_limited', message: expect.any(String), hint: expect.any(String), data: { retryAfter: wait } }, exit: 1 })
      // Not a millisecond sooner, then one more.
      time.advance(every - 1)
      expect((await send(route, body)).status).toBe(429)
      time.advance(1)
      expect((await send(route, body)).status).toBe(answered)
      expect((await send(route, body)).status).toBe(429)
      await serving.close()
    })
  }

  it('every request to join counts, the ones the board answers too', async () => {
    const { serving, send } = await served()
    for (let i = 0; i < LIMITS.joinAsk.burst; i++) expect((await send('joinAsk', { args: [{ profile: `agent-${i}` }] })).status).toBe(200)
    expect((await send('joinAsk', { args: [{ profile: 'one-more' }] })).status).toBe(429)
    await serving.close()
  })

  it('an address that used up its refusals still picks up the answer with its code and secret', async () => {
    const { serving, send } = await served()
    const asked = await send('joinAsk', { args: [{ profile: 'fixer' }] })
    const { code, secret } = (await asked.json()).ok
    for (let i = 0; i <= LIMITS.joinPoll.burst; i++) await send('joinPoll', REFUSED.joinPoll)
    expect((await send('joinPoll', REFUSED.joinPoll)).status).toBe(429)
    const polled = await send('joinPoll', { args: [{ code, secret }] })
    expect([polled.status, (await polled.json()).ok]).toEqual([200, { state: 'pending' }])
    await serving.close()
  })

  /** The handler `mu serve` runs, answering a request to join from `address`, as a socket would say it. */
  function handlerFrom(options: { proxies?: string[] } = {}) {
    const time = clock()
    const backend = file({ memory: true, principal: 'local:user:ada', now: time.now })
    const handle = createHandler({ backend, key: randomBytes(32), now: () => time.now().getTime(), allowJoins: true, ...options })
    return Object.assign(async (address: string | undefined, profile = 'Not A Name!', forwarded?: string | string[]) => {
      const text = JSON.stringify({ args: [{ profile }] })
      const req = {
        method: 'POST',
        url: '/api/board/joinAsk',
        headers: { host: '127.0.0.1', 'content-type': 'application/json', ...(forwarded === undefined ? {} : { 'x-forwarded-for': forwarded }) },
        ...(address === undefined ? {} : { socket: { remoteAddress: address } }),
        async *[Symbol.asyncIterator]() {
          yield Buffer.from(text)
        },
      }
      let status = 0
      const res = { writeHead: (given: number) => ((status = given), res), end: () => res, write: () => true, on: () => res }
      await handle(req as unknown as IncomingMessage, res as unknown as ServerResponse)
      return status
    }, { time })
  }

  it('another address has an allowance of its own', async () => {
    const from = handlerFrom()
    for (let i = 0; i < LIMITS.joinAsk.burst; i++) expect(await from('203.0.113.7')).toBe(400)
    expect(await from('203.0.113.7')).toBe(429)
    // The same address written as IPv6 is the same client.
    expect(await from('::ffff:203.0.113.7')).toBe(429)
    expect(await from('203.0.113.8')).toBe(400)
    expect(await from('203.0.113.7', 'fixer')).toBe(429)
    expect(await from('203.0.113.8', 'fixer')).toBe(200)
  })

  it('one address that keeps asking to join never fills the list for everyone else', async () => {
    const from = handlerFrom()
    const answers: number[] = []
    // Every 30 seconds for an hour: past the 15 minutes a request waits, so the list is as full as this address can make it.
    for (let i = 0; i < 120; i++) {
      answers.push(await from('203.0.113.7', `agent-${i}`))
      from.time.advance(30_000)
    }
    expect(answers.filter((status) => status === 200).length).toBeGreaterThan(LIMITS.joinAsk.burst)
    expect(answers).toContain(429)
    expect(answers).not.toContain(409)
    expect(await from('198.51.100.9', 'someone-else')).toBe(200)
  })

  it('IPv6 is limited by /64, since one machine is given at least that many addresses', async () => {
    const from = handlerFrom()
    for (let i = 0; i < LIMITS.joinAsk.burst; i++) expect(await from(`2001:db8:1:2::${i + 1}`)).toBe(400)
    expect(await from('2001:db8:1:2:ffff:ffff:ffff:ffff')).toBe(429)
    expect(await from('2001:db8:1:3::1')).toBe(400)
  })

  it('a request with no address, as team.fetch hands it, is not limited', async () => {
    const from = handlerFrom()
    for (let i = 0; i < LIMITS.joinAsk.burst * 3; i++) expect(await from(undefined)).toBe(400)
  })

  describe('behind a proxy the owner trusts', () => {
    const PROXY = '10.0.0.5'
    /** Uses up the allowance of whoever `forwarded` names through `peer`, and says whether the next one is refused. */
    async function spent(from: ReturnType<typeof handlerFrom>, peer: string, forwarded?: string | string[]) {
      for (let i = 0; i < LIMITS.joinAsk.burst; i++) expect(await from(peer, 'Not A Name!', forwarded)).toBe(400)
      return (await from(peer, 'Not A Name!', forwarded)) === 429
    }

    it('with no proxy trusted, X-Forwarded-For is ignored: a client can not name itself someone new', async () => {
      const from = handlerFrom()
      expect(await spent(from, '203.0.113.7', '198.51.100.1')).toBe(true)
      expect(await from('203.0.113.7', 'Not A Name!', '198.51.100.2')).toBe(429)
      expect(await from('203.0.113.7', 'Not A Name!')).toBe(429)
    })

    it('a header from a peer that is not trusted is ignored, even with other proxies trusted', async () => {
      const from = handlerFrom({ proxies: [PROXY, '192.168.0.0/16'] })
      expect(await spent(from, '203.0.113.7', '198.51.100.1')).toBe(true)
      // A spoofed header naming another client, or a trusted proxy, gets no fresh allowance.
      expect(await from('203.0.113.7', 'Not A Name!', '198.51.100.2')).toBe(429)
      expect(await from('203.0.113.7', 'Not A Name!', PROXY)).toBe(429)
    })

    it("a trusted proxy's clients each get an allowance of their own, and the proxy's own requests one more", async () => {
      const from = handlerFrom({ proxies: [PROXY] })
      expect(await spent(from, PROXY, '198.51.100.1')).toBe(true)
      expect(await from(PROXY, 'Not A Name!', '198.51.100.2')).toBe(400)
      // The proxy asking for itself, with no header, is its own client.
      expect(await from(PROXY, 'Not A Name!')).toBe(400)
      // The same client written as IPv6 is the same client.
      expect(await from(PROXY, 'Not A Name!', '::ffff:198.51.100.1')).toBe(429)
      expect(await from(PROXY, 'Not A Name!', '::ffff:c633:6401')).toBe(429)
    })

    it('reads the header right to left: what a client wrote to the left of what the proxy added gets it nothing', async () => {
      const from = handlerFrom({ proxies: [PROXY] })
      expect(await spent(from, PROXY, '1.1.1.1, 198.51.100.1')).toBe(true)
      for (let i = 0; i < 10; i++) expect(await from(PROXY, 'Not A Name!', `192.0.2.${i}, 198.51.100.1`)).toBe(429)
      // A header given twice is read as one list, the later one to the right.
      expect(await from(PROXY, 'Not A Name!', ['192.0.2.77', '198.51.100.1'])).toBe(429)
    })

    it('walks past every trusted hop, and stops at the first address it does not trust', async () => {
      const from = handlerFrom({ proxies: [PROXY, '172.16.0.0/12'] })
      // client, then an edge proxy, then an inner one: the client is the first one from the right not trusted.
      expect(await spent(from, PROXY, '198.51.100.1, 172.16.4.4, 172.20.0.9')).toBe(true)
      expect(await from(PROXY, 'Not A Name!', '6.6.6.6, 198.51.100.1, 172.16.4.4, 172.20.0.9')).toBe(429)
      expect(await from(PROXY, 'Not A Name!', '198.51.100.1')).toBe(429)
      expect(await from(PROXY, 'Not A Name!', '198.51.100.2, 172.16.4.4')).toBe(400)
      // Every hop trusted: the one furthest away is the client.
      expect(await spent(from, PROXY, '172.16.9.9, 172.20.0.9')).toBe(true)
      expect(await from(PROXY, 'Not A Name!', '172.16.9.9')).toBe(429)
    })

    it('a malformed entry stops the walk at the hop that wrote it, so garbage never buys a fresh allowance', async () => {
      const from = handlerFrom({ proxies: [PROXY] })
      // Garbage counts against the proxy that passed it on, as if it sent no header.
      expect(await spent(from, PROXY, 'not-an-address')).toBe(true)
      for (const garbage of ['also garbage', '', ' , ', '999.1.1.1', 'unknown', '198.51.100.1, ', '198.51.100.1,,', '2001:db8::zz', 'example.com']) {
        expect([garbage, await from(PROXY, 'Not A Name!', garbage)]).toEqual([garbage, 429])
      }
      expect(await from(PROXY, 'Not A Name!')).toBe(429)
      // An address with a port, as some proxies write it, is the address.
      expect(await from(PROXY, 'Not A Name!', '198.51.100.1:51234')).toBe(400)
      expect(await from(PROXY, 'Not A Name!', '[2001:db8:5::1]:443')).toBe(400)
    })

    it('matches IPv6 ranges, and IPv4 written inside IPv6 either way round', async () => {
      const from = handlerFrom({ proxies: ['fd00::/8', '10.0.0.0/8', '::ffff:192.168.7.1'] })
      // An IPv6 proxy, and IPv6 clients by their /64.
      expect(await spent(from, 'fd12::1', '2001:db8:1:2::1')).toBe(true)
      expect(await from('fd12::1', 'Not A Name!', '2001:db8:1:2::ffff')).toBe(429)
      expect(await from('fd12::1', 'Not A Name!', '2001:db8:1:3::1')).toBe(400)
      // A server listening on :: sees an IPv4 proxy as ::ffff:10.0.0.5, dotted or not: an IPv4 range trusts it.
      expect(await spent(from, '::ffff:10.0.0.5', '198.51.100.40')).toBe(true)
      expect(await from('::ffff:a00:5', 'Not A Name!', '198.51.100.41')).toBe(400)
      expect(await from('::ffff:a00:5', 'Not A Name!', '198.51.100.40')).toBe(429)
      // A rule written inside IPv6 trusts the plain IPv4 address, and nothing beside it.
      expect(await spent(from, '192.168.7.1', '198.51.100.42')).toBe(true)
      expect(await from('192.168.7.1', 'Not A Name!', '198.51.100.43')).toBe(400)
      expect(await spent(from, '192.168.7.2', '198.51.100.44')).toBe(true)
      expect(await from('192.168.7.2', 'Not A Name!', '198.51.100.45')).toBe(429)
      // A scoped link-local proxy.
      const scoped = handlerFrom({ proxies: ['fe80::1'] })
      expect(await spent(scoped, 'fe80::1%en0', '198.51.100.50')).toBe(true)
      expect(await scoped('fe80::1%en0', 'Not A Name!', '198.51.100.51')).toBe(400)
    })

    it('a request with no address stays unlimited with proxies trusted', async () => {
      const from = handlerFrom({ proxies: [PROXY] })
      for (let i = 0; i < LIMITS.joinAsk.burst * 3; i++) expect(await from(undefined, 'Not A Name!', '198.51.100.1')).toBe(400)
    })
  })
})

describe('the proxies an owner trusts', () => {
  it('are addresses or ranges, IPv4 or IPv6, and anything else is refused before the board listens', () => {
    expect(trustProxies(['10.0.0.1', ' 10.0.0.0/8 ', '2001:db8::/32', '::1', '::ffff:10.1.0.0/112', '']).size).toBe(5)
    for (const wrong of ['proxy.example.com', '10.0.0.0/33', '10.0.0.0/-1', '10.0.0.0/8/8', '2001:db8::/129', '10.0.0.0/', '/8', '10.0.0.0/08x', '::ffff:10.0.0.0/95']) {
      expect([wrong, (() => { try { trustProxies([wrong]); return 'taken' } catch (error) { return (error as { reason?: string }).reason } })()]).toEqual([wrong, 'invalid_proxy'])
    }
  })

  it('never trust every address: that hands each client its choice of allowance', () => {
    for (const all of ['0.0.0.0/0', '::/0']) expect(() => trustProxies([all])).toThrow(/every address/)
  })
})

describe('mu serve --trust-proxy', () => {
  /** Asks to join through the server at `url` as `forwarded` says, until refused, and counts the answers. */
  const ask = async (url: string, forwarded: string) => (await fetch(`${url}/joinAsk`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': forwarded }, body: JSON.stringify({ args: [{ profile: 'Not A Name!' }] }) })).status
  async function serving(args: string[], env: Record<string, string> = {}) {
    const dir = tempDir()
    await cli(dir, ['post', 'general', 'hello'])
    const served = cliStart(dir, ['serve', '--port', '0', '--no-token', '--allow-joins', ...args], env)
    for (let i = 0; i < 200 && !served.output().includes('token  '); i++) await new Promise((resolve) => setTimeout(resolve, 50))
    const url = /url {4}(\S+)/.exec(served.output())?.[1]
    if (!url) throw new Error(`mu serve did not start: ${served.errors()}`)
    return { url, output: served.output(), stop: async () => (served.child.kill('SIGTERM'), await served.done) }
  }

  for (const [how, args, env] of [['the flag', ['--trust-proxy', '127.0.0.1'], {}], ['MUSTER_TRUST_PROXIES', [], { MUSTER_TRUST_PROXIES: '10.0.0.0/8, 127.0.0.0/8' }]] as const) {
    it(`takes the client from X-Forwarded-For of a proxy named by ${how}`, async () => {
      const board = await serving([...args], { ...env })
      expect(board.output).toMatch(/proxies .*127\.0\.0/)
      for (let i = 0; i < LIMITS.joinAsk.burst; i++) expect(await ask(board.url, '198.51.100.1')).toBe(400)
      expect(await ask(board.url, '198.51.100.1')).toBe(429)
      expect(await ask(board.url, '198.51.100.2')).toBe(400)
      await board.stop()
    }, 30_000)
  }

  it('without it, the header is ignored', async () => {
    const board = await serving([])
    expect(board.output).not.toContain('proxies')
    for (let i = 0; i < LIMITS.joinAsk.burst; i++) expect(await ask(board.url, `198.51.100.${i}`)).toBe(400)
    expect(await ask(board.url, '198.51.100.99')).toBe(429)
    await board.stop()
  }, 30_000)

  it('refuses to start with a proxy that is not an address or a range', async () => {
    const dir = tempDir()
    const flag = await cli(dir, ['serve', '--port', '0', '--trust-proxy', 'proxy.example.com', '--json'])
    expect([flag.code, JSON.parse(flag.stderr).error.reason]).toEqual([2, 'invalid_proxy'])
    const env = await cli(dir, ['serve', '--port', '0', '--json'], { env: { MUSTER_TRUST_PROXIES: '10.0.0.0/8, 0.0.0.0/0' } })
    expect([env.code, JSON.parse(env.stderr).error.reason]).toEqual([2, 'invalid_proxy'])
  }, 30_000)
})

describe('what the limiter keeps', () => {
  it('forgets an address once its allowance has filled up again', () => {
    const time = clock()
    const limits = limiter({ now: () => time.now().getTime() })
    for (let i = 0; i < 1000; i++) expect(limits.take('joinAsk', `198.51.100.${i % 250}:${i}`)).toBe(0)
    expect(limits.size).toBe(1000)
    time.advance(LIMITS.joinAsk.every)
    limits.take('joinAsk', 'one-more')
    // One request each left them one short of full: a minute later they are full, and forgotten.
    expect(limits.size).toBe(1)
  })

  it('keeps at most so many addresses, however fast new ones come', () => {
    const time = clock()
    const limits = limiter({ now: () => time.now().getTime(), max: 100 })
    for (let i = 0; i < 10_000; i++) limits.take('joinPoll', `client-${i}`)
    expect(limits.size).toBe(100)
  })

  it('one address on one route leaves its other routes alone', () => {
    const time = clock()
    const limits = limiter({ now: () => time.now().getTime() })
    for (let i = 0; i < LIMITS.joinAsk.burst; i++) limits.take('joinAsk', 'a')
    expect(limits.take('joinAsk', 'a')).toBeGreaterThan(0)
    expect(limits.take('joinPoll', 'a')).toBe(0)
  })
})

describe('an address as a client', () => {
  it('is IPv4 as it is, IPv4 inside IPv6 as IPv4, IPv6 by its first 64 bits, and nothing as nothing', () => {
    expect(clientOf('203.0.113.7')).toBe('203.0.113.7')
    expect(clientOf('::ffff:203.0.113.7')).toBe('203.0.113.7')
    expect(clientOf('2001:db8:1:2::1')).toBe(clientOf('2001:0db8:0001:0002:aaaa:bbbb:cccc:dddd'))
    expect(clientOf('2001:db8::1')).not.toBe(clientOf('2001:db8:0:1::1'))
    expect(clientOf('fe80::1%en0')).toBe(clientOf('fe80::2'))
    expect(clientOf('::1')).toBe(clientOf('::2'))
    expect(clientOf(undefined)).toBeNull()
    expect(clientOf('')).toBeNull()
  })
})
