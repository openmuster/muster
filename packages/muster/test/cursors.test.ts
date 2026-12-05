import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { board, http } from '../src/index.ts'
import { openDb } from '../src/store/sqlite.ts'
import { cli, clock, reason, tempDir } from './helpers.ts'

const DAY = 86_400_000

/** The newest event in the log, as the file has it: a board-wide event is in no channel, so no feed shows it. */
function last(path: string) {
  const db = openDb(path)
  const row = db.raw.prepare('select seq, at, type, principal, profile, channel, thread, data from events order by seq desc limit 1').get() as { data: string }
  db.close()
  return { ...row, data: JSON.parse(row.data) }
}

/** A board on `dir` as Ada, on the test's clock, where `mu` with `cli(dir)` finds it too. */
const open = (dir: string, time: ReturnType<typeof clock>) => board({ dir: join(dir, 'board'), now: time.now, alive: () => false, principal: 'local:user:ada' })

/**
 * A board with ten old messages, a reader that stopped at the fourth, a watcher's cursor that read them all, and,
 * 45 days on, one more message nobody has read yet.
 */
async function stale() {
  const dir = tempDir()
  const time = clock('2026-01-01T00:00:00.000Z')
  const team = open(dir, time)
  for (let i = 1; i <= 10; i++) await team.post({ channel: 'dev', text: `message ${i}` })
  await team.as('reader').cursorSet('triage', 4)
  await team.cursorSet('watch:deploy', 10)
  // A sync's own row that keeps a time, not a place in the log: never listed, never a hold.
  const db = openDb(join(dir, 'board', 'main.db'))
  db.raw.prepare("insert into cursors (name, profile, seq) values ('catchup:linear', '', 1767225600000)").run()
  db.close()
  time.advance(45 * DAY)
  await team.post({ channel: 'dev', text: 'a month and a half on' })
  return { dir, time, team, path: join(dir, 'board', 'main.db') }
}

