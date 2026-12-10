import { randomBytes } from 'node:crypto'
import { request } from 'node:http'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { board, file, http, listen } from '../src/index.ts'
import { connect } from '../src/cli/connect.ts'
import { openDb } from '../src/store/sqlite.ts'
import { fold } from '../src/store/fold.ts'
import { CLIENT_MAX, clientClaim, clientName } from '../src/model.ts'
import { cli, clock, reason, tempDir } from './helpers.ts'

type Board = ReturnType<typeof board>

/** Each actor's handle, with what it says it is and what the owner confirmed. */
const claimsOf = async (team: Board) => (await team.actors()).actors.map((actor) => ({ handle: actor.handle, client: actor.client, maker: actor.maker }))

/** A board in a file of the test's own, on a clock the test holds, and a handle on it as one profile claiming one client. */
function onFile() {
  const dir = tempDir()
  const time = clock()
  const team = board({ dir, principal: 'local:user:ada', now: time.now })
  const claiming = (as: string, client: { name: string; source: 'env' | 'flag' } | null) => board({ dir, principal: 'local:user:ada', now: time.now, as, client })
  return { dir, time, team, claiming }
}

/** A board in memory behind `mu serve`'s server, on a clock the test holds, and its owner on the board's machine. */
async function served() {
  const time = clock()
  const key = randomBytes(32)
  const backend = file({ memory: true, principal: 'local:user:ada', now: time.now, key })
  const server = await listen({ backend, key, now: () => time.now().getTime() })
  return { time, server, owner: (as: string | null = null) => board({ backend, as }) }
}

/** The client claimed by the agent named `as`, as `mu actors --json` lists it. */
const listed = async (dir: string, handle: string) => {
  const json = JSON.parse((await cli(dir, ['actors', '--json'])).stdout) as { actors: { handle: string; client: unknown; maker: unknown }[] }
  return json.actors.find((actor) => actor.handle === handle)
}

describe("a client's name", () => {
  it('is trimmed, cut to 64 characters, and printable ASCII only', () => {
    expect(clientName('  claude-code  ')).toBe('claude-code')
    expect(clientName('x'.repeat(100))).toBe('x'.repeat(CLIENT_MAX))
    // Cut where a space would end it: nothing trails.
    expect(clientName(`${'y'.repeat(63)} z`)).toBe('y'.repeat(63))
    for (const bad of ['', '   ', 'tab\there', 'line\nbreak', 'bell\u0007', 'café', 'emoji 🤖', 'del\u007f', 42, null, undefined]) expect(clientName(bad)).toBeNull()
  })

  it('makes a claim only with a source of flag or env', () => {
    expect(clientClaim('codex', 'flag')).toEqual({ name: 'codex', source: 'flag' })
    expect(clientClaim('codex', 'env')).toEqual({ name: 'codex', source: 'env' })
    expect(clientClaim('codex', 'owner')).toBeNull()
    expect(clientClaim('codex', undefined)).toBeNull()
    expect(clientClaim('\u0000', 'flag')).toBeNull()
  })
})

describe('a client claim', () => {
  it('is noted beside the actor that made it, with where it came from, and the latest replaces the one before at once', async () => {
    const { time, team, claiming } = onFile()
    await claiming('scout', { name: 'claude-code', source: 'env' }).post({ channel: 'dev', text: 'here' })
    expect(await claimsOf(team)).toEqual([
      { handle: 'scout', client: { name: 'claude-code', source: 'env', at: '2026-01-01T00:00:00.000Z' }, maker: null },
    ])
    // Within the 15 seconds a presence note waits, a different claim is written all the same.
    time.advance(2_000)
    await claiming('scout', { name: 'codex', source: 'flag' }).head()
    expect((await claimsOf(team))[0]!.client).toEqual({ name: 'codex', source: 'flag', at: '2026-01-01T00:00:02.000Z' })
    // The same claim again keeps when it was first made.
    time.advance(60_000)
    await claiming('scout', { name: 'codex', source: 'flag' }).head()
    expect((await claimsOf(team))[0]!.client).toEqual({ name: 'codex', source: 'flag', at: '2026-01-01T00:00:02.000Z' })
    // A call that claims nothing leaves the claim as it was, and is still noted as a call.
    time.advance(60_000)
    await team.as('scout').head()
    const scout = (await team.actors()).actors.find((actor) => actor.handle === 'scout')!
    expect(scout.client).toEqual({ name: 'codex', source: 'flag', at: '2026-01-01T00:00:02.000Z' })
    expect(scout.seen).toBe('2026-01-01T00:02:02.000Z')
    team.close()
  })

  it('is refused in code when it is no client a board would keep', () => {
    expect(() => board({ memory: true, client: { name: 'bell\u0007', source: 'flag' } })).toThrow(expect.objectContaining({ reason: 'invalid_client' }))
    expect(() => board({ memory: true, client: { name: 'codex', source: 'owner' as never } })).toThrow(expect.objectContaining({ reason: 'invalid_client' }))
  })

  it('decides nothing: a claimed client gets no more than any other caller', async () => {
    const { server, owner } = await served()
    const made = await connect(owner('helper'), { channel: 'work', url: server.url, ttl: 86_400 })
    const agent = board({ backend: http({ url: server.url, token: made.env.MUSTER_TOKEN! }), client: { name: 'board-owner', source: 'flag' } })
    await agent.post({ channel: 'work', text: 'hi' })
    // A channel its token doesn't reach is not there for it, whatever it says it is.
    expect(await reason(agent.post({ channel: 'security', text: 'not mine' }))).toBe('not_found')
    expect(await reason(agent.actorMaker({ actor: 'local:user:ada+helper', maker: 'claude' }))).toBe('forbidden')
    await server.close()
  })
})

