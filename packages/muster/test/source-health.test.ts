// A source's health on the board: `source.failing` once an outage, in its channel, with a short code and never the
// failure's words, and `source.recovered` once it works again. Kept in the board's file, so a restart in the middle
// of an outage doesn't say it again.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { board, Failure } from '../src/index.ts'
import { execStart } from '../src/sources/exec.ts'
import { failureCode, sourceApi, sourceLoop } from '../src/sources/host.ts'
import type { CheckedSource } from '../src/sources/source.ts'
import { clock, tempDir } from './helpers.ts'

const source = (more: Partial<CheckedSource> = {}): CheckedSource => ({ name: 'feed', kind: 'custom', channel: 'ops/feed', creates: 'message', ready: false, for: null, on: null, perMinute: 60, enabled: true, start: () => {}, ...more })

function setup() {
  const dir = join(tempDir(), 'board')
  const time = clock()
  const open = () => board({ dir, principal: 'local:user:ada', now: time.now })
  let team = open()
  const lines: string[] = []
  const api = () => sourceApi(team, source(), new AbortController().signal, (line) => lines.push(line))
  const health = async () => (await team.events({ after: 0, filter: { types: ['source.failing', 'source.recovered'] } })).events
  return { time, lines, api, health, reopen: () => {
    team.close()
    team = open()
  }, get team() {
    return team
  } }
}

