// `source.rss()`: a feed looked at every so often, each entry it hasn't seen an item. The feed is served by a server in
// this process on 127.0.0.1, so nothing here goes out to the network; the board is a real one in a folder.
import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { board, source } from '../src/index.ts'
import { sourceApi } from '../src/sources/host.ts'
import { BODY_MAX, KEYS_MAX, look, rssStart } from '../src/sources/rss.ts'
import type { CheckedRss, CheckedSource } from '../src/sources/source.ts'
import { tempDir } from './helpers.ts'

type Entry = { id?: string; link?: string; title: string; date?: string; description?: string }

/** An RSS 2.0 document with these items, in this order. */
const rss = (items: Entry[]) => `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/">
<channel><title>Releases</title><link>https://example.com/</link>
${items.map((item) => `<item>${item.id ? `<guid>${item.id}</guid>` : ''}${item.link ? `<link>${item.link}</link>` : ''}<title>${item.title}</title>${item.date ? `<pubDate>${item.date}</pubDate>` : ''}${item.description ? `<description>${item.description}</description>` : ''}</item>`).join('\n')}
</channel></rss>`

/** An Atom document shaped as GitHub's releases feed is. */
const atom = (tags: string[]) => `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:media="http://search.yahoo.com/mrss/" xml:lang="en-US">
  <id>tag:github.com,2008:https://github.com/acme/widget/releases</id>
  <link type="text/html" rel="alternate" href="https://github.com/acme/widget/releases"/>
  <title>Release notes from widget</title>
  ${tags.map((tag) => `<entry><id>tag:github.com,2008:Repository/1/${tag}</id><updated>2026-06-02T10:00:00Z</updated><link rel="alternate" type="text/html" href="https://github.com/acme/widget/releases/tag/${tag}"/><title>${tag}</title><content type="html">&lt;p&gt;Notes for ${tag}&lt;/p&gt;</content></entry>`).join('\n  ')}
</feed>`

type Handler = (res: ServerResponse, headers: IncomingHttpHeaders) => void
const servers: { close(): void }[] = []
afterEach(() => {
  for (const server of servers.splice(0)) server.close()
})

