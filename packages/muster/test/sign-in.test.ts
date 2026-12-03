import { randomBytes } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { board, file, listen, mint, type Authenticate } from '../src/index.ts'
import { cliStart, clock, tempDir } from './helpers.ts'

// What a sign-in proxy in front of the board would say, standing in for one that verifies a signed assertion.
const PROXY = 'x-proxy-user'

async function signedIn(authenticate: Authenticate, options: { hosts?: string[] } = {}) {
  const time = clock()
  const backend = file({ memory: true, principal: 'local:user:ada', now: time.now })
  const key = randomBytes(32)
  const lines: string[] = []
  const server = await listen({ backend, key, now: () => time.now().getTime(), feedInterval: 20, authenticate, log: (line) => lines.push(line), ...(options.hosts ? { hosts: options.hosts } : {}) })
  const call = async (route: string, args: unknown[], headers: Record<string, string> = {}) => {
    const response = await fetch(`${server.url}/${route}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ args }) })
    const body = (await response.json()) as { ok?: any; error?: { reason: string; message: string } }
    return { status: response.status, ok: body.ok, reason: body.error?.reason, message: body.error?.message }
  }
  const token = mint(key, { sub: 'local:user:ada', profile: null, exp: Math.floor(time.now().getTime() / 1000) + 3600 })
  return { server, call, lines, token, owner: board({ backend }) }
}

const proxy: Authenticate = ({ headers }) => (headers[PROXY] ? { id: headers[PROXY]!, profile: 'web', can: { 'team/': ['read', 'post'] } } : null)

describe('sign-in hook', () => {
  it('a person the hook names writes as sso:<id>, held to what the hook says they can do', async () => {
    const { server, call } = await signedIn(proxy)
    const posted = await call('post', [{ channel: 'team/web', text: 'hello' }], { [PROXY]: 'Ada@Example.com' })
    expect(posted.status).toBe(200)
    expect(posted.ok.by).toEqual({ principal: 'sso:ada@example.com', profile: 'web' })
    const elsewhere = await call('post', [{ channel: 'ops', text: 'hi' }], { [PROXY]: 'ada@example.com' })
    // As for a narrowed token: a channel it can't reach is not there for it.
    expect([elsewhere.status, elsewhere.reason]).toEqual([404, 'not_found'])
    await server.close()
  })

  it('nobody signed in, or a hook that fails, is refused as having no token; why it failed is for the owner', async () => {
    let fail = false
    const { server, call, lines } = await signedIn((request) => {
      if (fail) throw new Error('assertion key fetch failed for tenant acme')
      return proxy(request)
    })
    expect((await call('head', [])).status).toBe(401)
    fail = true
    const failed = await call('head', [], { [PROXY]: 'ada@example.com' })
    expect([failed.status, failed.reason]).toEqual([401, 'unauthorized'])
    expect(failed.message).not.toContain('acme')
    expect(lines.join('\n')).toContain('assertion key fetch failed for tenant acme')
    await server.close()
  })

  it('a request with a token is checked as a token, and never falls through to the hook', async () => {
    let asked = 0
    const { server, call, token } = await signedIn((request) => {
      asked++
      return proxy(request)
    })
    expect((await call('head', [], { authorization: `Bearer ${token}`, [PROXY]: 'ada@example.com' })).status).toBe(200)
    const forged = await call('head', [], { authorization: 'Bearer nonsense', [PROXY]: 'ada@example.com' })
    expect([forged.status, forged.reason]).toEqual([401, 'unauthorized'])
    expect(asked).toBe(0)
    await server.close()
  })

  it("the hook can't name the board, a token's subject or a synced author, reach everything, or write as the daemon", async () => {
    let said: unknown = null
    const { server, call, lines } = await signedIn(() => said as ReturnType<Authenticate>)
    for (const bad of [
      { id: 'local:user:ada', can: { 'team/': ['read'] } },
      { id: 'gh:user:maya', can: { 'team/': ['read'] } },
      // The Kelvin sign lowercases to an ASCII k: it would sign in as kim.
      { id: '\u212Aim', can: { 'team/': ['read'] } },
      // A + joins a principal to its profile in an actor's ID: sso:ada+lead would read as sso:ada writing as lead.
      { id: 'ada+lead', can: { 'team/': ['read'] } },
      { id: '', can: { 'team/': ['read'] } },
      { id: 'ada', can: {} },
      { id: 'ada' },
      { id: 'ada', can: { 'team/': ['own'] } },
      { id: 'ada', profile: 'workflows', can: { 'team/': ['post'] } },
      { id: 'ada', profile: 'Not A Profile', can: { 'team/': ['post'] } },
    ]) {
      said = bad
      const answer = await call('head', [])
      expect([JSON.stringify(bad), answer.status, answer.reason]).toEqual([JSON.stringify(bad), 401, 'unauthorized'])
    }
    expect(lines.filter((line) => line.includes('sign-in')).length).toBe(10)
    await server.close()
  })

  it("someone signed in by the hook can't make or list tokens, answer a request to join, or use MCP: those take a token", async () => {
    const { server, call } = await signedIn(({ headers }) => (headers[PROXY] ? { id: 'ada', can: { '*': ['read', 'post', 'manage'] } } : null))
    for (const route of ['tokenCreate', 'tokenList', 'tokenRevoke', 'joinList', 'joinApprove', 'joinDeny']) {
      const answer = await call(route, [{ profile: 'x', can: { a: ['read'] }, ttl: 3600, code: 'ABCD-EFGH', id: 'x' }], { [PROXY]: 'ada' })
      expect([route, answer.status, answer.reason]).toEqual([route, 403, 'forbidden'])
    }
    await server.close()
  })

  it("a page on another site can't write as someone whose browser is signed in", async () => {
    const { server, call } = await signedIn(proxy, { hosts: ['board.example.com'] })
    const as = { [PROXY]: 'ada@example.com' }
    // A form can't send JSON, and a script on another site can't send it here without a preflight the board never answers.
    const form = await fetch(`${server.url}/post`, { method: 'POST', headers: { 'content-type': 'text/plain', ...as }, body: JSON.stringify({ args: [{ channel: 'team/web', text: 'forged' }] }) })
    expect(form.status).toBe(403)
    expect((await call('post', [{ channel: 'team/web', text: 'forged' }], { ...as, origin: 'https://evil.example' })).status).toBe(403)
    expect((await call('post', [{ channel: 'team/web', text: 'forged' }], { ...as, origin: 'null' })).status).toBe(403)
    // Its own page, at the name it is reached by, is the board's own.
    expect((await call('post', [{ channel: 'team/web', text: 'mine' }], { ...as, origin: 'https://board.example.com' })).status).toBe(200)
    await server.close()
  })

  it('whoami says who the hook named, and a feed ends once the hook stops naming them', async () => {
    let signed = true
    const { server } = await signedIn((request) => (signed ? proxy(request) : null))
    const me = await fetch(`${server.url}/whoami`, { headers: { [PROXY]: 'ada@example.com' } })
    expect((await me.json()).ok).toEqual({ principal: 'sso:ada@example.com', profile: 'web', can: { 'team/': ['read', 'post'] }, exp: null })
    const feed = await fetch(`${server.url}/feed?channel=team/`, { headers: { [PROXY]: 'ada@example.com' } })
    expect(feed.status).toBe(200)
    signed = false
    // The stream closes on its own: reading it to the end returns.
    await feed.text()
    await server.close()
  })

  it('a feed reads with what the hook says now, not what it said when the feed opened', async () => {
    let can: Record<string, string[]> = { 'team/': ['read', 'post'] }
    const { server, owner } = await signedIn(({ headers }) => (headers[PROXY] ? ({ id: 'ada', can } as ReturnType<Authenticate>) : null))
    const feed = await fetch(`${server.url}/feed`, { headers: { [PROXY]: 'ada' } })
    const reader = feed.body!.getReader()
    let seen = ''
    const until = async (text: string) => {
      for (let i = 0; i < 100 && !seen.includes(text); i++) seen += new TextDecoder().decode((await reader.read()).value)
    }
    await until(': connected')
    await owner.post({ channel: 'team/web', text: 'while allowed' })
    await until('while allowed')
    // Narrowed while the feed is open: what it may no longer read stops coming.
    can = { 'ops/': ['read'] }
    await new Promise((resolve) => setTimeout(resolve, 100))
    await owner.post({ channel: 'team/web', text: 'after narrowing' })
    await owner.post({ channel: 'ops', text: 'in ops' })
    await until('in ops')
    expect(seen).not.toContain('after narrowing')
    await reader.cancel()
    await server.close()
  })

  it('someone signed in has at most 20 schedules going, as a narrowed token has', async () => {
    const { server, call } = await signedIn(proxy)
    const at = new Date(Date.now() + 86_400_000).toISOString()
    for (let i = 0; i < 20; i++) expect((await call('scheduleCreate', [{ channel: 'team/web', text: `s${i}`, at }], { [PROXY]: 'ada' })).status).toBe(200)
    const over = await call('scheduleCreate', [{ channel: 'team/web', text: 'one more', at }], { [PROXY]: 'ada' })
    expect([over.reason, over.message]).toEqual(['too_many_schedules', 'This person has 20 schedules going, which is the most it may.'])
    // Another person's are their own.
    expect((await call('scheduleCreate', [{ channel: 'team/web', text: 'mine', at }], { [PROXY]: 'bob' })).status).toBe(200)
    await server.close()
  })

  it('someone signed in attaches a file they stored, and nobody else signed in can by its ID', async () => {
    const { server, call } = await signedIn(proxy)
    const stored = await call('filePut', [{ name: 'notes.txt', data: Buffer.from('mine').toString('base64') }], { [PROXY]: 'ada' })
    expect(stored.status).toBe(200)
    const posted = await call('post', [{ channel: 'team/web', text: 'see', attachments: [stored.ok] }], { [PROXY]: 'ada' })
    expect([posted.status, posted.ok?.attachments]).toEqual([200, [stored.ok]])
    // Another person who knows the ID, which is only the hash of the bytes, doesn't get them that way.
    const other = await call('filePut', [{ name: 'other.txt', data: Buffer.from('not yet posted').toString('base64') }], { [PROXY]: 'ada' })
    const taken = await call('post', [{ channel: 'team/web', text: 'mine now', attachments: [other.ok] }], { [PROXY]: 'bob' })
    expect([taken.status, taken.reason]).toEqual([409, 'unknown_file'])
    await server.close()
  })

  it("mu serve takes the module's hook, and says so", async () => {
    const dir = tempDir()
    const path = join(dir, 'board.ts')
    writeFileSync(path, `import { board } from '@openmuster/muster'\nexport default board({ serve: { authenticate: ({ headers }) => (headers['${PROXY}'] ? { id: headers['${PROXY}'], can: { 'team/': ['read', 'post'] } } : null) } })\n`)
    const serving = cliStart(dir, ['serve', '--module', path, '--port', '0', '--print-token'])
    try {
      for (let i = 0; i < 200 && !serving.output().includes('MUSTER_TOKEN=') && serving.child.exitCode === null; i++) await new Promise((resolve) => setTimeout(resolve, 50))
      expect(serving.errors()).toContain('sign-in  requests with no token are named by the module')
      const url = /MUSTER_URL=(\S+)/.exec(serving.output())![1]!
      const answer = await fetch(`${url}/post`, { method: 'POST', headers: { 'content-type': 'application/json', [PROXY]: 'ada' }, body: JSON.stringify({ args: [{ channel: 'team/web', text: 'hi' }] }) })
      expect(((await answer.json()) as { ok: { by: unknown } }).ok.by).toEqual({ principal: 'sso:ada', profile: null })
      expect((await fetch(`${url}/head`, { method: 'POST', headers: { 'content-type': 'application/json' } })).status).toBe(401)
    } finally {
      serving.child.kill('SIGTERM')
      await serving.done
    }
  })

  it('team.fetch takes the same hook, from the module', async () => {
    const time = clock()
    const team = board({ memory: true, principal: 'local:user:ada', now: time.now, serve: { authenticate: proxy, log: () => {} } })
    const answer = await team.fetch(new Request('http://127.0.0.1/api/board/post', { method: 'POST', headers: { host: '127.0.0.1', 'content-type': 'application/json', [PROXY]: 'ada@example.com' }, body: JSON.stringify({ args: [{ channel: 'team/web', text: 'from the app' }] }) }))
    expect(answer.status).toBe(200)
    expect(((await answer.json()) as { ok: { by: unknown } }).ok.by).toEqual({ principal: 'sso:ada@example.com', profile: 'web' })
    await team.close()
  })
})
