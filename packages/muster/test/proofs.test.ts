import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { appendProofs, compactEntries, compactProofs, proofsFile, readProofs } from '../src/backend/proofs.ts'
import type { ProofEntry } from '../src/core/tasks.ts'
import { board } from '../src/index.ts'
import { cli, tempDir, WINDOWS } from './helpers.ts'

const json = (ran: { stdout: string }) => JSON.parse(ran.stdout)
const verifier = () => randomBytes(24).toString('base64url')

/**
 * A board in a folder of the test's own, which a person writes with `mu` and runs with `mu tasks run`, as on one
 * machine. `agent()` is a confined agent's handle on the same file: the board's folder is its to write, muster's
 * config folder isn't, so it can't make the proof record's folder (a file stands where it would go, on any system).
 * `sql` writes the board's file directly, as such an agent can.
 */
function machine() {
  const dir = tempDir()
  writeFileSync(join(dir, 'not-a-folder'), '')
  const agent = () => board({ dir: join(dir, 'board'), proofs: join(dir, 'not-a-folder', 'proofs') })
  // A runner's library calls, on this machine: they write the record `mu` reads. Both are this OS user, as `mu` is.
  const runner = () => board({ dir: join(dir, 'board'), proofs: join(dir, 'config', 'proofs') })
  const sql = (...statements: [string, ...(string | number | null)[]][]) => {
    const db = new DatabaseSync(join(dir, 'board', 'main.db'))
    db.exec('pragma busy_timeout = 5000')
    try {
      for (const [text, ...values] of statements) db.prepare(text).run(...values)
    } finally {
      db.close()
    }
  }
  const make = async (...args: string[]): Promise<number> => json(await cli(dir, ['tasks', 'create', 'work', ...args, '--json'])).task.id
  /** A runner doing a task's work with a command that leaves a file behind, so a test can tell whether it ran. */
  const run = (id: number) => cli(dir, ['tasks', 'run', String(id), '--trust-check', '--json', '--', process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(join(dir, `worked-${id}`))}, '')`])
  const worked = (id: number) => existsSync(join(dir, `worked-${id}`))
  const task = async (id: number) => json(await cli(dir, ['tasks', '--state', 'all', '--json'])).tasks.find((each: { id: number }) => each.id === id)
  return { dir, agent, runner, sql, make, run, worked, task }
}

describe('a runner on a board in a file believes the proof record, not the board', () => {
  it('an untouched run completes, and the task that needed it runs after it', async () => {
    const m = machine()
    const a = await m.make('a', '--verify', 'exit 0')
    const b = await m.make('b', '--needs', String(a))
    expect((await m.run(a)).code).toBe(0)
    expect(await m.task(a)).toMatchObject({ state: 'completed' })
    const ran = await m.run(b)
    expect(ran.code).toBe(0)
    expect(json(ran)).toMatchObject({ outcome: 'completed' })
    expect(m.worked(b)).toBe(true)
  })

  it('an agent that writes a completed state into the board file readies nothing a runner takes: the dependent is held', async () => {
    const m = machine()
    const a = await m.make('a', '--verify', 'exit 0')
    const b = await m.make('b', '--needs', String(a))
    m.sql(["update tasks set state = 'completed', result = 'done' where id = ?", a], ["update tasks set state = 'ready' where id = ?", b])
    const ran = await m.run(b)
    expect(ran.code).toBe(1)
    expect(m.worked(b)).toBe(false)
    const held = await m.task(b)
    expect(held).toMatchObject({ state: 'blocked', hold: { kind: 'needs_unverified' } })
    expect(held.hold.reason).toContain(`it needs #${a}, which this machine has no passing verdict for`)
    // A person who has read it unblocks the task: that vouches for what it needs as it is, and the next run goes ahead.
    expect((await cli(m.dir, ['tasks', 'unblock', String(b)])).code).toBe(0)
    expect((await m.run(b)).code).toBe(0)
    expect(m.worked(b)).toBe(true)
  })

  it('an agent that removes a check and completes the task itself readies nothing a runner takes', async () => {
    const m = machine()
    const a = await m.make('a', '--verify', 'exit 1')
    const b = await m.make('b', '--needs', String(a))
    m.sql(['update tasks set check_spec = null where id = ?', a])
    // With no check left, it claims and completes with no verifier, and the board readies what waited.
    const agent = m.agent()
    const held = await agent.taskClaim({ id: a })
    const done = await agent.taskComplete({ id: a, token: held.token, result: 'done' })
    expect(done.readied).toEqual([b])
    agent.close()
    const ran = await m.run(b)
    expect(ran.code).toBe(1)
    expect(m.worked(b)).toBe(false)
    expect(await m.task(b)).toMatchObject({ state: 'blocked', hold: { kind: 'needs_unverified' } })
  })

  it('a check removed, changed or added in the board file holds the task when a runner claims it, before any work', async () => {
    const m = machine()
    const removed = await m.make('removed', '--verify', 'exit 1')
    const changed = await m.make('changed', '--verify', 'exit 1')
    const added = await m.make('added')
    const planted = JSON.stringify({ command: 'exit 0', attempts: 3, timeout: 600 })
    m.sql(['update tasks set check_spec = null where id = ?', removed], ['update tasks set check_spec = ? where id = ?', planted, changed], ['update tasks set check_spec = ? where id = ?', planted, added])
    for (const id of [removed, changed, added]) {
      const ran = await m.run(id)
      expect(ran.code).toBe(1)
      expect(m.worked(id)).toBe(false)
      const task = await m.task(id)
      expect(task).toMatchObject({ state: 'blocked', hold: { kind: 'check_needs_trust' } })
      expect(task.hold.reason).toMatch(/^its check isn't the one recorded when it was set/)
    }
  })

  it('an agent that claims with a verifier of its own and passes its own check readies nothing a runner takes', async () => {
    const m = machine()
    const a = await m.make('a', '--verify', 'exit 1')
    const b = await m.make('b', '--needs', String(a))
    const agent = m.agent()
    const key = verifier()
    const held = await agent.taskClaim({ id: a, verifier: key })
    await agent.taskComplete({ id: a, token: held.token, result: 'done' })
    const passed = await agent.taskVerdict({ id: a, token: held.token, verifier: key, pass: true })
    // The board takes it: on a board in a file it can't tell this caller from the runner.
    expect(passed.task.state).toBe('completed')
    expect(passed.readied).toEqual([b])
    agent.close()
    const ran = await m.run(b)
    expect(ran.code).toBe(1)
    expect(m.worked(b)).toBe(false)
    expect(await m.task(b)).toMatchObject({ state: 'blocked', hold: { kind: 'needs_unverified' } })
  })

  it("a task workspace's mark taken out of the board file lets the agent complete it, but readies nothing a runner takes", async () => {
    const m = machine()
    const stripped = await m.make('stripped')
    const imported = await m.make('imported')
    const after = [await m.make('after stripped', '--needs', String(stripped)), await m.make('after imported', '--needs', String(imported))]
    const runner = m.runner()
    const agent = m.agent()
    // A runner claims each for a task workspace: its agent's complete leaves it importing, until the runner brings the branch in.
    const keys = [verifier(), verifier()]
    const claims = [await runner.taskClaim({ id: stripped, verifier: keys[0], workspace: true }), await runner.taskClaim({ id: imported, verifier: keys[1], workspace: true })]
    m.sql(['update tasks set workspace = 0 where id = ?', stripped])
    expect((await agent.taskComplete({ id: stripped, token: claims[0]!.token, result: 'done' })).task.state).toBe('completed')
    // The other one goes as it should: the agent says done, its runner brings the branch in and answers.
    expect((await agent.taskComplete({ id: imported, token: claims[1]!.token, result: 'done' })).task.state).toBe('claimed')
    expect((await runner.taskVerdict({ id: imported, token: claims[1]!.token, verifier: keys[1], pass: true })).task.state).toBe('completed')
    agent.close()
    runner.close()
    expect((await m.run(after[0]!)).code).toBe(1)
    expect(await m.task(after[0]!)).toMatchObject({ state: 'blocked', hold: { kind: 'needs_unverified' } })
    expect((await m.run(after[1]!)).code).toBe(0)
    expect(m.worked(after[1]!)).toBe(true)
  })

  it('an edge taken out of the board file still counts: the task it was needed for is held until that task is done', async () => {
    const m = machine()
    const a = await m.make('a', '--verify', 'exit 0')
    const b = await m.make('b', '--needs', String(a))
    m.sql(['delete from needs where task = ?', b], ["update tasks set state = 'ready' where id = ?", b])
    expect((await m.run(b)).code).toBe(1)
    const held = await m.task(b)
    expect(held).toMatchObject({ state: 'blocked', hold: { kind: 'needs_unverified' } })
    expect(held.hold.reason).toContain(`#${a}`)
  })

  it('a forged completion behind a task with no check still holds what comes after both', async () => {
    const m = machine()
    const a = await m.make('a', '--verify', 'exit 0')
    const b = await m.make('b', '--needs', String(a))
    const c = await m.make('c', '--needs', String(b))
    // The agent forges a, then does b, which has no check, itself.
    m.sql(["update tasks set state = 'completed' where id = ?", a], ["update tasks set state = 'ready' where id = ?", b])
    const agent = m.agent()
    const held = await agent.taskClaim({ id: b })
    expect((await agent.taskComplete({ id: b, token: held.token })).readied).toEqual([c])
    agent.close()
    expect((await m.run(c)).code).toBe(1)
    const task = await m.task(c)
    expect(task).toMatchObject({ state: 'blocked', hold: { kind: 'needs_unverified' } })
    expect(task.hold.reason).toContain(`#${a}`)
  })

  it('needs that loop in the board file end the proof: what they lead to is read once', async () => {
    const m = machine()
    const a = await m.make('a')
    const b = await m.make('b')
    const c = await m.make('c', '--needs', String(a))
    m.sql(['insert into needs (task, needs) values (?, ?)', a, b], ['insert into needs (task, needs) values (?, ?)', b, a], ["update tasks set state = 'completed' where id in (?, ?)", a, b], ["update tasks set state = 'ready' where id = ?", c])
    expect((await m.run(c)).code).toBe(0)
    expect(m.worked(c)).toBe(true)
  })

  it("an agent's own board writes go on when it can't write the record, and what it set is unproven to a runner", async () => {
    const m = machine()
    await m.make('first')
    const agent = m.agent()
    const made = await agent.taskCreate({ channel: 'work', text: 'from the agent', check: { command: 'exit 0' } })
    expect(made.task.check).toMatchObject({ command: 'exit 0' })
    agent.close()
    expect(existsSync(join(m.dir, 'not-a-folder', 'proofs'))).toBe(false)
    const ran = await m.run(made.task.id)
    expect(ran.code).toBe(1)
    expect(m.worked(made.task.id)).toBe(false)
    const task = await m.task(made.task.id)
    expect(task).toMatchObject({ state: 'blocked', hold: { kind: 'check_needs_trust' } })
    expect(task.hold.reason).toMatch(/^no record on this machine says a person or a runner set its check/)
    // A person reads the check and unblocks it: that records it, and a runner takes it from there.
    expect((await cli(m.dir, ['tasks', 'unblock', String(made.task.id)])).code).toBe(0)
    expect((await m.run(made.task.id)).code).toBe(0)
    expect(await m.task(made.task.id)).toMatchObject({ state: 'completed' })
  })

  it('mu run --ready passes a held task by and takes the next', async () => {
    const m = machine()
    const a = await m.make('a', '--verify', 'exit 0')
    const b = await m.make('b', '--needs', String(a))
    const c = await m.make('c')
    m.sql(["update tasks set state = 'completed' where id = ?", a], ["update tasks set state = 'ready' where id = ?", b])
    const ran = await cli(m.dir, ['tasks', 'run', '--ready', 'work', '--json', '--', process.execPath, '-e', ''])
    expect(ran.code).toBe(0)
    expect(ran.stderr).toContain(`blocked  #${b}`)
    expect(await m.task(b)).toMatchObject({ state: 'blocked', hold: { kind: 'needs_unverified' } })
    expect(await m.task(c)).toMatchObject({ state: 'completed' })
  })
})

