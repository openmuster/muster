// An inbound webhook: a signed POST from another system that posts a message or makes a task in one channel,
// as the board module says. Every test goes through the server `mu serve` runs, on a clock the test holds.
import { createHmac, randomBytes } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { board, env, Failure, listen, type InboundOptions } from '../src/index.ts'
import { sign } from '../src/daemon/hooks.ts'
import { LIMITS } from '../src/serve/limits.ts'
import { armInbound, checkInbound, refusal } from '../src/serve/inbound.ts'
import { outsideAuthors } from '../src/runner/outside.ts'
import { cli, cliStart, clock, tempDir } from './helpers.ts'

const SECRET = 'alerts-secret-0123456789abcdef'
const VAR = 'MUSTER_TEST_ALERTS_SECRET'
const ALERTS: InboundOptions = {
  secret: env(VAR),
  channel: 'ops/alerts',
  map: { title: 'alert.name', body: 'alert.summary', labels: { severity: 'alert.severity', host: 'alert.host' } },
}
const PAYLOAD = { alert: { name: 'Disk full', summary: 'sda1 is at 97%', severity: 'critical', host: 'db-1' } }

const closers: (() => unknown)[] = []
afterEach(async () => {
  for (const close of closers.splice(0)) await close()
  vi.unstubAllEnvs()
})

/** The time the test clock starts at, in seconds: what a sender on time says. */
const T0 = Math.floor(Date.parse('2026-01-01T00:00:00.000Z') / 1000)
let sent = 0

/**
 * The headers a sender computes, written out here rather than taken from the code under test. By default a new
 * delivery ID each time and the test clock's time; `null` leaves either out.
 */
function signed(body: string, options: { name?: string; delivery?: string | null; timestamp?: number | string | null; secret?: string } = {}): Record<string, string> {
  const delivery = options.delivery === undefined ? `d-auto-${++sent}` : options.delivery
  const timestamp = options.timestamp === undefined ? String(T0) : options.timestamp === null ? null : String(options.timestamp)
  const mac = createHmac('sha256', options.secret ?? SECRET).update(`muster-inbound.v1.${options.name ?? 'alerts'}.${delivery ?? ''}.${timestamp ?? ''}.${body}`).digest('hex')
  return {
    'muster-signature': `v1=${mac}`,
    ...(delivery === null ? {} : { 'muster-delivery': delivery }),
    ...(timestamp === null ? {} : { 'muster-timestamp': timestamp }),
  }
}

