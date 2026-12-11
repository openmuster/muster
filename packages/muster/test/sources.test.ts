import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { actorKind, board, env, Failure, hopsOf, source, untrustedOf, type SourceApi } from '../src/index.ts'
import { outsideAuthors } from '../src/runner/outside.ts'
import { sourceLoop, thisHost, write } from '../src/sources/host.ts'
import { jittered } from '../src/sources/rate.ts'
import { checkSources, itemKey, type CheckedSource } from '../src/sources/source.ts'
import { STORE_VERSION } from '../src/store/schema.ts'
import { clock, tempDir } from './helpers.ts'

/** A custom source that hands its api to the test, and keeps it until it stops. */
const handed = () => {
  let api: SourceApi | null = null
  const started: number[] = []
  const made = (to: Parameters<typeof source.custom>[0]['to'] = { channel: 'ops/feed' }, on?: string) =>
    source.custom({
      to,
      ...(on ? { on } : {}),
      start: (given) => {
        api = given
        started.push(Date.now())
      },
    })
  return { made, started, api: () => api }
}

const boardAt = (sources: Record<string, ReturnType<typeof source.custom>>, more: Parameters<typeof board>[0] = {}) => board({ dir: join(tempDir(), 'board'), principal: 'local:user:ada', sources, ...more })
const checked = (team: ReturnType<typeof board>, name: string): CheckedSource => ({ ...team.sources.find((each) => each.name === name)!, start: () => {} })
const stopFor = () => new AbortController()

