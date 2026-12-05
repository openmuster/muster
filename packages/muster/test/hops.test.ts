import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { runHook, type ArmedHook } from '../src/daemon/hooks.ts'
import { board, command, file, type Board, type Watch } from '../src/index.ts'
import { hopsOf } from '../src/model.ts'
import { fold, tables } from '../src/store/fold.ts'
import { openDb } from '../src/store/sqlite.ts'
import { BIN, clock, tempDir } from './helpers.ts'

/** Two agents that answer each other: `a` answers anything in `ping/` but its own, `b` answers only `a`. */
function pingPong(hopLimit?: number) {
  const time = clock()
  const runs: { watcher: string; seq: number }[] = []
  const answer =
    (name: string): Watch['run'] =>
    async ({ event, board }) => {
      runs.push({ watcher: name, seq: event.seq })
      await board.reply({ to: event.thread!, text: `${name} answers ${event.seq}` })
    }
  const team = board({
    memory: true,
    principal: 'local:user:ada',
    now: time.now,
    ...(hopLimit !== undefined ? { hopLimit } : {}),
    watch: {
      a: { tail: { channel: 'ping', types: ['message.posted'] }, as: 'a', run: answer('a') },
      b: { tail: { channel: 'ping', types: ['message.posted'], by: 'a' }, as: 'b', run: answer('b') },
    },
  })
  return { team, time, runs }
}

/** Delivers until a pass does nothing, as a host's loop would. */
async function settle(team: Board) {
  let refused = 0
  for (let pass = 0; pass < 50; pass++) {
    const did = await team.deliver()
    refused += did.refused ?? 0
    if (did.delivered + did.failed + (did.refused ?? 0) === 0) return { passes: pass, refused }
  }
  throw new Error('still delivering after 50 passes: the loop did not stop')
}

const posted = async (team: Board) => (await team.events({ after: 0, filter: { channel: 'ping', types: ['message.posted'] } })).events
const refusals = async (team: Board) => (await team.events({ after: 0, filter: { channel: 'ping', types: ['wake.refused'] } })).events