async function served(inbound: Record<string, InboundOptions> = { alerts: ALERTS }, vars: NodeJS.ProcessEnv = { [VAR]: SECRET }) {
  const time = clock()
  const team = board({ memory: true, principal: 'local:user:ada', now: time.now, inbound })
  const logs: string[] = []
  const serving = await listen({ backend: team.backend, key: randomBytes(32), now: () => time.now().getTime(), inbound: team.inbound, env: vars, log: (line) => logs.push(line) })
  closers.push(() => serving.close(), () => team.close())
  const deliver = async (name: string, body: string, headers: Record<string, string> = {}) => {
    const res = await fetch(`${serving.url}/inbound/${name}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body })
    return { status: res.status, retryAfter: res.headers.get('retry-after'), body: (await res.json()) as { ok?: { id: number }; error?: { reason: string; message: string } } }
  }
  const messages = async (channel = 'ops/alerts') => {
    try {
      return (await team.readChannel({ channel })).threads.map((thread) => thread.message)
    } catch (error) {
      // A channel nothing was ever written to.
      if (error instanceof Failure && error.reason === 'not_found') return []
      throw error
    }
  }
  return { time, team, serving, logs, deliver, messages }
}

describe('a signed delivery', () => {
  it('posts one message, by the webhook, with the mapped title, body and labels, and the webhook as its source', async () => {
    const { deliver, messages } = await served()
    const body = JSON.stringify(PAYLOAD)
    const answer = await deliver('alerts', body, signed(body, { delivery: 'd-1' }))
    expect(answer.status).toBe(200)
    const [message, ...rest] = await messages()
    expect(rest).toEqual([])
    expect(answer.body).toEqual({ ok: { id: message!.id } })
    expect(message).toMatchObject({
      channel: 'ops/alerts',
      text: 'Disk full\n\nsda1 is at 97%',
      by: { principal: 'inbound:alerts', profile: null },
      labels: { severity: 'critical', host: 'db-1', source: 'alerts' },
    })
  })

  it('a retry with the same delivery ID gets the first answer and writes nothing, whatever its body says now', async () => {
    const { team, deliver, messages } = await served()
    const body = JSON.stringify(PAYLOAD)
    const first = await deliver('alerts', body, signed(body, { delivery: 'd-1' }))
    const head = await team.head()
    const again = await deliver('alerts', body, signed(body, { delivery: 'd-1' }))
    const changed = JSON.stringify({ alert: { ...PAYLOAD.alert, summary: 'now at 99%' } })
    const retold = await deliver('alerts', changed, signed(changed, { delivery: 'd-1' }))
    expect([again.status, again.body, retold.status, retold.body]).toEqual([200, first.body, 200, first.body])
    expect(await team.head()).toBe(head)
    expect((await messages()).map((message) => message.text)).toEqual(['Disk full\n\nsda1 is at 97%'])
    // Another ID is another delivery.
    await deliver('alerts', body, signed(body, { delivery: 'd-2' }))
    expect(await messages()).toHaveLength(2)
  })

  it('a retry after the window is refused as signed, and taken once signed again with a fresh timestamp: the first answer, nothing written', async () => {
    const { time, team, deliver, messages } = await served()
    const body = JSON.stringify(PAYLOAD)
    const first = await deliver('alerts', body, signed(body, { delivery: 'd-late' }))
    const head = await team.head()
    time.advance(301_000)
    const stale = await deliver('alerts', body, signed(body, { delivery: 'd-late' }))
    expect([stale.status, stale.body.error?.reason]).toEqual([401, 'unauthorized'])
    const resigned = await deliver('alerts', body, signed(body, { delivery: 'd-late', timestamp: T0 + 301 }))
    expect([resigned.status, resigned.body]).toEqual([200, first.body])
    expect(await team.head()).toBe(head)
    expect(await messages()).toHaveLength(1)
  })

  it("with delivery: 'optional' and no delivery ID, every delivery is written: there is nothing to tell a retry by", async () => {
    const { deliver, messages } = await served({ alerts: { ...ALERTS, delivery: 'optional' } })
    const body = JSON.stringify(PAYLOAD)
    for (let i = 0; i < 2; i++) expect((await deliver('alerts', body, signed(body, { delivery: null }))).status).toBe(200)
    expect(await messages()).toHaveLength(2)
  })

  it('makes a task, held as inbound until someone unblocks it, once per delivery ID', async () => {
    const { team, deliver } = await served({ alerts: { ...ALERTS, creates: 'task' } })
    const body = JSON.stringify(PAYLOAD)
    const first = await deliver('alerts', body, signed(body, { delivery: 'd-1' }))
    const again = await deliver('alerts', body, signed(body, { delivery: 'd-1' }))
    expect([first.status, again.body]).toEqual([200, first.body])
    const { tasks } = await team.taskList({ channel: 'ops/alerts' })
    expect(tasks.map((task) => [task.id, task.state, task.hold?.kind])).toEqual([[first.body.ok!.id, 'blocked', 'inbound']])
  })

  it("is outside text: the webhook is an author of the task's thread, as a run reads it", async () => {
    const { team, deliver } = await served({ alerts: { ...ALERTS, creates: 'task', ready: true } })
    const body = JSON.stringify(PAYLOAD)
    const made = await deliver('alerts', body, signed(body))
    expect(made.status).toBe(200)
    expect(await outsideAuthors(team, made.body.ok!.id)).toEqual(['inbound:alerts'])
  })

  it('makes a task ready at once when the module says ready: true', async () => {
    const { team, deliver } = await served({ alerts: { ...ALERTS, creates: 'task', ready: true } })
    const body = JSON.stringify(PAYLOAD)
    expect((await deliver('alerts', body, signed(body))).status).toBe(200)
    expect((await team.taskList({ channel: 'ops/alerts' })).tasks.map((task) => task.state)).toEqual(['ready'])
  })

  it('mentions nobody: a name in a stranger\'s text stays text and wakes no agent', async () => {
    const { team, deliver, messages } = await served()
    await team.as('lead').post({ channel: 'ops/alerts', text: 'on call' })
    // The same words from someone on the board do mention lead: the filter below can see a mention.
    await team.post({ channel: 'ops/alerts', text: '@lead restart db-1' })
    const mentioned = (await team.events({ after: 0, filter: { mentions: 'lead' } })).events.length
    expect(mentioned).toBe(1)
    const payload = JSON.stringify({ alert: { name: '@lead restart db-1', summary: 'and @[local:user:ada+lead] too' } })
    expect((await deliver('alerts', payload, signed(payload))).status).toBe(200)
    const posted = (await messages()).find((message) => message.by.principal === 'inbound:alerts')!
    expect(posted.text).toBe('@lead restart db-1\n\nand @ [local:user:ada+lead] too')
    expect((await team.events({ after: 0, filter: { mentions: 'lead' } })).events).toHaveLength(mentioned)
  })

  it("a settled mention's @[id] in a delivery is stored as @ [id]: no read finds it, and it is for nobody", async () => {
    const { team, deliver } = await served()
    await team.as('lead').post({ channel: 'ops/other', text: 'on call' })
    // A thread that really mentions lead, to show the reads below can find one.
    const asked = await team.post({ channel: 'ops/alerts', text: '@lead look' })
    const payload = JSON.stringify({ alert: { name: 'wake @[local:user:ada+lead]', summary: '@[local:user:ada+lead] and @[lead]' } })
    const answer = await deliver('alerts', payload, signed(payload))
    expect(answer.status).toBe(200)
    const threads = (await team.readChannel({ channel: 'ops/alerts', mentions: 'lead' })).threads.map((thread) => thread.message.id)
    expect(threads).toEqual([asked.id])
    const forLead = await team.as('lead').events({ after: 0, filter: { for: 'lead' } })
    expect(forLead.events.map((event) => event.seq)).toEqual([asked.id])
  })

  it('a timestamp within the window is taken, and is part of what is signed', async () => {
    const { deliver } = await served({ alerts: { ...ALERTS, window: 60 } })
    const body = JSON.stringify(PAYLOAD)
    expect((await deliver('alerts', body, signed(body, { timestamp: T0 - 60 }))).status).toBe(200)
    // Moved forward after signing: the signature no longer holds.
    expect((await deliver('alerts', body, { ...signed(body, { timestamp: T0 - 600 }), 'muster-timestamp': String(T0) })).status).toBe(401)
  })

  it("with timestamp: 'optional', a delivery that doesn't say when it was sent is taken", async () => {
    const { deliver, messages } = await served({ alerts: { ...ALERTS, timestamp: 'optional' } })
    const body = JSON.stringify(PAYLOAD)
    expect((await deliver('alerts', body, signed(body, { timestamp: null }))).status).toBe(200)
    // One that does say is still held to the window.
    expect((await deliver('alerts', body, signed(body, { timestamp: T0 - 301 }))).status).toBe(401)
    expect(await messages()).toHaveLength(1)
  })

  it('with auth: bearer, takes the secret as a bearer token instead of a signature', async () => {
    const { deliver, messages, logs } = await served({ alerts: { ...ALERTS, auth: 'bearer' } })
    const body = JSON.stringify(PAYLOAD)
    expect((await deliver('alerts', body, { authorization: `Bearer ${SECRET}`, 'muster-delivery': 'b-1' })).status).toBe(200)
    expect((await deliver('alerts', body, { authorization: `Bearer ${SECRET}x`, 'muster-delivery': 'b-2' })).status).toBe(401)
    // A signature is not what this webhook takes, and a delivery ID is still required.
    expect((await deliver('alerts', body, signed(body))).status).toBe(401)
    expect((await deliver('alerts', body, { authorization: `Bearer ${SECRET}` })).status).toBe(401)
    expect(await messages()).toHaveLength(1)
    expect(logs).toEqual([
      "refused inbound alerts: the bearer secret is not this webhook's",
      'refused inbound alerts: no bearer secret',
      'refused inbound alerts: no muster-delivery, which this webhook requires',
    ])
  })
})

describe('a delivery the board refuses writes nothing', () => {
  const body = JSON.stringify(PAYLOAD)
  const UNVERIFIED = { error: { reason: 'unauthorized', message: "This webhook couldn't verify the request." }, exit: 1 }

  it.each([
    ['a bad signature', () => signed(body, { secret: 'not-the-secret-0123456789' }), 'the signature does not match'],
    ['a signature over another body', () => signed(JSON.stringify({ alert: { name: 'Forged' } })), 'the signature does not match'],
    ['no signature', () => ({ 'muster-delivery': 'd-x', 'muster-timestamp': String(T0) }), 'no muster-signature'],
    ['no delivery ID', () => signed(body, { delivery: null }), 'no muster-delivery, which this webhook requires'],
    ['no timestamp', () => signed(body, { timestamp: null }), 'no muster-timestamp, which this webhook requires'],
    ['a signature for another webhook', () => signed(body, { name: 'deploys' }), 'the signature does not match'],
    ['a signature made the way outgoing webhooks sign', () => ({ 'muster-delivery': 'phone-41', 'muster-timestamp': String(T0), 'muster-signature': `v1=${sign(SECRET, 'phone-41', T0, body)}` }), 'the signature does not match'],
    ['a signature without its v1= prefix', () => {
      const headers = signed(body)
      return { ...headers, 'muster-signature': headers['muster-signature']!.slice(3) }
    }, 'the signature does not match'],
    ['a stale timestamp', () => signed(body, { timestamp: T0 - 301 }), "muster-timestamp is 301 seconds from the board's clock, past the 300 the webhook allows"],
    ['a timestamp from the future', () => signed(body, { timestamp: T0 + 301 }), "muster-timestamp is 301 seconds from the board's clock, past the 300 the webhook allows"],
  ])('%s is 401, with the same answer every time and why only in the log', async (_, headers, why) => {
    const { team, deliver, messages, logs } = await served()
    const head = await team.head()
    const answer = await deliver('alerts', body, headers())
    expect([answer.status, answer.body]).toEqual([401, UNVERIFIED])
    expect(logs).toEqual([`refused inbound alerts: ${why}`])
    expect([await team.head(), await messages()]).toEqual([head, []])
  })

  it('a delivery signed for one webhook is refused by another, even if both held the same secret', () => {
    // The board refuses one value under two webhooks (below), so the two are armed by hand with one key here.
    const [alerts, deploys] = checkInbound({ alerts: ALERTS, deploys: { ...ALERTS, secret: env('MUSTER_TEST_DEPLOYS_SECRET'), channel: 'ops/deploys' } }, new Set())
    const key = Buffer.from(SECRET)
    const headers = signed(body, { name: 'alerts' })
    const now = T0 * 1000
    expect(refusal({ ...deploys!, key }, headers, Buffer.from(body), now)).toBe('the signature does not match')
    expect(refusal({ ...alerts!, key }, headers, Buffer.from(body), now)).toBeNull()
  })

  it('two webhooks whose secrets hold the same value take nothing, and the log names both variables', async () => {
    const OTHER = 'MUSTER_TEST_DEPLOYS_SECRET'
    const { deliver, messages, logs } = await served({ alerts: ALERTS, deploys: { ...ALERTS, secret: env(OTHER), channel: 'ops/deploys' } }, { [VAR]: SECRET, [OTHER]: SECRET })
    const answer = await deliver('alerts', body, signed(body))
    expect([answer.status, answer.body.error?.reason]).toEqual([503, 'inbound_unavailable'])
    expect(logs).toEqual([`error  inbound: ${OTHER} holds the same value as ${VAR}, inbound webhook "alerts"'s secret: inbound webhook "deploys" in board({ inbound }) needs a secret of its own.`])
    expect(logs.join()).not.toContain(SECRET)
    expect(await messages()).toEqual([])
  })

  it("an inbound webhook whose secret holds an outgoing hook's value is refused when the secrets are read", () => {
    const [alerts] = checkInbound({ alerts: ALERTS }, new Set())
    expect(() => armInbound([alerts!], { [VAR]: SECRET, AUDIT: SECRET }, ['AUDIT'])).toThrow(`${VAR} holds the same value as AUDIT, an outgoing hook's secret`)
    expect(armInbound([alerts!], { [VAR]: SECRET, AUDIT: `${SECRET}-other` }, ['AUDIT'])).toHaveLength(1)
  })

  it.each([
    ['a delivery ID with a "."', { 'muster-delivery': 'phone.41' }, 'invalid_delivery'],
    ['a delivery ID with a space', { 'muster-delivery': 'alert 1' }, 'invalid_delivery'],
    ['a delivery ID over 128 characters', { 'muster-delivery': 'd'.repeat(129) }, 'invalid_delivery'],
    ['a timestamp that is not digits', { 'muster-timestamp': '1795000000.5' }, 'invalid_timestamp'],
  ])('%s is 400, before any signature is checked', async (_, bad, reason) => {
    const { deliver, messages, logs } = await served()
    const answer = await deliver('alerts', body, { ...signed(body), ...bad })
    expect([answer.status, answer.body.error?.reason, logs]).toEqual([400, reason, []])
    expect(await messages()).toEqual([])
  })

  it('a body over 256 KB is 413, before its signature is looked at', async () => {
    const { team, deliver, messages, logs } = await served()
    const head = await team.head()
    const large = JSON.stringify({ alert: { name: 'big', summary: 'x'.repeat(256 * 1024) } })
    const answer = await deliver('alerts', large, signed(large))
    expect([answer.status, answer.body.error?.reason]).toEqual([413, 'body_too_large'])
    expect([logs, await team.head(), await messages()]).toEqual([[], head, []])
  })

  it('a body sent in chunks, with no length given, is cut off at 256 KB too', async () => {
    const { team, serving, messages } = await served()
    const head = await team.head()
    const { port } = new URL(serving.url)
    const status = await new Promise<number>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path: '/api/board/inbound/alerts', method: 'POST', headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked', ...signed('{}') } }, (res) => {
        res.resume()
        resolve(res.statusCode ?? 0)
      })
      req.on('error', reject)
      req.write('{"alert":{"name":"big","summary":"')
      for (let i = 0; i < 300; i++) req.write('x'.repeat(1024))
      req.end('"}}')
    })
    expect([status, await team.head(), await messages()]).toEqual([413, head, []])
  })

  it('a webhook whose secret is not set answers 503 and tells the owner which variable', async () => {
    const { deliver, messages, logs } = await served({ alerts: ALERTS }, {})
    const answer = await deliver('alerts', body, signed(body))
    expect([answer.status, answer.body.error?.reason]).toEqual([503, 'inbound_unavailable'])
    expect(answer.body.error?.message).not.toContain(VAR)
    expect(logs).toEqual([`error  inbound: ${VAR} isn't set, and inbound webhook "alerts" in board({ inbound }) checks deliveries with it.`])
    expect(await messages()).toEqual([])
  })
})

