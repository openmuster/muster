import { createHmac } from 'node:crypto'
import { cpSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { board, file, slack } from '../src/index.ts'
import { ensureSchema, migrate, MIGRATIONS, STORE_VERSION, type Migration } from '../src/store/schema.ts'
import { fold, tables } from '../src/store/fold.ts'
import { openDb } from '../src/store/sqlite.ts'
import { cli, clock, reason, tempDir } from './helpers.ts'

// Boards written by released versions of muster (fixtures/make-board.mjs says how): 0.1.1 wrote store
// version 4, the first a release shipped; 0.3.1-alpha.7 wrote version 10.
const V4 = fileURLToPath(new URL('./fixtures/v0.1.1/main.db', import.meta.url))
const V10 = fileURLToPath(new URL('./fixtures/v0.3.1-alpha.7/main.db', import.meta.url))

/** Copies a released board into `path`, then takes it back to an older version: the same tables, without those that version lacked. */
function released(from: string, version: number, without: string[] = []) {
  return (path: string) => {
    cpSync(from, path)
    const raw = new DatabaseSync(path)
    for (const table of without) raw.exec(`drop table ${table}`)
    raw.exec(`pragma user_version = ${version}`)
    raw.close()
  }
}

// What each version added: 5 tokens, 6 joins, 7 sending and then sync_files (without a new version),
// 8 leases, 9 deliveries, 10 sync_progress and sync_working.
const AFTER_9 = ['sync_working', 'sync_progress']
const AFTER_8 = [...AFTER_9, 'deliveries']
const AFTER_7 = [...AFTER_8, 'leases']
const BEFORE_FILES = [...AFTER_7, 'sync_files']
const AFTER_6 = [...BEFORE_FILES, 'sending']
const AFTER_5 = [...AFTER_6, 'joins']

/** A board made by this muster, taken back to version 12's tables: schedules without cron and tz. */
async function atTwelve(path: string) {
  const dir = join(path, '..', 'made')
  const team = board({ dir, principal: 'local:user:ada' })
  await team.scheduleCreate({ channel: 'dev', text: 'standup', every: 3600 })
  team.close()
  released(join(dir, 'main.db'), 12, ['presence', 'actor_makers', 'source_state', 'source_health', 'source_declared'])(path)
  const raw = new DatabaseSync(path)
  raw.exec('alter table schedules drop column run; alter table schedules drop column cron; alter table schedules drop column tz; pragma user_version = 12')
  raw.close()
}

/** A board made by this muster, taken back to version 17's tables: no run on tokens or schedules, and no sync_holds. */
async function atSeventeen(path: string) {
  const dir = join(path, '..', 'made17')
  const team = board({ dir, principal: 'local:user:ada' })
  await team.scheduleCreate({ channel: 'dev', text: 'standup', every: 3600 })
  await team.backend.tokens.create({ profile: 'claude', can: { dev: ['read'] }, ttl: 600 })
  team.close()
  released(join(dir, 'main.db'), 17, ['sync_holds', 'presence', 'actor_makers', 'source_state', 'source_health', 'source_declared'])(path)
  const raw = new DatabaseSync(path)
  raw.exec('alter table tokens drop column run; alter table schedules drop column run')
  raw.close()
}

/** A board made by this muster, taken back to version 18's tables: no presence. Ada and Claude have written on it. */
async function atEighteen(path: string) {
  const dir = join(path, '..', 'made18')
  const team = board({ dir, principal: 'local:user:ada' })
  await team.post({ channel: 'dev', text: 'before presence' })
  await team.as('claude').post({ channel: 'dev', text: 'me too' })
  team.close()
  released(join(dir, 'main.db'), 18, ['presence', 'actor_makers', 'source_state', 'source_health', 'source_declared'])(path)
  const raw = new DatabaseSync(path)
  raw.exec('alter table tasks drop column claim_alive')
  raw.close()
}

/** A board made by this muster with a task claimed, taken back to version 19's tables: no while-alive mark on a claim. */
async function atNineteen(path: string) {
  const dir = join(path, '..', 'made19')
  const team = board({ dir, principal: 'local:user:ada' })
  const { task } = await team.taskCreate({ channel: 'dev', text: 'claimed before the mark' })
  await team.as('claude').taskClaim({ id: task.id, lease: 600 })
  await team.taskCreate({ channel: 'dev', text: 'ready' })
  team.close()
  released(join(dir, 'main.db'), 19, ['actor_makers', 'source_state', 'source_health', 'source_declared'])(path)
  const raw = new DatabaseSync(path)
  raw.exec('alter table tasks drop column claim_alive')
  raw.exec('alter table presence drop column client; alter table presence drop column client_source; alter table presence drop column client_at')
  raw.close()
}

/** A board made by this muster, taken back to version 20's tables: presence without a client claim, and no confirmed makers. Ada and Claude have written on it. */
async function atTwenty(path: string) {
  const dir = join(path, '..', 'made20')
  const team = board({ dir, principal: 'local:user:ada' })
  await team.post({ channel: 'dev', text: 'before claims' })
  await team.as('claude').post({ channel: 'dev', text: 'me too' })
  team.close()
  released(join(dir, 'main.db'), 20, ['actor_makers', 'source_state', 'source_health', 'source_declared'])(path)
  const raw = new DatabaseSync(path)
  raw.exec('alter table presence drop column client; alter table presence drop column client_source; alter table presence drop column client_at')
  raw.close()
}

/** A board made by this muster, taken back to version 13's tables: no sync_outages. */
async function atThirteen(path: string) {
  const dir = join(path, '..', 'made13')
  const team = board({ dir, principal: 'local:user:ada' })
  await team.head()
  team.close()
  released(join(dir, 'main.db'), 13, ['sync_outages', 'presence', 'actor_makers', 'source_state', 'source_health', 'source_declared'])(path)
}

/**
 * A board made by this muster, taken back to version 16: messages without their trust mark, and events that never
 * said one, as every event before version 17 was written. On it: a Slack thread sync imported (a root by U1 and a
 * reply by U2), Ada's reply there, which someone on Slack (U3) then edited, a delivery from an inbound webhook,
 * and Ada's own post. With `compacted`, a month later the board is compacted first: what sync imported is then in
 * the checkpoint, and its events are gone.
 */
const atSixteen = (compacted = false) => async (path: string) => {
  const dir = join(path, '..', 'made16')
  const time = clock()
  const fetcher = (async () => Response.json({ ok: true, ts: '1700000000.000900' })) as unknown as typeof fetch
  const team = board({ dir, principal: 'local:user:ada', now: time.now, alive: () => false, fetch: fetcher, sync: { chat: slack({ secret: 'whsec', token: 'xoxb', bot: 'B0BOT', channels: { C123: 'general' }, now: () => time.now().getTime() }) } })
  let n = 0
  const chat = async (event: Record<string, unknown>) => {
    const body = JSON.stringify({ type: 'event_callback', event_id: `Ev${++n}`, event: { type: 'message', channel: 'C123', ...event } })
    const stamp = String(Math.floor(time.now().getTime() / 1000))
    await team.backend.syncReceive!('chat', { headers: { 'x-slack-request-timestamp': stamp, 'x-slack-signature': `v0=${createHmac('sha256', 'whsec').update(`v0:${stamp}:${body}`).digest('hex')}` }, body })
    await team.backend.syncTick!()
  }
  await chat({ user: 'U1', text: 'kickoff', ts: '10.1' })
  await chat({ user: 'U2', text: 'agreed', ts: '10.2', thread_ts: '10.1' })
  const root = (await team.readChannel({ channel: 'general' })).threads[0]!.message
  await team.reply({ to: root.id, text: 'the plan' })
  await team.backend.syncTick!()
  await chat({ subtype: 'message_changed', ts: '10.9', message: { user: 'U3', text: 'the plan, rewritten', ts: '1700000000.000900', thread_ts: '10.1' } })
  await team.backend.post({ principal: 'inbound:alerts', profile: null, inbound: 'alerts', can: { 'ops/alerts': ['post'] }, meter: '' }, { channel: 'ops/alerts', text: 'Disk full' })
  await team.post({ channel: 'dev', text: "Ada's own" })
  if (compacted) {
    time.advance(31 * 86_400_000)
    await team.post({ channel: 'dev', text: 'a month on' })
    await team.backend.syncTick!()
    await team.backend.compact({ archive: false })
  }
  team.close()
  released(join(dir, 'main.db'), 16, ['presence', 'actor_makers', 'source_state', 'source_health', 'source_declared'])(path)
  const raw = new DatabaseSync(path)
  const trigger = (raw.prepare("select sql from sqlite_master where name = 'events_no_update'").get() as { sql: string }).sql
  raw.exec('drop trigger events_no_update')
  raw.exec("update events set data = json_remove(data, '$.untrusted')")
  raw.exec(trigger)
  raw.exec("update checkpoint_rows set row = json_remove(row, '$.untrusted') where name = 'messages'")
  raw.exec('alter table messages drop column untrusted; pragma user_version = 16')
  raw.close()
}

/** Every board shape this muster upgrades, by the store version it says it is at. */
const SHAPES: [string, (path: string) => void | Promise<void>][] = [
  ['20, before client claims and confirmed makers', atTwenty],
  ['19, before while-alive claims', atNineteen],
  ['18, before presence', atEighteen],
  ['17, before run holds', atSeventeen],
  ['16, before trust marks', atSixteen()],
  ['13, before sync outages were kept', atThirteen],
  ['12, before cron schedules', atTwelve],
  ['10, written by 0.3.1-alpha.7', released(V10, 10)],
  ['9', released(V10, 9, AFTER_9)],
  ['8', released(V10, 8, AFTER_8)],
  ['7, with sync_files', released(V10, 7, AFTER_7)],
  ['7, from before sync_files', released(V10, 7, BEFORE_FILES)],
  ['6', released(V10, 6, AFTER_6)],
  ['5', released(V10, 5, AFTER_5)],
  ['4, written by 0.1.1', released(V4, 4)],
]

/**
 * Boards from before the first release (store versions 1 to 3) were made by statements nobody kept, so
 * the text SQLite stored for their tables can be spaced differently. Their tables, columns, indexes and
 * triggers must still match.
 */
const UNRELEASED: [string, (path: string) => void][] = [
  [
    '1, with only the log',
    (path) => {
      const raw = new DatabaseSync(path)
      raw.exec('create table events (seq integer primary key autoincrement, at text not null, type text not null, principal text not null, profile text, channel text, thread integer, data text not null)')
      raw.exec('pragma user_version = 1')
      raw.close()
    },
  ],
  [
    '3, with links from before place',
    (path) => {
      released(V4, 3)(path)
      const raw = new DatabaseSync(path)
      raw.exec('drop table links')
      raw.exec('create table links (message integer not null, key text not null, external text not null, thread_external text, primary key (key, external)) without rowid')
      raw.exec('create index links_message on links (message, key)')
      raw.close()
    },
  ],
]

/** Every table, index, trigger and virtual table in a board's file, with each table's columns, as one comparable value. */
function schema(path: string, spacing: 'exact' | 'loose' = 'exact') {
  const raw = new DatabaseSync(path, { readOnly: true })
  const text = (sql: string | null) => (sql === null || spacing === 'exact' ? sql : sql.replace(/\s+/g, ' ').replace(/\s*([(),])\s*/g, '$1'))
  const objects = raw.prepare("select type, name, tbl_name, sql from sqlite_master order by type, name").all() as { type: string; name: string; tbl_name: string; sql: string | null }[]
  const columns = Object.fromEntries(objects.filter((each) => each.type === 'table').map((each) => [each.name, raw.prepare(`pragma table_info("${each.name}")`).all()]))
  const version = (raw.prepare('pragma user_version').get() as { user_version: number }).user_version
  raw.close()
  return { version, objects: objects.map((each) => ({ ...each, sql: text(each.sql) })), columns }
}

const version = (path: string) => schema(path).version

/** A board made new by this muster, through the handle. */
async function fresh() {
  const dir = tempDir()
  const team = board({ dir, principal: 'local:user:ada' })
  await team.head()
  team.close()
  return join(dir, 'main.db')
}

/** Opens a board at an old shape through the handle, as anyone upgrading would. */
async function upgraded(make: (path: string) => void | Promise<void>) {
  const dir = tempDir()
  await make(join(dir, 'main.db'))
  const team = board({ dir, principal: 'local:user:ada' })
  await team.head()
  team.close()
  return join(dir, 'main.db')
}

describe('migrations', () => {
  it('are numbered in order, one version each, and the last is the store version', () => {
    const versions = MIGRATIONS.map((step) => step.version)
    expect(versions).toEqual([...versions].sort((a, b) => a - b))
    expect(new Set(versions).size).toBe(versions.length)
    expect(versions.at(-1)).toBe(STORE_VERSION)
  })

  it.each(SHAPES)('a board at store version %s ends with the schema a new board has', async (_, make) => {
    const path = await upgraded(make)
    expect(schema(path)).toEqual(schema(await fresh()))
    expect(version(path)).toBe(STORE_VERSION)
  })

  it.each(UNRELEASED)('a board at store version %s ends with the tables, columns and indexes a new board has', async (_, make) => {
    const path = await upgraded(make)
    expect(schema(path, 'loose')).toEqual(schema(await fresh(), 'loose'))
  })

  it('a board that was upgraded keeps what it held', async () => {
    const dir = tempDir()
    released(V10, 5, AFTER_5)(join(dir, 'main.db'))
    const team = board({ dir, principal: 'local:user:ada' })
    const thread = (await team.readChannel({ channel: 'work/general' })).threads[0]!
    expect(thread.message.text).toBe('kickoff: fix the login redirect')
    team.close()
    // Everything on it was written on the board, by Ada and her agents: none of it is marked as from outside.
    const db = openDb(join(dir, 'main.db'))
    expect(db.raw.prepare('select count(*) as n, count(untrusted) as marked from messages').get()).toMatchObject({ marked: 0 })
    expect((db.raw.prepare('select count(*) as n from messages').get() as { n: number }).n).toBeGreaterThan(3)
    db.close()
  })

  it('a board at store version 18 opens, keeps who wrote on it, and notes their calls from then on', async () => {
    const dir = tempDir()
    const time = clock()
    await atEighteen(join(dir, 'main.db'))
    const team = board({ dir, principal: 'local:user:ada', now: time.now })
    // Nobody has been heard from yet: the call that reads it is noted once it is answered.
    expect((await team.as('claude').actors()).actors).toMatchObject([
      { handle: 'ada', seen: null, waiting: false },
      { handle: 'claude', seen: null, waiting: false },
    ])
    expect(version(join(dir, 'main.db'))).toBe(STORE_VERSION)
    expect((await team.readChannel({ channel: 'dev' })).threads).toHaveLength(2)
    expect((await team.actors()).actors).toMatchObject([
      { handle: 'ada', seen: '2026-01-01T00:00:00.000Z' },
      { handle: 'claude', seen: '2026-01-01T00:00:00.000Z' },
    ])
    team.close()
  })

  it('a board at store version 19 opens with its claims as they were, plain ones, and takes a while-alive claim from then on', async () => {
    const dir = tempDir()
    await atNineteen(join(dir, 'main.db'))
    const time = clock()
    const alive = new Set(['4242@Mon Jan  1 00:00:00 2026'])
    const team = board({ backend: file({ dir, principal: 'local:user:ada', now: time.now, alive: (pid, start) => alive.has(`${pid}@${start}`) }) })
    const before = await team.task(1)
    expect(before).toMatchObject({ state: 'claimed', claim: { by: { profile: 'claude' } } })
    expect(before!.claim).not.toHaveProperty('whileAlive')
    expect(version(join(dir, 'main.db'))).toBe(STORE_VERSION)
    // Windows refuses a while-alive claim: the upgrade itself is checked above.
    if (process.platform === 'win32') return team.close()
    const ready = (await team.taskList({ channel: 'dev' })).tasks.find((task) => task.state === 'ready')!
    const kept = await team.as('lead').taskClaim({ id: ready.id, pid: 4242, pidStart: 'Mon Jan  1 00:00:00 2026', whileAlive: true })
    expect(kept.task.claim?.whileAlive).toEqual({ until: '2026-01-01T12:00:00.000Z' })
    team.close()
    // A fold of the log gives the same tables, the old claim and the new one with it.
    const db = openDb(join(dir, 'main.db'))
    const rebuilt = fold(db, join(tempDir(), 'fold.db'))
    const rows = (of: typeof db) => of.raw.prepare("select id, claim_alive from tasks where state = 'claimed' order by id").all()
    expect(rows(db)).toEqual([{ id: 1, claim_alive: null }, { id: ready.id, claim_alive: 1 }])
    expect(rows(rebuilt)).toEqual(rows(db))
    db.close()
    rebuilt.close()
  })

  it('a board at store version 20 opens with who was heard as it was, and takes a client claim and a confirmed maker from then on', async () => {
    const dir = tempDir()
    await atTwenty(join(dir, 'main.db'))
    const time = clock()
    const team = board({ dir, principal: 'local:user:ada', now: time.now })
    const before = (await team.actors()).actors
    expect(before.map((actor) => [actor.handle, actor.client, actor.maker])).toEqual([['ada', null, null], ['claude', null, null]])
    expect(before[1]!.seen).not.toBeNull()
    expect(version(join(dir, 'main.db'))).toBe(STORE_VERSION)
    const claude = board({ dir, principal: 'local:user:ada', now: time.now, as: 'claude', client: { name: 'claude-code', source: 'env' } })
    await claude.head()
    await team.actorMaker({ actor: 'local:user:ada+claude', maker: 'claude' })
    expect((await team.actors()).actors[1]).toMatchObject({ client: { name: 'claude-code', source: 'env' }, maker: { value: 'claude', confirmedBy: 'local:user:ada' } })
    claude.close()
    team.close()
  })

  /** A board written by this muster with labels, holds and a token's schedule, taken back to version 10's tables. */
  const atTen = async (path: string) => {
    const dir = join(path, '..', 'made')
    const team = board({ dir, principal: 'local:user:ada' })
    const root = await team.post({ channel: 'dev', text: 'kickoff' })
    await team.as('lead').reply({ to: root.id, text: '@ada on it' })
    await team.label({ id: root.id, set: { step: 'one', owner: 'ada' } })
    await team.label({ id: root.id, set: { step: 'two' }, unset: ['owner'] })
    const task = await team.taskCreate({ channel: 'dev', text: 'do it' } as never)
    await team.taskBlock({ id: task.task.id, kind: 'needs_input' } as never)
    await team.taskUnblock({ id: task.task.id })
    await team.taskBlock({ id: task.task.id, kind: 'needs_input' } as never)
    await team.backend.scheduleCreate({ principal: 'local:user:ada', profile: null, can: { dev: ['post'] }, token: 'jti-1' } as never, { channel: 'dev', text: 'standup', every: 3600, noSync: true })
    team.close()
    cpSync(join(dir, 'main.db'), path)
    const raw = new DatabaseSync(path)
    raw.exec("drop trigger events_no_delete; create trigger events_no_delete before delete on events begin select raise(abort, 'events are append-only'); end")
    raw.exec('drop table task_holds; drop table actor_channels; drop table label_times; drop table checkpoint_rows; drop table checkpoints')
    raw.exec('alter table tasks drop column updated_at; alter table schedules drop column jti; alter table schedules drop column no_sync; alter table messages drop column mentions; alter table schedules drop column cron; alter table schedules drop column tz')
    raw.exec('pragma user_version = 10')
    raw.close()
  }

  it.each([
    ['10', released(V10, 10)],
    ['4', released(V4, 4)],
    ['10, with labels, holds and schedules', atTen],
  ])('a board at store version %s gets the tables compaction needs filled from its log, as a fold of it fills them', async (_, make) => {
    const path = await upgraded(make)
    const live = openDb(path)
    const rebuilt = fold(live, join(tempDir(), 'fold.db'))
    const added = ['task_holds', 'actor_channels', 'label_times', 'tasks', 'schedules', 'messages'] as const
    const pick = (all: Record<string, unknown[]>) => Object.fromEntries(added.map((table) => [table, all[table]]))
    expect(pick(tables(live))).toEqual(pick(tables(rebuilt)))
    expect((live.raw.prepare('select count(*) as n from actor_channels').get() as { n: number }).n).toBeGreaterThan(0)
    if (make === atTen) {
      expect(live.raw.prepare('select key from label_times order by key').all()).toEqual([{ key: 'owner' }, { key: 'step' }])
      expect(live.raw.prepare('select kind, times from task_holds').all()).toEqual([{ kind: 'needs_input', times: 2 }])
      expect(live.raw.prepare('select jti, no_sync from schedules').all()).toEqual([{ jti: 'jti-1', no_sync: 1 }])
      expect(live.raw.prepare('select count(*) as n from tasks where updated_at is null').get()).toEqual({ n: 0 })
      expect(live.raw.prepare("select mentions from messages where mentions != '[]'").all()).toEqual([{ mentions: '["local:user:ada"]' }])
    }
    live.close()
    rebuilt.close()
  })

  it.each([
    ['as it was', false],
    ['compacted, with what sync imported only in its checkpoint', true],
  ])('a board at store version 16 (%s) marks what sync imported and what an inbound webhook posted untrusted, as a fold of it does', async (_, compacted) => {
    const path = await upgraded(atSixteen(compacted))
    const live = openDb(path)
    if (compacted) expect(live.raw.prepare("select count(*) as n from events where type = 'message.posted' and principal like 'chat:%'").get()).toEqual({ n: 0 })
    const marks = live.raw.prepare('select text, untrusted from messages order by id').all()
    expect(marks).toEqual([
      { text: 'kickoff', untrusted: '{"via":"sync","source":"chat","author":"U1"}' },
      { text: 'agreed', untrusted: '{"via":"sync","source":"chat","author":"U2"}' },
      // Ada wrote it; someone on Slack rewrote it: an edit from outside marks it. Once compaction removed the edit,
      // nothing says who made it, and a message sent to Slack and edited since counts as Slack's.
      { text: 'the plan, rewritten', untrusted: compacted ? '{"via":"sync","source":"chat"}' : '{"via":"sync","source":"chat","author":"U3"}' },
      { text: 'Disk full', untrusted: '{"via":"inbound","source":"alerts"}' },
      { text: "Ada's own", untrusted: null },
      ...(compacted ? [{ text: 'a month on', untrusted: null }] : []),
    ])
    const rebuilt = fold(live, join(tempDir(), 'fold.db'))
    expect(tables(rebuilt).messages).toEqual(tables(live).messages)
    live.close()
    rebuilt.close()
  })

  it('running them again on a board that has them all changes nothing, and runs no step', async () => {
    const path = await fresh()
    const before = schema(path)
    const db = openDb(path)
    ensureSchema(db)
    const refuse: Migration[] = MIGRATIONS.map((step) => ({ version: step.version, up: () => expect.fail(`step ${step.version} ran again`) }))
    migrate(db, refuse)
    db.close()
    expect(schema(path)).toEqual(before)
  })

  it('each step is safe to run on tables that already exist: a board that says it is older than it is upgrades the same', async () => {
    const path = await fresh()
    const before = schema(path)
    const raw = new DatabaseSync(path)
    raw.exec('pragma user_version = 0')
    raw.close()
    const db = openDb(path)
    ensureSchema(db)
    db.close()
    expect(schema(path)).toEqual(before)
  })

  it('a step that fails is rolled back, and the board stays at the last step that finished', () => {
    const path = join(tempDir(), 'main.db')
    const db = openDb(path)
    const steps: Migration[] = [
      { version: 1, up: (raw) => raw.exec('create table first (id integer)') },
      {
        version: 2,
        up: (raw) => {
          raw.exec('create table second (id integer)')
          throw new Error('step 2 broke')
        },
      },
    ]
    expect(() => migrate(db, steps)).toThrow('step 2 broke')
    const tables = () => (db.raw.prepare("select name from sqlite_master where type = 'table' order by name").all() as { name: string }[]).map((row) => row.name)
    expect(tables()).toEqual(['first'])
    expect((db.raw.prepare('pragma user_version').get() as { user_version: number }).user_version).toBe(1)
    // Fixed, it carries on from there: step 1 doesn't run again.
    migrate(db, [{ version: 1, up: () => expect.fail('step 1 ran again') }, { version: 2, up: (raw) => raw.exec('create table second (id integer)') }])
    expect(tables()).toEqual(['first', 'second'])
    expect((db.raw.prepare('pragma user_version').get() as { user_version: number }).user_version).toBe(2)
    db.close()
  })

  it('a board a newer muster made is refused as store_too_new, and left as it was', async () => {
    const dir = tempDir()
    const path = join(dir, 'main.db')
    released(V10, STORE_VERSION + 1)(path)
    const before = schema(path)
    expect(await reason(board({ dir }).head())).toBe('store_too_new')
    expect(schema(path)).toEqual(before)
  })

  it('twelve processes opening one old board at once all succeed, and it ends with the schema a new board has', async () => {
    const dir = tempDir()
    mkdirSync(join(dir, 'board'))
    released(V4, 4)(join(dir, 'board', 'main.db'))
    const runs = await Promise.all(Array.from({ length: 12 }, (_, i) => cli(dir, ['post', 'log', `entry ${i}`])))
    expect(runs.map((run) => [run.code, run.stderr])).toEqual(Array(12).fill([0, '']))
    expect(schema(join(dir, 'board', 'main.db'))).toEqual(schema(await fresh()))
  })
})

describe('versions 23 and 24: where each event source has got to, and whether it is failing', () => {
  it('a board at version 22 gains source_state and source_health, and keeps what it had', async () => {
    const dir = tempDir()
    const made = join(dir, 'made22')
    const team = board({ dir: made, principal: 'local:user:ada' })
    await team.post({ channel: 'dev', text: 'before sources kept anything' })
    team.close()
    const path = join(dir, 'main.db')
    released(join(made, 'main.db'), 22, ['source_state', 'source_health', 'source_declared'])(path)
    const upgraded = board({ dir, principal: 'local:user:ada' })
    expect((await upgraded.readChannel({ channel: 'dev' })).threads.map((thread) => thread.message.text)).toEqual(['before sources kept anything'])
    await upgraded.backend.sourceState!.set('feed', { run: 'x', keys: ['a'] })
    expect(await upgraded.backend.sourceState!.get('feed')).toEqual({ run: 'x', keys: ['a'] })
    upgraded.close()
    const raw = new DatabaseSync(path)
    expect(raw.prepare('pragma user_version').get()).toEqual({ user_version: 25 })
    expect(raw.prepare("select name from sqlite_master where name = 'source_health'").get()).toEqual({ name: 'source_health' })
    raw.close()
  })
})

describe('version 25: the sources a board module declares, for the inspector', () => {
  it('a board at version 24 gains source_declared, and keeps what it had', async () => {
    const dir = tempDir()
    const made = join(dir, 'made24')
    const team = board({ dir: made, principal: 'local:user:ada' })
    await team.post({ channel: 'dev', text: 'before sources were listed' })
    await team.backend.sourceState!.set('feed', { keys: ['a'] })
    team.close()
    const path = join(dir, 'main.db')
    released(join(made, 'main.db'), 24, ['source_declared'])(path)
    const upgraded = board({ dir, principal: 'local:user:ada' })
    expect((await upgraded.readChannel({ channel: 'dev' })).threads.map((thread) => thread.message.text)).toEqual(['before sources were listed'])
    expect(await upgraded.backend.sourceState!.get('feed')).toEqual({ keys: ['a'] })
    await upgraded.backend.sourceState!.declare([{ name: 'feed', kind: 'rss', channel: 'eng/deps', creates: 'message', ready: false, for: null, enabled: true, auth: null }])
    expect((await upgraded.backend.sourceList({ principal: 'local:user:ada', profile: null })).sources.map((each) => each.name)).toEqual(['feed'])
    upgraded.close()
    const raw = new DatabaseSync(path)
    expect(raw.prepare('pragma user_version').get()).toEqual({ user_version: 25 })
    raw.close()
  })
})
