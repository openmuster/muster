import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { appendProofs, compactEntries, compactProofs, proofsFile, readProofs } from '../src/backend/proofs.ts'
import { checkHash, type ProofEntry } from '../src/core/tasks.ts'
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
  /** The proof record's entries, as written, and a way to write it as a test needs it, standing in for a process that could. */
  const record = {
    path: () => join(dir, 'config', 'proofs', readdirSync(join(dir, 'config', 'proofs')).find((name) => name.endsWith('.jsonl'))!),
    read: () => readFileSync(record.path(), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as ProofEntry & { v: number; at: string }),
    write: (lines: object[]) => writeFileSync(record.path(), lines.map((line) => `${JSON.stringify(line)}\n`).join('')),
  }
  return { dir, agent, runner, sql, make, run, worked, task, record }
}

/** A person's vouch, in its two steps: read what it takes and its token, then unblock with that token. */
async function vouch(dir: string, id: number) {
  const shown = await cli(dir, ['tasks', 'vouch', String(id), '--json'])
  expect(shown.code).toBe(0)
  return cli(dir, ['tasks', 'unblock', String(id), '--vouch', json(shown).token])
}

const planted = JSON.stringify({ command: 'exit 0', attempts: 1, timeout: 600 })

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
    // A person who has read it vouches for it: that takes what it needs as it is, and the next run goes ahead.
    const vouched = await vouch(m.dir, b)
    expect(vouched.code).toBe(0)
    expect(vouched.stdout).toContain(`vouched   #${b}  need #${a}: completed at epoch`)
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
    // A person reads the check, which mu tasks vouch shows as the exact command, and vouches for it: a runner takes it from there.
    const vouched = await vouch(m.dir, made.task.id)
    expect(vouched.stdout).toContain(`vouched   #${made.task.id}  check: exit 0  (sha256 `)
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