describe('the mapping', () => {
  it('a payload with no title is 400 missing_field naming the path, and writes nothing', async () => {
    const { team, deliver, messages } = await served()
    const head = await team.head()
    for (const payload of [{ alert: { summary: 'no name' } }, { alert: { name: '   ' } }, { alert: { name: { first: 'nested' } } }, { alert: 'not an object' }, ['a list']]) {
      const body = JSON.stringify(payload)
      const answer = await deliver('alerts', body, signed(body))
      expect([answer.status, answer.body.error?.reason, answer.body.error?.message]).toEqual([400, 'missing_field', 'The payload has no text at "alert.name", which webhook "alerts" takes its title from.'])
    }
    expect([await team.head(), await messages()]).toEqual([head, []])
  })

  it('a body or label that is missing, or is an object or a list, is left out; a number or true is written as text', async () => {
    const { deliver, messages } = await served()
    const body = JSON.stringify({ alert: { name: 'Load high', summary: { nested: true }, severity: 3, host: ['a', 'b'] } })
    expect((await deliver('alerts', body, signed(body))).status).toBe(200)
    expect((await messages()).map((message) => [message.text, message.labels])).toEqual([['Load high', { severity: '3', source: 'alerts' }]])
  })

  it('reads list positions, and never what an object inherits', async () => {
    const { deliver, messages } = await served({
      alerts: { ...ALERTS, map: { title: 'alerts.1.name', body: 'alerts.0.constructor', labels: { proto: '__proto__.x', len: 'alerts.length' } } },
    })
    const body = JSON.stringify({ alerts: [{ name: 'first' }, { name: 'second' }] })
    expect((await deliver('alerts', body, signed(body))).status).toBe(200)
    expect((await messages()).map((message) => [message.text, message.labels])).toEqual([['second', { source: 'alerts' }]])
  })

  it('a body that is not JSON is 400 invalid_json', async () => {
    const { deliver, messages } = await served()
    const answer = await deliver('alerts', 'name=Disk+full', signed('name=Disk+full'))
    expect([answer.status, answer.body.error?.reason]).toEqual([400, 'invalid_json'])
    expect(await messages()).toEqual([])
  })
})