describe('mu and the client it runs under', () => {
  it('claims claude-code under Claude Code and gemini-cli under Gemini CLI, read from the variable each sets', async () => {
    const dir = tempDir()
    expect((await cli(dir, ['post', 'dev', 'from claude'], { env: { MUSTER_PROFILE: 'one', CLAUDECODE: '1' } })).code).toBe(0)
    expect((await cli(dir, ['post', 'dev', 'from gemini'], { env: { MUSTER_PROFILE: 'two', GEMINI_CLI: '1' } })).code).toBe(0)
    expect((await cli(dir, ['post', 'dev', 'from neither'], { env: { MUSTER_PROFILE: 'three', CLAUDECODE: '0' } })).code).toBe(0)
    expect((await listed(dir, 'one'))?.client).toMatchObject({ name: 'claude-code', source: 'env' })
    expect((await listed(dir, 'two'))?.client).toMatchObject({ name: 'gemini-cli', source: 'env' })
    expect((await listed(dir, 'three'))?.client).toBeNull()
  }, 30_000)

  it('claims what --client or MUSTER_CLIENT says outright, over what the environment says', async () => {
    const dir = tempDir()
    expect((await cli(dir, ['post', 'dev', 'flagged', '--client', 'codex'], { env: { MUSTER_PROFILE: 'one', CLAUDECODE: '1' } })).code).toBe(0)
    expect((await cli(dir, ['post', 'dev', 'named'], { env: { MUSTER_PROFILE: 'two', MUSTER_CLIENT: 'my-bot', GEMINI_CLI: '1' } })).code).toBe(0)
    expect((await listed(dir, 'one'))?.client).toMatchObject({ name: 'codex', source: 'flag' })
    expect((await listed(dir, 'two'))?.client).toMatchObject({ name: 'my-bot', source: 'flag' })
    // A name too long is cut; one the board wouldn't keep is refused, so it isn't dropped unseen.
    expect((await cli(dir, ['post', 'dev', 'long', '--client', 'z'.repeat(80)], { env: { MUSTER_PROFILE: 'three' } })).code).toBe(0)
    expect((await listed(dir, 'three'))?.client).toMatchObject({ name: 'z'.repeat(64), source: 'flag' })
    const refused = await cli(dir, ['post', 'dev', 'x', '--client', 'tab\there', '--json'], { env: { MUSTER_PROFILE: 'four' } })
    expect(refused.code).toBe(2)
    expect(JSON.parse(refused.stderr)).toMatchObject({ error: { reason: 'invalid_client' } })
    const fromEnv = await cli(dir, ['post', 'dev', 'x'], { env: { MUSTER_PROFILE: 'four', MUSTER_CLIENT: '\u0007' } })
    expect(fromEnv.code).toBe(2)
    expect(fromEnv.stderr).toContain('MUSTER_CLIENT')
  }, 30_000)

  it("`mu connect --client` puts the agent's client in its variables, and the person connecting claims nothing by it", async () => {
    const { server, owner } = await served()
    const dir = tempDir()
    const made = await connect(owner('helper'), { channel: 'work', url: server.url, ttl: 86_400, client: 'codex' })
    expect(made.env.MUSTER_CLIENT).toBe('codex')
    expect(made.prompt).toContain('MUSTER_CLIENT=codex')
    expect(await reason(connect(owner('helper'), { channel: 'work', url: server.url, ttl: 86_400, client: '\n' }))).toBe('invalid_client')
    const env = { MUSTER_URL: made.env.MUSTER_URL!, MUSTER_TOKEN: made.env.MUSTER_TOKEN!, MUSTER_PROFILE: 'helper', MUSTER_CLIENT: made.env.MUSTER_CLIENT! }
    expect((await cli(dir, ['post', 'work', 'helper is here'], { env })).code).toBe(0)
    expect((await claimsOf(owner())).find((actor) => actor.handle === 'helper')?.client).toMatchObject({ name: 'codex', source: 'flag' })
    await server.close()
  }, 30_000)
})

