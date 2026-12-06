import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { board, http, type Board } from '../src/index.ts'
import { file } from '../src/backend/file.ts'
import { readPage } from '../src/cli/mcp-events.ts'
import { eventAt } from '../src/daemon/runs.ts'
import { fold, tables } from '../src/store/fold.ts'
import { openDb } from '../src/store/sqlite.ts'
import { cli, clock, reason, tempDir, WINDOWS } from './helpers.ts'
import { history } from './history.ts'

const DAY = 86_400_000

/** A board on `dir` as Ada, on the test's clock. */
const open = (dir: string, time: ReturnType<typeof clock>, extra: Parameters<typeof board>[0] = {}) => board({ dir, now: time.now, alive: () => false, principal: 'local:user:ada', ...extra })

/** The rows of the log, as the file has them. */
function log(path: string) {
  const db = openDb(path)
  const rows = db.raw.prepare('select * from events order by seq').all() as { seq: number; data: string }[]
  db.close()
  return rows
}

/** What the board shows: every table a fold makes, what search finds, and each thread as a reader gets it. */
async function shown(team: Board, path: string) {
  const db = openDb(path)
  const state = tables(db)
  const ids = (db.raw.prepare('select id from messages where re is null and deleted = 0 order by id').all() as { id: number }[]).map((row) => row.id)
  db.close()
  const threads = []
  for (const id of ids) threads.push(await team.readThread({ id }))
  const searches = []
  for (const words of ['alpha', 'beta gamma', 'kappa', 'delta']) searches.push((await team.search({ text: words })).messages.map((message) => message.id))
  return { state, threads, searches, channels: await team.channels(), report: await team.taskReport({ since: '2000-01-01T00:00:00Z' }), tasks: await team.taskList({ state: 'all' } as never) }
}

/** A random history, then a month later one more message: everything before it is older than 30 days. */
async function aged(seed: number) {
  const dir = tempDir()
  const time = await history(dir, seed, 300)
  time.advance(31 * DAY)
  const team = open(dir, time)
  await team.post({ channel: 'dev', text: 'a month on' })
  return { dir, time, team, path: join(dir, 'main.db') }
}

