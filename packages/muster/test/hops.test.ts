import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { randomBytes } from 'node:crypto'
import { runHook, type ArmedHook } from '../src/daemon/hooks.ts'
import { board, command, env, file, http, listen, mint, type Board, type Watch } from '../src/index.ts'
import { hopsOf } from '../src/model.ts'
import { fold, tables } from '../src/store/fold.ts'
import { openDb } from '../src/store/sqlite.ts'
import { rotateKey } from '../src/serve/token.ts'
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

/**
 * Points this process's config folder, where a board on disk keeps the key cause handles are made with, into `dir`
 * for the test, so it neither reads nor writes the real one; and an agent's mu, given the same folder, checks them.
 */
function configIn(dir: string) {
  const was = process.env.MUSTER_CONFIG
  process.env.MUSTER_CONFIG = join(dir, 'config')
  return () => {
    if (was === undefined) delete process.env.MUSTER_CONFIG
    else process.env.MUSTER_CONFIG = was
  }
}

/** A cause handle, as the board makes one for a run that event `seq` woke. */
const handle = async (team: Board, seq: number) => (await team.backend.deliveries!.cause({ seq })).cause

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
      for (let i = 0; i < 3000 && !lines.some((line) => line.startsWith('refused')); i++) await new Promise((resolve) => setTimeout(resolve, 10))
    } finally {
      host.stop()
      await host.done
    }
    expect(lines.filter((line) => line.startsWith('refused'))).toEqual([expect.stringMatching(/^refused {3}a {2}at \d+ {2}2 hops from a person, past the limit of 1$/)])
  }, 60_000)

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
    const caused = await team.as('agent').causedBy(await handle(team, root.id)).reply({ to: root.id, text: 'from a run' })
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
    const run = () => {}
    for (const hopLimit of [-1, 1.5, Number.NaN]) expect(() => board({ memory: true, watch: { lead: { tail: { channel: 'work' }, hopLimit, run } } })).toThrow(/hopLimit/)
  })

  it("lets one watcher set its own limit, Infinity for one that should wake for every event", async () => {
    const { team, runs } = pingPong(1)
    const all: number[] = []
    const audit = board({ backend: team.backend, hopLimit: 1, watch: { audit: { tail: { channel: 'ping', types: ['message.posted'] }, hopLimit: Infinity, run: ({ event }) => void all.push(event.seq) } } })
    await team.deliver()
    await audit.deliver()
    await team.post({ channel: 'ping', text: 'serve' })
    await settle(team)
    expect(await settle(audit)).toEqual({ passes: 1, refused: 0 })
    // The ping-pong stopped at its limit; the audit watcher woke for every answer, the one past the limit too.
    expect(runs).toHaveLength(2)
    expect(all).toEqual((await posted(team)).map((event) => event.seq))
    expect(all).toHaveLength(3)
  })
})