describe('the hop limit', () => {
  it('stops two agents answering each other once a write is past the limit, and records it on the thread', async () => {
    const { team, runs } = pingPong(3)
    await team.deliver()
    const root = await team.post({ channel: 'ping', text: 'serve' })
    const { refused } = await settle(team)
    // The person's post is 0 hops; each answer is one more. Events up to 3 hops wake; the answer at 4 doesn't.
    const messages = await posted(team)
    expect(messages.map(hopsOf)).toEqual([0, 1, 2, 3, 4])
    expect(messages[0]!.seq).toBe(root.id)
    expect(runs).toEqual([
      { watcher: 'a', seq: messages[0]!.seq },
      { watcher: 'b', seq: messages[1]!.seq },
      { watcher: 'a', seq: messages[2]!.seq },
      { watcher: 'b', seq: messages[3]!.seq },
    ])
    expect(refused).toBe(1)
    const [record, ...more] = await refusals(team)
    expect(more).toEqual([])
    const last = (await posted(team)).at(-1)!
    expect(record).toMatchObject({ by: { principal: 'board', profile: null }, channel: 'ping', thread: root.id, data: { watcher: 'a', seq: last.seq, hops: 4, limit: 3 } })
    // The record is past the limit itself, and wakes nothing: more passes write nothing more.
    expect(hopsOf(record!)).toBe(5)
    expect(await settle(team)).toEqual({ passes: 0, refused: 0 })
    expect(await refusals(team)).toHaveLength(1)
  })

  it('says each refusal in the host log', async () => {
    const { team } = pingPong(1)
    const lines: string[] = []
    await team.deliver()
    await team.post({ channel: 'ping', text: 'serve' })
    const host = team.start({ log: (line) => lines.push(line), lease: { ttl: 2000, every: 500, wait: 50 } })
    try {
      for (let i = 0; i < 200 && !lines.some((line) => line.startsWith('refused')); i++) await new Promise((resolve) => setTimeout(resolve, 10))
    } finally {
      host.stop()
      await host.done
    }
    expect(lines.filter((line) => line.startsWith('refused'))).toEqual([expect.stringMatching(/^refused {3}a {2}at \d+ {2}2 hops from a person, past the limit of 1$/)])
  })

  it('lets a chain under the limit run to its end', async () => {
    const time = clock()
    const runs: number[] = []
    // A relay of three agents, each answering the one before it once: 3 hops, under the default limit of 8.
    const relay = (from: string | null, as: string): Watch => ({
      tail: { channel: 'relay', types: ['message.posted'], ...(from ? { by: from } : {}) },
      as,
      run: async ({ event, board }) => {
        runs.push(event.seq)
        await board.reply({ to: event.thread!, text: `${as} passes it on` })
      },
    })
    const team = board({ memory: true, principal: 'local:user:ada', now: time.now, watch: { one: { ...relay(null, 'one'), tail: { channel: 'relay', types: ['message.posted'], root: true } }, two: relay('one', 'two'), three: relay('two', 'three') } })
    expect(team.hopLimit).toBe(8)
    await team.deliver()
    await team.post({ channel: 'relay', text: 'go' })
    expect((await settle(team)).refused).toBe(0)
    expect(runs).toHaveLength(3)
    expect((await team.events({ after: 0, filter: { channel: 'relay', types: ['message.posted'] } })).events.map(hopsOf)).toEqual([0, 1, 2, 3])
    expect((await team.events({ after: 0, filter: { channel: 'relay', types: ['wake.refused'] } })).events).toEqual([])
  })

  it('starts again from 0 when a person writes in the thread', async () => {
    const { team, runs } = pingPong(3)
    await team.deliver()
    const root = await team.post({ channel: 'ping', text: 'serve' })
    await settle(team)
    expect(runs).toHaveLength(4)
    const again = await team.reply({ to: root.id, text: 'once more' })
    expect(hopsOf((await team.events({ after: again.id - 1, filter: { channel: 'ping' } })).events[0]!)).toBe(0)
    await settle(team)
    expect(runs).toHaveLength(8)
    expect(runs[4]).toEqual({ watcher: 'a', seq: again.id })
    expect(await refusals(team)).toHaveLength(2)
  })

  it("can't be stepped around from inside a run: its board refuses another cause, and as() keeps the run's", async () => {
    const time = clock()
    const seen: string[] = []
    const team = board({
      memory: true,
      principal: 'local:user:ada',
      now: time.now,
      hopLimit: 1,
      watch: {
        lead: {
          tail: { channel: 'work', types: ['message.posted'], root: true },
          as: 'lead',
          run: async ({ event, board }) => {
            try {
              board.causedBy(null)
            } catch (error) {
              seen.push((error as { reason?: string }).reason ?? 'threw')
            }
            await board.as('helper').reply({ to: event.thread!, text: 'from a helper' })
          },
        },
      },
    })
    await team.deliver()
    await team.post({ channel: 'work', text: 'go' })
    await settle(team)
    expect(seen).toEqual(['forbidden'])
    const replies = (await team.events({ after: 0, filter: { channel: 'work', types: ['message.posted'] } })).events.filter((event) => event.by.profile === 'helper')
    expect(replies.map(hopsOf)).toEqual([1])
  })

  it('refuses an event past the limit on its own, and still wakes for a person in the same gathered thread', async () => {
    const time = clock()
    const woke: number[] = []
    const team = board({
      memory: true,
      principal: 'local:user:ada',
      now: time.now,
      hopLimit: 0,
      watch: { lead: { tail: { channel: 'work' }, coalesce: '1s', run: ({ event }) => void woke.push(event.seq) } },
    })
    await team.deliver()
    const root = await team.post({ channel: 'work', text: 'from a person' })
    // Written by a run that root woke: 1 hop, past a limit of 0.
    const caused = await team.as('agent').causedBy({ seq: root.id, hops: 0 }).reply({ to: root.id, text: 'from a run' })
    time.advance(1000)
    const did = await team.deliver()
    expect(did).toEqual({ delivered: 1, failed: 0, held: [], refused: 1 })
    expect(woke).toEqual([root.id])
    expect((await team.events({ after: 0, filter: { channel: 'work', types: ['wake.refused'] } })).events.map((event) => event.data.seq)).toEqual([caused.id])
    expect(await team.deliver()).toEqual({ delivered: 0, failed: 0, held: [] })
  })

  it('takes a hop limit from the board module, a whole number of 0 or more', () => {
    expect(board({ memory: true, hopLimit: 2 }).hopLimit).toBe(2)
    for (const hopLimit of [-1, 1.5, Number.NaN]) expect(() => board({ memory: true, hopLimit })).toThrow(/hopLimit/)
  })
})