describe('board compact', () => {
  it.each([1, 2, 3])('leaves what the board shows as it was: tasks, threads, search and the report (seed %i)', async (seed) => {
    const { team, path } = await aged(seed)
    const before = await shown(team, path)
    const head = await team.head()
    const done = await team.backend.compact({})
    expect(done.removed).toBeGreaterThan(100)
    expect([done.from, done.to, done.checkpoint]).toEqual([1, head - 1, head])
    expect(done.held.by).toBe('the newest event, which is always kept')
    expect(log(path).map((row) => row.seq)).toEqual([head])
    expect(await shown(team, path)).toEqual(before)
    expect(await team.head()).toBe(head)
    team.close()
  })

  it('a fold from the checkpoint gives the tables a fold of the whole log gives, after more is written', async () => {
    const { dir, time, team, path } = await aged(4)
    // Tables the random history doesn't write, so their rows go through the checkpoint too.
    await team.budgetSet({ channel: 'dev', usd: 12.5 })
    await team.budgetSet({ channel: 'ops', usd: 3 })
    await team.schemaAdd({ name: 'sandbox@1', schema: { type: 'object', properties: { ok: { type: 'boolean' } } } })
    await team.scheduleCreate({ channel: 'dev', text: 'weekly', cron: '0 9 * * MON', tz: 'Europe/Bucharest' })
    time.advance(31 * DAY)
    await team.post({ channel: 'dev', text: 'another month on' })
    // The same board, kept whole: a copy taken before compaction, written to in the same way after it.
    mkdirSync(join(dir, 'whole'))
    await team.backend.backup(join(dir, 'whole', 'main.db'))
    const whole = open(join(dir, 'whole'), time)
    await team.backend.compact({})
    for (const each of [team, whole]) {
      const tasks = await each.taskList({ state: 'all' } as never)
      const old = (tasks as { tasks: { id: number; state: string }[] }).tasks.filter((task) => task.state !== 'canceled')
      await each.edit({ id: old[0]!.id, text: 'edited after compaction kappa' })
      await each.label({ id: old[1]!.id, set: { step: 'later' } })
      await each.reply({ to: old[0]!.id, text: 'a reply to an old thread' })
      const ready = old.find((task) => task.state === 'ready')
      if (ready) await each.taskCancel({ id: ready.id })
      await each.post({ channel: 'db/storage', text: 'new beta' })
    }
    const fromCheckpoint = fold(openDb(path), join(dir, 'fold-checkpoint.db'))
    const fromScratch = fold(openDb(join(dir, 'whole', 'main.db')), join(dir, 'fold-scratch.db'))
    const live = openDb(path)
    expect(tables(fromCheckpoint)).toEqual(tables(fromScratch))
    expect(tables(fromCheckpoint)).toEqual(tables(live))
    // And the folded board can itself be folded: it keeps the checkpoint.
    expect(tables(fold(fromCheckpoint, join(dir, 'fold-again.db')))).toEqual(tables(live))
    // What a search finds in a fold is what it finds on the board.
    const folded = open(dir, time, { name: 'fold-checkpoint' })
    expect((await folded.search({ text: 'kappa' })).messages.map((message) => message.id)).toEqual((await team.search({ text: 'kappa' })).messages.map((message) => message.id))
    for (const db of [fromCheckpoint, fromScratch, live]) db.close()
    for (const each of [team, whole, folded]) each.close()
  })

  it('never removes an event a stored cursor has not passed, and says which cursor held it', async () => {
    const { team, path } = await aged(5)
    await team.as('reader').cursorSet('triage', 40)
    const done = await team.backend.compact({})
    expect([done.from, done.to]).toEqual([1, 40])
    expect(done.held.by).toBe('cursor triage of local:user:ada+reader')
    expect(log(path)[0]!.seq).toBe(41)
    // A reader's cursor named like sync's own time-keeping rows still holds.
    await team.as('reader').cursorSet('triage', 80)
    await team.as('reader').cursorSet('catchup:linear', 60)
    expect((await team.backend.compact({})).held.by).toBe('cursor catchup:linear of local:user:ada+reader')
    expect(log(path)[0]!.seq).toBe(61)
    team.close()
  })

  it("never removes an event a watcher hasn't delivered", async () => {
    const { team, path } = await aged(6)
    const db = openDb(path)
    db.raw.prepare("insert into deliveries (watcher, seq, lane, attempts, retry_at, done) values ('deploy', 90, 'x', 1, 0, 0)").run()
    db.close()
    expect((await team.backend.compact({})).held.by).toBe('watcher deploy, which has not delivered event 90')
    expect(log(path)[0]!.seq).toBe(90)
    team.close()
  })

  it('holds back for a workflow request even once it is a month old', async () => {
    const dir = tempDir()
    const time = clock()
    const team = open(dir, time)
    await team.post({ channel: 'dev', text: 'first' })
    const on = (await team.post({ channel: 'dev', text: 'ship it' })).id
    const asked = await team.workflowRequest({ name: 'ship', on })
    await team.post({ channel: 'dev', text: 'later' })
    time.advance(31 * DAY)
    await team.post({ channel: 'dev', text: 'a month on' })
    const done = await team.backend.compact({})
    expect(done.held.by).toBe(`workflow request ${asked.seq}, which the daemon reads back`)
    expect([done.from, done.to]).toEqual([1, asked.seq - 1])
    team.close()
  })

  it('a reader whose cursor is below the floor is refused; 0 reads what the log still holds', async () => {
    const { team } = await aged(7)
    const done = await team.backend.compact({})
    expect(await reason(team.events({ after: 5 }))).toBe('cursor_compacted')
    expect((await team.events({ after: 0 })).events.map((event) => event.seq)).toEqual([done.checkpoint])
    expect((await team.events({ after: done.floor })).events.map((event) => event.seq)).toEqual([done.checkpoint])
    // How the daemon reads back how something was made: gone is the same as never there.
    expect(await eventAt(team, 3, 'message.posted')).toBeNull()
    expect((await eventAt(team, done.checkpoint!, 'message.posted'))?.seq).toBe(done.checkpoint)
    // An MCP subscription below the floor reads on from it, and says events may have been missed.
    const page = await readPage(team, { name: 'board.event', cursor: '5' }, Date.now())
    expect([page.truncated, page.events.length, page.cursor]).toEqual([true, 1, String(done.checkpoint)])
    expect((await readPage(team, { name: 'board.event', cursor: String(done.floor) }, Date.now())).truncated).toBe(false)
    team.close()
  })

  it('compacting twice is safe, and each archive holds exactly the events it removed, readable only by its owner', async () => {
    const { dir, time, team, path } = await aged(8)
    const all = log(path)
    const first = await team.backend.compact({})
    const again = await team.backend.compact({})
    expect(again).toMatchObject({ removed: 0, from: null, archive: null, floor: first.floor, checkpoint: first.checkpoint })
    time.advance(40 * DAY)
    await team.post({ channel: 'dev', text: 'later still' })
    const second = await team.backend.compact({})
    expect([second.from, second.to]).toEqual([first.checkpoint, first.checkpoint])
    const archives = readdirSync(dir).filter((name) => name.endsWith('.jsonl')).sort()
    expect(archives).toEqual([`main.events-1-${first.to}.jsonl`, `main.events-${second.from}-${second.to}.jsonl`].sort())
    const read = (archive: string) =>
      readFileSync(archive, 'utf8')
        .trim()
        .split('\n')
        .map((each) => JSON.parse(each) as { seq: number; data: unknown })
    const removed = [...read(first.archive!), ...read(second.archive!)]
    expect(removed).toEqual(all.filter((row) => row.seq <= second.to!).map((row) => ({ ...row, data: JSON.parse(row.data) })))
    // Windows has no Unix file modes to check.
    if (!WINDOWS) for (const archive of [first.archive!, second.archive!]) expect(statSync(archive).mode & 0o777).toBe(0o600)
    team.close()
  })

  it('--no-archive writes no file', async () => {
    const { dir, team } = await aged(9)
    const done = await team.backend.compact({ archive: false })
    expect(done.removed).toBeGreaterThan(0)
    expect(done.archive).toBeNull()
    expect(readdirSync(dir).filter((name) => name.endsWith('.jsonl'))).toEqual([])
    team.close()
  })

  it('a compaction that fails part way, after the events were deleted in its transaction, leaves the board as it was', async () => {
    const { dir, team, path } = await aged(10)
    const head = await team.head()
    const db = openDb(path)
    const before = { events: log(path), state: tables(db) }
    db.close()
    // Something already at the archive's path: the archive can't be put there, once the events are deleted.
    const taken = join(dir, `main.events-1-${head - 1}.jsonl`)
    mkdirSync(join(taken, 'inside'), { recursive: true })
    expect(await reason(team.backend.compact({}))).toBe('archive_failed')
    const after = openDb(path)
    expect({ events: log(path), state: tables(after) }).toEqual(before)
    expect(after.raw.prepare('select count(*) as n from checkpoints').get()).toEqual({ n: 0 })
    // The log is still append-only, and nothing half-written is left beside it.
    expect(() => after.raw.exec('delete from events where seq = 1')).toThrow(/append-only/)
    after.close()
    expect(readdirSync(dir).filter((name) => name.includes('.partial'))).toEqual([])
    // Once the path is free, it goes through.
    rmSync(taken, { recursive: true })
    expect((await team.backend.compact({})).removed).toBe(head - 1)
    team.close()
  })

  it('the log refuses a delete above the floor, even on a compacted board', async () => {
    const { team, path } = await aged(11)
    const done = await team.backend.compact({})
    const db = openDb(path)
    expect(() => db.raw.exec(`delete from events where seq = ${done.checkpoint}`)).toThrow(/append-only/)
    db.close()
    team.close()
  })

  it("a schedule made by a token that has since been revoked is still canceled when it comes due, once its making is compacted", async () => {
    const dir = tempDir()
    const time = clock()
    const team = open(dir, time)
    const key = Buffer.alloc(32, 7)
    const backend = file({ dir, now: time.now, principal: 'local:user:ada', key })
    const made = await backend.tokens.create({ profile: 'bot', can: { dev: ['read', 'post'] }, ttl: 400 * 86_400 })
    const caller = { principal: 'local:user:ada', profile: 'bot', can: { dev: ['read', 'post'] as never }, token: made.record.id }
    const schedule = await backend.scheduleCreate(caller as never, { channel: 'dev', text: 'standup', every: 86_400 * 40 })
    time.advance(31 * DAY)
    await team.post({ channel: 'dev', text: 'a month on' })
    expect((await team.backend.compact({})).to).toBeGreaterThanOrEqual(schedule.id)
    await backend.tokens.revoke({ id: made.record.id })
    time.advance(10 * DAY)
    const tick = await backend.scheduleTick({ principal: 'board', profile: null })
    expect(tick.canceled).toEqual([schedule.id])
    backend.close()
    team.close()
  })

  it('a cron schedule keeps its expression and zone once its making is compacted, and still sends at its time', async () => {
    const dir = tempDir()
    const time = clock()
    const team = open(dir, time)
    // The 15th at 09:00 in Bucharest: 07:00 UTC in winter.
    const schedule = await team.scheduleCreate({ channel: 'dev', text: 'mid-month', cron: '0 9 15 * *', tz: 'Europe/Bucharest' })
    time.advance(31 * DAY)
    await team.post({ channel: 'dev', text: 'a month on' })
    expect((await team.backend.compact({})).to).toBeGreaterThanOrEqual(schedule.id)
    expect((await team.scheduleList()).schedules).toMatchObject([{ id: schedule.id, cron: '0 9 15 * *', tz: 'Europe/Bucharest', next: '2026-01-15T07:00:00.000Z' }])
    // Its January slot passed while nobody ticked: skipped, and February's is worked out from the kept expression.
    expect((await team.scheduleTick()).skipped).toEqual([schedule.id])
    time.advance(Date.parse('2026-02-15T07:00:00.000Z') - time.now().getTime())
    expect((await team.scheduleTick()).sent).toEqual([schedule.id])
    expect((await team.scheduleList()).schedules[0]!.next).toBe('2026-03-15T07:00:00.000Z')
    team.close()
  })

  it('a token held to a channel still sees who wrote there, once their writing is compacted', async () => {
    const dir = tempDir()
    const time = clock()
    const team = open(dir, time)
    await team.as('scout').post({ channel: 'dev', text: 'found it' })
    await team.as('other').post({ channel: 'ops', text: 'elsewhere' })
    const backend = file({ dir, now: time.now, principal: 'local:user:ada' })
    const held = { principal: 'local:user:ada', profile: null, can: { dev: ['read'] as never } }
    const before = await backend.actors(held as never)
    time.advance(31 * DAY)
    await team.post({ channel: 'ops', text: 'a month on' })
    await team.backend.compact({})
    expect(await backend.actors(held as never)).toEqual(before)
    expect(before.actors.map((actor) => actor.profile)).toContain('scout')
    backend.close()
    team.close()
  })

  it('a board at a URL is compacted on its own machine', async () => {
    const remote = board({ backend: http({ url: 'http://127.0.0.1:9', token: 'x' }) })
    expect(await reason(remote.backend.compact({}))).toBe('forbidden')
  })
})

