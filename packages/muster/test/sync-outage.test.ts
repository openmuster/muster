// A platform that answers as if down is paused, and the pause is kept in the board: a restart, or another
// process syncing the same board, waits it out too, instead of asking the platform again at once.
import { createHmac } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { board, file, github } from '../src/index.ts'
import { cli, clock, tempDir, unmarked } from './helpers.ts'

const SECRET = 'whsec'
const sign = (body: string) => createHmac('sha256', SECRET).update(body).digest('hex')

/** GitHub, as a fetch: down (503) while `platform.down`, and every reply it was asked to post counted. */
function platform() {
  const state = { down: false, asked: 0, sent: [] as string[] }
  let made = 9000
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    // Sends are what an outage pauses; catch-up keeps its own stored wait.
    if (String(url).endsWith('/comments')) state.asked++
    if (state.down) return new Response('{"message":"unavailable"}', { status: 503 })
    if (String(url).endsWith('/comments')) state.sent.push(String(unmarked(JSON.parse(String(init?.body ?? '{}'))).body ?? ''))
    return Response.json({ id: ++made }, { status: 201 })
  }) as typeof fetch
  return { state, fetcher }
}

/** A process syncing the board in `dir` with GitHub: each call is a process of its own, on the same clock. */
function host(dir: string, time: ReturnType<typeof clock>, fetcher: typeof fetch) {
  const sync = { gh: github({ secret: SECRET, token: 'ghs_token', bot: 'muster[bot]', repos: { 'acme/web': { issues: 'web/issues', mirror: true } } }) }
  const backend = file({ dir, principal: 'local:user:ada', now: time.now, sync, fetch: fetcher })
  return { backend, team: board({ backend }) }
}

/** A mirrored GitHub issue with a reply on the board waiting to go out. */
async function waiting(first: ReturnType<typeof host>) {
  await first.backend.syncTick()
  const body = JSON.stringify({ action: 'opened', issue: { number: 7, title: 'Login fails', body: '' }, repository: { full_name: 'acme/web' }, sender: { login: 'nico' } })
  await first.backend.syncReceive('gh', { headers: { 'x-github-event': 'issues', 'x-github-delivery': 'd-1', 'x-hub-signature-256': `sha256=${sign(body)}` }, body })
  const root = (await first.team.readChannel({ channel: 'web/issues' })).threads[0]!.message
  await first.team.reply({ to: root.id, text: 'looking into it' })
  return root
}

