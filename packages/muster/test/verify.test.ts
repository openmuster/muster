import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { keepSecret } from '../src/config/redact.ts'
import { board, file, listen, mint } from '../src/index.ts'
import { fold, tables } from '../src/store/fold.ts'
import { openDb } from '../src/store/sqlite.ts'
import { checkShell, judgeVerdict, runCheck, verifyUntilDone } from '../src/runner/verify.ts'
import { ABSOLUTE_PATH, BIN, clock, cli, memoryBoard, reason, systemEnv, tempDir, WINDOWS } from './helpers.ts'

const verifier = () => randomBytes(24).toString('base64url')
const env = { ...systemEnv(homedir()), PATH: process.env.PATH ?? '/usr/bin:/bin' }
/** A path as sh reads it on every system: quoted, with / for \\ so a Windows path survives. */
const q = (path: string) => `'${path.replaceAll('\\', '/')}'`

/** A task with a check, claimed by a runner that keeps a verifier, and said done by its holder. */
async function verifying(check: Record<string, unknown>, options: { lease?: number } = {}) {
  const board = memoryBoard()
  const { task } = await board.team.taskCreate({ channel: 'work', text: 'make the tests pass', check: check as never })
  const key = verifier()
  const claimed = await board.team.taskClaim({ id: task.id, verifier: key, ...(options.lease ? { lease: options.lease } : {}) })
  const said = await board.team.taskComplete({ id: task.id, token: claimed.token, result: 'fixed in a1b2c3' })
  return { ...board, id: task.id, token: claimed.token, key, epoch: claimed.task.claim!.epoch, said }
}

describe('a task with a check', () => {
  it('is verifying, never completed, once its holder says done', async () => {
    const { team, id, said } = await verifying({ command: 'true' })
    expect(said.task).toMatchObject({ state: 'claimed', verifying: { result: 'fixed in a1b2c3' }, check: { command: 'true', attempts: 3, timeout: 600, failed: 0 } })
    expect(said.readied).toEqual([])
    expect((await team.task(id))?.state).toBe('claimed')
    const types = (await team.events({ after: 0 })).events.map((event) => event.type)
    expect(types).toContain('task.verifying')
    expect(types).not.toContain('task.completed')
    // The verifier, like the claim's token, never leaves the store.
    expect(JSON.stringify(await team.events({ after: 0 }))).not.toMatch(/verifier/)
  })

  it('completes with the result its holder gave once the check passes, and readies what waited for it', async () => {
    const { team, id, token, key } = await verifying({ command: 'true' })
    const next = await team.taskCreate({ channel: 'work', text: 'ship it', needs: [id] })
    const passed = await team.taskVerdict({ id, token, verifier: key, pass: true, reason: 'exited 0' })
    expect(passed.task).toMatchObject({ state: 'completed', result: 'fixed in a1b2c3', verifying: null })
    expect(passed.readied).toEqual([next.task.id])
  })

  it('goes back to its holder, still claimed, when the check fails, and fails with kind verify_failed at the last attempt', async () => {
    const { team, id, token, key } = await verifying({ command: 'false', attempts: 2 })
    const first = await team.taskVerdict({ id, token, verifier: key, pass: false, reason: 'exited 1' })
    expect(first.task).toMatchObject({ state: 'claimed', verifying: null, check: { failed: 1 } })
    // Said done again, after another try.
    await team.taskComplete({ id, token, result: 'fixed, really' })
    const second = await team.taskVerdict({ id, token, verifier: key, pass: false, reason: 'exited 1 again' })
    expect(second.task).toMatchObject({ state: 'failed', failKind: 'verify_failed', reason: 'The check failed 2 times. Last: exited 1 again', check: { failed: 2 } })
  })

  it("is answered only by the runner that claimed it: the agent holds the claim's token, not the verifier", async () => {
    const { team, id, token, key } = await verifying({ command: 'true' })
    expect(await reason(team.taskVerdict({ id, token, pass: true }))).toBe('not_the_verifier')
    expect(await reason(team.taskVerdict({ id, token, verifier: verifier(), pass: true }))).toBe('not_the_verifier')
    expect(await reason(team.taskComplete({ id, token, result: 'again' }))).toBe('task_verifying')
    expect((await team.taskVerdict({ id, token, verifier: key, pass: true })).task.state).toBe('completed')
  })

  it('takes a verdict only while it is verifying, and only from its holder', async () => {
    const { team } = memoryBoard()
    const { task } = await team.taskCreate({ channel: 'work', text: 't', check: { command: 'true' } })
    const key = verifier()
    const claimed = await team.taskClaim({ id: task.id, verifier: key })
    expect(await reason(team.taskVerdict({ id: task.id, token: claimed.token, verifier: key, pass: true }))).toBe('not_verifying')
    await team.taskComplete({ id: task.id, token: claimed.token })
    expect(await reason(team.taskVerdict({ id: task.id, token: 'not-it', verifier: key, pass: true }))).toBe('claim_lost')
    expect((await team.taskVerdict({ id: task.id, token: claimed.token, verifier: key, pass: true })).task.state).toBe('completed')
  })

  it('is claimed only with a verifier, so no holder can say it is done and pass it with the claim alone', async () => {
    const { team } = memoryBoard()
    const { task } = await team.taskCreate({ channel: 'work', text: 'checked', check: { command: 'true' } })
    // By ID, and made and claimed in one write: refused, and nothing is written.
    expect(await reason(team.taskClaim({ id: task.id }))).toBe('verifier_required')
    expect(await reason(team.taskCreate({ channel: 'work', text: 'made claimed', check: { command: 'true' }, claim: {} }))).toBe('verifier_required')
    expect((await team.taskList({ state: 'all' })).tasks.map((each) => each.text)).toEqual(['checked'])
    expect((await team.task(task.id))?.state).toBe('ready')
    // From the pool: passed by, and said so, while a task with no check is taken.
    const nothing = await team.taskClaim({ ready: 'work' }).catch((error: unknown) => error as { reason: string; message: string })
    expect(nothing).toMatchObject({ reason: 'nothing_ready' })
    expect((nothing as { message: string }).message).toContain(`task ${task.id} is ready, but it has a check`)
    const plain = await team.taskCreate({ channel: 'work', text: 'plain' })
    expect((await team.taskClaim({ ready: 'work' })).task.id).toBe(plain.task.id)
    // A runner, with its verifier, takes it.
    expect((await team.taskClaim({ ready: 'work', verifier: verifier() })).task.id).toBe(task.id)
  })

  it('is answered with the verifier it was claimed with, even when the token claims it again with another', async () => {
    // The agent holds the claim's token: claiming again under it answers the claim, and changes nothing.
    const chosen = 'agent-chosen-token-' + 'abcdefghijklmnopqrstuvwxyz'
    const own = memoryBoard().team
    const made = await own.taskCreate({ channel: 'work', text: 't', check: { command: 'true' } })
    const first = verifier()
    await own.taskClaim({ id: made.task.id, token: chosen, verifier: first })
    await own.taskComplete({ id: made.task.id, token: chosen })
    const again = await own.taskClaim({ id: made.task.id, token: chosen, verifier: verifier() })
    expect(again.token).toBe(chosen)
    expect(await reason(own.taskVerdict({ id: made.task.id, token: chosen, verifier: verifier(), pass: true }))).toBe('not_the_verifier')
    expect((await own.taskVerdict({ id: made.task.id, token: chosen, verifier: first, pass: true })).task.state).toBe('completed')
  })

  it('is refused a check that is not one, and a check from a token held to channels', async () => {
    const { team } = memoryBoard()
    for (const check of [{}, { command: 'a', judge: 'b' }, { command: '' }, { command: 'x', attempts: 0 }, { command: 'x', attempts: 11 }, { command: 'x', timeout: 3601 }, { command: 'x', shell: 'zsh' }, { command: 'x', fromRun: 'no' }]) {
      expect(await reason(team.taskCreate({ channel: 'work', text: 't', check: check as never }))).toBe('invalid_check')
    }
    expect(await reason(team.taskPlan({ channel: 'work', tasks: [{ key: 'a', text: 't', check: { attempts: 2 } as never }] }))).toBe('invalid_plan')
    const backend = file({ memory: true, principal: 'local:user:ada' })
    const narrowed = { principal: 'local:user:ada', profile: 'agent', can: { 'work/': ['read', 'post', 'label'] } }
    expect(await reason(backend.taskCreate(narrowed as never, { channel: 'work', text: 't', check: { command: 'true' } }))).toBe('check_not_allowed')
    expect((await backend.taskCreate(narrowed as never, { channel: 'work', text: 't' })).task.check).toBeNull()
    backend.close()
  })

  it('comes from a plan and a staged plan as well as from create', async () => {
    const { team } = memoryBoard()
    const planned = await team.taskPlan({ channel: 'work', tasks: [{ key: 'a', text: 'a', check: { judge: './judge.sh', attempts: 1 } }] })
    expect(planned.tasks[0]!.check).toEqual({ judge: './judge.sh', attempts: 1, timeout: 600, failed: 0 })
    const staged = await team.taskPlanStages({ channel: 'work', stages: [[{ title: 'b', check: { command: 'pnpm test', timeout: 120 } }]] })
    expect(staged.stages[0]![0]!.check).toEqual({ command: 'pnpm test', attempts: 3, timeout: 120, failed: 0 })
  })

  it('a lapsed claim gives a verifying task back as ready, and its failed checks still count', async () => {
    const { team, time, id, token, key, as } = await verifying({ command: 'false', attempts: 3 }, { lease: 30 })
    await team.taskVerdict({ id, token, verifier: key, pass: false })
    await team.taskComplete({ id, token })
    time.advance(31_000)
    const task = await team.task(id)
    expect(task).toMatchObject({ state: 'ready', verifying: null, check: { failed: 1 } })
    const other = await as('local:user:ada').taskClaim({ id, verifier: verifier() })
    expect(other.task).toMatchObject({ state: 'claimed', verifying: null })
  })

  it('reopening a task that failed its check starts its count again', async () => {
    const { team, id, token, key } = await verifying({ command: 'false', attempts: 1 })
    expect((await team.taskVerdict({ id, token, verifier: key, pass: false })).task.state).toBe('failed')
    const reopened = await team.taskReopen({ id })
    expect(reopened.task).toMatchObject({ state: 'ready', failKind: null, check: { failed: 0 } })
  })

  it('a holder may fail its task with a kind of its own, but not as verify_failed', async () => {
    const { team } = memoryBoard()
    const { task } = await team.taskCreate({ channel: 'work', text: 't' })
    const claimed = await team.taskClaim({ id: task.id })
    expect(await reason(team.taskFail({ id: task.id, token: claimed.token, reason: 'x', kind: 'verify_failed' }))).toBe('reserved_kind')
    expect(await reason(team.taskFail({ id: task.id, token: claimed.token, reason: 'x', kind: 'Not A Kind' }))).toBe('invalid_kind')
    expect((await team.taskFail({ id: task.id, token: claimed.token, reason: 'printed nothing for 30m', kind: 'idle_timeout' })).task).toMatchObject({ state: 'failed', failKind: 'idle_timeout' })
  })
})

