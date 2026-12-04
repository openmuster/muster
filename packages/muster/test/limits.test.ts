import { randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { describe, expect, it } from 'vitest'
import { file, listen } from '../src/index.ts'
import { createHandler } from '../src/serve/server.ts'
import { clientOf, LIMITS, limiter } from '../src/serve/limits.ts'
import { clock } from './helpers.ts'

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
  function handlerFrom() {
    const time = clock()
    const backend = file({ memory: true, principal: 'local:user:ada', now: time.now })
    const handle = createHandler({ backend, key: randomBytes(32), now: () => time.now().getTime(), allowJoins: true })
    return Object.assign(async (address: string | undefined, profile = 'Not A Name!') => {
      const text = JSON.stringify({ args: [{ profile }] })
      const req = {
        method: 'POST',
        url: '/api/board/joinAsk',
        headers: { host: '127.0.0.1', 'content-type': 'application/json' },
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