describe('what a run writes is stamped with its cause', () => {
  const fresh = () => {
    const time = clock()
    return { time, team: board({ memory: true, principal: 'local:user:ada', now: time.now }) }
  }
  const stamped = async (team: Board, after: number) => (await team.events({ after, filter: { channel: 'work' } })).events.map((event) => event.data.cause ?? null)

  it('one hop past the event its handle names, as the log has that event', async () => {
    const { team } = fresh()
    const root = await team.post({ channel: 'work', text: 'a person' })
    const first = await team.causedBy(await handle(team, root.id)).reply({ to: root.id, text: 'a run' })
    await team.causedBy(await handle(team, first.id)).reply({ to: root.id, text: 'a run it woke' })
    expect(await stamped(team, 0)).toEqual([null, { seq: root.id, hops: 1 }, { seq: first.id, hops: 2 }])
  })

  it("and so is what the board writes because of it, but not a lapsed claim the write came across", async () => {
    const time = clock()
    const team = board({ memory: true, principal: 'local:user:ada', now: time.now, alive: () => false })
    const root = await team.post({ channel: 'work', text: 'a person' })
    const first = (await team.taskCreate({ channel: 'work', text: 'first' })).task
    const next = (await team.taskCreate({ channel: 'work', text: 'next', needs: [first.id] })).task
    const lapsed = (await team.taskCreate({ channel: 'work', text: 'dropped' })).task
    await team.as('other').taskClaim({ id: lapsed.id })
    time.advance(901_000)
    const run = team.as('agent').causedBy(await handle(team, root.id))
    const from = await team.head()
    const held = await run.taskClaim({ id: first.id })
    await run.taskComplete({ id: first.id, token: held.token })
    await run.taskClaim({ id: lapsed.id })
    const written = (await team.events({ after: from, filter: { channel: 'work' } })).events.map((event) => [event.type, event.data.id, hopsOf(event)])
    expect(written).toEqual([
      ['task.claimed', first.id, 1],
      ['task.completed', first.id, 1],
      // Completing `first` readied `next`: the board wrote it, because of the run.
      ['task.ready', next.id, 1],
      // The other claim ran out on its own; the run only came across it.
      ['task.expired', lapsed.id, 0],
      ['task.claimed', lapsed.id, 1],
    ])
  })

  it("a handle the board didn't make, one that ran out, or one from another board stamps nothing", async () => {
    const { team, time } = fresh()
    const root = await team.post({ channel: 'work', text: 'a person' })
    const good = await handle(team, root.id)
    const [, seq, expires] = good.split('.')
    // The same event and time, with a mac nobody made; a mac for another event; a mac from another board's key.
    const forged = `v1.${seq}.${expires}.${'A'.repeat(43)}`
    const moved = good.replace(`v1.${seq}.`, `v1.${Number(seq) + 1}.`)
    const elsewhere = await handle(fresh().team, root.id)
    for (const cause of [forged, moved, elsewhere]) await team.causedBy(cause).reply({ to: root.id, text: 'claims a cause' })
    time.advance(48 * 3_600_000 + 1)
    await team.causedBy(good).reply({ to: root.id, text: 'too late' })
    expect(await stamped(team, root.id)).toEqual([null, null, null, null])
  })

  it('a handle made before the signing key was rotated still counts, and one made after', async () => {
    const dir = tempDir()
    const restore = configIn(dir)
    try {
      const team = board({ dir, principal: 'local:user:ada', now: clock().now })
      const root = await team.post({ channel: 'work', text: 'a person' })
      const before = await handle(team, root.id)
      rotateKey(team.backend.where, new Date())
      const after = await handle(team, root.id)
      expect(after).not.toBe(before)
      for (const cause of [before, after]) await team.causedBy(cause).reply({ to: root.id, text: 'a run' })
      expect(await stamped(team, root.id)).toEqual([{ seq: root.id, hops: 1 }, { seq: root.id, hops: 1 }])
      team.close()
    } finally {
      restore()
    }
  })

  it("writes as a person when the key can't be read, rather than failing the write", async () => {
    const dir = tempDir()
    const good = await handle(fresh().team, 1)
    // A config folder that is a file: no key can be read or made there.
    writeFileSync(join(dir, 'config'), '')
    const restore = configIn(dir)
    try {
      const team = board({ dir, principal: 'local:user:ada', now: clock().now })
      const root = await team.post({ channel: 'work', text: 'a person' })
      await team.causedBy(good).reply({ to: root.id, text: 'a run' })
      expect(await stamped(team, root.id)).toEqual([null])
      team.close()
    } finally {
      restore()
    }
  })

  it('MUSTER_CAUSE is the default cause of a board(), and a cause given in code is checked', async () => {
    const backend = file({ memory: true, principal: 'local:user:ada', now: clock().now })
    const root = await board({ backend }).post({ channel: 'work', text: 'a person' })
    const was = process.env.MUSTER_CAUSE
    try {
      process.env.MUSTER_CAUSE = (await backend.deliveries!.cause({ seq: root.id })).cause
      const woken = board({ backend, as: 'agent' })
      await woken.reply({ to: root.id, text: 'a run' })
      expect(() => woken.causedBy(`${root.id}:0`)).toThrow(/A cause is/)
    } finally {
      if (was === undefined) delete process.env.MUSTER_CAUSE
      else process.env.MUSTER_CAUSE = was
    }
    expect((await board({ backend }).events({ after: 0, filter: { channel: 'work' } })).events.map(hopsOf)).toEqual([0, 1])
  })
})