describe('sync outages are kept in the board', () => {
  it('after a restart, the pause a platform earned is waited out, not asked through at once', async () => {
    const dir = tempDir()
    const time = clock()
    const { state, fetcher } = platform()
    const first = host(dir, time, fetcher)
    await waiting(first)
    state.down = true
    state.asked = 0
    await first.backend.syncTick()
    expect(state.asked).toBe(1)
    await first.backend.syncTick()
    expect(state.asked).toBe(1)
    first.team.close()
    // A new process, as after a crash or a deploy: nothing in memory.
    const second = host(dir, time, fetcher)
    await second.backend.syncTick()
    expect(state.asked).toBe(1)
    // The first pause is a second; the next try doubles it.
    time.advance(1000)
    await second.backend.syncTick()
    expect(state.asked).toBe(2)
    time.advance(1000)
    await second.backend.syncTick()
    expect(state.asked).toBe(2)
    time.advance(1000)
    await second.backend.syncTick()
    expect(state.asked).toBe(3)
    expect(await second.backend.syncOutages!()).toEqual([{ key: 'gh', times: 3, since: '2026-01-01T00:00:00.000Z', until: '2026-01-01T00:00:07.000Z' }])
    second.team.close()
  })

  it('a second process on the same board sees the outage and waits too, and a platform that answers clears it for both', async () => {
    const dir = tempDir()
    const time = clock()
    const { state, fetcher } = platform()
    const one = host(dir, time, fetcher)
    const other = host(dir, time, fetcher)
    await waiting(one)
    state.down = true
    state.asked = 0
    await one.backend.syncTick()
    expect(state.asked).toBe(1)
    await other.backend.syncTick()
    expect(state.asked).toBe(1)
    expect((await other.backend.syncOutages!()).map((outage) => outage.key)).toEqual(['gh'])
    // Back up: the next try goes, the reply with it, and neither process remembers an outage.
    state.down = false
    time.advance(1000)
    await other.backend.syncTick()
    expect(state.sent).toEqual(['looking into it'])
    expect(await one.backend.syncOutages!()).toEqual([])
    expect(await other.backend.syncOutages!()).toEqual([])
    one.team.close()
    other.team.close()
  })

  it("an outage nobody asked about while the host was off doesn't count that time: one failure after a day off gives nothing up", async () => {
    const dir = tempDir()
    const time = clock()
    const { state, fetcher } = platform()
    const first = host(dir, time, fetcher)
    await waiting(first)
    state.down = true
    state.asked = 0
    await first.backend.syncTick()
    first.team.close()
    // The host was off for a day and more, the outage still on the board.
    time.advance(25 * 3_600_000)
    const second = host(dir, time, fetcher)
    await second.backend.syncTick()
    expect(state.asked).toBe(2)
    expect((await second.backend.syncOutages!())[0]).toMatchObject({ times: 1, since: time.now().toISOString() })
    state.down = false
    time.advance(1000)
    await second.backend.syncTick()
    expect(state.sent).toEqual(['looking into it'])
    expect((await second.team.events({ after: 0, filter: { types: ['sync.failed'] } })).events).toEqual([])
    second.team.close()
  })

  it('a platform down for over a day with the host running gives up on the reply, across a restart', async () => {
    const dir = tempDir()
    const time = clock()
    const { state, fetcher } = platform()
    let current = host(dir, time, fetcher)
    const root = await waiting(current)
    state.down = true
    state.asked = 0
    // A day and more of outage, asked every five minutes, with a restart every few hours.
    for (let minute = 0; minute <= 25 * 60; minute += 5) {
      if (minute % 240 === 0) {
        current.team.close()
        current = host(dir, time, fetcher)
      }
      await current.backend.syncTick()
      time.advance(5 * 60_000)
    }
    const failed = (await current.team.events({ after: 0, filter: { types: ['sync.failed'] } })).events
    expect(failed.map((event) => [event.thread, event.data.error])).toEqual([[root.id, 'platform_503']])
    current.team.close()
  })

  it('mu daemon status and mu doctor say which platform is down, since when, and when it is asked again', async () => {
    const dir = tempDir()
    const time = clock()
    const { state, fetcher } = platform()
    const first = host(join(dir, 'board'), time, fetcher)
    await waiting(first)
    state.down = true
    state.asked = 0
    await first.backend.syncTick()
    first.team.close()
    mkdirSync(join(dir, 'config'), { recursive: true })
    const path = join(dir, 'board.ts')
    writeFileSync(path, `import { board, env, github } from '@openmuster/muster'\n\nexport default board({ sync: { gh: github({ secret: env('MUSTER_TEST_GH'), repos: { 'acme/web': 'web' } }) } })\n`)
    const status = await cli(dir, ['daemon', 'status', '--module', path])
    expect(status.stdout).toContain('sync      gh  github  reads MUSTER_TEST_GH  not running  down since 2026-01-01T00:00:00.000Z, 1 failure in a row, asks again at 2026-01-01T00:00:01.000Z')
    const json = JSON.parse((await cli(dir, ['daemon', 'status', '--module', path, '--json'])).stdout) as { module: { sync: unknown[] } }
    expect(json.module.sync).toEqual([{ key: 'gh', type: 'github', env: ['MUSTER_TEST_GH'], holder: null, outage: { times: 1, since: '2026-01-01T00:00:00.000Z', until: '2026-01-01T00:00:01.000Z' } }])
    const doctor = await cli(dir, ['doctor', '--module', path, '--json'], { env: { MUSTER_TEST_GH: 'set' } })
    const sync = (JSON.parse(doctor.stdout) as { checks: { name: string; ok: boolean; detail: string; fix?: string }[] }).checks.find((check) => check.name === 'sync')!
    expect(sync).toMatchObject({ ok: false, detail: expect.stringContaining('gh answered as down since 2026-01-01T00:00:00.000Z, 1 failure in a row') })
  })
})