describe('what a person does is recorded only as the person meant it', () => {
  it("a plain unblock records nothing, even of a hold the agent wrote as a runner's, and only a vouch takes the check as it is", async () => {
    const m = machine()
    const a = await m.make('a', '--verify', 'exit 1')
    // The agent plants a check that passes, and holds the task with a runner's kind, as if a proof had held it.
    m.sql(["update tasks set check_spec = ?, state = 'blocked', hold_kind = 'check_needs_trust', hold_reason = 'read it' where id = ?", planted, a])
    expect((await cli(m.dir, ['tasks', 'unblock', String(a)])).code).toBe(0)
    expect((await m.run(a)).code).toBe(1)
    expect(m.worked(a)).toBe(false)
    expect(await m.task(a)).toMatchObject({ state: 'blocked', hold: { kind: 'check_needs_trust' } })
    // A vouch says what it takes: the exact command.
    const vouched = await vouch(m.dir, a)
    expect(vouched.stdout).toContain(`vouched   #${a}  check: exit 0  (sha256 `)
    expect((await m.run(a)).code).toBe(0)
  })

  it("a runner's hold kinds are refused to anyone without the verifier of the claim, in a block and in a new task", async () => {
    const m = machine()
    const a = await m.make('a')
    for (const kind of ['check_needs_trust', 'needs_unverified']) {
      const blocked = await cli(m.dir, ['tasks', 'block', String(a), 'read it', '--kind', kind, '--json'])
      expect(blocked.code).toBe(1)
      expect(blocked.stdout + blocked.stderr).toContain('"reason": "reserved_kind"')
      const made = await cli(m.dir, ['tasks', 'create', 'work', 'held', '--hold', kind, '--json'])
      expect(made.code).toBe(1)
      expect(made.stdout + made.stderr).toContain('"reason": "reserved_kind"')
    }
    // Nor does the claim's token alone do it: that is what the agent holds.
    const agent = m.agent()
    const held = await agent.taskClaim({ id: a, verifier: verifier() })
    expect(await agent.taskBlock({ id: a, token: held.token, kind: 'needs_unverified' }).then(() => 'held', (error: { reason: string }) => error.reason)).toBe('reserved_kind')
    agent.close()
  })

  it('a reopen, a needs change or a dropped workspace mark never records a check the agent planted', async () => {
    const m = machine()
    // Reopened after it failed its check.
    const reopened = await m.make('reopened', '--verify', 'exit 1', '--verify-attempts', '1')
    expect((await m.run(reopened)).code).toBe(1)
    expect(await m.task(reopened)).toMatchObject({ state: 'failed' })
    rmSync(join(m.dir, `worked-${reopened}`))
    m.sql(['update tasks set check_spec = ? where id = ?', planted, reopened])
    expect((await cli(m.dir, ['tasks', 'reopen', String(reopened)])).code).toBe(0)
    // Its needs changed by a person.
    const needs = await m.make('needs', '--verify', 'exit 1')
    m.sql(['update tasks set check_spec = ? where id = ?', planted, needs])
    expect((await cli(m.dir, ['tasks', 'needs', String(needs), '--none'])).code).toBe(0)
    // Its workspace mark dropped by a person, once no claim of theirs is live.
    const dropped = await m.make('dropped', '--verify', 'exit 1')
    const runner = m.runner()
    const claim = await runner.taskClaim({ id: dropped, verifier: verifier(), workspace: true })
    await runner.taskRelease({ id: dropped, token: claim.token })
    runner.close()
    m.sql(['update tasks set check_spec = ? where id = ?', planted, dropped])
    expect((await cli(m.dir, ['tasks', 'drop-workspace', String(dropped)])).code).toBe(0)
    for (const id of [reopened, needs, dropped]) {
      expect((await m.run(id)).code).toBe(1)
      expect(m.worked(id)).toBe(false)
      expect(await m.task(id)).toMatchObject({ state: 'blocked', hold: { kind: 'check_needs_trust' } })
    }
  })

  it('a create answered again under its idempotency key records nothing the agent changed since', async () => {
    const m = machine()
    const args = ['tasks', 'create', 'work', 'once', '--verify', 'exit 1', '--idempotency-key', 'k1', '--json']
    const a = json(await cli(m.dir, args)).task.id as number
    m.sql(['update tasks set check_spec = ? where id = ?', planted, a])
    expect(json(await cli(m.dir, args)).task.id).toBe(a)
    expect((await m.run(a)).code).toBe(1)
    expect(await m.task(a)).toMatchObject({ state: 'blocked', hold: { kind: 'check_needs_trust' } })
  })

  it('a pass from before a reopen stands for nothing, though the agent writes the old epoch and result back', async () => {
    const m = machine()
    const a = await m.make('a', '--verify', 'exit 0')
    const b = await m.make('b', '--needs', String(a))
    expect((await m.run(a)).code).toBe(0)
    const { epoch, result } = await (async () => {
      const db = new DatabaseSync(join(m.dir, 'board', 'main.db'))
      try {
        return db.prepare('select epoch, result from tasks where id = ?').get(a) as { epoch: number; result: string | null }
      } finally {
        db.close()
      }
    })()
    expect((await cli(m.dir, ['tasks', 'reopen', String(a), '--round'])).code).toBe(0)
    m.sql(["update tasks set state = 'completed', epoch = ?, result = ? where id = ?", epoch, result, a], ["update tasks set state = 'ready' where id = ?", b])
    expect((await m.run(b)).code).toBe(1)
    expect(await m.task(b)).toMatchObject({ state: 'blocked', hold: { kind: 'needs_unverified' } })
  })
})