describe('names and limits', () => {
  /** Everything a sender sees of an answer: its status, its headers but the time, and its body as bytes. */
  const seen = async (url: string, init: RequestInit) => {
    const res = await fetch(url, init)
    const headers: Record<string, string> = {}
    res.headers.forEach((value, name) => {
      if (name !== 'date') headers[name] = value
    })
    return { status: res.status, headers, body: await res.text() }
  }
  const body = JSON.stringify(PAYLOAD)
  const large = JSON.stringify({ alert: { name: 'big', summary: 'x'.repeat(256 * 1024) } })
  const json = { 'content-type': 'application/json' }

  it.each([
    ['a signature made with another secret', () => ({ method: 'POST', headers: { ...json, ...signed(body, { secret: 'not-the-secret-0123456789' }) }, body }), 401],
    ['a signature over another body', () => ({ method: 'POST', headers: { ...json, ...signed('{}') }, body }), 401],
    ['no signature at all', () => ({ method: 'POST', headers: json, body }), 401],
    ['a bearer token', () => ({ method: 'POST', headers: { ...json, 'muster-delivery': 'd-1', authorization: `Bearer ${SECRET}` }, body }), 401],
    ['a GET', () => ({ method: 'GET' }), 400],
    ['a body over 256 KB', () => ({ method: 'POST', headers: { ...json, ...signed(large) }, body: large }), 413],
    ['a delivery ID with a "."', () => ({ method: 'POST', headers: { ...json, ...signed(body), 'muster-delivery': 'phone.41' }, body }), 400],
  ])('without the secret, an undeclared name is answered as a declared one is: %s', async (_, request, status) => {
    const { serving, logs } = await served({ alerts: ALERTS, deploys: { ...ALERTS, secret: env('MUSTER_TEST_DEPLOYS_SECRET'), channel: 'ops/deploys' } }, { [VAR]: SECRET, MUSTER_TEST_DEPLOYS_SECRET: `${SECRET}-deploys` })
    const init = request() as RequestInit
    const known = await seen(`${serving.url}/inbound/alerts`, init)
    const unknown = await seen(`${serving.url}/inbound/alertz`, init)
    expect(known.status).toBe(status)
    expect(unknown).toEqual(known)
    expect(unknown.body).not.toMatch(/alerts|deploys/)
    // The owner can still tell a sender with a wrong URL from one with a wrong secret.
    if (status === 401) expect(logs.at(-1)).toBe('refused inbound alertz: no inbound webhook has that name')
  })

  it('a name that could be no webhook is refused as an undeclared one, and kept out of the log', async () => {
    const { serving, logs } = await served()
    const init = { method: 'POST', headers: { ...json, ...signed(body) }, body }
    const known = await seen(`${serving.url}/inbound/alerts`, { ...init, headers: { ...init.headers, 'muster-signature': 'v1=00' } })
    const odd = await seen(`${serving.url}/inbound/Not%20A%20Name`, init)
    expect([odd.status, odd.body]).toEqual([known.status, known.body])
    expect(logs.at(-1)).toBe('refused inbound a name no webhook can have: no inbound webhook has that name')
  })

  it('while the secrets cannot be read, every name answers 503 alike', async () => {
    const { serving } = await served({ alerts: ALERTS }, {})
    const init = { method: 'POST', headers: { ...json, ...signed(body) }, body }
    const known = await seen(`${serving.url}/inbound/alerts`, init)
    expect(known.status).toBe(503)
    expect(await seen(`${serving.url}/inbound/alertz`, init)).toEqual(known)
  })

  it('a board whose module declares no inbound webhook answers every name as a route it does not have', async () => {
    const { serving } = await served({})
    const unknown = await seen(`${serving.url}/inbound/alerts`, { method: 'POST', headers: { ...json, ...signed(body) }, body })
    const route = await seen(`${new URL(serving.url).origin}/elsewhere`, { method: 'POST', body: '{}' })
    expect([unknown.status, JSON.parse(unknown.body)]).toEqual([404, { error: { reason: 'not_found', message: 'No such route.' }, exit: 1 }])
    expect(route.body).toBe(unknown.body)
  })

  it('refusals past the allowance are 429 with Retry-After, and a good delivery is still taken', async () => {
    const { time, deliver, messages } = await served()
    const { burst, every } = LIMITS.inbound
    // An undeclared name and a declared one refused both count: one allowance, whichever the caller tries.
    for (let i = 0; i < burst; i++) expect((await deliver(i % 2 ? 'alerts' : 'nope', body, i % 2 ? {} : signed(body))).status).toBe(401)
    const limited = await deliver('alerts', body, {})
    expect([limited.status, limited.retryAfter, limited.body.error?.reason]).toEqual([429, String(Math.ceil(every / 1000)), 'rate_limited'])
    // The unknown name is answered the same way once the allowance is spent.
    expect((await deliver('nope', body, signed(body))).status).toBe(429)
    expect((await deliver('alerts', body, signed(body))).status).toBe(200)
    expect(await messages()).toHaveLength(1)
    time.advance(every)
    expect((await deliver('alerts', body, {})).status).toBe(401)
  })
})