describe('the cursors a board keeps', () => {
  it('lists each with its owner, its place, how far behind it is and since when, the furthest behind first', async () => {
    const { team } = await stale()
    expect(await team.backend.cursors()).toEqual({
      head: 11,
      cursors: [
        { name: 'triage', owner: 'local:user:ada+reader', seq: 4, behind: 7, since: '2026-01-01T00:00:00.000Z' },
        { name: 'watch:deploy', owner: 'local:user:ada', seq: 10, behind: 1, since: '2026-02-15T00:00:00.000Z' },
      ],
    })
    team.close()
  })

  it('a cursor at the head is behind by nothing, since never', async () => {
    const { team } = await stale()
    await team.cursorSet('watch:deploy', 11)
    expect((await team.backend.cursors()).cursors.find((cursor) => cursor.name === 'watch:deploy')).toEqual({ name: 'watch:deploy', owner: 'local:user:ada', seq: 11, behind: 0, since: null })
    team.close()
  })

  it('dropping one records it in the log, by who dropped it, and compaction is no longer held by it', async () => {
    const { team, time, path } = await stale()
    expect((await team.backend.compact({})).held.by).toBe('cursor triage of local:user:ada+reader')
    const done = await team.backend.dropCursor(await team.backend.self(null), { name: 'triage' })
    expect(done).toEqual({ dropped: { name: 'triage', owner: 'local:user:ada+reader', seq: 4 }, seq: 12 })
    expect(last(path)).toEqual({ seq: 12, at: time.now().toISOString(), type: 'cursor.dropped', principal: 'local:user:ada', profile: null, channel: null, thread: null, data: { name: 'triage', owner: 'local:user:ada+reader', seq: 4 } })
    expect(await team.as('reader').cursorGet('triage')).toBeNull()
    expect((await team.backend.cursors()).cursors.map((cursor) => cursor.name)).toEqual(['watch:deploy'])
    const compacted = await team.backend.compact({})
    expect([compacted.from, compacted.to, compacted.held.by]).toEqual([5, 10, 'events from the last 30 days'])
    team.close()
  })

  it('a name two owners share needs --of, and a name nobody has is not found', async () => {
    const { team } = await stale()
    await team.as('other').cursorSet('triage', 6)
    const me = await team.backend.self(null)
    const shared = await team.backend.dropCursor(me, { name: 'triage' }).catch((error: { reason: string; data?: unknown }) => error)
    expect(shared).toMatchObject({ reason: 'ambiguous_cursor', data: { owners: ['local:user:ada+other', 'local:user:ada+reader'] } })
    expect((await team.backend.dropCursor(me, { name: 'triage', of: 'local:user:ada+other' })).dropped).toEqual({ name: 'triage', owner: 'local:user:ada+other', seq: 6 })
    expect(await team.as('reader').cursorGet('triage')).toBe(4)
    expect(await reason(team.backend.dropCursor(me, { name: 'triage', of: 'local:user:ada+other' }))).toBe('not_found')
    expect(await reason(team.backend.dropCursor(me, { name: 'nobody' }))).toBe('not_found')
    // A sync's time-keeping row is not a cursor here: it is never listed, and can't be dropped.
    expect(await reason(team.backend.dropCursor(me, { name: 'catchup:linear' }))).toBe('not_found')
    team.close()
  })

  it("dropping a watcher's or a sync's cursor lets go of what it had not delivered or sent too", async () => {
    const { team, path } = await stale()
    const me = await team.backend.self(null)
    await team.backend.dropCursor(me, { name: 'triage' })
    const db = openDb(path)
    db.raw.prepare("insert into deliveries (watcher, seq, lane, attempts, retry_at, done) values ('deploy', 6, 'x', 1, 0, 0)").run()
    db.raw.prepare("insert into cursors (name, profile, seq) values ('sync:gh', '', 3)").run()
    db.raw.prepare("insert into outbox_attempts (key, seq, attempts) values ('gh', 8, 1)").run()
    db.raw.prepare("insert into sending (key, seq, since) values ('gh', 9, '2026-01-01T00:00:00.000Z')").run()
    db.close()
    expect((await team.backend.compact({})).held.by).toBe('cursor sync:gh')
    // A watcher or a sync whose cursor is gone starts from the head: what it owed below that is let go with it.
    expect((await team.backend.dropCursor(me, { name: 'sync:gh' })).dropped).toEqual({ name: 'sync:gh', owner: null, seq: 3 })
    expect((await team.backend.compact({})).held.by).toBe('watcher deploy, which has not delivered event 6')
    await team.backend.dropCursor(me, { name: 'watch:deploy' })
    expect(await team.cursorGet('watch:deploy')).toBeNull()
    expect((await team.backend.compact({})).held.by).toBe('events from the last 30 days')
    team.close()
  })

  it("dropping a stale twin of a watcher's cursor leaves the live one's deliveries alone", async () => {
    const { team, path } = await stale()
    await team.as('old').cursorSet('watch:deploy', 2)
    const db = openDb(path)
    db.raw.prepare("insert into deliveries (watcher, seq, lane, attempts, retry_at, done) values ('deploy', 11, 'x', 1, 0, 1)").run()
    db.close()
    await team.backend.dropCursor(await team.backend.self(null), { name: 'watch:deploy', of: 'local:user:ada+old' })
    const after = openDb(path)
    expect(after.raw.prepare("select seq, done from deliveries where watcher = 'deploy'").all()).toEqual([{ seq: 11, done: 1 }])
    after.close()
    expect(await team.cursorGet('watch:deploy')).toBe(10)
    team.close()
  })

  it('a board at a URL lists and drops its cursors on its own machine', async () => {
    const remote = board({ backend: http({ url: 'http://127.0.0.1:9', token: 'x' }) })
    expect(await reason(remote.backend.cursors())).toBe('forbidden')
    expect(await reason(remote.backend.dropCursor({ principal: 'x', profile: null }, { name: 'triage' }))).toBe('forbidden')
  })
})

describe('mu board cursors and mu board drop-cursor', () => {
  it('lists them in columns, and --json prints one document', async () => {
    const { dir, team } = await stale()
    team.close()
    const plain = await cli(dir, ['board', 'cursors'])
    expect([plain.code, plain.stderr]).toEqual([0, ''])
    const lines = plain.stdout.trimEnd().split('\n')
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatch(/^triage {2,}local:user:ada\+reader {2,}4 {2,}7 behind {2,}since 2026-01-01 \(\d+ days\)$/)
    expect(lines[1]).toMatch(/^watch:deploy {2,}local:user:ada {2,}10 {2,}1 behind {2,}since 2026-02-15 \(\d+ days\)$/)
    const json = await cli(dir, ['board', 'cursors', '--json'])
    expect(JSON.parse(json.stdout)).toMatchObject({ head: 11, cursors: [{ name: 'triage', seq: 4 }, { name: 'watch:deploy', seq: 10 }] })
  })

  it('drops one, says what it dropped, and names --of when the name is shared', async () => {
    const { dir, team } = await stale()
    await team.as('other').cursorSet('triage', 6)
    team.close()
    const shared = await cli(dir, ['board', 'drop-cursor', 'triage', '--json'])
    expect([shared.code, JSON.parse(shared.stderr).error.reason]).toEqual([2, 'ambiguous_cursor'])
    expect(JSON.parse(shared.stderr).error.hint).toContain('--of local:user:ada+other')
    const done = await cli(dir, ['board', 'drop-cursor', 'triage', '--of', 'local:user:ada+reader'])
    expect([done.code, done.stdout]).toEqual([0, 'dropped  cursor triage of local:user:ada+reader, at 4 (event 12)\n'])
    const missing = await cli(dir, ['board', 'drop-cursor'])
    expect(missing.code).toBe(2)
    expect(last(join(dir, 'board', 'main.db'))).toMatchObject({ seq: 12, type: 'cursor.dropped', data: { name: 'triage', owner: 'local:user:ada+reader', seq: 4 } })
  })

  it('a board with no cursors says so', async () => {
    const dir = tempDir()
    await cli(dir, ['post', 'dev', 'hello'])
    const plain = await cli(dir, ['board', 'cursors'])
    expect([plain.code, plain.stdout]).toEqual([0, 'no cursors\n'])
  })
})