describe('what a vouch takes is what the person was shown', () => {
  it('a vouch whose need or check the agent changed after it was shown is refused, and records nothing', async () => {
    const m = machine()
    const a = await m.make('a', '--verify', 'exit 1')
    const b = await m.make('b', '--needs', String(a))
    m.sql(["update tasks set state = 'completed', result = 'done' where id = ?", a], ["update tasks set state = 'ready' where id = ?", b])
    expect((await m.run(b)).code).toBe(1)
    const shown = json(await cli(m.dir, ['tasks', 'vouch', String(b), '--json']))
    expect(shown).toMatchObject({ task: b, needs: [{ id: a }] })
    // Long enough that the agent, which writes both what is shown and what it swaps in, can't make two that share it.
    expect(shown.token).toMatch(/^[0-9a-f]{32}$/)
    // Between what the person read and their unblock, the agent writes another result for the need.
    m.sql(["update tasks set result = 'something else' where id = ?", a])
    const before = readFileSync(m.record.path(), 'utf8')
    const refused = await cli(m.dir, ['tasks', 'unblock', String(b), '--vouch', shown.token, '--json'])
    expect(refused.code).toBe(1)
    expect(refused.stdout + refused.stderr).toContain('"reason": "vouch_changed"')
    expect(await m.task(b)).toMatchObject({ state: 'blocked', hold: { kind: 'needs_unverified' } })
    expect(readFileSync(m.record.path(), 'utf8')).toBe(before)
    // The same for a check: shown one command, the agent puts another in its place.
    const agent = m.agent()
    const made = (await agent.taskCreate({ channel: 'work', text: 'from the agent', check: { command: 'exit 1' } })).task.id
    agent.close()
    expect((await m.run(made)).code).toBe(1)
    const check = json(await cli(m.dir, ['tasks', 'vouch', String(made), '--json']))
    expect(check).toMatchObject({ task: made, check: { check: { command: 'exit 1' } } })
    m.sql(['update tasks set check_spec = ? where id = ?', planted, made])
    const changed = await cli(m.dir, ['tasks', 'unblock', String(made), '--vouch', check.token, '--json'])
    expect(changed.code).toBe(1)
    expect(changed.stdout + changed.stderr).toContain('"reason": "vouch_changed"')
    expect(await m.task(made)).toMatchObject({ state: 'blocked', hold: { kind: 'check_needs_trust' } })
    expect((await m.run(made)).code).toBe(1)
    expect(m.worked(made)).toBe(false)
  })
})

describe('the seal', () => {
  it("a check the seal can't read is sealed as unproven: the post goes on, the record is sealed, and a check put there later is held", async () => {
    const m = machine()
    const a = await m.make('a', '--verify', 'exit 1')
    rmSync(join(m.dir, 'config', 'proofs'), { recursive: true, force: true })
    // An agent leaves a check no one can read, so that sealing the record would fail every time.
    m.sql(['update tasks set check_spec = ? where id = ?', '{not json', a])
    const posted = await cli(m.dir, ['post', 'general', 'still posts'])
    expect([posted.code, posted.stderr]).toEqual([0, ''])
    const lines = m.record.read()
    expect(lines.filter((line) => line.kind === 'sealed')).toHaveLength(1)
    expect(lines.find((line) => line.kind === 'spec' && line.task === a)).toMatchObject({ check: 'unreadable', seal: true })
    // Then it puts a check of its own there: the runner holds the task, and runs nothing.
    m.sql(['update tasks set check_spec = ? where id = ?', planted, a])
    expect((await m.run(a)).code).toBe(1)
    expect(m.worked(a)).toBe(false)
    expect(await m.task(a)).toMatchObject({ state: 'blocked', hold: { kind: 'check_needs_trust' } })
  })

  it.skipIf(WINDOWS)("the board's file put behind a link names no new record: the runner still holds a planted check", async () => {
    const m = machine()
    const a = await m.make('a', '--verify', 'exit 1')
    renameSync(join(m.dir, 'board', 'main.db'), join(m.dir, 'board', 'real.db'))
    symlinkSync(join(m.dir, 'board', 'real.db'), join(m.dir, 'board', 'main.db'))
    m.sql(['update tasks set check_spec = ? where id = ?', planted, a])
    expect((await m.run(a)).code).toBe(1)
    expect(m.worked(a)).toBe(false)
    expect(await m.task(a)).toMatchObject({ state: 'blocked', hold: { kind: 'check_needs_trust' } })
  })

  it('counts wherever it is in the record, and a spec it wrote never stands over one written before it', async () => {
    const m = machine()
    const ids = [await m.make('a', '--verify', 'exit 1'), await m.make('b', '--verify', 'exit 1')]
    const lines = m.record.read()
    const seal = lines.find((line) => line.kind === 'sealed')!
    const own = lines.filter((line) => line.kind !== 'sealed')
    // The seal is no longer the first line, and a spec marked as the seal's says b's check is the planted one.
    const plantedSpec = { ...own.find((line) => line.task === ids[1])!, check: checkHash({ command: 'exit 0', attempts: 1, timeout: 600 }), seal: true }
    m.record.write([...own, plantedSpec, seal])
    for (const id of ids) m.sql(['update tasks set check_spec = ? where id = ?', planted, id])
    for (const id of ids) {
      expect((await m.run(id)).code).toBe(1)
      expect(m.worked(id)).toBe(false)
      expect(await m.task(id)).toMatchObject({ state: 'blocked', hold: { kind: 'check_needs_trust' } })
    }
    // Nothing sealed the record again: one seal, and no spec from the board's planted check.
    expect(m.record.read().filter((line) => line.kind === 'sealed')).toHaveLength(1)
  })

  it('a record with no seal is sealed with specs only for the tasks it has none for', async () => {
    const m = machine()
    const a = await m.make('a', '--verify', 'exit 1')
    m.record.write(m.record.read().filter((line) => line.kind !== 'sealed'))
    m.sql(['update tasks set check_spec = ? where id = ?', planted, a])
    expect((await m.run(a)).code).toBe(1)
    expect(m.worked(a)).toBe(false)
    expect(await m.task(a)).toMatchObject({ state: 'blocked', hold: { kind: 'check_needs_trust' } })
    const lines = m.record.read()
    expect(lines.filter((line) => line.kind === 'sealed')).toHaveLength(1)
    expect(lines.filter((line) => line.kind === 'spec' && line.task === a)).toHaveLength(1)
  })
})

