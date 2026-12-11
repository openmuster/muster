// A source's `perMinute`: the most items it writes in any minute. Over it an emit writes nothing and answers
// `{ id: null }`, and the next item written says how many were dropped.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { board, source } from '../src/index.ts'
import { look } from '../src/sources/exec.ts'
import { sourceApi, sourceLoop } from '../src/sources/host.ts'
import { rate } from '../src/sources/rate.ts'
import type { CheckedSource } from '../src/sources/source.ts'
import { clock, tempDir } from './helpers.ts'

const checked = (perMinute: number): CheckedSource => ({ name: 'feed', kind: 'custom', channel: 'ops/feed', creates: 'message', ready: false, for: null, on: null, perMinute, enabled: true, start: () => {} })

describe('rate', () => {
  it('lets perMinute through in any 60 seconds, counts what it turns away, and hands the count to the next', () => {
    const time = clock()
    const now = () => time.now().getTime()
    const limit = rate(3, now)
    const taken = [1, 2, 3, 4, 5].map(() => limit.take())
    expect(taken.map((slot) => slot?.dropped ?? null)).toEqual([0, 0, 0, null, null])
    time.advance(59_999)
    expect(limit.take()).toBeNull()
    time.advance(1)
    const next = limit.take()!
    expect(next.dropped).toBe(3)
    // A write that failed gives its slot back, and the count waits for the next one.
    next.undo()
    expect(limit.take()!.dropped).toBe(3)
  })
})