describe('what a run writes is stamped with its cause', () => {
  const fresh = () => board({ memory: true, principal: 'local:user:ada', now: clock().now })

  it('one hop past the event that woke it, as the log has that event, whatever the run carried', async () => {
    const team = fresh()
    const root = await team.post({ channel: 'work', text: 'a person' })
    const first = await team.causedBy({ seq: root.id, hops: 5 }).reply({ to: root.id, text: 'a run' })
    const second = await team.causedBy({ seq: first.id, hops: 0 }).reply({ to: root.id, text: 'a run it woke' })
    const events = (await team.events({ after: 0, filter: { channel: 'work', types: ['message.posted'] } })).events
    expect(events.map((event) => event.data.cause)).toEqual([undefined, { seq: root.id, hops: 1 }, { seq: first.id, hops: 2 }])
    expect(second.id).toBe(first.id + 1)
  })

  it('a cause past the head is ignored: what it writes is a person\'s', async () => {
    const team = fresh()
    const root = await team.post({ channel: 'work', text: 'a person' })
    await team.causedBy({ seq: root.id + 100, hops: 3 }).reply({ to: root.id, text: 'from the future' })
    expect((await team.events({ after: root.id, filter: { channel: 'work' } })).events.map(hopsOf)).toEqual([0])
  })

  it('MUSTER_CAUSE is the default cause of a board(), and a cause given in code is checked', async () => {
    const backend = file({ memory: true, principal: 'local:user:ada', now: clock().now })
    const root = await board({ backend }).post({ channel: 'work', text: 'a person' })
    const was = process.env.MUSTER_CAUSE
    try {
      process.env.MUSTER_CAUSE = `${root.id}:0`
      const woken = board({ backend, as: 'agent' })
      await woken.reply({ to: root.id, text: 'a run' })
      expect(() => woken.causedBy({ seq: 0, hops: 1 })).toThrow(/A cause is/)
    } finally {
      if (was === undefined) delete process.env.MUSTER_CAUSE
      else process.env.MUSTER_CAUSE = was
    }
    expect((await board({ backend }).events({ after: 0, filter: { channel: 'work' } })).events.map(hopsOf)).toEqual([0, 1])
  })
})

describe('an outgoing webhook and the hop limit', () => {
  it('sends what is within the limit with its hops, and records what is past it instead of sending it', async () => {
    const time = clock()
    const team = board({ memory: true, principal: 'local:user:ada', now: time.now, hopLimit: 0 })
    const sent: { event: { seq: number; hops: number } }[] = []
    // The network is the boundary: a receiver that takes everything.
    const deps = { now: () => time.now().getTime(), fetch: (async (_url: string, init: { body: string }) => (sent.push(JSON.parse(init.body)), new Response(null, { status: 204 }))) as unknown as typeof fetch }
    const hook: ArmedHook = { name: 'audit', url: 'https://hooks.example.com/in', secret: 'AUDIT_SECRET', key: 'a-secret-of-thirty-two-characters', tail: { channel: 'work' }, body: 'pointer' }
    const state = { attempts: 0, retryAt: -Infinity }
    await runHook(team, hook, state, deps)
    const root = await team.post({ channel: 'work', text: 'a person' })
    const caused = await team.as('agent').causedBy({ seq: root.id, hops: 0 }).reply({ to: root.id, text: 'a run' })
    expect(await runHook(team, hook, state, deps)).toMatchObject({ sent: [root.id], refused: [caused.id] })
    expect(sent.map((body) => body.event)).toEqual([expect.objectContaining({ seq: root.id, hops: 0 })])
    const records = (await team.events({ after: 0, filter: { channel: 'work', types: ['wake.refused'] } })).events
    expect(records.map((event) => event.data)).toEqual([expect.objectContaining({ hook: 'audit', seq: caused.id, hops: 1, limit: 0 })])
    // Its record is not sent on either, and nothing is sent twice.
    expect(await runHook(team, hook, state, deps)).toMatchObject({ sent: [], refused: [] })
  })
})