describe('mu doctor on cursors', () => {
  const QUIET = { MUSTER_LAUNCHCTL: '/usr/bin/false' }
  type Check = { name: string; ok: boolean; detail: string; fix?: string }
  const check = async (dir: string) => {
    const ran = await cli(dir, ['doctor', '--json'], { env: QUIET })
    return { code: ran.code, cursors: (JSON.parse(ran.stdout) as { checks: Check[] }).checks.find((each) => each.name === 'cursors')! }
  }

  it('names a cursor that has not moved past an event older than 30 days, and the command that drops it', async () => {
    const { dir, team } = await stale()
    team.close()
    const { code, cursors } = await check(dir)
    expect(code).toBe(1)
    expect(cursors.ok).toBe(false)
    expect(cursors.detail).toMatch(/^cursor triage of local:user:ada\+reader has not read past event 4, behind since 2026-01-01 \(\d+ days\): mu board compact can't remove anything after it; 2 cursors are that far behind$/)
    expect(cursors.fix).toBe('if nothing reads it any more: mu board drop-cursor triage --of local:user:ada+reader')
  })

  it("leaves out a watcher's, a hook's or a sync's cursor the board module still declares: its reader is there", async () => {
    const { dir, team } = await stale()
    await team.backend.dropCursor(await team.backend.self(null), { name: 'triage' })
    team.close()
    expect((await check(dir)).cursors).toMatchObject({ ok: false, fix: 'if nothing reads it any more: mu board drop-cursor watch:deploy --of local:user:ada' })
    const module = join(dir, 'board.ts')
    writeFileSync(module, `import { board } from '@openmuster/muster'\nexport default board({ watch: { deploy: { tail: { channel: 'ops' }, run: () => {} } } })\n`)
    const declared = await cli(dir, ['doctor', '--json'], { env: { ...QUIET, MUSTER_MODULE: module } })
    expect((JSON.parse(declared.stdout) as { checks: Check[] }).checks.find((each) => each.name === 'cursors')).toMatchObject({ ok: true, detail: "1 cursor, none behind by more than 30 days that the board module doesn't declare" })
     // A twin left under another owner, as when the watcher's as changed, has no reader: it is still named.
    const again = open(dir, clock('2026-01-01T00:00:00.000Z'))
    await again.as('old').cursorSet('watch:deploy', 2)
    again.close()
    const twin = await cli(dir, ['doctor', '--json'], { env: { ...QUIET, MUSTER_MODULE: module } })
    expect((JSON.parse(twin.stdout) as { checks: Check[] }).checks.find((each) => each.name === 'cursors')).toMatchObject({ ok: false, fix: 'if nothing reads it any more: mu board drop-cursor watch:deploy --of local:user:ada+old' })
  })

  it('is ok with no cursor that far behind, and on a board at a URL', async () => {
    const dir = tempDir()
    await cli(dir, ['post', 'dev', 'hello'])
    const time = clock(new Date().toISOString())
    const team = open(dir, time)
    await team.as('reader').cursorSet('triage', 1)
    await team.post({ channel: 'dev', text: 'unread, but new' })
    team.close()
    expect((await check(dir)).cursors).toMatchObject({ ok: true, detail: "1 cursor, none behind by more than 30 days that the board module doesn't declare" })
    const remote = await cli(dir, ['doctor', '--json'], { env: { ...QUIET, MUSTER_URL: 'http://127.0.0.1:9/api/board', MUSTER_TOKEN: 'x' } })
    expect((JSON.parse(remote.stdout) as { checks: Check[] }).checks.find((each) => each.name === 'cursors')).toMatchObject({ ok: true })
  })
})
