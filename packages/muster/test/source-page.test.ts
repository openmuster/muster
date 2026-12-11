// `source.page()`: a URL fetched every so often, and one value on it watched. The page is a server in this process,
// on 127.0.0.1, so nothing leaves the machine; the board is a real one in a folder.
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { board, source } from '../src/index.ts'
import { BODY_MAX, look, pageStart } from '../src/sources/page.ts'
import { sourceApi } from '../src/sources/host.ts'
import type { CheckedPage, CheckedSource } from '../src/sources/source.ts'
import { tempDir } from './helpers.ts'

/** What the page answers next: a status, a body, how long it waits first, and whether it says its length. */
type Reply = { status: number; body: string; delay?: number; chunked?: boolean; location?: string }

const servers: Server[] = []
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
})

async function serve(reply: (path: string) => Reply, seen: IncomingHttpHeaders[] = []) {
  const server = createServer((request, response) => {
    seen.push(request.headers)
    const { status, body, delay = 0, chunked = false, location } = reply(request.url ?? '/')
    setTimeout(() => {
      response.statusCode = status
      if (location) response.setHeader('location', location)
      if (!chunked) {
        response.setHeader('content-length', Buffer.byteLength(body))
        return response.end(body)
      }
      // No length said: the body comes in pieces, and only counting them finds it too big.
      for (let at = 0; at < body.length; at += 64 * 1024) response.write(body.slice(at, at + 64 * 1024))
      response.end()
    }, delay)
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, seen }
}

async function setup(env: NodeJS.ProcessEnv = {}) {
  let reply: Reply = { status: 200, body: '{}' }
  const seen: IncomingHttpHeaders[] = []
  const { url } = await serve(() => reply, seen)
  const team = board({ dir: join(tempDir(), 'board'), principal: 'local:user:ada' })
  const lines: string[] = []
  const checked: CheckedSource = { name: 'status', kind: 'page', channel: 'ops/status', creates: 'message', ready: false, for: null, on: null, perMinute: 60, enabled: true, start: () => {} }
  const spec = (more: Partial<CheckedPage> = {}): CheckedPage => ({ name: 'status', url, every: 1000, path: null, match: null, headers: {}, env: [], timeout: 5000, ...more })
  const api = (signal = new AbortController().signal) => sourceApi(team, checked, signal, (line) => lines.push(line))
  const once = (more: Partial<CheckedPage> = {}, signal?: AbortSignal) => look(spec(more), api(signal), env)
  const json = (body: unknown) => {
    reply = { status: 200, body: JSON.stringify(body) }
  }
  const texts = async () => (await team.readChannel({ channel: 'ops/status' })).threads.map((thread) => thread.message.text).reverse()
  const titles = async () => (await texts()).map((text) => text.split('\n')[0])
  return { url, seen, team, lines, spec, api, once, json, texts, titles, set: (next: Reply) => (reply = next) }
}

describe('source.page in the board module', () => {
  it('is checked when board() is called: the URL, how often, what it watches, what it sends', () => {
    const bad = (options: Record<string, unknown>, why: RegExp) => expect(() => board({ memory: true, sources: { status: source.page({ to: { channel: 'ops/status' }, url: 'https://example.com/status.json', ...options } as never) } })).toThrow(why)
    bad({ url: 'not a url' }, /an http or https URL/)
    bad({ url: 'ftp://example.com/x' }, /an http or https URL/)
    bad({ url: 'file:///etc/passwd' }, /an http or https URL/)
    bad({ url: 'https://ada:hunter2@example.com/' }, /user name or password/)
    bad({ every: '5s' }, /from 10 seconds to 7 days/)
    bad({ every: 'often' }, /how often the page is fetched/)
    bad({ timeout: 'long' }, /how long one fetch may take/)
    bad({ timeout: '60d' }, /up to 10 minutes/)
    bad({ every: '30d' }, /to 7 days/)
    bad({ path: 'status.indicator', match: 'v(\\d+)' }, /both "path" and "match"/)
    bad({ path: 'a..b' }, /dotted path/)
    bad({ match: 'v(' }, /isn't a regular expression/)
    bad({ headers: { authorization: 'Bearer ${TOKEN}' } }, /reads \$\{TOKEN\}, which "env" doesn't list/)
    bad({ headers: { authorization: { env: 'TOKEN' } }, env: ['TOKEN'] }, /is text/)
    bad({ headers: { 'bad header': 'x' } }, /isn't a header name/)
    bad({ headers: { accept: 'a\r\nx-evil: 1' } }, /line break/)
    bad({ env: ['NOT OK'] }, /environment variable names/)
    bad({ run: ['true'] }, /has "run", which it doesn't take/)
    const team = board({ memory: true, sources: { status: source.page({ to: { channel: 'ops/status' }, url: 'https://example.com/status.json', path: 'status.indicator', headers: { authorization: 'Bearer ${TOKEN}' }, env: ['TOKEN'] }) } })
    // What mu sources and mu doctor read: the URL, how often, the names. Never a header.
    expect(team.sources).toEqual([{ name: 'status', kind: 'page', channel: 'ops/status', creates: 'message', ready: false, for: null, on: null, perMinute: 60, enabled: true, page: { url: 'https://example.com/status.json', every: 300_000, env: ['TOKEN'] } }])
  })
})

describe('a look at a page', () => {
  it('takes its first look as the baseline, then writes once per change, and again when a value comes back', async () => {
    const s = await setup()
    s.json({ status: { indicator: 'none' } })
    expect(await s.once({ path: 'status.indicator' })).toEqual({ written: 0, baseline: true })
    expect(await s.texts()).toEqual([])
    expect(s.lines.at(-1)).toMatch(/first look: "none" seen, none written/)
    expect(await s.once({ path: 'status.indicator' })).toEqual({ written: 0, baseline: false })
    s.json({ status: { indicator: 'minor' } })
    expect(await s.once({ path: 'status.indicator' })).toEqual({ written: 1, baseline: false })
    expect(await s.texts()).toEqual([`status: none → minor\n\n${s.url}`])
    // The same value again is no change.
    expect(await s.once({ path: 'status.indicator' })).toEqual({ written: 0, baseline: false })
    // Back and forth: each change is its own item, though the values were seen before.
    s.json({ status: { indicator: 'none' } })
    await s.once({ path: 'status.indicator' })
    s.json({ status: { indicator: 'minor' } })
    await s.once({ path: 'status.indicator' })
    expect(await s.titles()).toEqual(['status: none → minor', 'status: minor → none', 'status: none → minor'])
    s.team.close()
  })

  it('reads a path through arrays, and gives a value that is not text as JSON', async () => {
    const s = await setup()
    s.json({ items: [{ version: '1.2.0', meta: { lts: false } }] })
    await s.once({ path: 'items.0.version' })
    await s.once({ path: 'items.0.meta' })
    s.json({ items: [{ version: '1.3.0', meta: { lts: true } }] })
    // A new path is a new baseline: the version's look before was for another path.
    expect(await s.once({ path: 'items.0.version' })).toEqual({ written: 0, baseline: true })
    s.json({ items: [{ version: '1.4.0', meta: { lts: true } }] })
    await s.once({ path: 'items.0.version' })
    await s.once({ path: 'items.0.meta' })
    s.json({ items: [{ version: '1.4.0', meta: { lts: false } }] })
    await s.once({ path: 'items.0.meta' })
    expect(await s.titles()).toEqual(['status: 1.3.0 → 1.4.0', 'status: {"lts":true} → {"lts":false}'])
    s.team.close()
  })

  it('a path that is not there, or a body that is not JSON, is a failed look that keeps the last value', async () => {
    const s = await setup()
    s.json({ status: { indicator: 'none' } })
    await s.once({ path: 'status.indicator' })
    s.json({ status: {} })
    await expect(s.once({ path: 'status.indicator' })).rejects.toMatchObject({ code: 'path', message: 'has nothing at "status.indicator"' })
    s.set({ status: 200, body: '<html>maintenance</html>' })
    await expect(s.once({ path: 'status.indicator' })).rejects.toMatchObject({ code: 'json' })
    s.json({ status: { indicator: 'major' } })
    await s.once({ path: 'status.indicator' })
    expect(await s.titles()).toEqual(['status: none → major'])
    s.team.close()
  })

  it('with match, watches the first group, or the whole match when there is none', async () => {
    const s = await setup()
    s.set({ status: 200, body: '<p>Latest: Version 2.1.0</p>' })
    await s.once({ match: 'Version ([0-9.]+)' })
    s.set({ status: 200, body: '<p>Latest: Version 2.2.0</p>' })
    await s.once({ match: 'Version ([0-9.]+)' })
    // Another pattern is another value: a new baseline, then its own changes.
    expect(await s.once({ match: 'Version [0-9.]+' })).toEqual({ written: 0, baseline: true })
    s.set({ status: 200, body: '<p>Latest: Version 2.3.0</p>' })
    await s.once({ match: 'Version [0-9.]+' })
    expect(await s.titles()).toEqual(['status: 2.1.0 → 2.2.0', 'status: Version 2.2.0 → Version 2.3.0'])
    s.set({ status: 200, body: '<p>Down for maintenance</p>' })
    await expect(s.once({ match: 'Version [0-9.]+' })).rejects.toMatchObject({ code: 'match' })
    s.team.close()
  })

  it('with neither, watches the whole page, and says it changed without quoting it', async () => {
    const s = await setup()
    s.set({ status: 200, body: '<html>one</html>' })
    await s.once()
    await s.once()
    s.set({ status: 200, body: '<html>two</html>' })
    expect(await s.once()).toEqual({ written: 1, baseline: false })
    expect(await s.texts()).toEqual([`status: the page changed\n\n${s.url}`])
    // The cursor keeps a hash, never the page.
    expect(JSON.stringify(await s.team.backend.sourceState!.get('status'))).not.toContain('two')
    s.team.close()
  })

  it('flattens a long value into the title, with both in full in the body', async () => {
    const s = await setup()
    const long = (word: string) => `${word}\n${'x'.repeat(100)}`
    s.json({ note: long('before') })
    await s.once({ path: 'note' })
    s.json({ note: long('after') })
    await s.once({ path: 'note' })
    const [text] = await s.texts()
    const [title, , url, , was, now] = text!.split('\n')
    expect(title).toMatch(/^status: before x+… → after x+…$/)
    expect([url, was, now]).toEqual([s.url, 'Was: before', `x`.repeat(100)])
    expect(text).toContain(`Now: ${long('after')}`)
    s.team.close()
  })

  it('a status other than 2xx is a failed look that writes nothing', async () => {
    const s = await setup()
    s.json({ v: 1 })
    await s.once({ path: 'v' })
    s.set({ status: 503, body: '{"v":2}' })
    await expect(s.once({ path: 'v' })).rejects.toMatchObject({ code: 'status', message: 'answered 503 Service Unavailable' })
    s.set({ status: 302, body: '' })
    await expect(s.once({ path: 'v' })).rejects.toMatchObject({ code: 'status' })
    expect(await s.texts()).toEqual([])
    s.team.close()
  })

  it('a page that does not answer in time is a failed look, and one stopped by the source looks at nothing', async () => {
    const s = await setup()
    s.json({ v: 1 })
    await s.once({ path: 'v' })
    s.set({ status: 200, body: '{"v":2}', delay: 2000 })
    const started = Date.now()
    await expect(s.once({ path: 'v', timeout: 100 })).rejects.toMatchObject({ code: 'timeout' })
    expect(Date.now() - started).toBeLessThan(1500)
    const stop = new AbortController()
    const looking = s.once({ path: 'v' }, stop.signal)
    setTimeout(() => stop.abort(), 50)
    expect(await looking).toBeNull()
    expect(await s.texts()).toEqual([])
    s.team.close()
  })

  it('a body over 1 MiB is a failed look, whether or not the page says its length', async () => {
    const s = await setup()
    await s.once()
    s.set({ status: 200, body: 'x'.repeat(BODY_MAX + 10) })
    await expect(s.once()).rejects.toMatchObject({ code: 'size' })
    s.set({ status: 200, body: 'x'.repeat(BODY_MAX + 10), chunked: true })
    await expect(s.once()).rejects.toMatchObject({ code: 'size' })
    // Exactly the most is fine.
    s.set({ status: 200, body: 'y'.repeat(BODY_MAX), chunked: true })
    expect(await s.once()).toEqual({ written: 1, baseline: false })
    s.team.close()
  })

  it('a page that cannot be reached is a failed look', async () => {
    const s = await setup()
    const { url } = await serve(() => ({ status: 200, body: '' }))
    servers.at(-1)!.closeAllConnections()
    await new Promise((resolve) => servers.pop()!.close(resolve))
    await expect(s.once({ url })).rejects.toMatchObject({ code: 'network', message: expect.stringMatching(/^couldn't be reached: ECONNREFUSED/) })
    s.team.close()
  })

  it('follows a redirect within the page\u2019s own origin, with its headers', async () => {
    const seen: IncomingHttpHeaders[] = []
    const page = await serve((path) => (path === '/' ? { status: 301, body: '', location: '/moved' } : { status: 200, body: '{"v":"here"}' }), seen)
    const s = await setup({ TOKEN: 'tok' })
    expect(await s.once({ url: page.url, path: 'v', headers: { authorization: 'Bearer ${TOKEN}' }, env: ['TOKEN'] })).toEqual({ written: 0, baseline: true })
    expect(seen.map((headers) => headers.authorization)).toEqual(['Bearer tok', 'Bearer tok'])
    s.team.close()
  })

  it('a redirect to another origin is a failed look: nothing is fetched there, and nothing written from it', async () => {
    const elsewhere: IncomingHttpHeaders[] = []
    // Another server on this machine: what a page could point a look at, such as a metadata or admin address.
    const other = await serve(() => ({ status: 200, body: '{"v":"internal secret"}' }), elsewhere)
    const s = await setup({ TOKEN: 'tok' })
    s.json({ v: 'public' })
    await s.once({ path: 'v', headers: { authorization: 'Bearer ${TOKEN}' }, env: ['TOKEN'] })
    s.set({ status: 302, body: '', location: `${other.url}latest?key=abc` })
    const api = s.api()
    const error = await look(s.spec({ path: 'v', headers: { authorization: 'Bearer ${TOKEN}' }, env: ['TOKEN'] }), api, { TOKEN: 'tok' }).catch((caught: Error) => caught)
    expect(error).toMatchObject({ code: 'redirect', message: `redirected to ${other.url.slice(0, -1)}, another origin, which a page source doesn't follow` })
    await api.failing(error)
    expect(elsewhere).toEqual([])
    expect(await s.texts()).toEqual([])
    expect((await s.team.backend.sourceState!.health('status'))!.error).toBe('redirect')
    expect(JSON.stringify((await s.team.events({ after: 0 })).events)).not.toContain('internal secret')
    s.team.close()
  })
})

describe('a page source with a token in its URL', () => {
  it('sends the query, and writes only the origin and path: in items, failures, the log and what mu sources reads', async () => {
    const secret = 'qs-not-a-real-token-41ab'
    const s = await setup()
    const url = `${s.url}status.json?token=${secret}#frag-${secret}`
    const requested: string[] = []
    const page = await serve((path) => {
      requested.push(path)
      return requested.length === 3 ? { status: 503, body: '' } : { status: 200, body: JSON.stringify({ v: requested.length }) }
    })
    const at = `${page.url}status.json?token=${secret}`
    const api = s.api()
    await look(s.spec({ url: at, path: 'v' }), api, {})
    await look(s.spec({ url: at, path: 'v' }), api, {})
    await look(s.spec({ url: at, path: 'v' }), api, {}).catch((error) => api.failing(error))
    expect(requested.at(-1)).toBe(`/status.json?token=${secret}`)
    expect(await s.texts()).toEqual([`status: 1 → 2\n\n${page.url}status.json`])
    const declared = board({ memory: true, sources: { status: source.page({ to: { channel: 'ops/status' }, url }) } }).sources
    expect(declared[0]!.page!.url).toBe(`${s.url}status.json`)
    const health = await s.team.backend.sourceState!.health('status')
    expect(health!.error).toBe('status')
    for (const said of [JSON.stringify((await s.team.events({ after: 0 })).events), JSON.stringify(health), JSON.stringify(declared), s.lines.join('\n')]) expect(said).not.toContain(secret)
    s.team.close()
  })
})

describe('a page source with a secret in a header', () => {
  it('sends it, and never writes it on the board, in the log or in what mu sources reads', async () => {
    const secret = 'sk-test-not-a-real-token-9f2c'
    const s = await setup({ STATUS_TOKEN: secret })
    const spec = { path: 'v', headers: { authorization: 'Bearer ${STATUS_TOKEN}' }, env: ['STATUS_TOKEN'] }
    s.json({ v: 'a' })
    await s.once(spec)
    expect(s.seen.at(-1)!.authorization).toBe(`Bearer ${secret}`)
    s.json({ v: 'b' })
    await s.once(spec)
    // A failed look, said as the running source says it: its words are kept for mu sources.
    s.set({ status: 401, body: `bad token ${secret}` })
    const api = s.api()
    await look(s.spec(spec), api, { STATUS_TOKEN: secret }).catch((error) => api.failing(error))
    const health = await s.team.backend.sourceState!.health('status')
    expect(health!.error).toBe('status')
    const events = (await s.team.events({ after: 0 })).events
    expect(events.map((event) => event.type)).toEqual(expect.arrayContaining(['message.posted', 'source.failing']))
    for (const said of [JSON.stringify(events), JSON.stringify(health), JSON.stringify(await s.team.backend.sourceState!.get('status')), s.lines.join('\n')]) expect(said).not.toContain(secret)
    s.team.close()
  })

  it('a variable that is not set is a failed look that names it', async () => {
    const s = await setup({})
    await expect(s.once({ headers: { authorization: 'Bearer ${STATUS_TOKEN}' }, env: ['STATUS_TOKEN'] })).rejects.toMatchObject({ code: 'env', message: "STATUS_TOKEN, which header authorization reads, isn't set" })
    expect(s.seen).toEqual([])
    s.team.close()
  })

  it('a value a header cannot carry is a failed look that never says it', async () => {
    const odd = 'tok\u0100en-not-a-real-one'
    const s = await setup({ STATUS_TOKEN: odd })
    const api = s.api()
    const error = await look(s.spec({ headers: { authorization: 'Bearer ${STATUS_TOKEN}' }, env: ['STATUS_TOKEN'] }), api, { STATUS_TOKEN: odd }).catch((caught: Error) => caught)
    expect(error).toMatchObject({ code: 'env', message: "STATUS_TOKEN, which header authorization reads, has a character a header can't carry" })
    await api.failing(error)
    expect(JSON.stringify(await s.team.backend.sourceState!.health('status'))).not.toContain(odd)
    expect(s.seen).toEqual([])
    s.team.close()
  })
})

describe('a page source running', () => {
  it('says failing on a 503, and recovered on the next good look, writing nothing for either', async () => {
    const s = await setup()
    s.json({ v: 1 })
    await s.once({ path: 'v' })
    s.set({ status: 503, body: '' })
    const stop = new AbortController()
    const running = pageStart(s.spec({ path: 'v', every: 20 }), () => 0.5, {})(s.api(stop.signal))
    const health = async () => (await s.team.events({ after: 0, filter: { types: ['source.failing', 'source.recovered'] } })).events.map((event) => [event.type, event.data.error ?? null])
    await vi.waitFor(async () => expect(await health()).toEqual([['source.failing', 'status']]), { timeout: 5000 })
    expect(s.lines.some((line) => /^failing +status {2}answered 503 Service Unavailable$/.test(line))).toBe(true)
    s.json({ v: 1 })
    await vi.waitFor(async () => expect(await health()).toEqual([['source.failing', 'status'], ['source.recovered', null]]), { timeout: 5000 })
    stop.abort()
    await running
    expect(await s.texts()).toEqual([])
    s.team.close()
  })
})
