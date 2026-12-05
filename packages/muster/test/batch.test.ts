import { describe, expect, it } from 'vitest'
import { board, file, type Board, type Watch, type WatchContext } from '../src/index.ts'
import { pointer } from '../src/watch/command.ts'
import { clock, reason } from './helpers.ts'

const SECOND = 1000

type Woke = { seq: number; batch: WatchContext['batch'] }

/** A watcher that notes each run: the event it was handed and the batch it stands for. */
function batching(extra: Partial<Watch>) {
  const woke: Woke[] = []
  const watch: Watch = { tail: { channel: 'work/', types: ['message.posted'] }, run: ({ event, batch }) => void woke.push({ seq: event.seq, batch }), ...extra }
  return { woke, watch }
}

/** A board in memory with one batching watcher, on a clock the test holds. */
function watched(extra: Partial<Watch>) {
  const time = clock()
  const { woke, watch } = batching(extra)
  const backend = file({ memory: true, principal: 'local:user:ada', now: time.now })
  const team = board({ backend, watch: { lead: watch } })
  return { team, time, woke, backend, watch }
}

/** Posts `n` replies on a thread, `gap` apart. */
async function burst(team: Board, time: ReturnType<typeof clock>, to: number, n: number, gap = 0) {
  const seqs: number[] = []
  for (let i = 0; i < n; i++) {
    if (gap) time.advance(gap)
    seqs.push((await team.reply({ to, text: `update ${i}` })).id)
  }
  return seqs
}