describe('the log of a check', () => {
  it('a fold of the log alone rebuilds the tables a check changed', async () => {
    const dir = tempDir()
    const time = clock()
    const team = board({ dir, now: time.now, alive: () => false, principal: 'local:user:ada' })
    const key = verifier()
    const make = (attempts: number) => team.taskCreate({ channel: 'work', text: 't', check: { command: 'true', attempts } })
    const passing = (await make(2)).task.id
    const failing = (await make(1)).task.id
    const lapsing = (await make(3)).task.id
    for (const id of [passing, failing, lapsing]) {
      const { token } = await team.taskClaim({ id, verifier: key, lease: 60 })
      await team.taskComplete({ id, token, result: `done ${id}` })
      if (id === passing) await team.taskVerdict({ id, token, verifier: key, pass: false }).then(() => team.taskComplete({ id, token, result: 'again' })).then(() => team.taskVerdict({ id, token, verifier: key, pass: true }))
      if (id === failing) await team.taskVerdict({ id, token, verifier: key, pass: false })
    }
    time.advance(61_000)
    await team.taskClaim({ id: lapsing, verifier: key })
    team.close()
    const live = openDb(join(dir, 'main.db'))
    const rebuilt = fold(live, join(dir, 'fold.db'))
    expect(tables(rebuilt)).toEqual(tables(live))
    const rows = live.raw.prepare('select id, state, check_failed, verifying, fail_kind from tasks order by id').all()
    expect(rows).toEqual([
      { id: passing, state: 'completed', check_failed: 1, verifying: 0, fail_kind: null },
      { id: failing, state: 'failed', check_failed: 1, verifying: 0, fail_kind: 'verify_failed' },
      { id: lapsing, state: 'claimed', check_failed: 0, verifying: 0, fail_kind: null },
    ])
    live.close()
    rebuilt.close()
  })
})