describe('an agent woken by command() writes through mu', () => {
  it('with its cause, so two agents answering each other through the CLI stop at the limit', async () => {
    const dir = tempDir()
    const time = clock()
    // Each agent is the real CLI, started by command() with the pointer and nothing else of this process's.
    const answer = (name: string) => command(({ event }) => [process.execPath, BIN, 'reply', String(event.thread), `${name} answers`])
    const team = board({
      dir,
      principal: 'local:user:ada',
      now: time.now,
      hopLimit: 2,
      watch: {
        a: { tail: { channel: 'ping', types: ['message.posted'] }, as: 'a', run: answer('a') },
        b: { tail: { channel: 'ping', types: ['message.posted'], by: 'a' }, as: 'b', run: answer('b') },
      },
    })
    try {
      await team.deliver()
      await team.post({ channel: 'ping', text: 'serve' })
      const { refused } = await settle(team)
      expect(refused).toBe(1)
      const messages = await posted(team)
      expect(messages.map((event) => [event.by.profile, hopsOf(event)])).toEqual([[null, 0], ['a', 1], ['b', 2], ['a', 3]])
      expect((await refusals(team)).map((event) => event.data)).toEqual([expect.objectContaining({ watcher: 'b', seq: messages[3]!.seq, hops: 3, limit: 2 })])
    } finally {
      team.close()
    }
  }, 60_000)
})

describe('hop data in the log', () => {
  /** Every event as the file holds it: its seq and what was stamped on it. */
  const stamps = (path: string) => {
    const db = openDb(path)
    const rows = (db.raw.prepare('select seq, type, data from events order by seq').all() as { seq: number; type: string; data: string }[]).map((row) => ({ seq: row.seq, type: row.type, cause: (JSON.parse(row.data) as { cause?: unknown }).cause ?? null }))
    db.close()
    return rows
  }

  it('is kept by a fold, by compaction and its archive and checkpoint, and a chain goes on past the floor', async () => {
    const dir = tempDir()
    const path = join(dir, 'main.db')
    const time = clock()
    const answer =
      (name: string): Watch['run'] =>
      async ({ event, board }) =>
        void (await board.reply({ to: event.thread!, text: `${name} answers` }))
    const team = board({
      dir,
      principal: 'local:user:ada',
      now: time.now,
      alive: () => false,
      hopLimit: 3,
      watch: {
        a: { tail: { channel: 'ping', types: ['message.posted'] }, as: 'a', run: answer('a') },
        b: { tail: { channel: 'ping', types: ['message.posted'], by: 'a' }, as: 'b', run: answer('b') },
      },
    })
    await team.deliver()
    const root = await team.post({ channel: 'ping', text: 'serve' })
    await settle(team)
    const before = stamps(path)
    expect(before.filter((row) => row.cause !== null).length).toBeGreaterThan(4)

    // A fold of the log gives the same tables, the record of the refusal's key among them.
    const folded = fold(openDb(path), join(dir, 'folded.db'))
    const live = openDb(path)
    expect(tables(folded)).toEqual(tables(live))
    live.close()

    // A month on, compaction removes the chain, and archives it as it was stored.
    time.advance(31 * 86_400_000)
    await team.post({ channel: 'other', text: 'a month on' })
    const done = await team.backend.compact({})
    expect(done.removed).toBeGreaterThan(4)
    const archive = readdirSync(dir).find((name) => name.endsWith('.jsonl'))!
    const archived = readFileSync(join(dir, archive), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { seq: number; data: string | Record<string, unknown> })
    const causeIn = (data: string | Record<string, unknown>) => ((typeof data === 'string' ? JSON.parse(data) : data) as { cause?: unknown }).cause ?? null
    expect(archived.map((row) => ({ seq: row.seq, cause: causeIn(row.data) }))).toEqual(before.filter((row) => row.seq <= done.to!).map((row) => ({ seq: row.seq, cause: row.cause })))

    // A run still going, woken by the last answer before it was removed, carries its hops past the floor.
    const last = before.filter((row) => row.type === 'message.posted').at(-1)!
    expect(last.seq).toBeLessThanOrEqual(done.to!)
    const late = await team.as('a').causedBy({ seq: last.seq, hops: (last.cause as { hops: number }).hops }).post({ channel: 'ping', text: 'still at it' })
    const stamped = stamps(path).find((row) => row.seq === late.id)!
    expect(stamped.cause).toEqual({ seq: last.seq, hops: 5 })
    expect((await settle(team)).refused).toBe(1)

    // And a fold from the checkpoint still gives the live tables.
    const again = fold(openDb(path), join(dir, 'folded-again.db'))
    const now = openDb(path)
    expect(tables(again)).toEqual(tables(now))
    now.close()
    expect(root.id).toBe(1)
    team.close()
  })
})