describe("an actor's confirmed maker", () => {
  it("is the board owner's word: it wins over the claim, outlasts new claims, and none clears it back to the claim", async () => {
    const { time, team, claiming } = onFile()
    await claiming('scout', { name: 'claude-code', source: 'env' }).post({ channel: 'dev', text: 'here' })
    time.advance(1_000)
    expect(await team.actorMaker({ actor: 'local:user:ada+scout', maker: 'codex' })).toEqual({ actor: 'local:user:ada+scout', maker: 'codex' })
    const confirmed = { value: 'codex', confirmedBy: 'local:user:ada', at: '2026-01-01T00:00:01.000Z' }
    expect((await claimsOf(team))[1]).toMatchObject({ handle: 'scout', maker: confirmed })
    // A new claim replaces the claim, never the confirmation.
    time.advance(1_000)
    await claiming('scout', { name: 'gemini-cli', source: 'flag' }).head()
    expect((await claimsOf(team))[1]).toMatchObject({ client: { name: 'gemini-cli', source: 'flag' }, maker: confirmed })
    await team.actorMaker({ actor: 'local:user:ada+scout', maker: null })
    expect((await claimsOf(team))[1]).toMatchObject({ client: { name: 'gemini-cli' }, maker: null })
    team.close()
  })

  it('is an event, so a fold of the log gives the same confirmations', async () => {
    const { dir, team, claiming } = onFile()
    await claiming('one', null).post({ channel: 'dev', text: 'one' })
    await claiming('two', null).post({ channel: 'dev', text: 'two' })
    await team.actorMaker({ actor: 'local:user:ada+one', maker: 'claude' })
    await team.actorMaker({ actor: 'local:user:ada+two', maker: 'grok' })
    await team.actorMaker({ actor: 'local:user:ada+two', maker: null })
    team.close()
    const db = openDb(join(dir, 'main.db'))
    expect(db.raw.prepare("select count(*) as n from events where type = 'actor.maker'").get()).toEqual({ n: 3 })
    const rows = (of: typeof db) => of.raw.prepare('select principal, profile, maker, confirmed_by from actor_makers order by profile').all()
    expect(rows(db)).toEqual([{ principal: 'local:user:ada', profile: 'one', maker: 'claude', confirmed_by: 'local:user:ada' }])
    const rebuilt = fold(db, join(tempDir(), 'fold.db'))
    expect(rows(rebuilt)).toEqual(rows(db))
    db.close()
    rebuilt.close()
  })

  it("can't be set by an agent's profile, a token held to channels, or for an actor never seen, and refuses a name that isn't a maker's", async () => {
    const { server, owner } = await served()
    await owner('scout').post({ channel: 'work', text: 'here' })
    expect(await reason(owner('scout').actorMaker({ actor: 'local:user:ada+scout', maker: 'claude' }))).toBe('forbidden')
    const made = await connect(owner('helper'), { channel: 'work', url: server.url, ttl: 86_400 })
    const agent = board({ backend: http({ url: server.url, token: made.env.MUSTER_TOKEN! }) })
    expect(await reason(agent.actorMaker({ actor: 'local:user:ada+scout', maker: 'claude' }))).toBe('forbidden')
    expect(await reason(owner().actorMaker({ actor: 'local:user:ada+nobody', maker: 'claude' }))).toBe('not_found')
    for (const maker of ['Claude', '', 'claude code', 'x'.repeat(33)]) expect(await reason(owner().actorMaker({ actor: 'local:user:ada+scout', maker }))).toBe('invalid_maker')
    // Nor a run's token, though it speaks as the principal itself: the agent in the run could vouch for itself.
    const asRun = { principal: 'local:user:ada', profile: null, run: { task: 1, epoch: 1 } }
    expect(await reason(owner().backend.actorMaker(asRun, { actor: 'local:user:ada+scout', maker: 'claude' }))).toBe('forbidden')
    expect((await claimsOf(owner())).find((actor) => actor.handle === 'scout')?.maker).toBeNull()
    await server.close()
  })

  it('`mu actors confirm` sets and clears it, and `mu actors` shows what each is and says it is', async () => {
    const dir = tempDir()
    expect((await cli(dir, ['post', 'dev', 'here', '--client', 'codex'], { env: { MUSTER_PROFILE: 'scout' } })).code).toBe(0)
    expect((await cli(dir, ['post', 'dev', 'me too', '--client', 'claude-code'], { env: { MUSTER_PROFILE: 'fixer' } })).code).toBe(0)
    const id = ((await listed(dir, 'scout')) as unknown as { id: string }).id
    const confirmed = await cli(dir, ['actors', 'confirm', id, '--maker', 'claude'])
    expect(confirmed.code).toBe(0)
    expect(confirmed.stdout).toBe(`confirmed  ${id}  claude\n`)
    const shown = (await cli(dir, ['actors'])).stdout
    expect(shown).toMatch(/^@scout +\S+\+scout +agent +is claude +heard/m)
    expect(shown).toMatch(/^@fixer +\S+\+fixer +agent +says claude-code +heard/m)
    expect((await listed(dir, 'scout'))?.maker).toMatchObject({ value: 'claude' })
    // An agent's own profile can't.
    const refused = await cli(dir, ['actors', 'confirm', id, '--maker', 'grok', '--json'], { env: { MUSTER_PROFILE: 'scout' } })
    expect(refused.code).toBe(1)
    expect(JSON.parse(refused.stderr)).toMatchObject({ error: { reason: 'forbidden' } })
    const cleared = await cli(dir, ['actors', 'confirm', id, '--maker', 'none'])
    expect(cleared.stdout).toBe(`cleared    ${id}  shows what it claims\n`)
    expect((await listed(dir, 'scout'))?.maker).toBeNull()
    expect((await cli(dir, ['actors', 'confirm', id])).code).toBe(2)
  }, 30_000)
})