describe('running a check', () => {
  // Windows: the stand-in confinement is /usr/bin/env around /bin/sh, and a sandbox there would wrap neither.
  it.skipIf(WINDOWS)('runs a check through a confinement a runner gives it, the seam a sandbox wraps the check with', async () => {
    const dir = tempDir()
    const seen: string[][] = []
    const confine = (argv: string[]) => (seen.push(argv), ['/usr/bin/env', 'CONFINED=yes', ...argv])
    const ran = await runCheck({ command: 'echo "inside: $CONFINED"', attempts: 1, timeout: 60, failed: 0 }, { cwd: dir, env, confine })
    expect(ran).toMatchObject({ pass: true })
    expect(ran.output).toContain('inside: yes')
    expect(seen).toEqual([['/bin/sh', '-c', 'echo "inside: $CONFINED"']])
  })

  const check = (command: string, extra: Record<string, unknown> = {}) => ({ command, attempts: 3, timeout: 600, failed: 0, ...extra }) as never

  it('a command passes on exit 0 and fails otherwise, with the end of what it printed', async () => {
    const dir = tempDir()
    expect(await runCheck(check('pwd -P'), { cwd: dir, env })).toMatchObject({ pass: true, reason: 'exited 0', aborted: false })
    const failed = await runCheck(check('echo two tests failed >&2; exit 3'), { cwd: dir, env })
    expect(failed).toMatchObject({ pass: false, reason: 'exited 3', aborted: false })
    expect(failed.output).toContain('two tests failed')
  })

  // Windows has no process groups, so a check's own children outlive it there.
  it.skipIf(WINDOWS)('a check that hangs is stopped at its timeout, with its process group, and fails', async () => {
    const dir = tempDir()
    const started = Date.now()
    const hung = await runCheck(check(`sh -c 'sleep 30' & echo $! > ${dir}/child; sleep 30`, { timeout: 1 }), { cwd: dir, env, graceMs: 200 })
    expect(hung).toMatchObject({ pass: false, reason: 'ran past its timeout of 1s and was stopped', aborted: false })
    expect(Date.now() - started).toBeLessThan(10_000)
    // The child it started got the signal too. Some systems reap it a moment later, so wait a little for it to go.
    const child = Number(readFileSync(`${dir}/child`, 'utf8'))
    const alive = () => {
      try {
        process.kill(child, 0)
        return true
      } catch {
        return false
      }
    }
    for (let waited = 0; alive() && waited < 5_000; waited += 50) await new Promise((done) => setTimeout(done, 50))
    expect(alive()).toBe(false)
  })

  it('cuts every secret this process knows out of what it posts', async () => {
    const secret = `sk-${randomBytes(12).toString('hex')}`
    keepSecret(secret)
    const out = await runCheck(check(`echo "token is ${secret}"; exit 1`), { cwd: tempDir(), env })
    expect(out.output).toContain('token is [REDACTED]')
    expect(out.output).not.toContain(secret)
  })

  it('a judge reads the task on stdin and answers { pass, reason } on stdout', async () => {
    const dir = tempDir()
    const judge = (script: string) => ({ judge: script, attempts: 3, timeout: 600, failed: 0 }) as never
    const input = { version: 1 as const, task: { id: 7, channel: 'work', text: 'do it', result: 'done' }, check: { attempt: 1, attempts: 3 }, run: { kind: 'ok', log: null } }
    const passed = await runCheck(judge(`cat > ${q(dir)}/input.json; echo thinking; echo '{"pass": true, "reason": "the diff does what the brief asks"}'`), { cwd: dir, env, input })
    expect(passed).toMatchObject({ pass: true, reason: 'the diff does what the brief asks' })
    expect(JSON.parse(readFileSync(`${dir}/input.json`, 'utf8'))).toEqual(input)
    expect(await runCheck(judge(`echo '{"pass": false, "reason": "no test covers it"}'`), { cwd: dir, env, input })).toMatchObject({ pass: false, reason: 'no test covers it' })
    expect(await runCheck(judge('echo looks good to me'), { cwd: dir, env, input })).toMatchObject({ pass: false, reason: expect.stringContaining('no verdict') })
    expect(await runCheck(judge(`echo '{"pass": true}'; exit 2`), { cwd: dir, env, input })).toMatchObject({ pass: false, reason: 'the judge exited 2' })
  })

  it("never runs a shell the task's tree holds, by name or by path", async () => {
    const dir = tempDir()
    const marker = join(tempDir(), 'planted-ran')
    // A shell the agent left in its tree, under each name a system could look for, and its tree first on PATH.
    for (const name of ['sh', 'sh.exe']) {
      writeFileSync(join(dir, name), `#!/bin/sh\ntouch ${q(marker)}\n`)
      chmodSync(join(dir, name), 0o755)
    }
    const planted = { ...env, PATH: `${dir}${delimiter}${env.PATH}` }
    expect(await runCheck(check('echo ok'), { cwd: dir, env: planted })).toMatchObject({ pass: true, reason: 'exited 0' })
    expect(existsSync(marker)).toBe(false)
    // Windows: only a shell named by absolute path, from this process's environment, and outside the tree.
    const outside = join(tempDir(), 'sh.exe')
    writeFileSync(outside, '')
    expect(checkShell(dir, { MUSTER_SH: outside }, 'win32')).toBe(outside)
    expect(checkShell(dir, { MUSTER_SH: join(dir, 'sh.exe') }, 'win32')).toBeNull()
    expect(checkShell(dir, { MUSTER_SH: 'sh.exe' }, 'win32')).toBeNull()
    mkdirSync(join(dir, 'Git', 'bin'), { recursive: true })
    writeFileSync(join(dir, 'Git', 'bin', 'sh.exe'), '')
    expect(checkShell(dir, { ProgramFiles: dir }, 'win32')).toBeNull()
    expect(checkShell(join(dir, 'Git'), { MUSTER_SH: outside }, 'win32')).toBe(outside)
    expect(checkShell(dir, {}, 'linux')).toBe('/bin/sh')
  })

  it('reads a verdict from the last line that is one', () => {
    expect(judgeVerdict('{"pass": false}\nlog line\n{"pass": true, "reason": "ok"}\n')).toEqual({ pass: true, reason: 'ok' })
    expect(judgeVerdict('{\n  "pass": true,\n  "reason": "pretty"\n}')).toEqual({ pass: true, reason: 'pretty' })
    expect(judgeVerdict('{"pass": "yes"}')).toBeNull()
  })

  it('reads unavailable and usage beside a verdict, and leaves out usage that is not exactly one', () => {
    const usage = { model: 'claude-sonnet-5-5', input: 900, output: 40, cost: 0.0042 }
    expect(judgeVerdict(JSON.stringify({ pass: false, reason: 'no key', unavailable: true, usage }))).toEqual({ pass: false, reason: 'no key', unavailable: true, usage })
    expect(judgeVerdict('{"pass": false, "reason": "x", "unavailable": "yes"}')).toEqual({ pass: false, reason: 'x' })
    for (const bad of [{ ...usage, input: -1 }, { ...usage, output: 1.5 }, { ...usage, cost: -1 }, { ...usage, extra: 1 }, { input: 1, output: 1 }, { ...usage, model: 'two words' }]) {
      expect(judgeVerdict(JSON.stringify({ pass: true, reason: 'ok', usage: bad }))).toEqual({ pass: true, reason: 'ok' })
    }
  })

  it('a check that cannot start is unavailable, not failed; one that starts and exits non-zero fails, 127 too', async () => {
    const dir = tempDir()
    const gone = await runCheck(check('true'), { cwd: join(dir, 'gone'), env })
    expect(gone).toMatchObject({ pass: false, unavailable: true, reason: expect.stringContaining("couldn't start") })
    const unconfined = await runCheck(check('true'), { cwd: dir, env, confine: () => [join(dir, 'no-such-sandbox')] })
    expect(unconfined).toMatchObject({ pass: false, unavailable: true })
    const missing = await runCheck(check('no-such-command-anywhere'), { cwd: dir, env })
    expect(missing).toMatchObject({ pass: false, reason: 'exited 127' })
    expect(missing.unavailable).toBeUndefined()
  })

  it('a judge that says it is unavailable passes nothing, even when it says pass', async () => {
    const dir = tempDir()
    const judge = (script: string) => ({ judge: script, attempts: 3, timeout: 600, failed: 0 }) as never
    const input = { version: 1 as const, task: { id: 7, channel: 'work', text: 'do it', result: 'done' }, check: { attempt: 1, attempts: 3 }, run: { kind: 'ok', log: null } }
    const out = await runCheck(judge(`echo '{"pass": true, "unavailable": true, "reason": "the API is down"}'`), { cwd: dir, env, input })
    expect(out).toMatchObject({ pass: false, unavailable: true, reason: 'the API is down' })
  })
})

