import { afterEach, describe, expect, it } from 'vitest'
import { file } from '../src/index.ts'
import { JOINS_MAX } from '../src/serve/joins.ts'
import { cli, cliStart, clock, reason, tempDir } from './helpers.ts'

// Each test waits for what its processes print, never for a set time: this bounds only a test that hangs.
const BOUND = 60_000

type Started = ReturnType<typeof cliStart>

/** Every process a test started, stopped after it even when the test failed before it could stop them. */
const running = new Set<Started>()
afterEach(async () => {
  for (const started of running) started.child.kill('SIGTERM')
  await Promise.all([...running].map((started) => started.done))
  running.clear()
})

const start = (dir: string, args: string[]) => {
  const started = cliStart(dir, args)
  running.add(started)
  return started
}

/**
 * What a process printed once `pattern` matches it, read as it arrives: no polling, and no time limit but the
 * test's own. Patterns end in a newline, so a line split between two chunks is never read half-written. A
 * process that exits first fails the wait with what it printed.
 */
function printed(started: Started, stream: 'stdout' | 'stderr', pattern: RegExp): Promise<RegExpExecArray> {
  return new Promise((resolve, reject) => {
    const text = () => (stream === 'stdout' ? started.output() : started.errors())
    const look = () => {
      const found = pattern.exec(text())
      if (!found) return
      started.child[stream].off('data', look)
      resolve(found)
    }
    // Added after cliStart's own listener, so text() already holds each chunk this one is told about.
    started.child[stream].on('data', look)
    look()
    void started.done.then((ran) => reject(new Error(`exited (${ran.code ?? ran.signal}) before printing ${pattern}:\n${ran.stdout}${ran.stderr}`)))
  })
}

async function serve(extra: string[] = ['--allow-joins']) {
  const dir = tempDir()
  await cli(dir, ['post', 'general', 'board exists'])
  const serving = start(dir, ['serve', '--port', '0', '--print-token', ...extra])
  const [, url, owner] = await printed(serving, 'stdout', /export MUSTER_URL=(\S+)\n\s*export MUSTER_TOKEN=(\S+)\n/)
  const stop = async () => {
    serving.child.kill('SIGTERM')
    await serving.done
    running.delete(serving)
  }
  return { dir, url: url!, owner: owner!, serving, stop }
}

/** Starts `mu join` and waits for the code it prints for the owner. */
async function ask(dir: string, url: string, args: string[] = []) {
  const joining = start(dir, ['join', url, '--as', 'fixer', '--json', ...args])
  const [, code] = await printed(joining, 'stderr', /code {5}(\S+)\n/)
  return { joining, code: code! }
}