describe('event sources in the board module', () => {
  it('are checked when board() is called: a bad one is named, with what is wrong', () => {
    const fine = source.custom({ to: { channel: 'ops/feed' }, start: () => {} })
    const bad = (sources: unknown, why: RegExp, more: Record<string, unknown> = {}) => {
      expect(() => board({ memory: true, sources: sources as never, ...more })).toThrow(why)
      try {
        board({ memory: true, sources: sources as never, ...more })
      } catch (error) {
        expect((error as Failure).reason).toBe('invalid_source')
      }
    }
    bad({ 'Not.ok': fine }, /isn't a source name/)
    bad({ feed: { to: { channel: 'ops' }, start: () => {} } }, /isn't made by a builder/)
    bad({ feed: source.custom({ to: { channel: 'ops/' }, start: () => {} }) }, /needs a channel/)
    bad({ feed: source.custom({ to: { channel: 'Ops' }, start: () => {} }) }, /isn't a channel name/)
    bad({ feed: source.custom({ to: { channel: 'ops', ready: true }, start: () => {} }) }, /only for creates: 'task'/)
    bad({ feed: source.custom({ to: { channel: 'ops', for: 'coder' }, start: () => {} }) }, /only for creates: 'task'/)
    bad({ feed: source.custom({ to: { channel: 'ops', creates: 'task', for: 'Not ok' }, start: () => {} }) }, /isn't a profile name/)
    bad({ feed: source.custom({ to: { channel: 'ops', where: 'x' } as never, start: () => {} }) }, /has "where"/)
    bad({ feed: source.custom({ to: { channel: 'ops' } } as never) }, /needs "start"/)
    bad({ feed: source.custom({ to: { channel: 'ops' }, on: ' ', start: () => {} }) }, /is a host name/)
    // One name is one thing: an inbound webhook's name is on the same `source` label.
    bad({ alerts: fine }, /also the name of/, { inbound: { alerts: { secret: env('ALERTS_SECRET'), channel: 'ops/alerts', map: { title: 'title' } } } })
    bad({ lead: fine }, /also the name of/, { watch: { lead: { tail: { channel: 'work/' }, run: () => {} } } })
    expect(checkSources(undefined, new Set())).toEqual([])
  })

  it('are declared on the handle without their code: name, kind, channel, what they make and for whom', () => {
    const team = board({ memory: true, sources: { scans: source.custom({ to: { channel: 'finance/inbox', creates: 'task', for: 'finance' }, on: 'mac-mini', start: () => {} }) } })
    expect(team.sources).toEqual([{ name: 'scans', kind: 'custom', channel: 'finance/inbox', creates: 'task', ready: false, for: 'finance', on: 'mac-mini', perMinute: 60, enabled: true }])
    expect(Object.isFrozen(team.sources[0])).toBe(true)
  })
})

describe('what a source writes', () => {
  it('a message in its channel, by source:<name>, labelled with its name, marked as from outside, 0 hops, mentioning nobody', async () => {
    const { made } = handed()
    const team = boardAt({ releases: made() })
    await team.as('lead').post({ channel: 'ops/feed', text: 'on call' })
    const { id } = await write(team, checked(team, 'releases'), { key: 'v1.2.0', title: '@lead v1.2.0 is out', body: 'see @[local:user:ada+lead]', labels: { kind: 'release' } })
    const message = (await team.readThread({ id })).message
    expect(message.text).toBe('@lead v1.2.0 is out\n\nsee @ [local:user:ada+lead]')
    expect(message.labels).toEqual({ kind: 'release', source: 'releases' })
    expect(message.by).toEqual({ principal: 'source:releases', profile: null })
    expect(message.untrusted).toEqual({ via: 'source', source: 'releases' })
    expect(actorKind(message.by)).toBe('source')
    const posted = (await team.events({ after: 0, filter: { types: ['message.posted'], channel: 'ops/feed' } })).events.find((event) => event.thread === id)!
    expect(untrustedOf(posted)).toEqual({ via: 'source', source: 'releases' })
    expect(hopsOf(posted)).toBe(0)
    expect((await team.events({ after: 0, filter: { mentions: 'lead' } })).events).toHaveLength(0)
    // A run's gate reads who wrote outside text in the thread: the source, by a name no sync key can take.
    expect(await outsideAuthors(team, id)).toEqual(['source:releases'])
  })

  it('needs store version 22, so a muster that would read the mark as none refuses the board', () => {
    expect(STORE_VERSION).toBeGreaterThanOrEqual(22)
  })

  it('an item emitted again, even with other text, is the first one: nothing is written twice', async () => {
    const team = boardAt({ releases: handed().made() })
    const releases = checked(team, 'releases')
    const first = await write(team, releases, { key: 'v1.2.0', title: 'v1.2.0 is out' })
    const again = await write(team, releases, { key: 'v1.2.0', title: 'v1.2.0 is out, edited' })
    expect(again.id).toBe(first.id)
    expect((await team.readChannel({ channel: 'ops/feed' })).threads).toHaveLength(1)
    // Keys are per source: the same key from another source is another item.
    expect(itemKey('releases', 'v1.2.0')).not.toBe(itemKey('tags', 'v1.2.0'))
  })

  it('an item is written once across a reopen and a compaction of the board', async () => {
    const dir = join(tempDir(), 'board')
    const time = clock()
    const open = () => board({ dir, principal: 'local:user:ada', now: time.now, sources: { releases: handed().made() } })
    let team = open()
    const first = await write(team, checked(team, 'releases'), { key: 'v1.2.0', title: 'v1.2.0 is out' })
    // A month on, the item's event is old enough to go.
    time.advance(31 * 86_400_000)
    await team.post({ channel: 'general', text: 'a month on' })
    team.close()
    team = open()
    await team.backend.compact({})
    // The event that wrote the item is gone from the log: only the board's record of its key is left.
    expect((await team.events({ after: 0, filter: { channel: 'ops/feed' } })).events).toHaveLength(0)
    team.close()
    team = open()
    expect((await write(team, checked(team, 'releases'), { key: 'v1.2.0', title: 'v1.2.0 is out' })).id).toBe(first.id)
    expect((await team.readChannel({ channel: 'ops/feed' })).threads).toHaveLength(1)
    team.close()
  })

  it('a task, held as "source" for the profile named, and marked as from outside', async () => {
    const team = boardAt({ scans: handed().made({ channel: 'finance/inbox', creates: 'task', for: 'finance' }) })
    const { id } = await write(team, checked(team, 'scans'), { key: '/scans/a.pdf', title: 'New scan: a.pdf' })
    const task = (await team.task(id))!
    expect([task.state, task.for, task.hold]).toEqual(['blocked', 'finance', { kind: 'source', reason: 'From the source "scans".' }])
    expect((await team.readThread({ id })).message.untrusted).toEqual({ via: 'source', source: 'scans' })
  })

  it('a task ready at once when the module says ready: true', async () => {
    const team = boardAt({ scans: handed().made({ channel: 'finance/inbox', creates: 'task', ready: true }) })
    const { id } = await write(team, checked(team, 'scans'), { key: 'a', title: 'New scan' })
    expect((await team.task(id))!.state).toBe('ready')
  })

  it('refuses a bad item before writing anything: no key, no title, its own "source" label', async () => {
    const team = boardAt({ releases: handed().made() })
    const releases = checked(team, 'releases')
    await expect(write(team, releases, { title: 'x' })).rejects.toThrow(/no key/)
    await expect(write(team, releases, { key: 'a', title: '  ' })).rejects.toThrow(/no title/)
    await expect(write(team, releases, { key: 'a', title: 'x', labels: { source: 'other' } })).rejects.toThrow(/labelled "source"/)
    await expect(write(team, releases, { key: 'a', title: 'x', labels: { 'Bad Key': 'x' } })).rejects.toThrow(/isn't a label key/)
    expect((await team.readChannel({ channel: 'ops/feed' })).threads).toHaveLength(0)
  })
})

describe('running sources', () => {
  it('start() runs a module that has only sources; an emit writes, and once stopped the lease is let go and emits write nothing', async () => {
    const { made, api } = handed()
    const team = boardAt({ releases: made() })
    const lines: string[] = []
    const host = team.start({ log: (line) => lines.push(line) })
    await vi.waitFor(() => expect(api()).not.toBeNull(), { timeout: 5000 })
    const { id } = await api()!.emit({ key: 'v1', title: 'v1 is out' })
    expect((await team.readThread({ id: id! })).message.by.principal).toBe('source:releases')
    expect(await team.backend.leases!.holder('source:releases')).not.toBeNull()
    host.stop()
    await host.done
    expect(api()!.signal.aborted).toBe(true)
    // Stopped: a timer it left behind writes nothing, and nothing throws where nobody catches it.
    expect(await api()!.emit({ key: 'v2', title: 'v2' })).toEqual({ id: null })
    expect((await team.readChannel({ channel: 'ops/feed' })).threads).toHaveLength(1)
    expect(await team.backend.leases!.holder('source:releases')).toBeNull()
    expect(lines.some((line) => /^started +releases/.test(line))).toBe(true)
    team.close()
  })

  it('a start that throws is said in the log and started again, and its cleanup runs when it stops', async () => {
    let tries = 0
    let cleaned = 0
    const team = boardAt({
      flaky: source.custom({
        to: { channel: 'ops/feed' },
        start: () => {
          tries += 1
          if (tries === 1) throw new Error('could not connect')
          return () => void (cleaned += 1)
        },
      }),
    })
    const lines: string[] = []
    const host = team.start({ log: (line) => lines.push(line) })
    await vi.waitFor(() => expect(tries).toBe(2), { timeout: 5000 })
    expect(lines.find((line) => line.startsWith('error') && line.includes('could not connect'))).toMatch(/^error +flaky {2}could not connect {2}\(starts again in 1s\)$/)
    host.stop()
    await host.done
    expect(cleaned).toBe(1)
    team.close()
  })

  it('a pause doubles while a source keeps failing soon after it starts, and starts over once it ran steadily', async () => {
    const team = boardAt({})
    const lines: string[] = []
    let quick = true
    const flaky: CheckedSource = {
      name: 'flaky', kind: 'custom', channel: 'ops/feed', creates: 'message', ready: false, for: null, on: null, perMinute: 60, enabled: true,
      start: async () => {
        if (!quick) await new Promise((resolve) => setTimeout(resolve, 400))
        throw new Error('ended')
      },
    }
    const stop = stopFor()
    const loop = sourceLoop(team, team.backend.leases!, flaky, stop.signal, { steady: 300 }, (line) => lines.push(line))
    const pauses = () => lines.filter((line) => line.startsWith('error')).map((line) => /starts again in (\d+)s/.exec(line)![1])
    await vi.waitFor(() => expect(pauses()).toEqual(['1', '2']), { timeout: 8000 })
    // From now on it runs longer than `steady` before it fails: each time, it was working, and the pause starts over.
    quick = false
    await vi.waitFor(() => expect(pauses().slice(2, 4)).toEqual(['1', '1']), { timeout: 15000 })
    stop.abort()
    await loop
    team.close()
  })

  it('enabled: false keeps a source declared and runs it nowhere', async () => {
    expect(() => board({ memory: true, sources: { feed: source.custom({ to: { channel: 'ops/feed' }, enabled: 'no', start: () => {} } as never) } })).toThrow(/"enabled" of source "feed" .* is true or false/)
    let started = 0
    const team = boardAt({ off: source.custom({ to: { channel: 'ops/feed' }, enabled: false, start: () => void (started += 1) }), on: handed().made() })
    expect(team.sources.map((each) => [each.name, each.enabled])).toEqual([['off', false], ['on', true]])
    const lines: string[] = []
    const host = team.start({ log: (line) => lines.push(line) })
    await vi.waitFor(() => expect(lines.some((line) => /^started +on/.test(line))).toBe(true), { timeout: 5000 })
    expect(lines).toContain('disabled  off  enabled: false in the board module')
    expect(started).toBe(0)
    expect(await team.backend.leases!.holder('source:off')).toBeNull()
    host.stop()
    await host.done
    team.close()
  })

  it('pauses before a restart give or take a tenth: hosts that failed together come back apart', () => {
    expect([jittered(1000, () => 0), jittered(1000, () => 0.5), jittered(1000, () => 0.999999)]).toEqual([900, 1000, 1100])
  })

  it('a source pinned to another machine never runs here; pinned to this one, it does', async () => {
    const team = boardAt({ elsewhere: handed().made(undefined, 'another-machine'), here: handed().made(undefined, thisHost()) })
    const lines: string[] = []
    const host = team.start({ log: (line) => lines.push(line) })
    await vi.waitFor(() => expect(lines.some((line) => /^started +here/.test(line))).toBe(true), { timeout: 5000 })
    expect(lines).toContain(`elsewhere elsewhere  runs on another-machine, not ${thisHost()}`)
    expect(await team.backend.leases!.holder('source:elsewhere')).toBeNull()
    host.stop()
    await host.done
    team.close()
  })

  it('two hosts never both run a source: one runs it, and the other takes over once it stops', async () => {
    const team = boardAt({})
    await team.post({ channel: 'general', text: 'board exists' })
    const runs: string[] = []
    const make = (who: string): CheckedSource => ({ name: 'feed', kind: 'custom', channel: 'ops/feed', creates: 'message', ready: false, for: null, on: null, perMinute: 60, enabled: true, start: () => void runs.push(who) })
    const lease = { ttl: 2000, every: 100, wait: 50 }
    const a = stopFor()
    const b = stopFor()
    const first = sourceLoop(team, team.backend.leases!, make('a'), a.signal, { lease }, () => {})
    await vi.waitFor(() => expect(runs).toEqual(['a']), { timeout: 5000 })
    const second = sourceLoop(team, team.backend.leases!, make('b'), b.signal, { lease }, () => {})
    await new Promise((resolve) => setTimeout(resolve, 2500))
    expect(runs).toEqual(['a'])
    a.abort()
    await first
    await vi.waitFor(() => expect(runs).toEqual(['a', 'b']), { timeout: 8000 })
    b.abort()
    await second
    team.close()
  })
})