describe('a watcher with debounceMs', () => {
  it('wakes once for a burst, once it has been quiet that long, with the count and the first and last seq', async () => {
    const { team, time, woke } = watched({ debounceMs: 5 * SECOND })
    await team.deliver()
    const root = await team.post({ channel: 'work/api', text: 'deploy' })
    const seqs = [root.id, ...(await burst(team, time, root.id, 19, 100))]
    // Still coming in: nothing yet.
    time.advance(4 * SECOND)
    expect(await team.deliver()).toEqual({ delivered: 0, failed: 0, held: [] })
    time.advance(SECOND)
    expect(await team.deliver()).toEqual({ delivered: 1, failed: 0, held: [] })
    expect(woke).toEqual([{ seq: seqs.at(-1), batch: { by: 'thread', key: String(root.id), count: 20, first: root.id, last: seqs.at(-1) } }])
    expect(await team.deliver()).toEqual({ delivered: 0, failed: 0, held: [] })
  })

  it('a new event starts the wait again', async () => {
    const { team, time, woke } = watched({ debounceMs: 5 * SECOND })
    await team.deliver()
    const root = await team.post({ channel: 'work/api', text: 'deploy' })
    time.advance(4 * SECOND)
    const late = await team.reply({ to: root.id, text: 'one more' })
    time.advance(4 * SECOND)
    expect((await team.deliver()).delivered).toBe(0)
    time.advance(SECOND)
    expect((await team.deliver()).delivered).toBe(1)
    expect(woke.map((each) => [each.seq, each.batch?.count])).toEqual([[late.id, 2]])
  })

  it('batches each key on its own: by thread unless told, or by channel', async () => {
    const byThread = watched({ debounceMs: SECOND })
    await byThread.team.deliver()
    const a = await byThread.team.post({ channel: 'work/api', text: 'a' })
    const b = await byThread.team.post({ channel: 'work/api', text: 'b' })
    await burst(byThread.team, byThread.time, a.id, 2)
    byThread.time.advance(SECOND)
    expect((await byThread.team.deliver()).delivered).toBe(2)
    expect(byThread.woke.map((each) => [each.batch?.key, each.batch?.count])).toEqual([[String(a.id), 3], [String(b.id), 1]])

    const byChannel = watched({ debounceMs: SECOND, batchBy: 'channel' })
    await byChannel.team.deliver()
    const api = await byChannel.team.post({ channel: 'work/api', text: 'a' })
    await byChannel.team.post({ channel: 'work/api', text: 'b' })
    await byChannel.team.post({ channel: 'work/web', text: 'c' })
    await burst(byChannel.team, byChannel.time, api.id, 2)
    byChannel.time.advance(SECOND)
    expect((await byChannel.team.deliver()).delivered).toBe(2)
    expect(byChannel.woke.map((each) => [each.batch?.by, each.batch?.key, each.batch?.count])).toEqual([
      ['channel', 'work/api', 4],
      ['channel', 'work/web', 1],
    ])
  })

  it('wakes at maxWaitMs during a steady stream, and the stream goes on into the next batch', async () => {
    const { team, time, woke } = watched({ debounceMs: 2 * SECOND, maxWaitMs: 10 * SECOND })
    await team.deliver()
    const root = await team.post({ channel: 'work/api', text: 'logs' })
    // One event a second, for 25 seconds: never quiet for 2.
    let delivered = 0
    for (let i = 0; i < 25; i++) {
      time.advance(SECOND)
      await team.reply({ to: root.id, text: `line ${i}` })
      delivered += (await team.deliver()).delivered
    }
    expect(delivered).toBe(2)
    const [first, second] = woke
    // The person's post and the ten lines in the 10 seconds after it.
    expect(first!.batch).toMatchObject({ first: root.id, count: 11 })
    // The second picks up where the first stopped, with nothing left out or repeated.
    expect(second!.batch!.first).toBe(first!.batch!.last + 1)
    expect(second!.batch!.count).toBe(11)
    time.advance(2 * SECOND)
    expect((await team.deliver()).delivered).toBe(1)
    const all = woke.reduce((sum, each) => sum + each.batch!.count, 0)
    expect(all).toBe(26)
  })

  it('wakes at batchMax at once, and the rest wait for the next batch', async () => {
    const { team, time, woke } = watched({ debounceMs: 60 * SECOND, batchMax: 5 })
    await team.deliver()
    const root = await team.post({ channel: 'work/api', text: 'x' })
    const seqs = [root.id, ...(await burst(team, time, root.id, 11))]
    expect((await team.deliver()).delivered).toBe(1)
    expect((await team.deliver()).delivered).toBe(1)
    expect(woke.map((each) => [each.batch?.first, each.batch?.last, each.batch?.count])).toEqual([
      [seqs[0], seqs[4], 5],
      [seqs[5], seqs[9], 5],
    ])
    // The last two are a batch still filling.
    expect((await team.deliver()).delivered).toBe(0)
    time.advance(60 * SECOND)
    expect((await team.deliver()).delivered).toBe(1)
    expect(woke.at(-1)!.batch).toMatchObject({ first: seqs[10], last: seqs[11], count: 2 })
  })

  it('neither loses nor wakes twice for a batch when its host restarts mid-window', async () => {
    const { team, time, woke, backend, watch } = watched({ debounceMs: 5 * SECOND })
    await team.deliver()
    const root = await team.post({ channel: 'work/api', text: 'deploy' })
    const seqs = [root.id, ...(await burst(team, time, root.id, 9, 100))]
    time.advance(SECOND)
    expect((await team.deliver()).delivered).toBe(0)
    // The first host goes; a second, on the same board, takes the watcher over with nothing of the first's in memory.
    const next = board({ backend, watch: { lead: watch } })
    seqs.push(...(await burst(next, time, root.id, 10, 100)))
    time.advance(5 * SECOND)
    expect((await next.deliver()).delivered).toBe(1)
    expect(woke).toEqual([{ seq: seqs.at(-1), batch: { by: 'thread', key: String(root.id), count: 20, first: root.id, last: seqs.at(-1) } }])
    // A third, after the batch ran, has nothing to do.
    const third = board({ backend, watch: { lead: watch } })
    time.advance(60 * SECOND)
    expect((await third.deliver()).delivered).toBe(0)
    expect(woke).toHaveLength(1)
  })

  it('a batch that fails is tried again whole, with what came since, and counted on its first event', async () => {
    let tries = 0
    const handed: WatchContext['batch'][] = []
    const { team, time } = watched({
      debounceMs: SECOND,
      run: ({ batch }) => {
        handed.push(batch)
        if (++tries === 1) throw new Error('not yet')
      },
    })
    await team.deliver()
    const root = await team.post({ channel: 'work/api', text: 'x' })
    const seqs = await burst(team, time, root.id, 2)
    time.advance(SECOND)
    expect((await team.deliver()).failed).toBe(1)
    const more = await team.reply({ to: root.id, text: 'since' })
    time.advance(60 * SECOND)
    expect((await team.deliver()).delivered).toBe(1)
    expect(handed.map((batch) => [batch?.first, batch?.last, batch?.count])).toEqual([
      [root.id, seqs[1], 3],
      [root.id, more.id, 4],
    ])
  })

  it('hands a command the batch as a pointer, never the text', async () => {
    const context = {
      event: { seq: 9, thread: 3, channel: 'work/api', type: 'message.posted' },
      watcher: { name: 'lead', as: null },
      attempt: 1,
      cause: 'v1.9.1.x',
      board: board({ memory: true }),
      batch: { by: 'channel', key: 'work/api', count: 4, first: 3, last: 9 },
    } as unknown as WatchContext
    expect(pointer(context)).toMatchObject({ MUSTER_BATCH_BY: 'channel', MUSTER_BATCH_KEY: 'work/api', MUSTER_BATCH_COUNT: '4', MUSTER_BATCH_FIRST: '3', MUSTER_BATCH_LAST: '9' })
    const { batch: _, ...single } = context
    expect(Object.keys(pointer(single as WatchContext)).filter((name) => name.startsWith('MUSTER_BATCH'))).toEqual([])
  })

  it('coalesce runs get their batch too', async () => {
    const { team, time, woke } = watched({ coalesce: '2s' })
    await team.deliver()
    const root = await team.post({ channel: 'work/api', text: 'x' })
    const seqs = await burst(team, time, root.id, 3)
    time.advance(2 * SECOND)
    expect((await team.deliver()).delivered).toBe(1)
    expect(woke).toEqual([{ seq: seqs.at(-1), batch: { by: 'thread', key: String(root.id), count: 4, first: root.id, last: seqs.at(-1) } }])
  })

  it('is checked when board() is called', async () => {
    const run = () => {}
    const tail = { channel: 'work/' }
    const bad: [Partial<Watch>, RegExp][] = [
      [{ debounceMs: -1 }, /"debounceMs"/],
      [{ debounceMs: '2d' as never }, /"debounceMs"/],
      [{ debounceMs: 1000, coalesce: '1s' }, /"coalesce" or "debounceMs"/],
      [{ debounceMs: 1000, batchBy: 'task' as never }, /"batchBy"/],
      [{ debounceMs: 1000, batchMax: 0 }, /"batchMax"/],
      [{ debounceMs: 1000, batchMax: 501 }, /"batchMax"/],
      [{ debounceMs: 5000, maxWaitMs: 1000 }, /"maxWaitMs"/],
      [{ batchBy: 'channel' }, /which it takes only with "coalesce" or "debounceMs"/],
      [{ maxWaitMs: 1000, coalesce: '1s' }, /"maxWaitMs", which it takes only with "debounceMs"/],
    ]
    for (const [extra] of bad) expect(await reason(Promise.resolve().then(() => board({ memory: true, watch: { lead: { tail, run, ...extra } } }))), JSON.stringify(extra)).toBe('invalid_watch')
    for (const [extra, why] of bad) expect(() => board({ memory: true, watch: { lead: { tail, run, ...extra } } })).toThrow(why)
  })
})