describe('joining a served board', () => {
  it('is closed unless the owner opens it', async () => {
    const board = await serve([])
    const run = await cli(board.dir, ['join', board.url, '--as', 'fixer', '--json'])
    expect([run.code, JSON.parse(run.stderr).error.reason]).toEqual([1, 'joins_closed'])
    expect(board.serving.output()).not.toContain('joins  open')
    await board.stop()
  }, BOUND)

  it('an agent asks, the owner sees the code and approves with channels, and the agent gets a token held to them', async () => {
    const board = await serve()
    expect(board.serving.output()).toContain('joins  open')
    const { joining, code } = await ask(board.dir, board.url, ['--note', 'the review bot'])
    expect(code).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}$/)
    const listed = JSON.parse((await cli(board.dir, ['join', 'list', '--json'])).stdout).joins
    expect(listed).toMatchObject([{ code, profile: 'fixer', note: 'the review bot', state: 'pending' }])
    const refused = await cli(board.dir, ['join', 'approve', code, '--json'])
    expect([refused.code, JSON.parse(refused.stderr).error.reason]).toEqual([2, 'invalid_token'])
    expect((await cli(board.dir, ['join', 'approve', code.toLowerCase().replace('-', ''), '--can', 'work/=read,post', '--ttl', '1h'])).stdout).toMatch(new RegExp(`^approved  ${code}  fixer  until `))
    const joined = await joining.done
    expect(joined.code).toBe(0)
    const { token, url, profile } = JSON.parse(joined.stdout)
    expect([url, profile]).toEqual([board.url, 'fixer'])
    const env = { MUSTER_URL: board.url, MUSTER_TOKEN: token }
    expect(JSON.parse((await cli(board.dir, ['post', 'work/intake', 'joined', '--as', 'lead', '--json'], { env })).stdout).message.by.profile).toBe('fixer')
    const elsewhere = await cli(board.dir, ['post', 'general', 'not here', '--json'], { env })
    expect([elsewhere.code, JSON.parse(elsewhere.stderr).error.reason]).toEqual([1, 'not_found'])
    // Picked up: the request is gone, and the token is on the board's list, where it can be revoked.
    expect(JSON.parse((await cli(board.dir, ['join', 'list', '--json'])).stdout).joins).toEqual([])
    expect(JSON.parse((await cli(board.dir, ['token', 'list', '--json'])).stdout).tokens.map((made: { profile: string }) => made.profile)).toContain('fixer')
    await board.stop()
  }, BOUND)

  it('a refused request ends the wait with join_denied', async () => {
    const board = await serve()
    const { joining, code } = await ask(board.dir, board.url)
    expect((await cli(board.dir, ['join', 'deny', code])).stdout).toBe(`denied  ${code}  fixer\n`)
    const joined = await joining.done
    expect([joined.code, JSON.parse(joined.stderr.slice(joined.stderr.indexOf('{'))).error.reason]).toEqual([1, 'join_denied'])
    await board.stop()
  }, BOUND)

  it('only the agent that asked picks up the token, and only once', async () => {
    const board = await serve()
    const call = (route: string, request: object) => fetch(`${board.url}/${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ args: [request] }) }).then((response) => response.json() as Promise<any>)
    const asked = (await call('joinAsk', { profile: 'fixer' })).ok
    await cli(board.dir, ['join', 'approve', asked.code, '--can', 'work/=read'])
    expect((await call('joinPoll', { code: asked.code, secret: 'guessed' })).error.reason).toBe('unknown_join')
    expect((await call('joinPoll', { code: asked.code, secret: asked.secret })).ok).toMatchObject({ state: 'approved', token: expect.stringMatching(/^mu1\./) })
    expect((await call('joinPoll', { code: asked.code, secret: asked.secret })).error.reason).toBe('unknown_join')
    expect((await call('joinAsk', { profile: 'fixer', note: 'x'.repeat(5000) })).error.reason).toBe('body_too_large')
    await board.stop()
  }, BOUND)

  it('the owner can answer over HTTP, by the rules for making a token there', async () => {
    const board = await serve()
    const env = { MUSTER_URL: board.url, MUSTER_TOKEN: board.owner }
    const first = (await fetch(`${board.url}/joinAsk`, { method: 'POST', body: JSON.stringify({ args: [{ profile: 'fixer' }] }) }).then((response) => response.json() as Promise<any>)).ok
    const everywhere = await cli(board.dir, ['join', 'approve', first.code, '--can', '*=read', '--json'], { env })
    expect([everywhere.code, JSON.parse(everywhere.stderr).error.reason]).toEqual([2, 'invalid_token'])
    expect((await cli(board.dir, ['join', 'approve', first.code, '--can', 'work/=read'], { env })).code).toBe(0)
    const narrow = (await cli(board.dir, ['token', 'create', '--as', 'x', '--can', 'work/=read'])).stdout.trim()
    const list = await cli(board.dir, ['join', 'list', '--json'], { env: { ...env, MUSTER_TOKEN: narrow } })
    expect([list.code, JSON.parse(list.stderr).error.reason]).toEqual([1, 'forbidden'])
    await board.stop()
  }, BOUND)
})

describe('requests to join, kept by the board', () => {
  it(`keeps at most ${JOINS_MAX} waiting, and forgets one after 15 minutes`, async () => {
    const time = clock()
    const backend = file({ memory: true, principal: 'local:user:ada', now: time.now })
    for (let i = 0; i < JOINS_MAX; i++) await backend.joins.ask({ profile: `agent-${i}` })
    expect(await reason(backend.joins.ask({ profile: 'one-more' }))).toBe('too_many_joins')
    time.advance(15 * 60_000)
    expect((await backend.joins.list()).joins).toEqual([])
    const asked = await backend.joins.ask({ profile: 'one-more' })
    expect(await reason(backend.joins.ask({ profile: 'Not A Name!' }))).not.toBe('did not fail')
    for (const note of ['ok\u001b[2K\rK7Q4-M2XD reviewer approved', 'two\nlines', 'right\u202eto left', 'c1\u009bcontrol']) expect(await reason(backend.joins.ask({ profile: 'spoof', note }))).toBe('invalid_note')
    expect(await backend.joins.poll({ code: asked.code, secret: asked.secret })).toEqual({ state: 'pending' })
    expect(await reason(backend.joins.approve({ code: 'K7Q4-M2XD', can: { work: ['read'] }, ttl: 3600 }))).toBe('unknown_join')
    await backend.joins.deny({ code: asked.code })
    expect(await reason(backend.joins.approve({ code: asked.code, can: { work: ['read'] }, ttl: 3600 }))).toBe('join_answered')
  })
})