describe('the hop limit is not a filter a caller controls', () => {
  /** A board with a watcher, served, and an ordinary token for it: what a teammate or a CI job holds. */
  async function served() {
    const time = clock()
    const key = randomBytes(32)
    const woke: number[] = []
    const backend = file({ memory: true, principal: 'local:user:ada', now: time.now, key })
    const team = board({ backend, hopLimit: 0, watch: { lead: { tail: { channel: 'work' }, run: ({ event }) => void woke.push(event.seq) } } })
    const server = await listen({ backend, key, now: () => time.now().getTime() })
    const token = mint(key, { sub: 'local:user:ada', profile: 'ci', exp: Math.floor(time.now().getTime() / 1000) + 3600 })
    const remote = board({ backend: http({ url: server.url, token }) })
    return { time, team, backend, remote, woke, url: server.url, token, close: () => server.close() }
  }

  it('a forged cause over http, claiming a deep chain, still wakes the watchers and is sent to the hooks', async () => {
    const { time, team, remote, woke, url, token, close } = await served()
    try {
      await team.deliver()
      const root = await team.post({ channel: 'work', text: 'a person' })
      // A handle-shaped header nobody signed counts as 0 hops, however deep a chain it names.
      const plain = await remote.causedBy(`v1.${root.id}.${time.now().getTime() + 3_600_000}.${'B'.repeat(43)}`).reply({ to: root.id, text: 'forged handle' })
      // And so does a bare count, sent by hand with an ordinary token.
      const raw = await fetch(`${url.replace(/\/$/, '')}/reply`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-muster-cause': `${root.id}:99` },
        body: JSON.stringify({ args: [{ to: root.id, text: 'claims 99 hops' }] }),
      })
      expect(raw.status).toBe(200)
      const counted = (await raw.json()) as { ok: { id: number } }
      const written = (await team.events({ after: root.id, filter: { channel: 'work' } })).events
      expect(written.map((event) => [event.seq, event.data.cause ?? null])).toEqual([
        [plain.id, null],
        [counted.ok.id, null],
      ])
      expect(await team.deliver()).toEqual({ delivered: 3, failed: 0, held: [] })
      expect(woke).toEqual([root.id, plain.id, counted.ok.id])
      const sent: number[] = []
      const deps = { now: () => time.now().getTime(), fetch: (async (_url: string, init: { body: string }) => (sent.push((JSON.parse(init.body) as { event: { seq: number } }).event.seq), new Response(null, { status: 204 }))) as unknown as typeof fetch }
      const hook: ArmedHook = { name: 'audit', url: 'https://hooks.example.com/in', secret: 'AUDIT_SECRET', key: 'a-secret-of-thirty-two-characters', tail: { channel: 'work' }, body: 'pointer' }
      const state = { attempts: 0, retryAt: -Infinity }
      await runHook(team, hook, state, deps)
      const late = await remote.causedBy(`v1.${root.id}.${time.now().getTime() + 3_600_000}.${'C'.repeat(43)}`).reply({ to: root.id, text: 'again' })
      await runHook(team, hook, state, deps)
      expect(sent).toEqual([late.id])
    } finally {
      await close()
    }
  })

  it('a handle the board made counts over http too', async () => {
    const { team, backend, remote, woke, close } = await served()
    try {
      await team.deliver()
      const root = await team.post({ channel: 'work', text: 'a person' })
      const caused = await remote.causedBy((await backend.deliveries!.cause({ seq: root.id })).cause).reply({ to: root.id, text: 'a run' })
      expect(await team.deliver()).toEqual({ delivered: 1, failed: 0, held: [], refused: 1 })
      expect(woke).toEqual([root.id])
      expect((await team.events({ after: caused.id - 1, filter: { channel: 'work' } })).events[0]!.data.cause).toEqual({ seq: root.id, hops: 1 })
    } finally {
      await close()
    }
  })
})

