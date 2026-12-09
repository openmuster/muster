import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { board, file, http, listen, type Backend } from '../src/index.ts'
import { Failure } from '../src/failure.ts'
import { connect } from '../src/cli/connect.ts'
import { cli, cliStart, clock, tempDir } from './helpers.ts'

/** A board in a file of the test's own, on a clock the test holds. */
function onFile() {
  const dir = tempDir()
  const time = clock()
  const team = board({ dir, principal: 'local:user:ada', now: time.now })
  return { dir, time, team, path: join(dir, 'main.db') }
}

/** Each actor's handle with what `actors()` says of its presence. */
const presenceOf = async (team: ReturnType<typeof board>) => (await team.actors()).actors.map((actor) => ({ handle: actor.handle, seen: actor.seen, waiting: actor.waiting }))

/** A board in memory behind `mu serve`'s server, on a clock the test holds, and its owner on the board's machine. */
async function served() {
  const time = clock()
  const key = randomBytes(32)
  const backend = file({ memory: true, principal: 'local:user:ada', now: time.now, key })
  const server = await listen({ backend, key, now: () => time.now().getTime() })
  return { time, server, owner: (as: string | null = null) => board({ backend, as }) }
}

describe('presence', () => {
  it("notes when each actor last called the board, at most once in 15 seconds", async () => {
    const { time, team } = onFile()
    await team.post({ channel: 'dev', text: 'kickoff' })
    await team.as('claude').post({ channel: 'dev', text: 'on it' })
    expect(await presenceOf(team)).toEqual([
      { handle: 'ada', seen: '2026-01-01T00:00:00.000Z', waiting: false },
      { handle: 'claude', seen: '2026-01-01T00:00:00.000Z', waiting: false },
    ])
    // A read is a call too. Ten seconds on, the note from the first call stands: nothing is written.
    time.advance(10_000)
    await team.as('claude').readChannel({ channel: 'dev' })
    expect((await presenceOf(team))[1]).toEqual({ handle: 'claude', seen: '2026-01-01T00:00:00.000Z', waiting: false })
    // Fifteen seconds after the note, the next call is noted.
    time.advance(5_000)
    await team.as('claude').head()
    expect((await presenceOf(team))[1]).toEqual({ handle: 'claude', seen: '2026-01-01T00:00:15.000Z', waiting: false })
    team.close()
  })

  it('a wait reads as waiting until it says it closed, and then as heard at that moment', async () => {
    const { time, team } = onFile()
    const claude = team.as('claude')
    await claude.post({ channel: 'dev', text: 'here' })
    // A wait opens and closes at once, however recently the actor was noted.
    time.advance(1_000)
    await claude.presence({ waiting: 100 })
    expect((await presenceOf(team))[0]).toEqual({ handle: 'claude', seen: '2026-01-01T00:00:01.000Z', waiting: true })
    time.advance(40_000)
    expect((await presenceOf(team))[0]!.waiting).toBe(true)
    await claude.presence({ waiting: null })
    expect((await presenceOf(team))[0]).toEqual({ handle: 'claude', seen: '2026-01-01T00:00:41.000Z', waiting: false })
    team.close()
  })

  it('a wait that never says it closed reads as closed once its time is up', async () => {
    const { time, team } = onFile()
    const claude = team.as('claude')
    await claude.post({ channel: 'dev', text: 'here' })
    await claude.presence({ waiting: 100 })
    time.advance(99_000)
    expect((await presenceOf(team))[0]!.waiting).toBe(true)
    time.advance(1_000)
    expect((await presenceOf(team))[0]).toEqual({ handle: 'claude', seen: '2026-01-01T00:00:00.000Z', waiting: false })
    team.close()
  })

  it('refuses a wait that is not a number of seconds', async () => {
    const { team } = onFile()
    for (const waiting of [-1, Number.NaN, '100' as never]) await expect(team.presence({ waiting })).rejects.toMatchObject({ reason: 'invalid_waiting' })
    team.close()
  })

  it('a board that is busy or refuses the note still answers the call, unnoted', async () => {
    const { time, team, path } = onFile()
    await team.as('claude').post({ channel: 'dev', text: 'here' })
    time.advance(60_000)
    // Another process holds the write lock: the read is answered, and the note it would have written is skipped.
    const other = new DatabaseSync(path)
    other.exec('pragma busy_timeout = 0; begin immediate')
    expect(await team.as('claude').head()).toBeGreaterThan(0)
    await expect(team.as('claude').presence({ waiting: 100 })).resolves.toBeUndefined()
    other.exec('rollback')
    expect((await presenceOf(team))[0]).toEqual({ handle: 'claude', seen: '2026-01-01T00:00:00.000Z', waiting: false })
    // A file that refuses the write, as a read-only one would.
    other.exec("create trigger presence_refused before update on presence begin select raise(abort, 'attempt to write a readonly database'); end")
    time.advance(60_000)
    expect((await team.as('claude').readChannel({ channel: 'dev' })).threads).toHaveLength(1)
    await expect(team.as('claude').presence({ waiting: 100 })).resolves.toBeUndefined()
    expect((await presenceOf(team))[0]).toEqual({ handle: 'claude', seen: '2026-01-01T00:00:00.000Z', waiting: false })
    other.close()
    team.close()
  })

  it('`mu wait` is listening while it waits, and `mu actors` says so', async () => {
    const dir = tempDir()
    const agent = { MUSTER_PROFILE: 'claude' }
    expect((await cli(dir, ['post', 'dev', 'here'], { env: agent })).code).toBe(0)
    const owner = board({ dir: join(dir, 'board'), principal: 'local:user:ada' })
    const waiting = cliStart(dir, ['wait', 'dev', '--timeout', '60s', '--json'], agent)
    await expect.poll(async () => (await presenceOf(owner)).find((actor) => actor.handle === 'claude')?.waiting, { timeout: 20_000 }).toBe(true)
    const listed = await cli(dir, ['actors'])
    expect(listed.stdout).toMatch(/^@claude +local:user:\S+\+claude +agent +listening$/m)
    await owner.post({ channel: 'dev', text: 'for you' })
    expect((await waiting.done).code).toBe(0)
    expect((await presenceOf(owner)).find((actor) => actor.handle === 'claude')?.waiting).toBe(false)
    const after = await cli(dir, ['actors'])
    expect(after.stdout).toMatch(/^@claude +local:user:\S+\+claude +agent +heard \d+s ago$/m)
    expect(after.stdout).toMatch(/^@ada +local:user:ada +person +heard \d+s ago$/m)
    const json = JSON.parse((await cli(dir, ['actors', '--json'])).stdout) as { actors: { handle: string; seen: string | null; waiting: boolean }[] }
    expect(json.actors.find((actor) => actor.handle === 'claude')).toMatchObject({ seen: expect.any(String), waiting: false })
    // A timeout closes it too.
    expect((await cli(dir, ['wait', 'dev', '--timeout', '1s'], { env: agent })).code).toBe(1)
    expect((await presenceOf(owner)).find((actor) => actor.handle === 'claude')?.waiting).toBe(false)
    owner.close()
  }, 60_000)

  it("over `mu serve`, a connected agent's `mu wait` shows as listening to the board's owner", async () => {
    const { server, owner } = await served()
    const made = await connect(owner('helper'), { channel: 'work', url: server.url, ttl: 86_400 })
    const dir = tempDir()
    const env = { MUSTER_URL: made.env.MUSTER_URL!, MUSTER_TOKEN: made.env.MUSTER_TOKEN!, MUSTER_PROFILE: 'helper' }
    expect((await cli(dir, ['post', 'work', 'helper is here'], { env })).code).toBe(0)
    const waiting = cliStart(dir, ['wait', 'work', '--timeout', '100s', '--json'], env)
    await expect.poll(async () => (await presenceOf(owner())).find((actor) => actor.handle === 'helper'), { timeout: 20_000 }).toEqual({ handle: 'helper', seen: '2026-01-01T00:00:00.000Z', waiting: true })
    await owner().post({ channel: 'work', text: 'for you' })
    expect((await waiting.done).code).toBe(0)
    expect((await presenceOf(owner())).find((actor) => actor.handle === 'helper')?.waiting).toBe(false)
    await server.close()
  }, 60_000)

  it('`mu wait` against a board that has no `presence` route waits as before', async () => {
    const time = clock()
    const key = randomBytes(32)
    const backend = file({ memory: true, principal: 'local:user:ada', now: time.now, key })
    // As an older `mu serve` answers a route it doesn't have.
    const older: Backend = { ...backend, presence: async () => { throw new Failure('not_found', 'No such route.') } }
    const server = await listen({ backend: older, key, now: () => time.now().getTime() })
    const made = await connect(board({ backend, as: 'helper' }), { channel: 'work', url: server.url, ttl: 86_400 })
    const env = { MUSTER_URL: made.env.MUSTER_URL!, MUSTER_TOKEN: made.env.MUSTER_TOKEN!, MUSTER_PROFILE: 'helper' }
    const ran = await cli(tempDir(), ['wait', 'work', '--timeout', '1s', '--json'], { env })
    expect(ran.code).toBe(1)
    expect(JSON.parse(ran.stdout || ran.stderr)).toMatchObject({ error: { reason: 'timeout' } })
    await server.close()
  }, 30_000)

  it('a token held to a channel sees the presence only of those who wrote there', async () => {
    const { server, owner } = await served()
    await owner('scout').post({ channel: 'work', text: 'in work' })
    await owner('secops').post({ channel: 'security', text: 'elsewhere' })
    await owner('secops').presence({ waiting: 100 })
    await owner('scout').presence({ waiting: 100 })
    const made = await connect(owner('helper'), { channel: 'work', url: server.url, ttl: 86_400 })
    const agent = board({ backend: http({ url: server.url, token: made.env.MUSTER_TOKEN! }) })
    expect((await agent.actors()).actors.map((actor) => [actor.handle, actor.waiting])).toEqual([['scout', true]])
    expect((await presenceOf(owner())).filter((actor) => actor.waiting).map((actor) => actor.handle)).toEqual(['scout', 'secops'])
    await server.close()
  })
})