describe('mu board compact', () => {
  it('says what it removed and what held it, and --json prints one document', async () => {
    const dir = tempDir()
    for (const text of ['hello', 'again']) expect((await cli(dir, ['post', 'dev', text])).code).toBe(0)
    const plain = await cli(dir, ['board', 'compact'])
    expect(plain.code).toBe(0)
    expect(plain.stdout).toBe('removed     nothing\nheld by     events from the last 30 days\n')
    const json = await cli(dir, ['board', 'compact', '--older-than', '7d', '--json'])
    expect(json.code).toBe(0)
    expect(JSON.parse(json.stdout)).toEqual({ removed: 0, from: null, to: null, floor: 0, checkpoint: null, archive: null, held: { seq: 0, by: 'events from the last 7 days' } })
    expect(existsSync(join(dir, 'board', 'main.db'))).toBe(true)
  })

  it('refuses a bad --older-than and an unknown verb as misuse', async () => {
    const dir = tempDir()
    const zero = await cli(dir, ['board', 'compact', '--older-than', '0'])
    expect([zero.code, zero.stderr]).toEqual([2, expect.stringContaining('--older-than')])
    const verb = await cli(dir, ['board', 'shrink'])
    expect(verb.code).toBe(2)
    expect((await cli(dir, ['board', 'compact', '--help'])).stdout).toContain('board compact [--older-than <days>] [--no-archive]')
  })
})
