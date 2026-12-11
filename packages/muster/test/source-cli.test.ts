// `mu sources` and the sources check of `mu doctor`: what the board module declares, read with the real mu.
import { randomBytes } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { sourceRows } from '../src/cli/sources-command.ts'
import { board, env, listen } from '../src/index.ts'
import { cli, tempDir } from './helpers.ts'

const MODULE = (program: string) => `import { board, env, source } from '@openmuster/muster'
export default board({
  sources: {
    releases: source.exec({ to: { channel: 'eng/deps', creates: 'task', for: 'coder' }, run: [${JSON.stringify(program)}, 'release', 'list'], every: '15m', env: ['SOURCE_CLI_TOKEN'] }),
    status: source.custom({ to: { channel: 'ops/status' }, start: () => {} }),
    old: source.custom({ to: { channel: 'ops/old' }, enabled: false, start: () => {} }),
  },
  inbound: { alerts: { secret: env('SOURCE_CLI_ALERTS'), channel: 'ops/alerts', creates: 'task', map: { title: 'title' } } },
})
`

function setup(program = process.execPath) {
  const dir = tempDir()
  const module = join(dir, 'board.ts')
  writeFileSync(module, MODULE(program))
  return { dir, module }
}

describe('mu sources', () => {
  it('says there is no module to read', async () => {
    const ran = await cli(tempDir(), ['sources'])
    expect(ran.code).toBe(0)
    expect(ran.stdout).toMatch(/^module {4}none: sources are declared in one/)
  })

  it('lists each source: its kind, where it writes, what it makes, and where it stands', async () => {
    const { dir, module } = setup()
    const ran = await cli(dir, ['sources'], { env: { MUSTER_MODULE: module } })
    expect(ran.code).toBe(0)
    expect(ran.stdout.trim().split('\n')).toEqual([
      `module    ${module}`,
      'source    releases  exec  → eng/deps  held task for coder  not running',
      'source    status  custom  → ops/status  message  not running',
      'source    old  custom  → ops/old  message  disabled',
      'source    alerts  webhook  → ops/alerts  held task  signature  no delivery yet',
    ])
  })

  it('says which source is failing, since when and why, and gives it all in --json', async () => {
    const { dir, module } = setup()
    const team = board({ dir: join(dir, 'board'), principal: 'local:user:ada' })
    await team.backend.sourceState!.failing({ name: 'status', channel: 'ops/status' }, 'unreachable', 'connect ECONNREFUSED')
    team.close()
    const ran = await cli(dir, ['sources'], { env: { MUSTER_MODULE: module } })
    expect(ran.stdout).toMatch(/source {4}status {2}custom {2}→ ops\/status {2}message {2}not running {2}failing since \S+ \(1 failure\): unreachable: connect ECONNREFUSED/)
    const json = JSON.parse((await cli(dir, ['sources', '--json'], { env: { MUSTER_MODULE: module } })).stdout) as { module: string; sources: { name: string; enabled: boolean; holder: string | null; failing: { error: string } | null; perMinute: number }[] }
    expect(json.module).toBe(module)
    expect(json.sources.map((row) => [row.name, row.enabled, row.holder, row.failing?.error ?? null, row.perMinute])).toEqual([
      ['releases', true, null, null, 60],
      ['status', true, null, 'unreachable', 60],
      ['old', false, null, null, 60],
      ['alerts', true, null, null, null],
    ])
  })

  it("gives an inbound webhook's latest delivery, by its label in its channel", async () => {
    const SECRET = 'source-cli-bearer-0123456789abcdef'
    const team = board({ memory: true, principal: 'local:user:ada', inbound: { alerts: { secret: env('SOURCE_CLI_BEARER'), channel: 'ops/alerts', auth: 'bearer', map: { title: 'title' } } } })
    const serving = await listen({ backend: team.backend, key: randomBytes(32), inbound: team.inbound, env: { SOURCE_CLI_BEARER: SECRET }, log: () => {} })
    try {
      expect((await sourceRows(team))[0]).toMatchObject({ name: 'alerts', kind: 'webhook', perMinute: null, webhook: { auth: 'bearer', delivered: null } })
      // Something else in the channel, written later, is not a delivery.
      for (const title of ['first', 'second']) {
        const res = await fetch(`${serving.url}/inbound/alerts`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${SECRET}`, 'muster-delivery': title }, body: JSON.stringify({ title }) })
        expect(res.status).toBe(200)
      }
      const latest = (await team.readChannel({ channel: 'ops/alerts' })).threads.map((thread) => thread.message).find((message) => message.text.startsWith('second'))!
      await team.post({ channel: 'ops/alerts', text: 'a person writes after' })
      expect((await sourceRows(team))[0]!.webhook).toEqual({ auth: 'bearer', delivered: latest.at })
    } finally {
      await serving.close()
      team.close()
    }
  })
})

describe('mu doctor: sources', () => {
  const check = async (dir: string, env: Record<string, string>) => {
    const ran = await cli(dir, ['doctor', '--json'], { env })
    return (JSON.parse(ran.stdout) as { checks: { name: string; ok: boolean; detail: string; fix?: string }[] }).checks.find((each) => each.name === 'sources')!
  }

  it('is fine when every exec program is found and every name it passes is set, and counts what is disabled', async () => {
    const { dir, module } = setup()
    expect(await check(dir, { MUSTER_MODULE: module, SOURCE_CLI_TOKEN: 'x' })).toMatchObject({ ok: true, detail: `${module}: releases (exec → eng/deps), status (custom → ops/status), 1 disabled` })
  })

  it("names a program that isn't on PATH and a name that isn't set, never a value", async () => {
    const { dir, module } = setup('no-such-program-here')
    const found = await check(dir, { MUSTER_MODULE: module })
    expect(found.ok).toBe(false)
    expect(found.detail).toBe("source releases runs no-such-program-here, which isn't on PATH here; source releases passes SOURCE_CLI_TOKEN, not set here")
    expect(found.fix).toBe('install no-such-program-here, or give its full path in run; export SOURCE_CLI_TOKEN=<value> where the daemon runs')
  })

  it('names a source the board says is failing now, by its code', async () => {
    const { dir, module } = setup()
    const team = board({ dir: join(dir, 'board'), principal: 'local:user:ada' })
    await team.backend.sourceState!.failing({ name: 'status', channel: 'ops/status' }, 'exit', 'token expired')
    team.close()
    const found = await check(dir, { MUSTER_MODULE: module, SOURCE_CLI_TOKEN: 'x' })
    expect(found.ok).toBe(false)
    expect(found.detail).toMatch(/^source status is failing since \S+ \(1 in a row\): exit$/)
    expect(found.fix).toBe('mu sources shows why')
  })

  it("names a page source's header variable that isn't set", async () => {
    const dir = tempDir()
    const module = join(dir, 'board.ts')
    writeFileSync(module, "import { board, source } from '@openmuster/muster'\nexport default board({ sources: { status: source.page({ url: 'https://status.example.com/api', headers: { authorization: 'Bearer ${SOURCE_CLI_PAGE}' }, env: ['SOURCE_CLI_PAGE'], to: { channel: 'ops/status' } }) } })\n")
    expect(await check(dir, { MUSTER_MODULE: module })).toMatchObject({ ok: false, detail: 'source status passes SOURCE_CLI_PAGE, not set here' })
    expect(await check(dir, { MUSTER_MODULE: module, SOURCE_CLI_PAGE: 'x' })).toMatchObject({ ok: true })
  })

  it("names a calendar source's header variable that isn't set", async () => {
    const dir = tempDir()
    const module = join(dir, 'board.ts')
    writeFileSync(module, "import { board, source } from '@openmuster/muster'\nexport default board({ sources: { team: source.calendar({ url: 'webcal://calendar.example.com/team.ics', headers: { authorization: 'Bearer ${SOURCE_CLI_CAL}' }, env: ['SOURCE_CLI_CAL'], to: { channel: 'ops/cal' } }) } })\n")
    expect(await check(dir, { MUSTER_MODULE: module })).toMatchObject({ ok: false, detail: 'source team passes SOURCE_CLI_CAL, not set here' })
    expect(await check(dir, { MUSTER_MODULE: module, SOURCE_CLI_CAL: 'x' })).toMatchObject({ ok: true })
  })

  it("names a folder source's folder that isn't there, and not one that runs on another machine", async () => {
    const dir = tempDir()
    const module = join(dir, 'board.ts')
    const inbox = join(dir, 'inbox')
    writeFileSync(module, `import { board, source } from '@openmuster/muster'\nexport default board({ sources: { inbox: source.folder({ dir: ${JSON.stringify(inbox)}, to: { channel: 'ops/inbox' } }), away: source.folder({ dir: '/no/such/folder', on: 'another-machine', to: { channel: 'ops/away' } }) } })\n`)
    expect(await check(dir, { MUSTER_MODULE: module })).toMatchObject({ ok: false, detail: `source inbox watches ${inbox}, which isn't a folder here`, fix: `make ${inbox}, or point dir at a folder that is there` })
    mkdirSync(inbox)
    expect(await check(dir, { MUSTER_MODULE: module })).toMatchObject({ ok: true })
  })

  it('says when there is no module, or it declares no sources', async () => {
    const dir = tempDir()
    expect(await check(dir, {})).toMatchObject({ ok: true, detail: 'no board module: no event sources' })
    const module = join(dir, 'board.ts')
    writeFileSync(module, "import { board } from '@openmuster/muster'\nexport default board({})\n")
    expect(await check(dir, { MUSTER_MODULE: module })).toMatchObject({ ok: true, detail: `${module} declares no event sources` })
  })
})