describe('an outgoing webhook and the hop limit', () => {
  /** A board with one hook, and a receiver that takes every delivery and, when asked, answers each on the board with the handle it was sent. */
  function receiving(options: { hopLimit: number; hook?: Partial<ArmedHook>; answer?: boolean }) {
    const time = clock()
    const team = board({ memory: true, principal: 'local:user:ada', now: time.now, hopLimit: options.hopLimit })
    const sent: { event: { seq: number; hops: number; thread: number }; cause?: string }[] = []
    const fetch = (async (_url: string, init: { body: string }) => {
      const body = JSON.parse(init.body) as (typeof sent)[number]
      sent.push(body)
      if (options.answer) await team.as('receiver').causedBy(body.cause ?? null).reply({ to: body.event.thread, text: `got ${body.event.seq}` })
      return new Response(null, { status: 204 })
    }) as unknown as typeof globalThis.fetch
    const hook: ArmedHook = { name: 'phone', url: 'https://hooks.example.com/in', secret: 'PHONE_SECRET', key: 'a-secret-of-thirty-two-characters', tail: { channel: 'work', types: ['message.posted'] }, body: 'pointer', ...options.hook }
    const state = { attempts: 0, retryAt: -Infinity }
    const pass = () => runHook(team, hook, state, { now: () => time.now().getTime(), fetch })
    return { team, sent, pass }
  }

  it('stops a loop through a receiver that writes back at the limit, and records it on the thread', async () => {
    const { team, sent, pass } = receiving({ hopLimit: 2, answer: true })
    await pass()
    const root = await team.post({ channel: 'work', text: 'a person' })
    const refused: number[] = []
    for (let i = 0; i < 10; i++) refused.push(...(await pass()).refused)
    // Each answer is one hop past what it answers: 0, 1 and 2 are sent, and the answer at 3 isn't.
    expect(sent.map((body) => body.event.hops)).toEqual([0, 1, 2])
    const answers = (await team.events({ after: root.id, filter: { channel: 'work', types: ['message.posted'] } })).events
    expect(answers.map(hopsOf)).toEqual([1, 2, 3])
    expect(refused).toEqual([answers[2]!.seq])
    const records = (await team.events({ after: 0, filter: { channel: 'work', types: ['wake.refused'] } })).events
    expect(records.map((event) => event.data)).toEqual([expect.objectContaining({ hook: 'phone', seq: answers[2]!.seq, hops: 3, limit: 2 })])
  })

  it('sends every event to a hook with hopLimit Infinity, and what its receiver writes back is past the limit too', async () => {
    const { team, sent, pass } = receiving({ hopLimit: 0, hook: { hopLimit: Infinity } })
    await pass()
    const root = await team.post({ channel: 'work', text: 'a person' })
    const deep = await team.as('agent').causedBy(await handle(team, root.id)).reply({ to: root.id, text: 'a run' })
    expect(await pass()).toMatchObject({ sent: [root.id, deep.id], refused: [] })
    expect(sent.map((body) => body.event.hops)).toEqual([0, 1])
    // The receiver answers the event past the limit with its handle: that write is further past it, and starts nothing.
    const back = await team.as('receiver').causedBy(sent[1]!.cause!).reply({ to: root.id, text: 'the receiver answers' })
    expect(hopsOf((await team.events({ after: back.id - 1, filter: { channel: 'work' } })).events[0]!)).toBe(2)
    expect((await team.events({ after: 0, filter: { channel: 'work', types: ['wake.refused'] } })).events).toEqual([])
  })

  it('sends a triage\'s wake.skipped to no hook, as it wakes no watcher', async () => {
    const { team, sent, pass } = receiving({ hopLimit: 8, hook: { tail: { channel: 'work' } } })
    await pass()
    const root = await team.post({ channel: 'work', text: 'thanks!' })
    await team.backend.deliveries!.skip({ name: 'lead', seq: root.id, count: 1, last: root.id, priority: 'low', reason: 'a thank-you', model: 'claude-haiku-5-5', usage: { input: 10, output: 5 } })
    expect((await team.events({ after: root.id, filter: { channel: 'work', types: ['wake.skipped'] } })).events).toHaveLength(1)
    await pass()
    expect(sent.map((body) => body.event.seq)).toEqual([root.id])
  })

  it('sends the record of what a triage call used to no hook, as it wakes no watcher', async () => {
    const { team, sent, pass } = receiving({ hopLimit: 8, hook: { tail: { channel: 'work' } } })
    await pass()
    const root = await team.post({ channel: 'work', text: 'the build is red' })
    await team.backend.deliveries!.used({ name: 'lead', seq: root.id, model: 'claude-haiku-5-5', usage: { input: 10, output: 5 } })
    expect((await team.events({ after: root.id, filter: { channel: 'work', types: ['model.used'] } })).events).toHaveLength(1)
    await pass()
    expect(sent.map((body) => body.event.seq)).toEqual([root.id])
  })

  it('checks a hook\'s own hopLimit', () => {
    for (const hopLimit of [-1, 1.5, Number.NaN]) expect(() => board({ memory: true, hooks: [{ name: 'phone', url: 'https://hooks.example.com/in', secret: env('PHONE_SECRET'), hopLimit }] })).toThrow(/hopLimit/)
  })
})

describe('an agent woken by command() writes through mu', () => {
  it('with its cause, so two agents answering each other through the CLI stop at the limit', async () => {
    const dir = tempDir()
    const restore = configIn(dir)
    // Each agent is the real CLI, started by command() with the pointer and nothing else of this process's.
    // The board keeps the real clock: the agent checks its handle against the time it runs at.
    const answer = (name: string) => command(({ event }) => [process.execPath, BIN, 'reply', String(event.thread), `${name} answers`])
    const team = board({
      dir,
      principal: 'local:user:ada',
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
      restore()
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
    const restore = configIn(dir)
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

    // A run still going, woken by an answer compaction removed, writes as a person: its handle names an event the log no longer has.
    const last = before.filter((row) => row.type === 'message.posted').at(-1)!
    expect(last.seq).toBeLessThanOrEqual(done.to!)
    const late = await team.as('a').causedBy(await handle(team, last.seq)).post({ channel: 'ping', text: 'still at it' })
    const stamped = stamps(path).find((row) => row.seq === late.id)!
    expect(stamped.cause).toBeNull()
    // So it starts a chain of its own from 0, which runs the full limit again before it is stopped.
    expect((await settle(team)).refused).toBe(1)
    const after = stamps(path).filter((row) => row.seq > late.id && row.type === 'message.posted')
    expect(after.map((row) => (row.cause as { hops: number }).hops)).toEqual([1, 2, 3, 4])

    // And a fold from the checkpoint still gives the live tables.
    const again = fold(openDb(path), join(dir, 'folded-again.db'))
    const now = openDb(path)
    expect(tables(again)).toEqual(tables(now))
    now.close()
    expect(root.id).toBe(1)
    team.close()
    restore()
  })
})