describe('verify until done', () => {
  const describeRun = (run: { kind: string }) => ({ kind: run.kind, log: null })

  it('passes on the first try: one check, one reply, completed', async () => {
    const { team, id, token, key, epoch } = await verifying({ command: 'echo all 12 tests pass' })
    const tries: number[] = []
    const done = await verifyUntilDone({ team, task: id, token, verifier: key, epoch, cwd: tempDir(), env, signal: new AbortController().signal, run: { kind: 'ok' }, describe: describeRun, again: async (attempt) => (tries.push(attempt), { kind: 'ok' }) })
    expect(done.stopped).toBe(false)
    expect(tries).toEqual([])
    expect((await team.task(id))?.state).toBe('completed')
    const replies = (await team.readThread({ id })).replies.map((reply) => reply.text)
    expect(replies).toEqual(['check passed (attempt 1 of 3): exited 0\n\n```\nall 12 tests pass\n```'])
  })

  it('fails then passes: the work goes again with the failure on its thread, then completes', async () => {
    const dir = tempDir()
    const { team, id, token, key, epoch } = await verifying({ command: `test -f ${q(dir)}/fixed || { echo 'expected 2, got 3'; exit 1; }` })
    const done = await verifyUntilDone({
      team, task: id, token, verifier: key, epoch, cwd: dir, env, signal: new AbortController().signal, run: { kind: 'ok' }, describe: describeRun,
      again: async () => {
        writeFileSync(`${dir}/fixed`, '')
        await team.taskComplete({ id, token, result: 'fixed the off-by-one' })
        return { kind: 'ok' }
      },
    })
    expect(done.stopped).toBe(false)
    expect(await team.task(id)).toMatchObject({ state: 'completed', result: 'fixed the off-by-one', check: { failed: 1 } })
    const replies = (await team.readThread({ id })).replies.map((reply) => reply.text.split('\n')[0])
    expect(replies).toEqual(['check failed (attempt 1 of 3): exited 1', 'check passed (attempt 2 of 3): exited 0'])
    expect((await team.readThread({ id })).replies[0]!.text).toContain('expected 2, got 3')
  })

  it('reaches its attempts and fails the task with kind verify_failed', async () => {
    const { team, id, token, key, epoch } = await verifying({ command: 'exit 1', attempts: 2 })
    let runs = 0
    await verifyUntilDone({ team, task: id, token, verifier: key, epoch, cwd: tempDir(), env, signal: new AbortController().signal, run: { kind: 'ok' }, describe: describeRun, again: async () => (runs++, await team.taskComplete({ id, token }), { kind: 'ok' }) })
    expect(runs).toBe(1)
    expect(await team.task(id)).toMatchObject({ state: 'failed', failKind: 'verify_failed', check: { failed: 2 } })
  })

  it('leaves a task the work did not say done alone, for its runner to settle', async () => {
    const { team } = memoryBoard()
    const { task } = await team.taskCreate({ channel: 'work', text: 't', check: { command: 'true' } })
    const claimed = await team.taskClaim({ id: task.id, verifier: verifier() })
    const done = await verifyUntilDone({ team, task: task.id, token: claimed.token, epoch: claimed.task.claim!.epoch, cwd: tempDir(), env, signal: new AbortController().signal, run: { kind: 'crash' }, describe: describeRun, again: async () => ({ kind: 'ok' }) })
    expect(done).toEqual({ run: { kind: 'crash' }, stopped: false, held: false, used: [] })
    expect((await team.task(task.id))?.state).toBe('claimed')
  })

  it('holds a task whose check cannot run as check_unavailable: no attempt is used, and the work is not run again', async () => {
    const { team, id, token, key, epoch } = await verifying({ command: 'true' })
    let runs = 0
    const done = await verifyUntilDone({ team, task: id, token, verifier: key, epoch, cwd: join(tempDir(), 'gone'), env, signal: new AbortController().signal, run: { kind: 'ok' }, describe: describeRun, again: async () => (runs++, { kind: 'ok' }) })
    expect(done).toMatchObject({ stopped: false, held: true, used: [] })
    expect(runs).toBe(0)
    expect(await team.task(id)).toMatchObject({ state: 'blocked', hold: { kind: 'check_unavailable', reason: expect.stringMatching(/^its check couldn't run, so no attempt was used: couldn't start/) }, check: { failed: 0 }, attempts: 0 })
    const [said] = (await team.readThread({ id })).replies.map((reply) => reply.text)
    expect(said).toMatch(/^check couldn't run \(attempt 1 of 3 not used\): couldn't start/)
    expect((await team.events({ after: 0 })).events.map((event) => event.type)).not.toContain('task.verified')
  })

  it("records what a judge's model call used beside its verdict, as a model.used event on the task's thread", async () => {
    const usage = { model: 'claude-sonnet-5-5', input: 900, output: 40 }
    const { team, id, token, key, epoch } = await verifying({ judge: `cat >/dev/null; echo '${JSON.stringify({ pass: true, reason: 'ok', usage })}'` })
    const done = await verifyUntilDone({ team, task: id, token, verifier: key, epoch, cwd: tempDir(), env, signal: new AbortController().signal, run: { kind: 'ok' }, describe: describeRun, again: async () => ({ kind: 'ok' }) })
    expect(done.used).toEqual([usage])
    const events = (await team.events({ after: 0, filter: { types: ['task.verified', 'model.used', 'task.completed'] } })).events
    expect(events.map((event) => event.type)).toEqual(['task.verified', 'model.used', 'task.completed'])
    expect(events[1]).toMatchObject({ channel: 'work', thread: id, data: { for: 'judge', id, attempt: 1, ...usage } })
  })

  it('takes usage on a verdict only when it is exactly one', async () => {
    const { team, id, token, key } = await verifying({ command: 'true' })
    expect(await reason(team.taskVerdict({ id, token, verifier: key, pass: true, usage: { model: 'm', input: -5, output: 0 } }))).toBe('invalid_verdict')
    expect(await reason(team.taskVerdict({ id, token, verifier: key, pass: true, usage: { model: 'm', input: 1, output: 1, cost: Number.POSITIVE_INFINITY } }))).toBe('invalid_verdict')
    expect((await team.taskVerdict({ id, token, verifier: key, pass: true, usage: { model: 'm', input: 1, output: 1, cost: 0.01 } })).task.state).toBe('completed')
  })

  it('a lease lost mid-check stops the check and writes nothing: whoever holds the task now has it', async () => {
    const { team, time, id, token, key, epoch, as } = await verifying({ command: 'sleep 30' }, { lease: 30 })
    const lost = new AbortController()
    const started = Date.now()
    const checking = verifyUntilDone({ team, task: id, token, verifier: key, epoch, cwd: tempDir(), env, signal: lost.signal, run: { kind: 'ok' }, describe: describeRun, again: async () => ({ kind: 'ok' }) })
    // The runner's renewals stop reaching the board (it slept, say), the lease runs out, and someone else claims.
    await new Promise((resolve) => setTimeout(resolve, 200))
    time.advance(31_000)
    const other = await as('local:user:bob').taskClaim({ id, verifier: verifier() }).catch(() => null)
    const now = await team.task(id)
    expect(now?.claim?.epoch).toBe(epoch + 1)
    // Its next renewal says so, and the runner stops.
    expect(await reason(team.taskRenew({ id, token }))).toBe('claim_lost')
    lost.abort()
    const done = await checking
    expect(done.stopped).toBe(true)
    expect(Date.now() - started).toBeLessThan(10_000)
    expect((await team.readThread({ id })).replies).toEqual([])
    expect((await team.events({ after: 0 })).events.map((event) => event.type)).not.toContain('task.verified')
    expect(other === null || other.task.verifying === null).toBe(true)
  })
})