describe('declaring one in board()', () => {
  const declare = (inbound: unknown, extra: Record<string, unknown> = {}) => () => board({ memory: true, inbound: inbound as Record<string, InboundOptions>, ...extra })

  it.each([
    ['a secret written as text', { alerts: { ...ALERTS, secret: SECRET } }, '"secret" of webhook "alerts" in board({ inbound }) names an environment variable with env()'],
    ['no channel', { alerts: { ...ALERTS, channel: undefined } }, 'needs a "channel"'],
    ['a subtree for a channel', { alerts: { ...ALERTS, channel: 'ops/' } }, 'needs a "channel"'],
    ['a key it does not take', { alerts: { ...ALERTS, url: 'https://example.com' } }, 'has "url", which it doesn\'t take'],
    ['no title', { alerts: { ...ALERTS, map: { body: 'x' } } }, 'gives the title as undefined'],
    ['a path with a script in it', { alerts: { ...ALERTS, map: { title: 'alert..name' } } }, 'a path is keys and list positions joined by "."'],
    ['a label under board.', { alerts: { ...ALERTS, map: { title: 'a', labels: { 'board.task': 'a' } } } }, 'isn\'t a label key you can set'],
    ['a source label', { alerts: { ...ALERTS, map: { title: 'a', labels: { source: 'a' } } } }, 'maps "source", which the board sets'],
    ['two webhooks with one secret', { alerts: ALERTS, deploys: { ...ALERTS, channel: 'ops/deploys' } }, `Webhook "deploys" in board({ inbound }) signs with ${VAR}, which webhook "alerts" uses too`],
    ['a delivery that is neither optional nor required', { alerts: { ...ALERTS, delivery: 'sometimes' } }, '"delivery" of webhook "alerts" in board({ inbound }) is "optional" or "required"'],
    ['a bearer secret with a timestamp', { alerts: { ...ALERTS, auth: 'bearer', timestamp: 'required' } }, 'takes a bearer secret, which signs no timestamp'],
    ['ready on a message', { alerts: { ...ALERTS, ready: true } }, 'only for creates: \'task\''],
    ['a window of no seconds', { alerts: { ...ALERTS, window: 0 } }, 'a whole number of seconds from 1 to 86400'],
    ['a name with capitals', { Alerts: ALERTS }, 'isn\'t a webhook name'],
    ['a name with a "."', { 'ops.alerts': ALERTS }, 'isn\'t a webhook name'],
  ])('refuses %s, naming it', (_, inbound, said) => {
    expect(declare(inbound)).toThrow(said)
  })

  it('refuses a name a hook or a watcher already has', () => {
    expect(declare({ audit: ALERTS }, { hooks: [{ name: 'audit', url: 'https://hooks.example.com/in', secret: env('AUDIT') }] })).toThrow('also the name of a watcher, a hook or a sync')
  })

  it("refuses a secret an outgoing hook signs with: what the board sends must never be taken back as a delivery", () => {
    expect(declare({ alerts: ALERTS }, { hooks: [{ name: 'audit', url: 'https://hooks.example.com/in', secret: env(VAR) }] })).toThrow(`signs with ${VAR}, which an outgoing hook uses too`)
  })

  it('reads no secret when declared, and lists what it declared', () => {
    const team = board({ memory: true, inbound: { alerts: { ...ALERTS, creates: 'task' } } })
    closers.push(() => team.close())
    expect(team.inbound).toEqual([
      { name: 'alerts', secret: VAR, channel: 'ops/alerts', creates: 'task', ready: false, map: { title: 'alert.name', body: 'alert.summary', labels: { severity: 'alert.severity', host: 'alert.host' } }, auth: 'signature', timestamp: 'required', delivery: 'required', window: 300 },
    ])
  })

  it('team.fetch takes a delivery too, reading the secret on the first one', async () => {
    vi.stubEnv(VAR, SECRET)
    const team = board({ dir: join(tempDir(), 'board'), inbound: { alerts: ALERTS } })
    closers.push(() => team.close())
    const body = JSON.stringify(PAYLOAD)
    const answer = await team.fetch(new Request('http://127.0.0.1/api/board/inbound/alerts', { method: 'POST', headers: { host: '127.0.0.1', 'content-type': 'application/json', ...signed(body, { timestamp: Math.floor(Date.now() / 1000) }) }, body }))
    expect(answer.status).toBe(200)
    expect((await team.readChannel({ channel: 'ops/alerts' })).threads.map((thread) => thread.message.text)).toEqual(['Disk full\n\nsda1 is at 97%'])
  })
})