describe('perMinute on a source', () => {
  it('is checked when board() is called, and is 60 unless it says', () => {
    for (const perMinute of [0, 1.5, 10_001, '60']) {
      expect(() => board({ memory: true, sources: { feed: source.custom({ to: { channel: 'ops/feed' }, perMinute, start: () => {} } as never) } })).toThrow(/"perMinute" of source "feed" .* a whole number from 1 to 10,000/)
    }
    const team = board({ memory: true, sources: { a: source.custom({ to: { channel: 'ops/a' }, start: () => {} }), b: source.exec({ to: { channel: 'ops/b' }, run: ['true'], every: '1m', perMinute: 500 }) } })
    expect(team.sources.map((each) => each.perMinute)).toEqual([60, 500])
  })

  it('over it, an emit writes nothing and answers id null; the log says so once; the next written says how many', async () => {
    const team = board({ dir: join(tempDir(), 'board'), principal: 'local:user:ada' })
    const time = clock()
    const lines: string[] = []
    const api = sourceApi(team, checked(2), new AbortController().signal, (line) => lines.push(line), rate(2, () => time.now().getTime()))
    const ids = []
    for (const n of [1, 2, 3, 4, 5]) ids.push((await api.emit({ key: `k${n}`, title: `item ${n}` })).id)
    expect(ids.map((id) => id !== null)).toEqual([true, true, false, false, false])
    expect(lines.filter((line) => line.startsWith('dropped'))).toEqual(['dropped   feed  over 2 a minute: what it emits is dropped until there is room'])
    time.advance(60_000)
    const { id } = await api.emit({ key: 'k6', title: 'item 6', labels: { kind: 'release' } })
    expect((await team.readThread({ id: id! })).message.labels).toEqual({ kind: 'release', source: 'feed', dropped: '3' })
    // Only the first after a drop carries it.
    const after = await api.emit({ key: 'k7', title: 'item 7' })
    expect((await team.readThread({ id: after.id! })).message.labels).toEqual({ source: 'feed' })
    team.close()
  })

  it('under an overload that lasts, says so in the log and on the board at most once a minute, and counts every drop', async () => {
    const team = board({ dir: join(tempDir(), 'board'), principal: 'local:user:ada' })
    const time = clock()
    const lines: string[] = []
    const limit = rate(2, () => time.now().getTime())
    const api = sourceApi(team, checked(2), new AbortController().signal, (line) => lines.push(line), limit)
    // Ten items every 20 seconds for three minutes: two get through each minute, the rest are dropped.
    let sent = 0
    let written = 0
    for (let step = 0; step < 9; step++) {
      for (let n = 0; n < 10; n++) if ((await api.emit({ key: `k${sent++}`, title: `item ${sent}` })).id !== null) written += 1
      time.advance(20_000)
    }
    expect(lines.filter((line) => line.startsWith('dropped'))).toHaveLength(3)
    const events = (await team.events({ after: 0, filter: { types: ['source.dropped'] } })).events
    expect(events.length).toBeLessThanOrEqual(3)
    expect(events[0]!.data).toMatchObject({ source: 'feed', why: 'rate' })
    expect([events[0]!.channel, events[0]!.thread, events[0]!.by.principal]).toEqual(['ops/feed', null, 'source:feed'])
    // Every drop is in an event, owed to the next (which the host says when the source stops), or carried by the next item.
    const said = events.reduce((sum, event) => sum + (event.data.count as number), 0)
    expect([sent, written]).toEqual([90, 6])
    expect(said + limit.flush()).toBe(84)
    expect(limit.flush()).toBe(0)
    team.close()
  })

  it('what was dropped and not yet said is said when the source stops here', async () => {
    const team = board({ dir: join(tempDir(), 'board'), principal: 'local:user:ada' })
    let emitted = 0
    const burst: CheckedSource = { ...checked(1), start: async (api) => {
      for (let n = 0; n < 5; n++) await api.emit({ key: `k${n}`, title: `item ${n}` })
      emitted = 5
    } }
    const stop = new AbortController()
    const loop = sourceLoop(team, team.backend.leases!, burst, stop.signal, {}, () => {})
    await vi.waitFor(() => expect(emitted).toBe(5), { timeout: 5000 })
    expect((await team.events({ after: 0, filter: { types: ['source.dropped'] } })).events).toEqual([])
    stop.abort()
    await loop
    expect((await team.events({ after: 0, filter: { types: ['source.dropped'] } })).events.map((event) => event.data)).toEqual([{ source: 'feed', count: 4, why: 'rate' }])
    team.close()
  })

  it('a bad item takes no slot and drops nothing; an item may not set the dropped label itself', async () => {
    const team = board({ dir: join(tempDir(), 'board'), principal: 'local:user:ada' })
    const api = sourceApi(team, checked(1), new AbortController().signal, () => {})
    await expect(api.emit({ key: 'a', title: 'x', labels: { dropped: '9' } })).rejects.toThrow(/labelled "dropped"/)
    await expect(api.emit({ key: '', title: 'x' })).rejects.toThrow(/no key/)
    const { id } = await api.emit({ key: 'a', title: 'fine' })
    expect((await team.readThread({ id: id! })).message.labels).toEqual({ source: 'feed' })
    team.close()
  })

  it('an exec source counts what it wrote, and a line dropped over it is seen: it is not written later', async () => {
    const dir = tempDir()
    const file = join(dir, 'out.txt')
    const script = join(dir, 'print.cjs')
    writeFileSync(script, "process.stdout.write(require('node:fs').readFileSync(process.argv[2], 'utf8'))")
    writeFileSync(file, '')
    const team = board({ dir: join(dir, 'board'), principal: 'local:user:ada' })
    const spec = { name: 'feed', run: [process.execPath, script, file], follow: false, every: 1000, timeout: 10_000, env: [] }
    const api = sourceApi(team, { ...checked(2), kind: 'exec' }, new AbortController().signal, () => {})
    await look(spec, api)
    writeFileSync(file, 'a\nb\nc\nd\n')
    expect(await look(spec, api)).toEqual({ written: 2, baseline: false })
    expect(await look(spec, api)).toEqual({ written: 0, baseline: false })
    expect((await team.readChannel({ channel: 'ops/feed' })).threads.map((thread) => thread.message.text).reverse()).toEqual(['a', 'b'])
    team.close()
  })
})
