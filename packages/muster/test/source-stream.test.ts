// `source.stream()`: a connection held open, each event an item. The servers are in this process, on 127.0.0.1: an
// SSE one with node:http, and a WebSocket one written here, its handshake and frames by hand. The board is a real
// one in a folder.
import { createHash } from 'node:crypto'
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { board, source } from '../src/index.ts'
import { sourceApi } from '../src/sources/host.ts'
import type { CheckedSource, SourceApi } from '../src/sources/source.ts'
import { EVENT_MAX, retryWithin, RETRY_MAX, RETRY_MIN, streamItem, streamStart, type CheckedStream } from '../src/sources/stream.ts'
import { tempDir } from './helpers.ts'

const servers: Server[] = []
const sockets = new Set<Socket>()
const stops: (() => Promise<void>)[] = []
afterEach(async () => {
  // Each source first, so nothing connects again; then every socket, upgraded ones too, then each server.
  for (const stop of stops.splice(0)) await stop()
  for (const socket of sockets) socket.destroy()
  sockets.clear()
  for (const server of servers.splice(0)) {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
})

async function listen(server: Server) {
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return (server.address() as AddressInfo).port
}

/** An SSE server: `answer` handles each request, by its number from 0. Each open stream is in `open`, newest last. */
async function sseServer(answer: (n: number, request: IncomingMessage, response: ServerResponse) => void) {
  const seen: IncomingHttpHeaders[] = []
  const paths: string[] = []
  const open: ServerResponse[] = []
  const server = createServer((request, response) => {
    seen.push(request.headers)
    paths.push(request.url ?? '/')
    answer(seen.length - 1, request, response)
  })
  const port = await listen(server)
  return { url: `http://127.0.0.1:${port}/events`, seen, paths, open }
}

/** Starts an event stream on `response`, and keeps it open. */
const stream = (response: ServerResponse, first = '') => {
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store' })
  response.write(first || ': open\n\n')
}

/** A WebSocket frame from the server: unmasked, final, with the length in the short, 16-bit or 64-bit form. */
function frame(opcode: number, payload: Buffer) {
  const length = payload.length
  const head = length < 126 ? Buffer.from([0x80 | opcode, length]) : length < 65536 ? Buffer.from([0x80 | opcode, 126, length >> 8, length & 0xff]) : Buffer.concat([Buffer.from([0x80 | opcode, 127]), (() => {
    const size = Buffer.alloc(8)
    size.writeBigUInt64BE(BigInt(length))
    return size
  })()])
  return Buffer.concat([head, payload])
}

/** A WebSocket server, RFC 6455's handshake by hand: `connected` is called with each connection, by its number from 0. */
async function wsServer(connected: (n: number, socket: { text(message: string): void; binary(bytes: Buffer): void; drop(): void }) => void) {
  const seen: IncomingHttpHeaders[] = []
  const server = createServer((_request, response) => response.writeHead(426).end())
  server.on('upgrade', (request: IncomingMessage, socket: Socket) => {
    seen.push(request.headers)
    sockets.add(socket)
    const accept = createHash('sha1').update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    // The client's frames are masked. Only its close is read: answered with a close, then the end.
    socket.on('data', (data: Buffer) => {
      if ((data[0]! & 0x0f) === 0x8 && socket.writable) socket.end(frame(0x8, Buffer.from([0x03, 0xe8])))
    })
    socket.on('error', () => {})
    connected(seen.length - 1, { text: (message) => socket.write(frame(0x1, Buffer.from(message))), binary: (bytes) => socket.write(frame(0x2, bytes)), drop: () => socket.destroy() })
  })
  const port = await listen(server)
  return { url: `ws://127.0.0.1:${port}/socket`, seen }
}

/** A board, and a stream source run on it straight, fast: reconnects in milliseconds. */
function setup(url: string, more: Partial<CheckedStream> = {}, env: NodeJS.ProcessEnv = {}, perMinute = 600, wrap: (api: SourceApi) => SourceApi = (api) => api) {
  const team = board({ dir: join(tempDir(), 'board'), principal: 'local:user:ada' })
  const lines: string[] = []
  const checked: CheckedSource = { name: 'events', kind: 'stream', channel: 'ops/events', creates: 'message', ready: false, for: null, on: null, perMinute, enabled: true, start: () => {} }
  const spec: CheckedStream = { name: 'events', url, headers: {}, env: [], path: null, key: null, title: null, ...more }
  const stop = new AbortController()
  const api = wrap(sourceApi(team, checked, stop.signal, (line) => lines.push(line)))
  const running = streamStart(spec, { random: () => 0.5, from: env, timing: { retry: 20, retryMin: 10, steady: 60_000, connectTimeout: 3000 } })(api)
  let done = false
  const end = async () => {
    if (done) return
    done = true
    stop.abort()
    await running.catch(() => {})
    team.close()
  }
  stops.push(end)
  const texts = async () => (await team.readChannel({ channel: 'ops/events', limit: 500 })).threads.map((thread) => thread.message.text).reverse()
  const titles = async () => (await texts()).map((text) => text.split('\n')[0])
  const events = async () => (await team.events({ after: 0 })).events
  return { team, lines, running, texts, titles, events, end, stop }
}

describe('source.stream in the board module', () => {
  it('is checked when board() is called: the URL, the paths, what it sends', () => {
    const bad = (options: Record<string, unknown>, why: RegExp) => expect(() => board({ memory: true, sources: { events: source.stream({ to: { channel: 'ops/events' }, url: 'https://example.com/events', ...options } as never) } })).toThrow(why)
    bad({ url: 'not a url' }, /an http or https URL that sends text\/event-stream, or a ws or wss URL/)
    bad({ url: 'ftp://example.com/x' }, /or a ws or wss URL/)
    bad({ url: 'https://ada:hunter2@example.com/' }, /user name or password/)
    bad({ url: 'wss://ada@example.com/' }, /user name or password/)
    bad({ path: 'a..b' }, /"path" .* is a dotted path/)
    bad({ key: '' }, /"key" .* is a dotted path/)
    bad({ title: 7 }, /"title" .* is a dotted path/)
    bad({ headers: { authorization: 'Bearer ${TOKEN}' } }, /reads \$\{TOKEN\}, which isn't in "env"/)
    bad({ headers: { authorization: 'a\r\nx-evil: 1' } }, /is text on one line/)
    bad({ headers: { 'bad header': 'x' } }, /isn't a header name/)
    bad({ env: ['NOT OK'] }, /environment variable names/)
    bad({ every: '5m' }, /has "every", which it doesn't take/)
    bad({ timeout: '5m' }, /has "timeout", which it doesn't take/)
    const team = board({ memory: true, sources: { events: source.stream({ to: { channel: 'ops/events' }, url: 'wss://example.com/socket?token=not-shown', headers: { authorization: 'Bearer ${EVENTS_TOKEN}' }, env: ['EVENTS_TOKEN'] }) } })
    // What mu sources and mu doctor read: the URL's origin and path, and the names. Never a header, never the query.
    expect(team.sources).toEqual([{ name: 'events', kind: 'stream', channel: 'ops/events', creates: 'message', ready: false, for: null, on: null, perMinute: 60, enabled: true, stream: { url: 'wss://example.com/socket', env: ['EVENTS_TOKEN'] } }])
  })

  it('a stream asks for a pause within bounds', () => {
    expect(retryWithin(0)).toBe(RETRY_MIN)
    expect(retryWithin(5000)).toBe(5000)
    expect(retryWithin(86_400_000)).toBe(RETRY_MAX)
  })
})

describe('the item an event is', () => {
  const plain = { path: null, key: null, title: null }
  it('a plain line is its own title; more lines, or a long one, are the body too', () => {
    expect(streamItem(plain, 'build failed', null, 'r.1')).toEqual({ key: expect.stringMatching(/^at:r\.1:/), title: 'build failed' })
    expect(streamItem(plain, 'first\nsecond', null, 'r.2')).toEqual({ key: expect.any(String), title: 'first', body: 'first\nsecond' })
    expect(streamItem(plain, '   ', null, 'r.3')).toBe(null)
    // The same data at another place in the stream is another key: written each time it comes.
    expect((streamItem(plain, 'x', null, 'r.4') as { key: string }).key).not.toBe((streamItem(plain, 'x', null, 'r.5') as { key: string }).key)
  })

  it('JSON is read for its id and title by default, the SSE id first, and its own fields never spread', () => {
    const data = JSON.stringify({ id: 42, title: 'Deploy 42', labels: { source: 'forged' }, body: 'x' })
    expect(streamItem(plain, data, null, 'r.1')).toEqual({ key: 'key:42', title: 'Deploy 42', body: JSON.stringify(JSON.parse(data), null, 2) })
    expect(streamItem(plain, data, 'e-9', 'r.1')).toMatchObject({ key: 'id:e-9' })
    // No title: the JSON, on one line.
    expect(streamItem(plain, '{"n":1}', null, 'r.2')).toMatchObject({ title: '{"n":1}' })
  })

  it('reads path, key and title where they say; nothing at path is skipped', () => {
    const spec = { path: 'payload', key: 'ref.sha', title: 'name' }
    expect(streamItem(spec, JSON.stringify({ payload: { ref: { sha: 'abc' }, name: 'main moved' } }), null, 'r.1')).toMatchObject({ key: 'key:abc', title: 'main moved' })
    expect(streamItem(spec, '{"other":1}', null, 'r.1')).toEqual({ skip: 'an event with nothing at "payload"' })
    // Data that isn't JSON is a plain line, whatever path says.
    expect(streamItem(spec, 'just text', null, 'r.1')).toMatchObject({ title: 'just text' })
  })
})

describe('a stream source over SSE', () => {
  it('writes each event as it comes: data lines joined, event types and comments ignored', async () => {
    const server = await sseServer((_n, _request, response) => {
      stream(response, ': hello\n\nevent: deploy\ndata: line one\ndata: line two\n\n: keep-alive\n\ndata: plain\n\ndata: plain\n\n')
    })
    const s = setup(server.url)
    await vi.waitFor(async () => expect(await s.texts()).toEqual(['line one\n\nline one\nline two', 'plain', 'plain']), { timeout: 5000 })
    expect(server.seen[0]!.accept).toBe('text/event-stream')
  })

  it('a drop writes nothing and connects again, sending Last-Event-ID; an event sent again is not written twice', async () => {
    const server = await sseServer((n, _request, response) => {
      if (n === 0) {
        stream(response, 'id: 1\ndata: one\n\nid: 2\ndata: two\n\n')
        setTimeout(() => response.destroy(), 50)
      } else {
        // This server ignores Last-Event-ID, and sends the last one again.
        stream(response, 'id: 2\ndata: two\n\nid: 3\ndata: three\n\n')
      }
    })
    const s = setup(server.url)
    await vi.waitFor(async () => expect(await s.texts()).toEqual(['one', 'two', 'three']), { timeout: 5000 })
    expect(server.seen[0]!['last-event-id']).toBeUndefined()
    expect(server.seen[1]!['last-event-id']).toBe('2')
    expect(await s.team.backend.sourceState!.get('events')).toMatchObject({ id: '3' })
    // A drop is no failure.
    expect((await s.events()).map((event) => event.type)).not.toContain('source.failing')
    expect(s.lines.some((line) => line.includes('the connection dropped') || line.includes('the stream ended'))).toBe(true)
  })

  it('an event cut off by a drop is asked for again: the last ID moves only once an event ends', async () => {
    const server = await sseServer((n, _request, response) => {
      if (n === 0) {
        stream(response, 'id: 1\ndata: one\n\nid: 2\ndata: tw')
        setTimeout(() => response.destroy(), 50)
      } else stream(response, 'id: 2\ndata: two\n\n')
    })
    const s = setup(server.url)
    await vi.waitFor(async () => expect(await s.texts()).toEqual(['one', 'two']), { timeout: 5000 })
    expect(server.seen[1]!['last-event-id']).toBe('1')
  })

  it('carries the last ID over a restart, from the cursor', async () => {
    const server = await sseServer((n, _request, response) => stream(response, n === 0 ? 'id: 7\ndata: seven\n\n' : 'data: later\n\n'))
    const dir = tempDir()
    const make = () => {
      const team = board({ dir: join(dir, 'board'), principal: 'local:user:ada' })
      const checked: CheckedSource = { name: 'events', kind: 'stream', channel: 'ops/events', creates: 'message', ready: false, for: null, on: null, perMinute: 60, enabled: true, start: () => {} }
      const stop = new AbortController()
      const running = streamStart({ name: 'events', url: server.url, headers: {}, env: [], path: null, key: null, title: null }, { from: {}, timing: { retry: 20, retryMin: 10 } })(sourceApi(team, checked, stop.signal, () => {}))
      return { team, stop, running }
    }
    const first = make()
    await vi.waitFor(async () => expect(await first.team.backend.sourceState!.get('events')).toMatchObject({ id: '7' }), { timeout: 5000 })
    first.stop.abort()
    await first.running
    first.team.close()
    const second = make()
    stops.push(async () => {
      second.stop.abort()
      await second.running
      second.team.close()
    })
    await vi.waitFor(() => expect(server.seen[1]?.['last-event-id']).toBe('7'), { timeout: 5000 })
  })

  it('a 503 says failing once; a good connection that delivers says recovered', async () => {
    const server = await sseServer((n, _request, response) => {
      if (n < 2) return response.writeHead(503).end('down')
      stream(response, 'data: back\n\n')
    })
    const s = setup(server.url)
    await vi.waitFor(async () => expect(await s.texts()).toEqual(['back']), { timeout: 5000 })
    await vi.waitFor(async () => expect((await s.events()).filter((event) => event.type.startsWith('source.')).map((event) => [event.type, event.data.error])).toEqual([
      ['source.failing', 'status'],
      ['source.recovered', undefined],
    ]), { timeout: 5000 })
    expect(s.lines.some((line) => /failing +events {2}answered 503 Service Unavailable/.test(line))).toBe(true)
  })

  it('an answer that is not text/event-stream is a protocol failure', async () => {
    const server = await sseServer((_n, _request, response) => response.writeHead(200, { 'content-type': 'application/json' }).end('{}'))
    const s = setup(server.url)
    await vi.waitFor(async () => expect((await s.team.backend.sourceState!.health('events'))?.error).toBe('protocol'), { timeout: 5000 })
    expect((await s.team.backend.sourceState!.health('events'))!.message).toBe('answered application/json, not text/event-stream')
  })

  it('reads JSON at path, written once per key, titled where title says', async () => {
    const event = (ref: string, name: string) => `data: ${JSON.stringify({ payload: { ref, name } })}\n\n`
    const server = await sseServer((_n, _request, response) => stream(response, event('r1', 'first') + event('r1', 'first again') + event('r2', 'second')))
    const s = setup(server.url, { path: 'payload', key: 'ref', title: 'name' })
    await vi.waitFor(async () => expect(await s.titles()).toEqual(['first', 'second']), { timeout: 5000 })
  })

  it('skips an event over 64 KiB, saying so, and goes on', async () => {
    const server = await sseServer((_n, _request, response) => stream(response, `data: ${'z'.repeat(EVENT_MAX + 10)}\n\ndata: after\n\n`))
    const s = setup(server.url)
    await vi.waitFor(async () => expect(await s.texts()).toEqual(['after']), { timeout: 5000 })
    expect(s.lines.some((line) => line.includes('skipped an event over 64 KiB'))).toBe(true)
  })

  it('drops a huge line with no newline as it comes, and keeps working after it', async () => {
    const server = await sseServer((_n, _request, response) => {
      stream(response, 'data: ')
      // 4 MiB with no line end, in pieces: never held whole.
      const piece = 'z'.repeat(256 * 1024)
      for (let n = 0; n < 16; n++) response.write(piece)
      response.write('\n\ndata: after\n\n')
      setTimeout(() => response.write('data: still here\n\n'), 50)
    })
    const s = setup(server.url)
    await vi.waitFor(async () => expect(await s.texts()).toEqual(['after', 'still here']), { timeout: 10_000 })
    expect(s.lines.filter((line) => line.includes('skipped an event over 64 KiB'))).toHaveLength(1)
    expect((await s.events()).map((event) => event.type)).not.toContain('source.failing')
  })

  it('writes many events in order, each awaited', async () => {
    const all = Array.from({ length: 150 }, (_, n) => `data: event ${n}\n\n`).join('')
    const server = await sseServer((_n, _request, response) => stream(response, all))
    const s = setup(server.url)
    await vi.waitFor(async () => expect(await s.texts()).toHaveLength(150), { timeout: 15_000 })
    expect(await s.texts()).toEqual(Array.from({ length: 150 }, (_, n) => `event ${n}`))
  })

  it('follows a redirect within its origin; one to another origin is refused, and nothing is asked there', async () => {
    const elsewhere = await sseServer((_n, _request, response) => stream(response, 'data: from elsewhere\n\n'))
    const server = await sseServer((_n, request, response) => {
      if (request.url === '/events') return response.writeHead(302, { location: '/moved' }).end()
      if (request.url === '/moved') return response.writeHead(302, { location: `${elsewhere.url}?token=hidden` }).end()
    })
    const s = setup(server.url)
    await vi.waitFor(async () => expect((await s.team.backend.sourceState!.health('events'))?.error).toBe('redirect'), { timeout: 5000 })
    expect(server.paths.slice(0, 2)).toEqual(['/events', '/moved'])
    expect(elsewhere.seen).toEqual([])
    const health = await s.team.backend.sourceState!.health('events')
    expect(health!.message).toBe(`redirected to ${new URL(elsewhere.url).origin}, another origin, which a stream source doesn't follow`)
    expect(await s.texts()).toEqual([])
  })

  it('reads a header secret from env at each connection, and never writes or says it', async () => {
    const secret = 'sk-test-not-a-real-token-77aa'
    const server = await sseServer((n, request, response) => {
      // Refused once, the secret in the answer and the status text; then let in.
      if (n === 0) return response.writeHead(401, `bad ${secret}`).end(`bad token ${request.headers.authorization}`)
      stream(response, `data: ${JSON.stringify({ id: 1, title: 'in' })}\n\n`)
    })
    const s = setup(`${server.url}?key=${secret}`, { headers: { authorization: 'Bearer ${EVENTS_TOKEN}' }, env: ['EVENTS_TOKEN'] }, { EVENTS_TOKEN: secret })
    await vi.waitFor(async () => expect(await s.titles()).toEqual(['in']), { timeout: 5000 })
    expect(server.seen[1]!.authorization).toBe(`Bearer ${secret}`)
    const events = JSON.stringify(await s.events())
    expect(events).toContain('source.failing')
    expect(events).toContain('source.recovered')
    const said = [events, JSON.stringify(await s.team.backend.sourceState!.get('events')), JSON.stringify(await s.team.backend.sourceState!.health('events')), s.lines.join('\n')]
    for (const each of said) expect(each).not.toContain(secret)
  })

  it('a header variable that is not set fails with env, naming it and nothing else', async () => {
    const server = await sseServer((_n, _request, response) => stream(response))
    const s = setup(server.url, { headers: { authorization: 'Bearer ${EVENTS_TOKEN}' }, env: ['EVENTS_TOKEN'] }, {})
    await vi.waitFor(async () => expect((await s.team.backend.sourceState!.health('events'))?.error).toBe('env'), { timeout: 5000 })
    expect(server.seen).toEqual([])
  })
})

describe('a stream source over a WebSocket', () => {
  it('writes each text message, skips a binary one, and connects again after a drop, with its headers', async () => {
    const server = await wsServer((n, socket) => {
      if (n === 0) {
        socket.text('hello')
        socket.binary(Buffer.from([1, 2, 3]))
        socket.text(JSON.stringify({ id: 'x', title: 'X happened' }))
        setTimeout(() => socket.drop(), 50)
      } else {
        socket.text(JSON.stringify({ id: 'x', title: 'X happened' }))
        socket.text('again')
      }
    })
    const s = setup(server.url, { headers: { authorization: 'Bearer ${WS_TOKEN}' }, env: ['WS_TOKEN'] }, { WS_TOKEN: 'ws-secret-1' })
    await vi.waitFor(async () => expect(await s.titles()).toEqual(['hello', 'X happened', 'again']), { timeout: 5000 })
    expect(server.seen.map((headers) => headers.authorization)).toEqual(['Bearer ws-secret-1', 'Bearer ws-secret-1'])
    expect(s.lines.some((line) => line.includes('skipped a binary message'))).toBe(true)
    expect((await s.events()).map((event) => event.type)).not.toContain('source.failing')
  })

  it('a message over 64 KiB is skipped, sent with the long length form', async () => {
    const server = await wsServer((_n, socket) => {
      socket.text('z'.repeat(EVENT_MAX + 1))
      socket.text('y'.repeat(300))
      socket.text('after')
    })
    const s = setup(server.url)
    await vi.waitFor(async () => expect(await s.titles()).toEqual([`${'y'.repeat(199)}…`, 'after']), { timeout: 5000 })
    expect(s.lines.some((line) => line.includes('skipped an event over 64 KiB'))).toBe(true)
  })

  it('skips many oversized messages before keeping them, saying so once, and keeps working', async () => {
    const server = await wsServer((_n, socket) => {
      const big = 'z'.repeat(EVENT_MAX + 1)
      for (let n = 0; n < 40; n++) socket.text(big)
      socket.text('after')
      setTimeout(() => socket.text('still here'), 50)
    })
    const s = setup(server.url)
    await vi.waitFor(async () => expect(await s.texts()).toEqual(['after', 'still here']), { timeout: 10_000 })
    expect(s.lines.filter((line) => line.includes('skipped an event over 64 KiB'))).toHaveLength(1)
    expect((await s.events()).map((event) => event.type)).not.toContain('source.failing')
  })

  it('stops, though messages still wait to be written after the connection closed', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    let emitting = false
    const server = await wsServer((_n, socket) => {
      for (const message of ['one', 'two', 'three']) socket.text(message)
      setTimeout(() => socket.drop(), 50)
    })
    const s = setup(server.url, {}, {}, 600, (api) => ({
      ...api,
      emit: async (item) => {
        emitting = true
        await gate
        return api.emit(item)
      },
    }))
    await vi.waitFor(() => expect(emitting).toBe(true), { timeout: 5000 })
    // Long enough for the close to come in while the first write waits: what is being checked is the stop after it.
    await new Promise((resolve) => setTimeout(resolve, 200))
    s.stop.abort()
    release()
    const ended = await Promise.race([s.running.then(() => 'stopped'), new Promise((resolve) => setTimeout(() => resolve('hung'), 3000))])
    expect(ended).toBe('stopped')
    expect((await s.texts()).length).toBeLessThanOrEqual(1)
  })

  it('a handshake refused is a network failure, and a later one that delivers recovers', async () => {
    let refuse = true
    const server = await wsServer((_n, socket) => socket.text('up'))
    // Refused, as a plain HTTP answer to the upgrade, until told otherwise.
    const [http] = servers.slice(-1)
    const listeners = http!.listeners('upgrade') as ((request: IncomingMessage, socket: Socket, head: Buffer) => void)[]
    http!.removeAllListeners('upgrade')
    http!.on('upgrade', (request: IncomingMessage, socket: Socket, head: Buffer) => {
      if (refuse) return socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n')
      for (const listener of listeners) listener(request, socket, head)
    })
    const s = setup(server.url)
    await vi.waitFor(async () => expect((await s.team.backend.sourceState!.health('events'))?.error).toBe('network'), { timeout: 5000 })
    refuse = false
    await vi.waitFor(async () => expect(await s.titles()).toEqual(['up']), { timeout: 5000 })
    await vi.waitFor(async () => expect((await s.events()).map((event) => event.type)).toContain('source.recovered'), { timeout: 5000 })
  })
})

describe('a stream source the host runs', () => {
  it('runs from the board module, and stops with the host', async () => {
    const server = await sseServer((_n, _request, response) => stream(response, 'data: from the host\n\n'))
    const team = board({ dir: join(tempDir(), 'board'), principal: 'local:user:ada', sources: { events: source.stream({ to: { channel: 'ops/events' }, url: server.url }) } })
    const host = team.start({ log: () => {} })
    stops.push(async () => {
      host.stop()
      await host.done
      team.close()
    })
    await vi.waitFor(async () => expect((await team.readChannel({ channel: 'ops/events' })).threads.map((thread) => thread.message.text)).toEqual(['from the host']), { timeout: 8000 })
  })
})