describe('mu serve with a module that declares one', () => {
  const MODULE = `import { board, env } from '@openmuster/muster'

export default board({
  inbound: {
    alerts: { secret: env('${VAR}'), channel: 'ops/alerts', creates: 'task', map: { title: 'alert.name' } },
  },
})
`
  const folder = () => {
    const dir = tempDir()
    mkdirSync(join(dir, 'config'), { recursive: true })
    writeFileSync(join(dir, 'board.ts'), MODULE)
    return { dir, path: join(dir, 'board.ts') }
  }

  it('with its secret unset, says which variable and exits 1 before it listens', async () => {
    const { dir, path } = folder()
    const ran = await cli(dir, ['serve', '--module', path, '--port', '0'])
    expect(ran.code).toBe(1)
    expect(ran.stderr).toContain(`${VAR} isn't set, and inbound webhook "alerts"`)
    expect(ran.stdout).not.toContain('url ')
  })

  it('says where each webhook is, and takes a signed delivery there', async () => {
    const { dir, path } = folder()
    const serving = cliStart(dir, ['serve', '--module', path, '--port', '0', '--print-token'], { [VAR]: SECRET })
    closers.push(async () => {
      serving.child.kill('SIGTERM')
      await serving.done
    })
    for (const end = Date.now() + 20_000; !serving.output().includes('MUSTER_TOKEN=') && serving.child.exitCode === null && Date.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 50))
    const url = /MUSTER_URL=(\S+)/.exec(serving.output())![1]!
    expect(serving.output()).toContain(`inbound ${url}/inbound/alerts  a held task in ops/alerts`)
    const body = JSON.stringify(PAYLOAD)
    const answer = await fetch(`${url}/inbound/alerts`, { method: 'POST', headers: { 'content-type': 'application/json', ...signed(body, { timestamp: Math.floor(Date.now() / 1000) }) }, body })
    expect(answer.status).toBe(200)
  }, 30_000)
})