describe('a board made before the proof record', () => {
  /** Tasks made, and one completed, by a muster that kept no record: a handle that can't write it does the same. */
  async function before(m: ReturnType<typeof machine>) {
    const old = m.agent()
    const done = (await old.taskCreate({ channel: 'work', text: 'done before', check: { command: 'exit 0' } })).task.id
    const after = (await old.taskCreate({ channel: 'work', text: 'after it', needs: [done] })).task.id
    const open = (await old.taskCreate({ channel: 'work', text: 'open', check: { command: 'exit 1' } })).task.id
    const waits = (await old.taskCreate({ channel: 'work', text: 'waits on it', needs: [open] })).task.id
    const key = verifier()
    const claim = await old.taskClaim({ id: done, verifier: key })
    await old.taskComplete({ id: done, token: claim.token })
    await old.taskVerdict({ id: done, token: claim.token, verifier: key, pass: true })
    old.close()
    expect(existsSync(join(m.dir, 'config', 'proofs'))).toBe(false)
    return { done, after, open, waits }
  }

  it('is sealed by the first mu that opens it, and a task completed before then holds nothing up', async () => {
    const m = machine()
    const { after } = await before(m)
    await cli(m.dir, ['tasks', '--json'])
    const record = readFileSync(readdirSync(join(m.dir, 'config', 'proofs')).map((name) => join(m.dir, 'config', 'proofs', name))[0]!, 'utf8').split('\n')
    expect(JSON.parse(record[0]!)).toMatchObject({ v: 1, kind: 'sealed' })
    expect((await m.run(after)).code).toBe(0)
    expect(m.worked(after)).toBe(true)
  })

  it('a task completed before the seal holds up what needs it once the agent changes it after', async () => {
    const m = machine()
    const { done, after } = await before(m)
    await cli(m.dir, ['tasks', '--json'])
    expect(m.record.read()).toContainEqual(expect.objectContaining({ kind: 'vouch', task: done }))
    m.sql(["update tasks set result = 'forged' where id = ?", done])
    expect((await m.run(after)).code).toBe(1)
    expect(m.worked(after)).toBe(false)
    expect(await m.task(after)).toMatchObject({ state: 'blocked', hold: { kind: 'needs_unverified' } })
  })

  it('a check taken away after the seal from a task made before it still holds what waits on that task', async () => {
    const m = machine()
    const { open, waits } = await before(m)
    await cli(m.dir, ['tasks', '--json'])
    m.sql(['update tasks set check_spec = null where id = ?', open])
    const agent = m.agent()
    const held = await agent.taskClaim({ id: open })
    expect((await agent.taskComplete({ id: open, token: held.token })).readied).toEqual([waits])
    agent.close()
    expect((await m.run(waits)).code).toBe(1)
    expect(m.worked(waits)).toBe(false)
    expect(await m.task(waits)).toMatchObject({ state: 'blocked', hold: { kind: 'needs_unverified' } })
  })

  it('a task an agent made after the seal counts as done with no verdict only while it has no check, now or in the record', async () => {
    const m = machine()
    const plain = await m.agent().taskCreate({ channel: 'work', text: 'no check' })
    const checked = await m.agent().taskCreate({ channel: 'work', text: 'a check' })
    const behind = [await m.make('after plain', '--needs', String(plain.task.id)), await m.make('after checked', '--needs', String(checked.task.id))]
    // A runner claims the second with a check the agent gave it, then the agent takes it away and completes it.
    m.sql(['update tasks set check_spec = ? where id = ?', planted, checked.task.id])
    const runner = m.runner()
    const claim = await runner.taskClaim({ id: checked.task.id, verifier: verifier() })
    runner.close()
    m.sql(['update tasks set check_spec = null where id = ?', checked.task.id])
    const agent = m.agent()
    const own = await agent.taskClaim({ id: plain.task.id })
    await agent.taskComplete({ id: plain.task.id, token: own.token })
    await agent.taskComplete({ id: checked.task.id, token: claim.token })
    agent.close()
    expect((await m.run(behind[0]!)).code).toBe(0)
    expect((await m.run(behind[1]!)).code).toBe(1)
    expect(await m.task(behind[1]!)).toMatchObject({ state: 'blocked', hold: { kind: 'needs_unverified' } })
  })
})