describe('the proof record', () => {
  const entries: ProofEntry[] = [
    { kind: 'spec', task: 1, check: 'c1', needs: [] },
    { kind: 'claim', task: 1, epoch: 1, check: 'c1', workspace: false },
    { kind: 'claim', task: 1, epoch: 2, check: 'c1', workspace: false },
    { kind: 'pass', task: 1, epoch: 2, check: 'c1', result: 'r' },
    { kind: 'spec', task: 2, check: null, needs: [1] },
    { kind: 'claim', task: 2, epoch: 1, check: null, workspace: true },
    { kind: 'claim', task: 2, epoch: 2, check: null, workspace: false },
    { kind: 'spec', task: 3, check: null, needs: [] },
    { kind: 'spec', task: 3, check: null, needs: [2] },
  ]

  it('compacts to what a proof reads: the last spec, the last claim that gates the task, and a verdict that ends it', () => {
    expect(compactEntries(entries)).toEqual([entries[0], entries[2], entries[3], entries[4], entries[5], entries[8]])
  })

  it('is rewritten smaller in place, and reads back the same', () => {
    const dir = tempDir()
    const folder = join(dir, 'proofs')
    const where = join(dir, 'main.db')
    expect(appendProofs(folder, where, entries)).toBe(true)
    expect(readProofs(folder, where)).toEqual(entries)
    // Under its size bound it is left alone.
    expect(compactProofs(folder, where)).toBe(0)
    expect(compactProofs(folder, where, true)).toBe(3)
    expect(readProofs(folder, where)).toEqual(compactEntries(entries))
  })

  it('skips a line cut short, and one of another version', () => {
    const dir = tempDir()
    const folder = join(dir, 'proofs')
    const where = join(dir, 'main.db')
    appendProofs(folder, where, [entries[0]!])
    writeFileSync(proofsFile(folder, where), `${readFileSync(proofsFile(folder, where), 'utf8')}{"v":2,"kind":"pass","task":1}\n{"v":1,"kind":"pa`)
    expect(readProofs(folder, where)).toEqual([entries[0]])
  })

  it.skipIf(WINDOWS)('is a 0600 file in a 0700 folder, and neither is followed through a link', () => {
    const dir = tempDir()
    const folder = join(dir, 'proofs')
    const where = join(dir, 'main.db')
    appendProofs(folder, where, [entries[0]!])
    expect(statSync(folder).mode & 0o777).toBe(0o700)
    expect(statSync(proofsFile(folder, where)).mode & 0o777).toBe(0o600)
    // A folder that is a link, as an agent that could write beside it would make one, is written and read as no record.
    const real = join(dir, 'elsewhere')
    mkdirSync(real)
    symlinkSync(real, join(dir, 'linked'))
    expect(appendProofs(join(dir, 'linked'), where, [entries[0]!])).toBe(false)
    expect(readProofs(join(dir, 'linked'), where)).toEqual([])
    // And so is a file that is one.
    const other = join(dir, 'other')
    mkdirSync(other, { mode: 0o700 })
    symlinkSync(join(dir, 'planted.jsonl'), proofsFile(other, where))
    writeFileSync(join(dir, 'planted.jsonl'), `${JSON.stringify({ v: 1, ...entries[3] })}\n`)
    expect(readProofs(other, where)).toEqual([])
    expect(appendProofs(other, where, [entries[0]!])).toBe(false)
  })
})