/** A server on 127.0.0.1, port 0, whose answer each test sets. Every request's headers are kept. */
async function serve() {
  let handler: Handler = (res) => res.end()
  const seen: IncomingHttpHeaders[] = []
  const server = createServer((req, res) => {
    seen.push(req.headers)
    handler(res, req.headers)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  servers.push({
    close: () => {
      server.closeAllConnections()
      server.close()
    },
  })
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return {
    url: `${base}/feed`,
    base,
    seen,
    answer: (next: Handler) => {
      handler = next
    },
    feed: (body: string, headers: Record<string, string> = {}) => {
      handler = (res) => res.writeHead(200, { 'content-type': 'application/rss+xml; charset=utf-8', ...headers }).end(body)
    },
  }
}

async function setup(more: Partial<CheckedRss> = {}, env: NodeJS.ProcessEnv = {}) {
  const server = await serve()
  const dir = tempDir()
  const team = board({ dir: join(dir, 'board'), principal: 'local:user:ada' })
  const lines: string[] = []
  const spec: CheckedRss = { name: 'feed', url: server.url, every: 1000, timeout: 5000, headers: {}, env: [], ...more }
  const checked: CheckedSource = { name: 'feed', kind: 'rss', channel: 'ops/feed', creates: 'message', ready: false, for: null, on: null, perMinute: 60, enabled: true, start: () => {} }
  const api = (signal = new AbortController().signal) => sourceApi(team, checked, signal, (line) => lines.push(line))
  const once = (signal?: AbortSignal, over: Partial<CheckedRss> = {}) => look({ ...spec, ...over }, api(signal), env)
  const texts = async () => (await team.readChannel({ channel: 'ops/feed' })).threads.map((thread) => thread.message.text).reverse()
  const cursor = () => team.backend.sourceState!.get('feed') as Promise<{ feed: string; keys: string[]; etag?: string; modified?: string } | null>
  return { server, team, lines, spec, checked, api, once, texts, cursor }
}

describe('source.rss in the board module', () => {
  it('is checked when board() is called: the URL, how often, how long, its headers and the names they read', () => {
    const bad = (options: Record<string, unknown>, why: RegExp) => expect(() => board({ memory: true, sources: { feed: source.rss({ to: { channel: 'ops/feed' }, url: 'https://example.com/feed.xml', ...options } as never) } })).toThrow(why)
    bad({ url: 'not a url' }, /the feed's http or https URL/)
    bad({ url: 'file:///etc/passwd' }, /the feed's http or https URL/)
    bad({ url: 42 }, /the feed's http or https URL/)
    bad({ url: 'https://me:secret@example.com/feed' }, /user name or password in it: send them in "headers"/)
    bad({ every: '0.5s' }, /at least a second/)
    bad({ every: 'often' }, /how often it looks/)
    bad({ timeout: 'long' }, /how long one look may take/)
    bad({ env: ['NOT OK'] }, /environment variable names/)
    bad({ headers: 'Bearer x' }, /"headers" .* is an object/)
    bad({ headers: { 'bad name': 'x' } }, /"bad name" in "headers" .* isn't a header name/)
    bad({ headers: { authorization: 'Bearer x\r\nhost: evil' } }, /is text on one line/)
    bad({ headers: { authorization: 7 } }, /is text on one line/)
    bad({ headers: { authorization: 'Bearer ${FEED_TOKEN}' } }, /reads \$\{FEED_TOKEN\}, which isn't in "env"/)
    bad({ run: ['true'] }, /has "run", which it doesn't take/)
    // A refusal never says a header's value: it may be a secret written out.
    expect(() => board({ memory: true, sources: { feed: source.rss({ to: { channel: 'ops/feed' }, url: 'https://example.com/', headers: { 'x-key': 'hunter2-secret\n' } }) } })).toThrow(expect.objectContaining({ message: expect.not.stringContaining('hunter2') }))
    const team = board({ memory: true, sources: { feed: source.rss({ to: { channel: 'ops/feed' }, url: 'https://github.com/acme/widget/releases.atom?token=hunter2#frag', headers: { Authorization: 'Bearer ${FEED_TOKEN}' }, env: ['FEED_TOKEN'] }) } })
    expect(team.sources).toEqual([{ name: 'feed', kind: 'rss', channel: 'ops/feed', creates: 'message', ready: false, for: null, on: null, perMinute: 60, enabled: true, rss: { url: 'https://github.com/acme/widget/releases.atom', every: 900_000, env: ['FEED_TOKEN'] } }])
    expect(JSON.stringify(team.sources)).not.toMatch(/Bearer|hunter2|frag/)
  })
})

describe('a look at a feed', () => {
  it('takes its first look as the baseline, then writes each new entry once, oldest first', async () => {
    const s = await setup()
    s.server.feed(rss([{ id: 'b', title: 'B' }, { id: 'a', title: 'A' }]))
    expect(await s.once()).toEqual({ written: 0, baseline: true })
    expect(await s.texts()).toEqual([])
    expect(s.lines.at(-1)).toMatch(/first look: 2 entries seen, none written/)
    expect(await s.once()).toEqual({ written: 0, baseline: false })
    // Two new at the top, newest first as feeds are: written oldest first.
    s.server.feed(rss([{ id: 'd', title: 'D' }, { id: 'c', title: 'C' }, { id: 'b', title: 'B' }, { id: 'a', title: 'A' }]))
    expect(await s.once()).toEqual({ written: 2, baseline: false })
    expect(await s.texts()).toEqual(['C', 'D'])
    expect(await s.once()).toEqual({ written: 0, baseline: false })
    s.team.close()
  })

  it('orders new entries by their dates when every one has a date', async () => {
    const s = await setup()
    s.server.feed(rss([{ id: 'a', title: 'A' }]))
    await s.once()
    s.server.feed(rss([
      { id: 'y', title: 'Y', date: 'Tue, 02 Jun 2026 10:00:00 GMT' },
      { id: 'z', title: 'Z', date: 'Wed, 03 Jun 2026 10:00:00 GMT' },
      { id: 'x', title: 'X', date: 'Mon, 01 Jun 2026 10:00:00 GMT' },
      { id: 'a', title: 'A' },
    ]))
    await s.once()
    expect(await s.texts()).toEqual(['X', 'Y', 'Z'])
    s.team.close()
  })

  it('a reordered feed writes nothing, and an entry that drops off and stays gone, or comes back, writes nothing', async () => {
    const s = await setup()
    s.server.feed(rss([{ id: '3', title: 'Three' }, { id: '2', title: 'Two' }, { id: '1', title: 'One' }]))
    await s.once()
    s.server.feed(rss([{ id: '1', title: 'One' }, { id: '3', title: 'Three' }, { id: '2', title: 'Two' }]))
    expect(await s.once()).toEqual({ written: 0, baseline: false })
    s.server.feed(rss([{ id: '3', title: 'Three' }]))
    expect(await s.once()).toEqual({ written: 0, baseline: false })
    s.server.feed(rss([{ id: '3', title: 'Three' }, { id: '1', title: 'One' }]))
    expect(await s.once()).toEqual({ written: 0, baseline: false })
    expect((await s.cursor())!.keys).toHaveLength(3)
    expect(await s.texts()).toEqual([])
    s.team.close()
  })

  it('keys an entry by its guid, else its link, else its title and date', async () => {
    const s = await setup()
    s.server.feed(rss([{ id: 'g1', link: 'https://e.com/1', title: 'By guid' }, { link: 'https://e.com/2', title: 'By link' }, { title: 'By hash', date: 'Mon, 01 Jun 2026 10:00:00 GMT' }]))
    await s.once()
    // The same guid with a new link and title, the same link with a new title, the same title and date: none new.
    s.server.feed(rss([{ id: 'g1', link: 'https://e.com/1b', title: 'By guid, edited' }, { link: 'https://e.com/2', title: 'By link, edited' }, { title: 'By hash', date: 'Mon, 01 Jun 2026 10:00:00 GMT' }]))
    expect(await s.once()).toEqual({ written: 0, baseline: false })
    // A new date with the same title is a new entry when there is nothing else to tell it by.
    s.server.feed(rss([{ title: 'By hash', date: 'Tue, 02 Jun 2026 10:00:00 GMT' }]))
    expect(await s.once()).toEqual({ written: 1, baseline: false })
    s.team.close()
  })

  it('writes the entry title decoded and collapsed, and a body of its link and a plain-text summary', async () => {
    const s = await setup()
    s.server.feed(rss([]))
    await s.once()
    s.server.feed(rss([{ id: 'n', link: 'https://e.com/n', title: 'Caf&#233;   &amp;amp; &#x2014;\n  news', description: '<![CDATA[<p>Hello <b>world</b></p><script>alert(1)</script>]]>' }]))
    await s.once()
    const { threads } = await s.team.readChannel({ channel: 'ops/feed' })
    expect(threads.map((thread) => [thread.message.text, thread.message.labels])).toEqual([['Café & — news\n\nhttps://e.com/n\n\nHello world', { source: 'feed' }]])
    s.team.close()
  })

  it('reads an Atom feed shaped as GitHub releases are', async () => {
    const s = await setup()
    s.server.feed(atom(['v1.0.0']), { 'content-type': 'application/atom+xml; charset=utf-8' })
    await s.once()
    s.server.feed(atom(['v1.1.0', 'v1.0.0']), { 'content-type': 'application/atom+xml; charset=utf-8' })
    expect(await s.once()).toEqual({ written: 1, baseline: false })
    expect(await s.texts()).toEqual(['v1.1.0\n\nhttps://github.com/acme/widget/releases/tag/v1.1.0\n\nNotes for v1.1.0'])
    s.team.close()
  })

  it('reads a JSON Feed', async () => {
    const s = await setup()
    const json = (ids: number[]) => JSON.stringify({ version: 'https://jsonfeed.org/version/1.1', title: 'j', items: ids.map((id) => ({ id, url: `https://j.example/${id}`, title: `Item ${id}`, content_text: 'Text' })) })
    s.server.feed(json([1]), { 'content-type': 'application/feed+json' })
    await s.once()
    s.server.feed(json([2, 1]), { 'content-type': 'application/feed+json' })
    expect(await s.once()).toEqual({ written: 1, baseline: false })
    expect(await s.texts()).toEqual(['Item 2\n\nhttps://j.example/2\n\nText'])
    s.team.close()
  })

  it('keeps the seen keys hashed, newest first, at most KEYS_MAX', async () => {
    const s = await setup()
    s.server.feed(rss([{ id: 'a', title: 'A' }]))
    await s.once()
    const cursor = (await s.cursor())!
    expect(cursor.keys).toEqual([expect.stringMatching(/^[0-9a-f]{32}$/)])
    expect(JSON.stringify(cursor)).not.toContain('"a"')
    // Put many keys there, as a long-lived feed's would be: the cursor keeps the newest, and what the feed has now.
    await s.team.backend.sourceState!.set('feed', { ...cursor, keys: [...cursor.keys, ...Array.from({ length: KEYS_MAX }, (_, i) => `old${i}`)] })
    s.server.feed(rss([{ id: 'b', title: 'B' }, { id: 'a', title: 'A' }]))
    expect(await s.once()).toEqual({ written: 1, baseline: false })
    const after = (await s.cursor())!.keys
    expect(after).toHaveLength(KEYS_MAX)
    expect(after.slice(0, 2)).toEqual([expect.stringMatching(/^[0-9a-f]{32}$/), cursor.keys[0]])
    s.team.close()
  })

  it('takes a new baseline when its URL changes', async () => {
    const s = await setup()
    s.server.feed(rss([{ id: 'a', title: 'A' }]))
    await s.once()
    s.server.feed(rss([{ id: 'b', title: 'B' }, { id: 'a', title: 'A' }]))
    expect(await s.once(undefined, { url: `${s.server.base}/other` })).toEqual({ written: 0, baseline: true })
    expect(await s.texts()).toEqual([])
    s.team.close()
  })

  it('sends the ETag and Last-Modified back, and a 304 is a good look with nothing new', async () => {
    const s = await setup()
    const body = rss([{ id: 'a', title: 'A' }])
    s.server.answer((res, headers) => {
      if (headers['if-none-match'] === '"v1"') return void res.writeHead(304).end()
      res.writeHead(200, { etag: '"v1"', 'last-modified': 'Mon, 01 Jun 2026 10:00:00 GMT' }).end(body)
    })
    await s.once()
    expect(s.server.seen[0]!['if-none-match']).toBeUndefined()
    const before = await s.cursor()
    expect(before).toMatchObject({ etag: '"v1"', modified: 'Mon, 01 Jun 2026 10:00:00 GMT' })
    expect(await s.once()).toEqual({ written: 0, baseline: false })
    expect(s.server.seen[1]).toMatchObject({ 'if-none-match': '"v1"', 'if-modified-since': 'Mon, 01 Jun 2026 10:00:00 GMT' })
    expect(await s.cursor()).toEqual(before)
    s.team.close()
  })
})

describe('a look that fails', () => {
  const code = async (promise: Promise<unknown>) => {
    try {
      await promise
      return 'ok'
    } catch (error) {
      return [(error as { code?: string }).code, (error as Error).message]
    }
  }

  it('an answer that is not 2xx, no feed, or a DOCTYPE writes nothing and leaves the cursor', async () => {
    const s = await setup()
    s.server.feed(rss([{ id: 'a', title: 'A' }]))
    await s.once()
    const before = await s.cursor()
    s.server.answer((res) => res.writeHead(503).end('down for maintenance, token=hunter2'))
    expect(await code(s.once())).toEqual(['status', expect.stringMatching(/^GET 127\.0\.0\.1:\d+\/feed answered 503$/)])
    s.server.feed('<html><body>Login</body></html>')
    expect(await code(s.once())).toEqual(['parse', expect.stringMatching(/root element is <html>/)])
    s.server.feed('<?xml version="1.0"?><!DOCTYPE rss [<!ENTITY x SYSTEM "file:///etc/passwd">]><rss><channel><item><guid>&x;</guid><title>&x;</title></item></channel></rss>')
    expect(await code(s.once())).toEqual(['parse', expect.stringMatching(/DOCTYPE/)])
    expect(await s.cursor()).toEqual(before)
    s.server.feed(rss([{ id: 'b', title: 'B' }, { id: 'a', title: 'A' }]))
    expect(await s.once()).toEqual({ written: 1, baseline: false })
    expect(await s.texts()).toEqual(['B'])
    s.team.close()
  })

  it('a body over the cap is a failed look, never a cut one, whether it says its length or not', async () => {
    const s = await setup()
    const chunk = Buffer.alloc(64 * 1024, 'x')
    s.server.answer((res) => {
      // Chunked, with no Content-Length: the cap is counted as it comes.
      res.writeHead(200, { 'content-type': 'application/rss+xml' })
      let sent = 0
      const more = () => {
        while (sent <= BODY_MAX) {
          sent += chunk.length
          if (!res.write(chunk)) return void res.once('drain', more)
        }
        res.end()
      }
      more()
    })
    expect(await code(s.once())).toEqual(['size', expect.stringMatching(/more than 4 MiB/)])
    s.server.answer((res) => res.writeHead(200, { 'content-length': String(BODY_MAX + 1) }).end())
    expect(await code(s.once())).toEqual(['size', expect.stringMatching(/more than 4 MiB/)])
    expect(await s.cursor()).toBeNull()
    s.team.close()
  })

  it('no answer is network, a slow one is timeout, and a stopped source looks at nothing', async () => {
    const s = await setup({ timeout: 300 })
    expect(await code(s.once(undefined, { url: 'http://127.0.0.1:1/feed', timeout: 10_000 }))).toEqual(['network', expect.stringMatching(/^GET 127\.0\.0\.1:1\/feed got no answer/)])
    s.server.answer(() => {})
    expect(await code(s.once())).toEqual(['timeout', expect.stringMatching(/took longer than 0s/)])
    const stop = new AbortController()
    const looking = s.once(stop.signal, { timeout: 10_000 })
    await vi.waitFor(() => expect(s.server.seen.length).toBeGreaterThanOrEqual(2))
    stop.abort()
    expect(await looking).toBeNull()
    s.team.close()
  })

  it('a 503 then a 200 says source.failing, then source.recovered', async () => {
    const s = await setup()
    s.server.answer((res) => res.writeHead(503).end())
    const stop = new AbortController()
    const running = rssStart({ ...s.spec, every: 1000 }, () => 0.5)(s.api(stop.signal))
    const types = async () => (await s.team.events({ after: 0, filter: { types: ['source.failing', 'source.recovered'] } })).events.map((event) => [event.type, event.data.error ?? null])
    await vi.waitFor(async () => expect(await types()).toEqual([['source.failing', 'status']]), { timeout: 8000 })
    expect(s.lines.some((line) => /^failing +feed {2}GET .*\/feed answered 503$/.test(line))).toBe(true)
    s.server.feed(rss([{ id: 'a', title: 'A' }]))
    await vi.waitFor(async () => expect(await types()).toEqual([['source.failing', 'status'], ['source.recovered', null]]), { timeout: 8000 })
    stop.abort()
    await running
    s.team.close()
  })
})

describe('headers that read the environment', () => {
  const SECRET = 'feed-token-0123456789abcdef'

  it('sends a ${NAME} read at each look, and the secret is never on the board or in the log', async () => {
    const s = await setup({ headers: { authorization: 'Bearer ${FEED_TOKEN}' }, env: ['FEED_TOKEN'] }, { FEED_TOKEN: SECRET })
    let fail = false
    s.server.answer((res, headers) => {
      if (headers.authorization !== `Bearer ${SECRET}`) return void res.writeHead(401).end()
      if (fail) return void res.writeHead(500).end(`bad token ${SECRET}`)
      res.writeHead(200).end(rss([{ id: 'a', title: 'A' }, ...(s.server.seen.length > 1 ? [{ id: 'b', title: 'B' }] : [])]))
    })
    await s.once()
    expect(await s.once()).toEqual({ written: 1, baseline: false })
    // A look that fails, as the host says it: in the log, in the board's health, and as source.failing.
    fail = true
    await s.api().failing(await s.once().catch((error: unknown) => error))
    const events = (await s.team.events({ after: 0 })).events
    const health = await s.team.backend.sourceState!.health('feed')
    const everything = JSON.stringify([events, health, await s.cursor(), await s.texts(), s.lines])
    expect(health).toMatchObject({ error: 'status' })
    expect(everything).not.toContain(SECRET)
    expect(everything).not.toContain('Bearer')
    s.team.close()
  })

  it('a name that is not set is a failed look, and nothing is sent', async () => {
    const s = await setup({ headers: { authorization: 'Bearer ${FEED_TOKEN}' }, env: ['FEED_TOKEN'] }, {})
    s.server.feed(rss([]))
    await expect(s.once()).rejects.toMatchObject({ code: 'env', message: `FEED_TOKEN isn't set, and the header "authorization" needs it` })
    expect(s.server.seen).toEqual([])
    s.team.close()
  })

  it('follows a redirect within the feed\'s origin, headers and all, and refuses one to another origin', async () => {
    const s = await setup({ headers: { 'x-api-key': '${FEED_TOKEN}' }, env: ['FEED_TOKEN'] }, { FEED_TOKEN: SECRET })
    let first = true
    s.server.answer((res) => {
      if (first) {
        first = false
        return void res.writeHead(302, { location: '/moved' }).end()
      }
      res.writeHead(200).end(rss([]))
    })
    expect(await s.once()).toEqual({ written: 0, baseline: true })
    expect(s.server.seen.map((headers) => headers['x-api-key'])).toEqual([SECRET, SECRET])
    // Another port is another origin: a local server it must not read, nor send the key to.
    const other = await serve()
    other.feed(rss([{ id: 'internal', title: 'Internal' }]))
    s.server.answer((res) => res.writeHead(302, { location: `${other.url}?token=abc` }).end())
    await expect(s.once()).rejects.toMatchObject({ code: 'redirect', message: expect.stringMatching(/redirected to another origin/) })
    expect(other.seen).toEqual([])
    // A redirect that never ends is a failed look too.
    s.server.answer((res) => res.writeHead(301, { location: '/feed' }).end())
    await expect(s.once()).rejects.toMatchObject({ code: 'redirect', message: expect.stringMatching(/more than 5 times/) })
    expect(await s.texts()).toEqual([])
    s.team.close()
  })
})