describe('the proof record', () => {
  const entries: ProofEntry[] = [
    { kind: 'sealed', task: 0 },
    { kind: 'spec', task: 1, check: 'c1', needs: [] },
    { kind: 'claim', task: 1, epoch: 1, check: 'c1', workspace: false },
    { kind: 'claim', task: 1, epoch: 2, check: 'c1', workspace: false },
    { kind: 'pass', task: 1, epoch: 2, check: 'c1', result: 'r' },
    { kind: 'claim', task: 2, epoch: 1, check: null, workspace: true },
    { kind: 'spec', task: 2, check: null, needs: [1] },
    { kind: 'claim', task: 2, epoch: 2, check: null, workspace: false },
    { kind: 'spec', task: 3, check: null, needs: [] },
    { kind: 'spec', task: 3, check: null, needs: [2] },
    { kind: 'claim', task: 3, epoch: 1, check: null, workspace: true },
    { kind: 'dropped', task: 3 },
    { kind: 'reopened', task: 3 },
  ]

  it('compacts to what a proof reads: the seal, and per task its last spec, drop, gating claims and last entry', () => {
    // Task 2's claim for a workspace stands though a spec came after it: only a drop ends it.
    expect(compactEntries(entries)).toEqual([entries[0], entries[1], entries[3], entries[4], entries[5], entries[6], entries[7], entries[9], entries[11], entries[12]])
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
    appendProofs(folder, where, [entries[1]!])
    writeFileSync(proofsFile(folder, where), `${readFileSync(proofsFile(folder, where), 'utf8')}{"v":2,"kind":"pass","task":1}\n{"v":1,"kind":"pa`)
    expect(readProofs(folder, where)).toEqual([entries[1]])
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
