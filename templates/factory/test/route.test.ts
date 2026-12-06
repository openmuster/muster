import { spawn, type ChildProcess } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { existsSync, mkdtempSync } from 'node:fs'
import { request } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { board, type Board } from '@openmuster/muster'

const HERE = fileURLToPath(new URL('..', import.meta.url))

let server: ChildProcess | null = null
let url = ''
let team: Board
let token = ''
/** The GitHub webhook's secret, as the app reads it from GITHUB_WEBHOOK_SECRET. */
const SECRET = 'gh-webhook-secret'

const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = createServer()
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number }
      probe.close(() => resolve(port))
    })
  })

/** A request with exactly these headers, `Host` among them: `fetch` won't send another name. */
const ask = (path: string, options: { method?: string; headers?: Record<string, string>; body?: unknown; until?: string } = {}) =>
  new Promise<{ status: number; type: string; body: string }>((resolve, reject) => {
    const req = request(`${url}${path}`, { method: options.method ?? 'POST', headers: options.headers }, (res) => {
      let body = ''
      const done = () => resolve({ status: res.statusCode ?? 0, type: String(res.headers['content-type'] ?? ''), body })
      res.setEncoding('utf8')
      res.on('data', (chunk: string) => {
        body += chunk
        if (options.until && body.includes(options.until)) {
          done()
          req.destroy()
        }
      })
      res.on('end', done)
    })
    req.on('error', reject)
    req.end(options.body === undefined ? undefined : JSON.stringify(options.body))
  })

// The built factory, as `next start` serves it, on a board and a config folder of the test's own.
beforeAll(async () => {
  if (!existsSync(join(HERE, '.next', 'BUILD_ID'))) throw new Error('The factory is not built: run pnpm build (pnpm check does) first.')
  const dir = mkdtempSync(join(tmpdir(), 'factory-route-'))
  const env = { MUSTER_DIR: join(dir, 'board'), MUSTER_CONFIG: join(dir, 'config') }
  // This process makes the token the way `mu token create` would, with the key kept for that board.
  Object.assign(process.env, env)
  team = board()
  token = (await team.backend.tokens.create({ profile: null, can: {}, ttl: 3600 })).token
  await team.post({ channel: 'factory/intake', text: 'first' })
  const port = await freePort()
  // Next's own script, run by this node: node_modules/.bin/next is a shell script, or a .cmd on Windows.
  server = spawn(process.execPath, [join(HERE, 'node_modules', 'next', 'dist', 'bin', 'next'), 'start', '-p', String(port), '-H', '127.0.0.1'], {
    cwd: HERE,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...env, HOME: dir, NEXT_TELEMETRY_DISABLED: '1', ALLOW_HOSTS: 'board.example.test', GITHUB_WEBHOOK_SECRET: SECRET },
  })
  let output = ''
  server.stdout!.on('data', (chunk) => (output += chunk))
  server.stderr!.on('data', (chunk) => (output += chunk))
  url = `http://127.0.0.1:${port}`
  for (let tries = 0; ; tries++) {
    if (server.exitCode !== null || tries > 120) throw new Error(`next start didn't come up:\n${output}`)
    if (await fetch(`${url}/api/board/health`).then((response) => response.ok, () => false)) break
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
}, 60_000)

afterAll(() => {
  team?.close()
  try {
    // Its own process group, so whatever Next started goes with it. Windows has no process groups.
    if (process.platform === 'win32') server!.kill()
    else process.kill(-server!.pid!, 'SIGTERM')
  } catch {
    // Already gone.
  }
})

describe('the factory route, built and started', () => {
  it('serves the board at /api/board through team.fetch, held to a token', async () => {
    const authorization = `Bearer ${token}`
    expect((await ask('/api/board/health', { method: 'GET' })).status).toBe(200)
    const refused = await ask('/api/board/head')
    expect([refused.status, JSON.parse(refused.body).error.reason]).toEqual([401, 'unauthorized'])
    const head = await ask('/api/board/head', { headers: { authorization } })
    expect([head.status, JSON.parse(head.body)]).toEqual([200, { ok: 1 }])
    const posted = await ask('/api/board/post', { headers: { authorization, 'content-type': 'application/json' }, body: { args: [{ channel: 'factory/intake', text: 'over the route' }] } })
    expect(posted.status).toBe(200)
    expect((await team.readChannel({ channel: 'factory/intake' })).threads.map((thread) => thread.message.text)).toContain('over the route')
    // The feed comes through Next as it is written, not when it ends.
    const feed = await ask('/api/board/feed?after=0', { method: 'GET', headers: { authorization }, until: 'event: message.posted' })
    expect([feed.status, feed.type]).toEqual([200, 'text/event-stream'])
    expect(feed.body).toContain('"text":"first"')
  })

  it("takes GitHub's webhook for the module's sync at /api/board/webhooks/gh, signed, with no token", async () => {
    const hook = (secret: string, number: number, title: string) => {
      const body = JSON.stringify({ action: 'opened', issue: { number, title, body: '' }, repository: { full_name: 'acme/web' }, sender: { login: 'nico' } })
      const signature = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`
      return ask('/api/board/webhooks/gh', { headers: { 'content-type': 'application/json', 'x-github-event': 'issues', 'x-github-delivery': `d-${number}`, 'x-hub-signature-256': signature }, body: JSON.parse(body) })
    }
    expect((await hook('not-the-secret', 1, 'forged')).status).toBe(401)
    expect((await hook(SECRET, 2, 'The login redirect loops')).status).toBe(200)
    expect((await team.readChannel({ channel: 'factory/issues' })).threads.map((thread) => thread.message.text)).toEqual([expect.stringMatching(/^The login redirect loops/)])
  })

  it('answers for the names in ALLOW_HOSTS, and refuses any other', async () => {
    const authorization = `Bearer ${token}`
    // The page and the board's routes take the same names: ALLOW_HOSTS reaches team.fetch, not only proxy.ts.
    const named = await ask('/api/board/head', { headers: { authorization, host: 'board.example.test' } })
    expect(named.status).toBe(200)
    for (const host of ['evil.example', 'board.example.test.evil.example']) {
      const refused = await ask('/api/board/head', { headers: { authorization, host } })
      expect([host, refused.status, JSON.parse(refused.body).error.reason]).toEqual([host, 403, 'forbidden'])
    }
    // The page itself is still behind proxy.ts.
    expect((await ask('/', { method: 'GET', headers: { host: 'evil.example' } })).status).toBe(403)
  })

  it('takes a file as large as the board does, past the size Next.js holds a body to by default', async () => {
    // 20 MB of file, about 27 MB of request: over Next's 10 MB for a body read before a proxy, under the board's 36 MB.
    const bytes = Buffer.alloc(20 * 1024 * 1024, 7)
    const put = await ask('/api/board/filePut', { headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: { args: [{ name: 'big.bin', data: bytes.toString('base64') }] } })
    expect(put.status).toBe(200)
    expect(JSON.parse(put.body).ok.size).toBe(bytes.length)
  }, 30_000)
})