describe('over mu serve', () => {
  it('the claim travels in its headers, and actors() over HTTP gives both the claim and the confirmation', async () => {
    const { server, owner } = await served()
    const made = await connect(owner('helper'), { channel: 'work', url: server.url, ttl: 86_400 })
    const agent = board({ backend: http({ url: server.url, token: made.env.MUSTER_TOKEN! }), client: { name: 'claude-code', source: 'env' } })
    await agent.post({ channel: 'work', text: 'hi' })
    await owner().actorMaker({ actor: 'local:user:ada+helper', maker: 'claude' })
    const seen = (await agent.actors()).actors.find((actor) => actor.handle === 'helper')
    expect(seen).toMatchObject({ client: { name: 'claude-code', source: 'env', at: '2026-01-01T00:00:00.000Z' }, maker: { value: 'claude', confirmedBy: 'local:user:ada' } })
    await server.close()
  })

  it('a header that is no client a board keeps is left out, never refused, and one too long is cut', async () => {
    const { server, owner } = await served()
    const made = await connect(owner('helper'), { channel: 'work', url: server.url, ttl: 86_400 })
    const call = (headers: Record<string, string>) =>
      new Promise<number>((resolve, reject) => {
        const body = JSON.stringify({ args: [] })
        const sent = request(`${server.url}/head`, { method: 'POST', headers: { authorization: `Bearer ${made.env.MUSTER_TOKEN}`, 'x-muster-profile': 'helper', 'content-type': 'application/json', ...headers } }, (res) => {
          res.resume()
          res.on('end', () => resolve(res.statusCode ?? 0))
        })
        sent.on('error', reject)
        sent.end(body)
      })
    const clientOf = async () => (await claimsOf(owner())).find((actor) => actor.handle === 'helper')?.client ?? null
    await owner('helper').post({ channel: 'work', text: 'here' })
    // Latin-1, which HTTP carries but the board doesn't keep; and a source that isn't one.
    expect(await call({ 'x-muster-client': Buffer.from('café', 'latin1').toString('latin1'), 'x-muster-client-source': 'flag' })).toBe(200)
    expect(await call({ 'x-muster-client': 'codex', 'x-muster-client-source': 'owner' })).toBe(200)
    expect(await call({ 'x-muster-client': 'codex' })).toBe(200)
    expect(await clientOf()).toBeNull()
    expect(await call({ 'x-muster-client': 'q'.repeat(200), 'x-muster-client-source': 'flag' })).toBe(200)
    expect(await clientOf()).toMatchObject({ name: 'q'.repeat(64), source: 'flag' })
    await server.close()
  })
})