describe('source.failing and source.recovered', () => {
  it('say an outage once, however many failures and whatever their words, and its end once', async () => {
    const s = setup()
    const api = s.api()
    await api.working()
    expect(await s.health()).toEqual([])
    await api.failing(Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:443'), { code: 'unreachable' }))
    s.time.advance(60_000)
    await api.failing(new Error('connect ECONNREFUSED 10.0.0.1:8443, request 9f2c'))
    await api.failing(new Error(`and ${'x'.repeat(1000)}`))
    const [failing] = await s.health()
    expect(await s.health()).toHaveLength(1)
    expect([failing!.type, failing!.channel, failing!.thread, failing!.by]).toEqual(['source.failing', 'ops/feed', null, { principal: 'source:feed', profile: null }])
    // A short code, never the words: those are a command's or a service's, and the log keeps what it is given for good.
    expect(failing!.data).toEqual({ source: 'feed', error: 'unreachable', since: '2026-01-01T00:00:00.000Z' })
    const now = (await s.team.backend.sourceState!.health('feed'))!
    expect([now.looks, now.error, now.message.length, now.since]).toEqual([3, 'unreachable', 400, '2026-01-01T00:00:00.000Z'])
    expect(s.lines.filter((line) => line.startsWith('failing'))).toHaveLength(3)
    s.time.advance(120_000)
    await api.working()
    await api.working()
    const events = await s.health()
    expect(events.map((event) => event.type)).toEqual(['source.failing', 'source.recovered'])
    expect(events[1]!.data).toEqual({ source: 'feed', looks: 3, since: '2026-01-01T00:00:00.000Z', down: 180_000 })
    expect(await s.team.backend.sourceState!.health('feed')).toBeNull()
    // A new outage is a new event.
    await api.failing(new Error('again'))
    expect((await s.health()).map((event) => event.data.error)).toEqual(['unreachable', undefined, 'error'])
    s.team.close()
  })

  it('a restart in the middle of an outage does not say it again', async () => {
    const s = setup()
    await s.api().failing(new Error('down'))
    s.reopen()
    await s.api().failing(new Error('still down'))
    expect(await s.health()).toHaveLength(1)
    await s.api().working()
    expect((await s.health()).map((event) => event.type)).toEqual(['source.failing', 'source.recovered'])
    s.team.close()
  })

  it('makes the channel when the source has written nothing there yet, and a watcher tailing it gets the event', async () => {
    const dir = join(tempDir(), 'board')
    const seen: string[] = []
    const team = board({ dir, principal: 'local:user:ada', watch: { lead: { tail: { channel: 'ops/' }, run: ({ event }) => void seen.push(event.type) } } })
    await team.deliver()
    await sourceApi(team, source(), new AbortController().signal, () => {}).failing(new Error('down'))
    expect((await team.channels()).channels.map((channel) => channel.path)).toContain('ops/feed')
    await team.deliver()
    expect(seen).toEqual(['channel.created', 'source.failing'])
    team.close()
  })

  it('says nothing once the source is stopped here', async () => {
    const s = setup()
    const stop = new AbortController()
    const api = sourceApi(s.team, source(), stop.signal, () => {})
    stop.abort()
    await api.failing(new Error('down'))
    expect(await s.health()).toEqual([])
    s.team.close()
  })

  it('codes a failure by its own code, a muster reason, or error', () => {
    expect(failureCode(Object.assign(new Error('x'), { code: 'timeout' }))).toBe('timeout')
    expect(failureCode(Object.assign(new Error('x'), { code: 'ENOENT' }))).toBe('error')
    expect(failureCode(new Failure('not_found', 'x'))).toBe('not_found')
    expect(failureCode('words')).toBe('error')
    expect(failureCode(null)).toBe('error')
  })
})

describe('health as sources run', () => {
  it('an exec source: a failed look says failing, and the next good look recovered', async () => {
    const dir = tempDir()
    const file = join(dir, 'out.txt')
    const script = join(dir, 'print.cjs')
    writeFileSync(script, "const t = require('node:fs').readFileSync(process.argv[2], 'utf8'); if (t.startsWith('FAIL')) { process.stderr.write('token expired\\n'); process.exit(2) } process.stdout.write(t)")
    writeFileSync(file, 'FAIL\n')
    const team = board({ dir: join(dir, 'board'), principal: 'local:user:ada' })
    const lines: string[] = []
    const stop = new AbortController()
    const running = execStart({ name: 'feed', run: [process.execPath, script, file], follow: false, every: 1000, timeout: 10_000, env: [] })(sourceApi(team, source({ kind: 'exec' }), stop.signal, (line) => lines.push(line)))
    const types = async () => (await team.events({ after: 0, filter: { types: ['source.failing', 'source.recovered'] } })).events.map((event) => [event.type, event.data.error ?? null])
    await vi.waitFor(async () => expect(await types()).toEqual([['source.failing', 'exit']]), { timeout: 8000 })
    expect(lines.some((line) => /^failing +feed {2}.*ended with exit 2: token expired$/.test(line))).toBe(true)
    writeFileSync(file, 'ok\n')
    await vi.waitFor(async () => expect(await types()).toEqual([['source.failing', 'exit'], ['source.recovered', null]]), { timeout: 8000 })
    stop.abort()
    await running
    team.close()
  })

  it('a start that fails says failing once; a source that dies soon after each start never says recovered, however much it writes', async () => {
    const team = board({ dir: join(tempDir(), 'board'), principal: 'local:user:ada' })
    let starts = 0
    let steady = false
    const crashing = source({
      start: async (api) => {
        starts += 1
        await api.emit({ key: `line ${starts}`, title: `a line before dying, ${starts}` })
        if (steady) return
        await new Promise((resolve) => setTimeout(resolve, 50))
        throw new Error('ended')
      },
    })
    const stop = new AbortController()
    const loop = sourceLoop(team, team.backend.leases!, crashing, stop.signal, { steady: 400 }, () => {})
    const types = async () => (await team.events({ after: 0, filter: { types: ['source.failing', 'source.recovered'] } })).events.map((event) => event.type)
    await vi.waitFor(() => expect(starts).toBeGreaterThanOrEqual(3), { timeout: 15_000 })
    expect(await types()).toEqual(['source.failing'])
    // Now it stays up: once it has a while, it works again.
    steady = true
    await vi.waitFor(async () => expect(await types()).toEqual(['source.failing', 'source.recovered']), { timeout: 15_000 })
    stop.abort()
    await loop
    team.close()
  })
})