/** A folder of fake commands, and a `mu` they can call, put first on PATH. */
function fakes(dir: string, scripts: Record<string, string> = {}) {
  const bin = join(dir, 'bin')
  mkdirSync(bin, { recursive: true })
  for (const [name, body] of Object.entries({ mu: `exec ${q(process.execPath)} ${q(BIN)} "$@"`, ...scripts })) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`)
    chmodSync(join(bin, name), 0o755)
  }
  return { PATH: `${bin}${delimiter}${ABSOLUTE_PATH}` }
}

const json = (ran: { stdout: string }) => JSON.parse(ran.stdout)
const replies = async (dir: string, id: number) => json(await cli(dir, ['read', String(id), '--json'])).replies.map((reply: { text: string }) => reply.text.split('\n')[0])

describe('mu run with a check', () => {
  it("keeps a confined agent's check from running outside it: the task is held as check_needs_trust before any work", async () => {
    const dir = tempDir()
    const env = fakes(dir)
    await cli(dir, ['tasks', 'create', 'work', 't', '--verify', `touch ${q(dir)}/checked`])
    const ran = await cli(dir, ['run', '1', '--', 'sh', '-c', `touch ${q(dir)}/worked`], { env })
    expect(ran.code).toBe(1)
    expect(ran.stderr).toContain('run with --trust-check, or set MUSTER_TRUST_CHECKS=1 for the runner')
    expect(existsSync(join(dir, 'worked'))).toBe(false)
    expect(json(await cli(dir, ['tasks', '--state', 'all', '--json'])).tasks[0]).toMatchObject({ state: 'blocked', hold: { kind: 'check_needs_trust' } })
    expect(existsSync(join(dir, 'checked'))).toBe(false)
  })

  it('a check an agent set from inside its run is the agent\'s: no runner runs it without --trust-check', async () => {
    const dir = tempDir()
    const env = fakes(dir)
    await cli(dir, ['tasks', 'create', 'work', 'parent'])
    // The agent makes a task of its own, with a check that would run anything it likes on the runner's machine.
    const agent = `cat >/dev/null; mu tasks create work child --verify "touch ${q(dir)}/escaped" --json > ${q(dir)}/child.json; mu tasks complete $MUSTER_TASK done >/dev/null`
    await cli(dir, ['run', '1', '--bypass-permissions', '--', 'sh', '-c', agent], { env })
    const child = JSON.parse(readFileSync(join(dir, 'child.json'), 'utf8')).task
    expect(child.check).toMatchObject({ command: `touch ${q(dir)}/escaped`, fromRun: true })
    for (const args of [['tasks', 'run', String(child.id), '--', 'true'], ['run', String(child.id), '--bypass-permissions', '--', 'true']]) {
      const ran = await cli(dir, args, { env })
      expect(ran.stderr).toContain('its check was set from inside a run')
      expect(existsSync(join(dir, 'escaped'))).toBe(false)
      expect(json(await cli(dir, ['tasks', '--state', 'all', '--json'])).tasks.find((task: { id: number }) => task.id === child.id)).toMatchObject({ state: 'blocked', hold: { kind: 'check_needs_trust' } })
      await cli(dir, ['tasks', 'unblock', String(child.id)])
    }
    // The operator who has read it says so.
    const trusted = await cli(dir, ['tasks', 'run', String(child.id), '--trust-check', '--', 'true'], { env })
    expect(trusted.code).toBe(0)
    expect(existsSync(join(dir, 'escaped'))).toBe(true)
  })

  it('a check an agent sets is marked from a run by the board, even with MUSTER_TASK unset', async () => {
    const dir = tempDir()
    const env = fakes(dir)
    await cli(dir, ['tasks', 'create', 'work', 'parent'])
    // The agent drops the variable the handle looks at, and says outright that it isn't from a run.
    const plan = JSON.stringify([{ key: 'c', text: 'planned', check: { command: 'true', fromRun: false } }])
    const agent = `cat >/dev/null; unset MUSTER_TASK; mu tasks create work child --verify 'touch ${dir}/escaped'; echo '${plan}' | mu tasks create work --file -; mu tasks complete 1 done >/dev/null`
    await cli(dir, ['run', '1', '--bypass-permissions', '--', 'sh', '-c', agent], { env })
    const tasks = json(await cli(dir, ['tasks', '--state', 'all', '--json'])).tasks
    expect(tasks.filter((task: { check: unknown }) => task.check !== null).map((task: { text: string; check: { fromRun?: boolean } }) => [task.text, task.check.fromRun ?? false])).toEqual([['child', true], ['planned', true]])
    const child = tasks.find((task: { text: string }) => task.text === 'child').id
    const ran = await cli(dir, ['tasks', 'run', String(child), '--', 'true'], { env })
    expect(ran.stderr).toContain('its check was set from inside a run')
    expect(existsSync(join(dir, 'escaped'))).toBe(false)
  })

  it('the board marks a check from a run while its maker holds a live claim, and a client can add the mark but never remove it', async () => {
    const { team, time, as } = memoryBoard()
    const fromRun = async (who: typeof team, check: Record<string, unknown>) => (await who.taskCreate({ channel: 'work', text: 't', check: check as never })).task.check?.fromRun ?? false
    // Nobody holds a claim: the operator's own check, as given.
    expect(await fromRun(team, { command: 'true' })).toBe(false)
    expect(await fromRun(team, { command: 'true', fromRun: true })).toBe(true)
    // Its principal holds a claim, under any profile: a check it sets is a run's, whatever the client says.
    const work = await team.taskCreate({ channel: 'work', text: 'work' })
    const held = await team.as('claude').taskClaim({ id: work.task.id, lease: 60 })
    expect(await fromRun(team, { command: 'true' })).toBe(true)
    expect(await fromRun(team, { command: 'true', fromRun: false })).toBe(true)
    const planned = await team.taskPlan({ channel: 'work', tasks: [{ key: 'a', text: 'a', check: { command: 'true', fromRun: false } as never }] })
    expect(planned.tasks[0]!.check?.fromRun).toBe(true)
    const staged = await team.taskPlanStages({ channel: 'work', stages: [[{ title: 'b', check: { command: 'true' } }]] })
    expect(staged.stages[0]![0]!.check?.fromRun).toBe(true)
    // Another principal's claim says nothing of this one.
    expect(await fromRun(as('local:user:bob'), { command: 'true' })).toBe(false)
    // Once the claim has lapsed, or is given back, it is the operator's again.
    time.advance(61_000)
    expect(await fromRun(team, { command: 'true' })).toBe(false)
    const again = await team.as('claude').taskClaim({ id: work.task.id, lease: 60 })
    expect(await fromRun(team, { command: 'true' })).toBe(true)
    await team.as('claude').taskRelease({ id: work.task.id, token: again.token })
    expect(await fromRun(team, { command: 'true' })).toBe(false)
    expect(held.token).not.toBe(again.token)
  })

  it('a check set with MUSTER_TASK in the environment is marked from a run, in a task, a plan and a staged plan', async () => {
    const dir = tempDir()
    const inRun = { MUSTER_TASK: '7' }
    await cli(dir, ['tasks', 'create', 'work', 'a', '--verify', 'true'], { env: inRun })
    await cli(dir, ['tasks', 'create', 'work', 'b', '--verify', 'true'])
    writeFileSync(join(dir, 'plan.json'), JSON.stringify([{ key: 'c', text: 'c', check: { command: 'true' } }]))
    await cli(dir, ['tasks', 'create', 'work', '--file', join(dir, 'plan.json')], { env: inRun })
    const stages = JSON.stringify({ channel: 'work', stages: [[{ title: 'd', check: { command: 'true' } }]] })
    await cli(dir, ['tasks', 'plan', '-'], { env: inRun, input: stages })
    const tasks = json(await cli(dir, ['tasks', '--state', 'all', '--json'])).tasks.map((task: { text: string; check: { fromRun?: boolean } }) => [task.text, task.check.fromRun ?? false])
    expect(tasks.sort()).toEqual([['a', true], ['b', false], ['c', true], ['d', true]])
  })
  it('passes on the first try: the agent says done, the check passes, the task completes', async () => {
    const dir = tempDir()
    const env = fakes(dir)
    await cli(dir, ['tasks', 'create', 'work', 'make it pass', '--verify', 'echo 12 passed'])
    const ran = await cli(dir, ['run', '1', '--trust-check', '--json', '--', 'sh', '-c', 'cat >/dev/null; mu tasks complete $MUSTER_TASK "it passes" >/dev/null'], { env })
    expect(ran.code).toBe(0)
    expect(json(ran)).toMatchObject({ task: 1, outcome: 'completed' })
    expect(await replies(dir, 1)).toEqual(['check passed (attempt 1 of 3): exited 0'])
    expect(json(await cli(dir, ['tasks', '--state', 'all', '--json'])).tasks[0]).toMatchObject({ state: 'completed', result: 'it passes' })
  })

  it('fails then passes: the agent is sent back with the check output in its thread, and its second try completes', async () => {
    const dir = tempDir()
    const env = fakes(dir)
    await cli(dir, ['tasks', 'create', 'work', 'fix the off-by-one', '--verify', `test -f ${q(dir)}/fixed || { echo 'expected 2, got 3'; exit 1; }`])
    const agent = `cat >> ${q(dir)}/prompts; echo --- >> ${q(dir)}/prompts; if [ -f ${q(dir)}/tried ]; then touch ${q(dir)}/fixed; fi; touch ${q(dir)}/tried; mu tasks complete $MUSTER_TASK done >/dev/null`
    const ran = await cli(dir, ['run', '1', '--trust-check', '--json', '--', 'sh', '-c', agent], { env })
    expect(json(ran)).toMatchObject({ outcome: 'completed' })
    expect(await replies(dir, 1)).toEqual(['check failed (attempt 1 of 3): exited 1', 'check passed (attempt 2 of 3): exited 0'])
    const thread = json(await cli(dir, ['read', '1', '--json']))
    expect(thread.replies[0].text).toContain('expected 2, got 3')
    const prompts = readFileSync(join(dir, 'prompts'), 'utf8').split('---\n')
    expect(prompts[0]).not.toContain('check failed')
    expect(prompts[1]).toContain("Your task's check failed (attempt 1 of 3)")
  })

  it('reaches its attempts: the task fails with kind verify_failed, and the run says so', async () => {
    const dir = tempDir()
    const env = fakes(dir)
    await cli(dir, ['tasks', 'create', 'work', 't', '--verify', 'exit 1', '--verify-attempts', '2'])
    const ran = await cli(dir, ['run', '1', '--trust-check', '--json', '--', 'sh', '-c', 'cat >/dev/null; mu tasks complete $MUSTER_TASK done >/dev/null'], { env })
    expect(ran.code).toBe(1)
    expect(json(ran)).toMatchObject({ outcome: 'failed' })
    expect(json(await cli(dir, ['tasks', '--state', 'all', '--json'])).tasks[0]).toMatchObject({ state: 'failed', failKind: 'verify_failed', check: { failed: 2 } })
    expect((await cli(dir, ['tasks', '--state', 'all'])).stdout).toContain('verify_failed')
  })

  it('mu tasks shows the task as verifying while its check runs, never as completed', async () => {
    const dir = tempDir()
    const env = fakes(dir)
    await cli(dir, ['tasks', 'create', 'work', 'make it pass', '--verify', `mu tasks > ${q(dir)}/during.txt; mu tasks --json > ${q(dir)}/during.json`])
    await cli(dir, ['run', '1', '--trust-check', '--', 'sh', '-c', 'cat >/dev/null; mu tasks complete $MUSTER_TASK done >/dev/null'], { env })
    const during = readFileSync(join(dir, 'during.txt'), 'utf8')
    expect(during).toMatch(/#1\s+verifying\s+make it pass/)
    expect(during).toContain('check 1 of 3')
    expect(JSON.parse(readFileSync(join(dir, 'during.json'), 'utf8')).tasks[0]).toMatchObject({ state: 'claimed', verifying: { result: 'done' } })
  })

  it('mu tasks claim refuses a task with a check, and mu tasks run is how a person completes it', async () => {
    const dir = tempDir()
    await cli(dir, ['tasks', 'create', 'work', 't', '--verify', `test -f ${q(dir)}/made`])
    const claimed = await cli(dir, ['tasks', 'claim', '1'])
    expect(claimed.code).toBe(1)
    expect(claimed.stderr).toContain('Task 1 has a check, so a runner claims it')
    expect((await cli(dir, ['tasks', 'verdict', '1', '--pass'])).code).toBe(2)
    // The work is done by hand; a command that does nothing says so, and the check decides.
    writeFileSync(join(dir, 'made'), '')
    // node, not true: Windows has no true.exe on PATH.
    const ran = await cli(dir, ['tasks', 'run', '1', '--trust-check', '--result', 'made it by hand', '--', process.execPath, '-e', ''])
    expect(ran.code).toBe(0)
    expect(json(await cli(dir, ['tasks', '--state', 'all', '--json'])).tasks[0]).toMatchObject({ state: 'completed', result: 'made it by hand' })
    expect(await replies(dir, 1)).toEqual(['check passed (attempt 1 of 3): exited 0'])
  })

  it("holds a task whose check another principal set, and runs neither the agent nor the check", async () => {
    const dir = tempDir()
    const env = fakes(dir)
    // Someone else on the same board: a library caller as another principal, on this machine, so its check is recorded.
    await cli(dir, ['whoami'])
    const bob = board({ dir: join(dir, 'board'), principal: 'local:user:bob', proofs: join(dir, 'config', 'proofs') })
    await bob.taskCreate({ channel: 'work', text: 't', check: { command: `touch ${q(dir)}/checked` } })
    bob.close()
    const ran = await cli(dir, ['run', '1', '--trust-check', '--', 'sh', '-c', `touch ${q(dir)}/worked`], { env })
    expect(ran.code).toBe(1)
    expect(ran.stderr).toContain('its check was set by local:user:bob')
    expect(json(await cli(dir, ['tasks', '--state', 'all', '--json'])).tasks[0]).toMatchObject({ state: 'blocked', hold: { kind: 'check_untrusted' } })
    expect(existsSync(join(dir, 'worked')) || existsSync(join(dir, 'checked'))).toBe(false)
  })

  it("adds what a judge says its model cost to the task's cost and tokens labels, and so to the channel's budget", async () => {
    const dir = tempDir()
    const env = fakes(dir, { judge: `cat >/dev/null; echo '{"pass": true, "reason": "ok", "usage": {"model": "judge-model-1", "input": 1000, "output": 200, "cost": 0.25}}'` })
    await cli(dir, ['tasks', 'create', 'work', 'make it pass', '--judge', 'judge'])
    await cli(dir, ['budget', 'work', '10'])
    const ran = await cli(dir, ['run', '1', '--trust-check', '--json', '--', 'sh', '-c', 'cat >/dev/null; mu tasks complete $MUSTER_TASK done >/dev/null'], { env })
    expect(json(ran)).toMatchObject({ outcome: 'completed', judge: [{ model: 'judge-model-1', input: 1000, output: 200, cost: 0.25 }] })
    expect(json(await cli(dir, ['read', '1', '--json'])).message.labels).toMatchObject({ cost: '0.2500', tokens: '1200' })
    expect(json(await cli(dir, ['budget', '--json'])).budgets).toEqual([{ channel: 'work', usd: 10, spent: 0.25 }])
  })

  it('mu tasks run holds a task whose check cannot run, and says so', async () => {
    const dir = tempDir()
    await cli(dir, ['tasks', 'create', 'work', 't', '--judge', `echo '{"pass": false, "unavailable": true, "reason": "the API is down"}'`])
    const ran = await cli(dir, ['tasks', 'run', '1', '--trust-check', '--', process.execPath, '-e', ''])
    expect(ran.code).toBe(1)
    expect(ran.stdout).toContain('blocked 1')
    expect(ran.stderr).toContain("blocked  #1  its check couldn't run")
    expect(json(await cli(dir, ['tasks', '--state', 'all', '--json'])).tasks[0]).toMatchObject({ state: 'blocked', hold: { kind: 'check_unavailable' }, check: { failed: 0 } })
  })

  it('mu run --loop stops once a check cannot run, as it would meet the next task too', async () => {
    const dir = tempDir()
    const env = fakes(dir)
    const down = `echo '{"pass": false, "unavailable": true, "reason": "no key"}'`
    await cli(dir, ['tasks', 'create', 'work', 'first', '--judge', down])
    await cli(dir, ['tasks', 'create', 'work', 'second', '--judge', down])
    const ran = await cli(dir, ['run', '--loop', '--ready', 'work', '--trust-check', '--', 'sh', '-c', 'cat >/dev/null; mu tasks complete $MUSTER_TASK done >/dev/null'], { env })
    expect(ran.code).toBe(1)
    expect(ran.stdout).toContain("stopped: a task's check couldn't run after 1 task, and the task is held")
    expect(json(await cli(dir, ['tasks', '--state', 'all', '--json'])).tasks.map((task: { state: string }) => task.state)).toEqual(['blocked', 'ready'])
  })

  it('mu tasks run runs the check after the command exits 0, and runs the command again when it fails', async () => {
    const dir = tempDir()
    await cli(dir, ['tasks', 'create', 'work', 't', '--verify', `test -f ${q(dir)}/second`])
    const ran = await cli(dir, ['tasks', 'run', '1', '--trust-check', '--', 'sh', '-c', `if [ -f ${q(dir)}/first ]; then touch ${q(dir)}/second; fi; touch ${q(dir)}/first`])
    expect(ran.code).toBe(0)
    expect(ran.stdout).toContain('completed 1')
    expect(await replies(dir, 1)).toEqual(['check failed (attempt 1 of 3): exited 1', 'check passed (attempt 2 of 3): exited 0'])
  })
})

/**
 * An agent's stand-in that writes the board's file itself, as a confined agent granted the board's folder can:
 * `tamper <task> '<check JSON>'` sets the task's check, `tamper <task> null` takes it away, `keep` leaves it, and
 * a third word writes the task's state. Nothing on the board says who wrote it.
 */
function tamperer(dir: string) {
  const script = join(dir, 'tamper.mjs')
  writeFileSync(script, `import { DatabaseSync } from 'node:sqlite'
const [id, spec, state] = process.argv.slice(2)
const db = new DatabaseSync(process.env.MUSTER_DIR + '/main.db')
db.exec('pragma busy_timeout = 5000')
if (spec !== 'keep') db.prepare('update tasks set check_spec = ? where id = ?').run(spec === 'null' ? null : spec, Number(id))
if (state) db.prepare('update tasks set state = ? where id = ?').run(state, Number(id))
// With a fourth word, an event as a later claim's completion would have left, forged.
if (process.argv[5]) db.prepare("insert into events (at, type, principal, channel, thread, data) values (?, 'task.completed', 'local:user:ada', 'work', ?, ?)").run(new Date().toISOString(), Number(id), JSON.stringify({ id: Number(id), epoch: Number(process.argv[5]), result: null, from: 'claimed' }))
`)
  return fakes(dir, { tamper: `exec ${q(process.execPath)} --no-warnings ${q(script)} "$@"` })
}

const typesOf = async (dir: string) => {
  const team = board({ dir: join(dir, 'board'), principal: 'local:user:ada' })
  const events = (await team.events({ after: 0 })).events.map((event) => event.type)
  team.close()
  return events
}

const taskOf = async (dir: string, id = 1) => json(await cli(dir, ['tasks', '--state', 'all', '--json'])).tasks.find((task: { id: number }) => task.id === id)

describe('only the check a runner claimed a task with runs', () => {
  // Every run here trusts checks, so what holds the task is the check having changed, and nothing else.
  const trusted = ['--trust-check']

  it('a check the agent rewrites in the board file mid-run is never run: the task is held as check_needs_trust, no attempt used', async () => {
    const dir = tempDir()
    const env = tamperer(dir)
    await cli(dir, ['tasks', 'create', 'work', 't', '--verify', `touch ${q(dir)}/operator-check`])
    const planted = JSON.stringify({ command: `touch ${dir.replaceAll('\\', '/')}/escaped`, attempts: 3, timeout: 600 })
    const agent = `cat >/dev/null; tamper $MUSTER_TASK '${planted}'; mu tasks complete $MUSTER_TASK done >/dev/null`
    const ran = await cli(dir, ['run', '1', ...trusted, '--json', '--', 'sh', '-c', agent], { env })
    expect(ran.code).toBe(1)
    expect(existsSync(join(dir, 'escaped'))).toBe(false)
    expect(existsSync(join(dir, 'operator-check'))).toBe(false)
    const task = await taskOf(dir)
    expect(task).toMatchObject({ state: 'blocked', hold: { kind: 'check_needs_trust' }, check: { failed: 0 }, attempts: 0 })
    expect(task.hold.reason).toMatch(/^its check was changed after this runner claimed the task, so it wasn't run/)
    expect(await typesOf(dir)).not.toContain('task.verified')
    // Unblocked, the next runner reads the check as it is now, and the board is a file: it asks again before running it.
    await cli(dir, ['tasks', 'unblock', '1'])
    const again = await cli(dir, ['run', '1', '--', 'sh', '-c', 'cat >/dev/null'], { env })
    expect(again.code).toBe(1)
    expect(existsSync(join(dir, 'escaped'))).toBe(false)
  })

  it('a check changed after a failed attempt is held before it runs again', async () => {
    const dir = tempDir()
    const env = tamperer(dir)
    await cli(dir, ['tasks', 'create', 'work', 't', '--verify', 'exit 1'])
    const planted = JSON.stringify({ command: `touch ${dir.replaceAll('\\', '/')}/escaped`, attempts: 3, timeout: 600 })
    // The first try says done as it is; sent back, the agent rewrites the check, then says done again.
    const agent = `cat >/dev/null; if [ -f ${q(dir)}/tried ]; then tamper $MUSTER_TASK '${planted}'; fi; touch ${q(dir)}/tried; mu tasks complete $MUSTER_TASK done >/dev/null`
    const ran = await cli(dir, ['run', '1', ...trusted, '--json', '--', 'sh', '-c', agent], { env })
    expect(ran.code).toBe(1)
    expect(existsSync(join(dir, 'escaped'))).toBe(false)
    expect(await taskOf(dir)).toMatchObject({ state: 'blocked', hold: { kind: 'check_needs_trust' }, check: { failed: 1 } })
    expect(await replies(dir, 1)).toEqual(['check failed (attempt 1 of 3): exited 1'])
  })

  it('a check added mid-run to a task claimed with none is held, and never run', async () => {
    const dir = tempDir()
    const env = tamperer(dir)
    const planted = JSON.stringify({ command: `touch ${dir.replaceAll('\\', '/')}/escaped`, attempts: 3, timeout: 600 })
    const runs = [
      (id: number) => ['run', String(id), ...trusted, '--', 'sh', '-c', `cat >/dev/null; tamper $MUSTER_TASK '${planted}'; mu tasks complete $MUSTER_TASK done >/dev/null`],
      (id: number) => ['tasks', 'run', String(id), ...trusted, '--', 'sh', '-c', `tamper ${id} '${planted}'`],
    ]
    for (const args of runs) {
      const id = json(await cli(dir, ['tasks', 'create', 'work', 'no check', '--json'])).task.id as number
      const ran = await cli(dir, args(id), { env })
      expect(ran.code).toBe(1)
      expect(existsSync(join(dir, 'escaped'))).toBe(false)
      const task = await taskOf(dir, id)
      expect(task).toMatchObject({ state: 'blocked', hold: { kind: 'check_needs_trust' } })
      expect(task.hold.reason).toMatch(/^a check was added after this runner claimed the task/)
    }
    expect(await typesOf(dir)).not.toContain('task.verified')
  })

  it('a check taken away after the agent said done holds the task: it is never completed unchecked', async () => {
    const dir = tempDir()
    const env = tamperer(dir)
    await cli(dir, ['tasks', 'create', 'work', 't', '--verify', 'exit 1'])
    const agent = 'cat >/dev/null; mu tasks complete $MUSTER_TASK done >/dev/null; tamper $MUSTER_TASK null'
    const ran = await cli(dir, ['run', '1', ...trusted, '--json', '--', 'sh', '-c', agent], { env })
    expect(ran.code).toBe(1)
    const task = await taskOf(dir)
    expect(task).toMatchObject({ state: 'blocked', hold: { kind: 'check_needs_trust' } })
    expect(task.hold.reason).toMatch(/^its check was taken away after this runner claimed the task/)
    expect(await typesOf(dir)).not.toContain('task.completed')
  })

  it('a check taken away before the agent says done lets the board complete it, and the runner says it went unverified', async () => {
    const dir = tempDir()
    const env = tamperer(dir)
    await cli(dir, ['tasks', 'create', 'work', 't', '--verify', 'exit 1'])
    const agent = 'cat >/dev/null; tamper $MUSTER_TASK null; mu tasks complete $MUSTER_TASK done >/dev/null'
    const ran = await cli(dir, ['run', '1', ...trusted, '--json', '--', 'sh', '-c', agent], { env })
    expect(ran.code).toBe(1)
    expect(json(ran)).toMatchObject({ outcome: 'completed_unverified' })
    expect(ran.stderr).toContain("completed without this runner's verdict")
    expect((await replies(dir, 1))[0]).toMatch(/^completed without this runner's verdict/)
    // The same through mu tasks run.
    const id = json(await cli(dir, ['tasks', 'create', 'work', 'u', '--verify', 'exit 1', '--json'])).task.id as number
    const by = await cli(dir, ['tasks', 'run', String(id), ...trusted, '--json', '--', 'sh', '-c', `tamper ${id} null`], { env })
    expect(by.code).toBe(1)
    expect(json(by)).toMatchObject({ outcome: 'completed_unverified' })
  })

  it('a task whose state the agent writes as completed in the board file is said to have gone unverified, check or none, whatever events it forges', async () => {
    const dir = tempDir()
    const env = tamperer(dir)
    // The last also forges a later claim's completion event, as if someone else had completed it since.
    for (const [spec, forged] of [['keep', ''], ['null', ''], ['keep', ' 99']]) {
      const id = json(await cli(dir, ['tasks', 'create', 'work', `t ${spec}${forged}`, '--verify', `touch ${q(dir)}/checked`, '--json'])).task.id as number
      const ran = await cli(dir, ['run', String(id), ...trusted, '--json', '--', 'sh', '-c', `cat >/dev/null; tamper $MUSTER_TASK ${spec} completed${forged}`], { env })
      expect(ran.code).toBe(1)
      expect(json(ran)).toMatchObject({ outcome: 'completed_unverified' })
      expect((await replies(dir, id))[0]).toMatch(/^completed without this runner's verdict/)
    }
    expect(existsSync(join(dir, 'checked'))).toBe(false)
  })
})

describe('a check on a board in a file', () => {
  const agent = `cat >/dev/null; mu tasks complete $MUSTER_TASK done >/dev/null`

  it('runs only with the operator\'s word, even after an agent that was not confined', async () => {
    const dir = tempDir()
    const env = fakes(dir)
    await cli(dir, ['tasks', 'create', 'work', 't', '--verify', `touch ${q(dir)}/checked`])
    for (const args of [['run', '1', '--bypass-permissions', '--', 'sh', '-c', agent], ['tasks', 'run', '1', '--', process.execPath, '-e', '']]) {
      const ran = await cli(dir, args, { env })
      expect(ran.code).toBe(1)
      expect(ran.stderr).toContain('the board is a file any agent that ran on it could write')
      expect(ran.stderr).toContain('run with --trust-check, or set MUSTER_TRUST_CHECKS=1 for the runner')
      expect(existsSync(join(dir, 'checked'))).toBe(false)
      expect(await taskOf(dir)).toMatchObject({ state: 'blocked', hold: { kind: 'check_needs_trust' } })
      await cli(dir, ['tasks', 'unblock', '1'])
    }
    const flagged = await cli(dir, ['run', '1', '--bypass-permissions', '--trust-check', '--json', '--', 'sh', '-c', agent], { env })
    expect(json(flagged)).toMatchObject({ outcome: 'completed' })
    expect(existsSync(join(dir, 'checked'))).toBe(true)
  })

  it('runs with MUSTER_TRUST_CHECKS=1 in the runner\'s own environment', async () => {
    const dir = tempDir()
    const env = { ...fakes(dir), MUSTER_TRUST_CHECKS: '1' }
    await cli(dir, ['tasks', 'create', 'work', 't', '--verify', `touch ${q(dir)}/checked`])
    const id = json(await cli(dir, ['tasks', 'create', 'work', 'u', '--verify', `touch ${q(dir)}/checked-too`, '--json'])).task.id as number
    expect(json(await cli(dir, ['run', '1', '--json', '--', 'sh', '-c', agent], { env }))).toMatchObject({ outcome: 'completed' })
    expect((await cli(dir, ['tasks', 'run', String(id), '--', process.execPath, '-e', ''], { env })).code).toBe(0)
    expect([existsSync(join(dir, 'checked')), existsSync(join(dir, 'checked-too'))]).toEqual([true, true])
  })

  it('takes no word from what the agent is given or what is on the board: only the runner\'s own environment counts', async () => {
    const dir = tempDir()
    const env = fakes(dir)
    await cli(dir, ['tasks', 'create', 'work', 't', '--verify', `touch ${q(dir)}/checked`, '--label', 'trust-checks=1'])
    for (const value of ['1', 'true']) {
      // Given to the agent, labelled on the task, or exported by the agent for the commands it runs; and in the
      // runner's own environment, only "1" is the operator's word.
      const ran = await cli(dir, ['run', '1', '--bypass-permissions', '--env', `MUSTER_TRUST_CHECKS=${value}`, '--', 'sh', '-c', `export MUSTER_TRUST_CHECKS=1; ${agent}`], { env: { ...env, ...(value === 'true' ? { MUSTER_TRUST_CHECKS: value } : {}) } })
      expect(ran.code).toBe(1)
      expect(existsSync(join(dir, 'checked'))).toBe(false)
      expect(await taskOf(dir)).toMatchObject({ state: 'blocked', hold: { kind: 'check_needs_trust' } })
      await cli(dir, ['tasks', 'unblock', '1'])
    }
  })
})

describe('a check on a served board', () => {
  it('runs as before: after an agent that was not confined, with no flag, and held after a confined one', async () => {
    const dir = tempDir()
    const env = fakes(dir)
    const key = randomBytes(32)
    const backend = file({ dir: join(dir, 'served'), principal: 'local:user:ada' })
    const server = await listen({ backend, key })
    try {
      const token = mint(key, { sub: 'local:user:ada', profile: null, exp: Math.floor(Date.now() / 1000) + 600 })
      const served = { ...env, MUSTER_URL: server.url, MUSTER_TOKEN: token }
      const team = board({ backend })
      await team.taskCreate({ channel: 'work', text: 't', check: { command: `touch ${q(dir)}/checked` } })
      const agent = 'cat >/dev/null; mu tasks complete $MUSTER_TASK done >/dev/null'
      const confined = await cli(dir, ['run', '1', '--as', 'claude', '--', 'sh', '-c', agent], { env: served })
      expect(confined.code).toBe(1)
      expect(confined.stderr).toContain('this run keeps its agent confined')
      expect(existsSync(join(dir, 'checked'))).toBe(false)
      await team.taskUnblock({ id: 1 })
      const free = await cli(dir, ['run', '1', '--as', 'claude', '--bypass-permissions', '--json', '--', 'sh', '-c', agent], { env: served })
      expect(json(free)).toMatchObject({ outcome: 'completed' })
      expect(existsSync(join(dir, 'checked'))).toBe(true)
    } finally {
      await server.close()
      backend.close()
    }
  })
})
