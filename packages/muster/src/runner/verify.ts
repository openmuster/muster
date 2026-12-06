import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { win32 } from 'node:path'
import { redact } from '../config/redact.ts'
import type { TaskCheck } from '../core/tasks.ts'
import type { Board } from '../handle.ts'
import { modelUsage, type ModelUsage } from '../model.ts'
import { insideAny } from './program.ts'

/**
 * What a judge reads on stdin, as one JSON document: the task, what its holder said when it said done, and
 * the run that did the work. `version` rises only when a field changes meaning; new fields are added beside.
 */
export type JudgeInput = {
  version: 1
  task: { id: number; channel: string; text: string; result: string | null }
  check: { attempt: number; attempts: number }
  /** The agent's run: how it ended, and its log on this machine, when a runner kept one. */
  run: { kind: string; log: string | null }
}

/**
 * What a judge answers on stdout: one JSON object, the last line of its output that is one. Two keys may be
 * added beside `pass` and `reason`. `unavailable: true` says the judge couldn't judge (no key, no network, the
 * API down): the runner holds the task and uses no attempt, whatever `pass` says. `usage` says what its model
 * call used: `{ model, input, output }` in tokens, and `cost` in dollars when the judge knows the price.
 */
export type JudgeVerdict = { pass: boolean; reason: string; unavailable?: boolean; usage?: ModelUsage }

/**
 * How a check ended: its verdict, why, and the end of what it printed, with every known secret cut out.
 * `unavailable` when it couldn't run at all (its process couldn't start, or its judge said so): no verdict.
 * `usage`, what its judge's model call used, when the judge said.
 */
export type CheckOutcome = { pass: boolean; reason: string; output: string; aborted: boolean; unavailable?: boolean; usage?: ModelUsage }

/** The hold a task gets when its check couldn't run: no attempt is used, and a person unblocks it once it can. */
export const CHECK_UNAVAILABLE = 'check_unavailable'

/**
 * The hold a task gets when its runner won't run its check without its operator's word: the check was set from
 * inside a run, the board is a file an agent could write, or the check changed after the runner claimed it.
 */
export const CHECK_NEEDS_TRUST = 'check_needs_trust'

/**
 * The hold a runner gives a task it just claimed when a task it needs was completed without a passing verdict
 * this machine's proof record has: its check or import passed past its runner, or the board's file was written.
 */
export const NEEDS_UNVERIFIED = 'needs_unverified'

/**
 * Whether the board's check is the one a runner read when it claimed the task: the same command or judge, the
 * same attempts and timeout, marked from a run or not alike. How often it has failed is the board's to count.
 */
export function sameCheck(a: TaskCheck | null, b: TaskCheck | null): boolean {
  if (a === null || b === null) return a === b
  const run = (check: TaskCheck) => ('judge' in check ? ['judge', check.judge] : ['command', check.command])
  const [kindA, textA] = run(a)
  const [kindB, textB] = run(b)
  return kindA === kindB && textA === textB && a.attempts === b.attempts && a.timeout === b.timeout && (a.fromRun === true) === (b.fromRun === true)
}

/**
 * How a run ends when its task turned up completed without the passing verdict its runner owed it, its check's
 * or its import's: something wrote the completion past them (its check taken away first, or the board's file
 * written). The board's state isn't undone, which on a board in a file nothing can be sure of: it is said.
 */
export const UNVERIFIED = 'completed_unverified'

/** What the task's thread is told of a completion its runner never passed. */
export const UNVERIFIED_REPLY = "completed without this runner's verdict: its check or its import never passed here. It was completed past them (its check taken away first, or the board's file written), and nothing checked it. Reopen it to have it checked."

/** How much of a check's output is kept and posted: its last part, where a failure says what failed. */
export const OUTPUT_MAX = 6000

/** How long a check has between being asked to stop and being killed. */
const GRACE_MS = 5000

/** How long, once a check's process group is gone, what it printed may take to be read to its end. */
const DRAIN_MS = 2000

/**
 * The shell a check runs in, by its absolute path: `/bin/sh`, and on Windows the one `MUSTER_SH` names, or Git
 * for Windows' from where it installs. Never a bare name: Windows looks for one in the child's folder first, the
 * task's tree, where the agent could have put its own. So `from` is this process's environment, never the
 * agent's, and a shell inside `cwd` is refused. Null when Windows has none.
 */
export function checkShell(cwd: string, from: NodeJS.ProcessEnv = process.env, platform: string = process.platform): string | null {
  if (platform !== 'win32') return '/bin/sh'
  const installs = [from.ProgramFiles, from.ProgramW6432].filter((dir) => dir !== undefined).flatMap((dir) => [win32.join(dir, 'Git', 'bin', 'sh.exe'), win32.join(dir, 'Git', 'usr', 'bin', 'sh.exe')])
  for (const shell of [from.MUSTER_SH, ...installs]) {
    if (shell === undefined || !win32.isAbsolute(shell) || !existsSync(shell) || insideAny(shell, [cwd], platform)) continue
    return shell
  }
  return null
}

/** The verdict a judge printed: the last line of its output that is a JSON object with a boolean `pass`. */
export function judgeVerdict(stdout: string): JudgeVerdict | null {
  const lines = stdout.split('\n').map((line) => line.trim()).filter(Boolean)
  for (const line of [stdout.trim(), ...lines.reverse()]) {
    try {
      const parsed = JSON.parse(line) as unknown
      if (parsed && typeof parsed === 'object' && typeof (parsed as { pass?: unknown }).pass === 'boolean') {
        const { pass, reason, unavailable, usage } = parsed as { pass: boolean; reason?: unknown; unavailable?: unknown; usage?: unknown }
        // Usage that isn't exactly the shape is left out: it is a record, never a reason to doubt the verdict.
        const used = modelUsage(usage)
        return { pass, reason: typeof reason === 'string' ? reason : '', ...(unavailable === true ? { unavailable: true } : {}), ...(used ? { usage: used } : {}) }
      }
    } catch {
      // Not the verdict: a judge may print what it did before it answers.
    }
  }
  return null
}

/**
 * How a check's process is started: given `['/bin/sh', '-c', command]`, the argv to run instead. A check
 * runs code the agent just changed, so a runner that keeps its agent in a sandbox runs the check in the same
 * one, by wrapping it here. With none, it runs as the runner does, and a runner asks for `--trust-check`
 * before it runs a check after a confined agent, or any check on a board in a file.
 */
export type Confine = (argv: string[]) => string[]

const tail = (text: string) => (text.length > OUTPUT_MAX ? `…${text.slice(-OUTPUT_MAX)}` : text)

/**
 * Runs a task's check in its own process group, in `cwd`, with only `env`: what the agent had, never this
 * process's own secrets. A command passes when it exits 0. A judge reads `input` on stdin and passes when it
 * answers `{ "pass": true }`; one that answers nothing that parses, or exits other than 0, fails. A check
 * past its timeout is stopped and fails. One stopped by `signal` is aborted: it has no verdict. One whose
 * process couldn't start, or whose judge answers `"unavailable": true`, is unavailable: it has no verdict either.
 */
export function runCheck(check: TaskCheck, options: { cwd: string; env: Record<string, string>; input?: JudgeInput; signal?: AbortSignal; graceMs?: number; confine?: Confine }): Promise<CheckOutcome> {
  const judge = 'judge' in check
  const command = 'judge' in check ? check.judge : check.command
  return new Promise((resolve) => {
    if (options.signal?.aborted) return resolve({ pass: false, reason: 'stopped before it started', output: '', aborted: true })
    const shell = checkShell(options.cwd)
    if (shell === null) return resolve({ pass: false, reason: "couldn't start: no sh to run it in. Install Git for Windows, or set MUSTER_SH to a sh.exe by its absolute path", output: '', aborted: false })
    // Windows has no process groups: there, stopping a check stops its shell alone.
    const windows = process.platform === 'win32'
    const [bin, ...args] = (options.confine ?? ((argv) => argv))([shell, '-c', command])
    const child = spawn(bin!, args, { cwd: options.cwd, env: options.env, stdio: 'pipe', detached: !windows, windowsHide: true })
    let stdout = ''
    let both = ''
    // Both streams in the order they came, for people; stdout alone, for a judge's verdict.
    const take = (fromStdout: boolean) => (chunk: Buffer) => {
      const text = chunk.toString('utf8')
      if (fromStdout) stdout = (stdout + text).slice(-4 * OUTPUT_MAX)
      both = (both + text).slice(-4 * OUTPUT_MAX)
    }
    child.stdout!.on('data', take(true))
    child.stderr!.on('data', take(false))
    // A process's exit can be heard before the last of what it printed is read: the verdict waits for both streams' ends.
    const drained = Promise.all([child.stdout!, child.stderr!].map((stream) => new Promise<void>((done) => void stream.once('end', done).once('close', done).once('error', () => done()))))
    child.stdin!.on('error', () => {})
    child.stdin!.end(judge && options.input ? JSON.stringify(options.input) : '')
    let timedOut = false
    let aborted = false
    const killGroup = (signal: NodeJS.Signals) => {
      try {
        process.kill(-child.pid!, signal)
      } catch {
        child.kill(signal)
      }
    }
    const stop = () => {
      killGroup('SIGTERM')
      setTimeout(() => killGroup('SIGKILL'), options.graceMs ?? GRACE_MS).unref()
    }
    const timer = setTimeout(() => ((timedOut = true), stop()), check.timeout * 1000)
    const onAbort = () => ((aborted = true), stop())
    options.signal?.addEventListener('abort', onAbort)
    const finish = (code: number | null, signal: NodeJS.Signals | null, error?: Error) => {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      if (error) return decide(code, signal, error)
      // Whatever it started goes with it, and so do the pipes it held open: then what it printed is read to its end.
      killGroup('SIGKILL')
      let bound: ReturnType<typeof setTimeout> | undefined
      void Promise.race([drained, new Promise((done) => (bound = setTimeout(done, DRAIN_MS)))]).then(() => (clearTimeout(bound), decide(code, signal)))
    }
    const decide = (code: number | null, signal: NodeJS.Signals | null, error?: Error) => {
      const output = redact(tail(both))
      if (aborted) return resolve({ pass: false, reason: 'stopped', output, aborted: true })
      // The work was never looked at: that is no verdict on it.
      if (error) return resolve({ pass: false, reason: `couldn't start: ${redact(error.message)}`, output, aborted: false, unavailable: true })
      if (timedOut) return resolve({ pass: false, reason: `ran past its timeout of ${check.timeout}s and was stopped`, output, aborted: false })
      const ended = signal ? `killed by ${signal}` : `exited ${code}`
      if (!judge) return resolve({ pass: code === 0, reason: code === 0 ? 'exited 0' : ended, output, aborted: false })
      if (code !== 0) return resolve({ pass: false, reason: `the judge ${ended}`, output, aborted: false })
      const verdict = judgeVerdict(stdout)
      if (!verdict) return resolve({ pass: false, reason: 'the judge answered no verdict: it prints { "pass": true|false, "reason": "..." }', output, aborted: false })
      const usage = verdict.usage ? { usage: verdict.usage } : {}
      // A judge that couldn't judge passes nothing, whatever its `pass` says.
      if (verdict.unavailable) return resolve({ pass: false, reason: redact(verdict.reason).slice(0, 500) || 'the judge said it was unavailable', output, aborted: false, unavailable: true, ...usage })
      resolve({ pass: verdict.pass, reason: redact(verdict.reason).slice(0, 500) || (verdict.pass ? 'passed' : 'failed'), output, aborted: false, ...usage })
    }
    child.on('error', (error) => finish(null, null, error))
    child.on('exit', (code, signal) => finish(code, signal))
  })
}

/** What a check's verdict says on the task's thread: one line, then the end of its output. */
export function checkReport(outcome: CheckOutcome, attempt: number, attempts: number, kind: 'command' | 'judge'): string {
  const head = outcome.unavailable
    ? `${kind === 'judge' ? 'judge' : 'check'} couldn't run (attempt ${attempt} of ${attempts} not used): ${outcome.reason}`
    : `${kind === 'judge' ? 'judge' : 'check'} ${outcome.pass ? 'passed' : 'failed'} (attempt ${attempt} of ${attempts}): ${outcome.reason}`
  const body = outcome.output.trim()
  return body ? `${head}\n\n\`\`\`\n${body.replaceAll('```', "'''")}\n\`\`\`` : head
}

export type VerifyOptions<R> = {
  team: Board
  task: number
  /** The claim's token and the verifier it was claimed with. */
  token: string
  verifier?: string
  /** The epoch of the claim this runner holds: a task claimed again since is someone else's. */
  epoch: number
  cwd: string
  env: Record<string, string>
  /** Stops the check: the run was told to stop, or the claim was lost. Either way no verdict is written. */
  signal: AbortSignal
  /** Runs the check confined: see `Confine`. */
  confine?: Confine
  /** The run that said the task was done. */
  run: R
  /** What a judge is told of a run. */
  describe: (run: R) => JudgeInput['run']
  /** Starts the work again after a failed check, and resolves with how that run ended. */
  again: (attempt: number, attempts: number) => Promise<R>
  /**
   * Asked before each check runs and before each verdict is written: false when the run did something that
   * puts the task on hold (it moved a ref, say), and then nothing more is run or answered. The caller has held
   * the task.
   */
  guard?: () => Promise<boolean>
  /**
   * The task's check as this runner read it when it claimed the task, null for none. Only that check is run:
   * one the board says differs from it, or that was added or taken away since, isn't run or answered, and the
   * task is held as `check_needs_trust`, with no attempt used. On a board in a file, the agent may have
   * written it. Left out, the board's check is run as it is now.
   */
  expected?: TaskCheck | null
}

/**
 * How verifying ended: the last run, whether the check was stopped (no verdict written), whether the task was
 * held and with which `hold` kind (`check_unavailable`, `check_needs_trust`), whether it turned up completed
 * though its check never passed here (`unverified`, said on its thread: see `UNVERIFIED`), whether this runner
 * passed it (`passed`), and what each judge's model call used, when it said.
 */
export type Verified<R> = { run: R; stopped: boolean; held: boolean; hold?: string; passed?: true; unverified?: true; used: ModelUsage[] }

/** Why a task whose check isn't the one claimed is held: the check, as it is now, is never run. */
const changedCheck = (what: string) => `${what} after this runner claimed the task, so it wasn't run: a person reads the check, then unblocks the task for a runner`

/**
 * Runs a verifying task's check, says on its thread how it went, and answers it on the board, for as long as
 * the work keeps saying done and the check keeps failing: a fail sends the task back to the work, still
 * claimed, until the board fails it once the check has failed as many times as it allows. A check that
 * couldn't run holds the task as `check_unavailable` instead: no attempt is used, and the work isn't run
 * again. A task that isn't verifying under this claim is left as it is: the caller settles it as it would
 * have without a check. What a judge says its model used goes with its verdict, so the board records it.
 * Given `expected`, only the check the runner claimed the task with is ever run (see `expected`).
 */
export async function verifyUntilDone<R>(options: VerifyOptions<R>): Promise<Verified<R>> {
  const { team, task: id } = options
  let run = options.run
  const used: ModelUsage[] = []
  const end = (stopped: boolean, hold?: string): Verified<R> => ({ run, stopped, held: hold !== undefined, ...(hold !== undefined ? { hold } : {}), used })
  const expected = options.expected
  for (;;) {
    const task = await team.task(id)
    // Completed, with a check this runner never passed: its check was taken away, or the board's file written,
    // before its holder said done. No claim is left to hold it by: it is said, and not counted as done. Decided
    // from what this runner saw alone, never from the board's events, which an agent that writes the file can
    // forge: only a claim this runner was told it lost (the signal) makes the task someone else's.
    if (expected && task?.state === 'completed' && !options.signal.aborted) {
      await team.reply({ to: id, text: UNVERIFIED_REPLY }).catch(() => {})
      return { ...end(false), unverified: true }
    }
    if (!task || task.state !== 'claimed' || !task.verifying || task.claim?.epoch !== options.epoch) return end(false)
    // Only the check read at the claim runs. One changed, added or taken away since is held for a person:
    // the agent may have written it, and nothing it wrote runs on this machine.
    if (expected !== undefined && !sameCheck(expected, task.check)) {
      const reason = changedCheck(expected === null ? 'a check was added' : task.check === null ? 'its check was taken away' : 'its check was changed')
      if (options.guard && !(await options.guard())) return end(false)
      const held = await team.taskBlock({ id, token: options.token, kind: CHECK_NEEDS_TRUST, reason, ...(options.verifier ? { verifier: options.verifier } : {}) }).then(() => true, () => false)
      return end(false, held ? CHECK_NEEDS_TRUST : undefined)
    }
    if (task.check === null) return end(false)
    if (options.guard && !(await options.guard())) return end(false)
    const check = expected ? { ...expected, failed: task.check.failed } : task.check
    const attempt = check.failed + 1
    const root = (await team.readThread({ id })).message
    const input: JudgeInput = {
      version: 1,
      task: { id, channel: task.channel, text: root.text, result: task.verifying.result },
      check: { attempt, attempts: check.attempts },
      run: options.describe(run),
    }
    const outcome = await runCheck(check, { cwd: options.cwd, env: options.env, input, signal: options.signal, ...(options.confine ? { confine: options.confine } : {}) })
    if (outcome.usage) used.push(outcome.usage)
    if (outcome.aborted || options.signal.aborted) return end(true)
    if (options.guard && !(await options.guard())) return end(false)
    const kind = 'judge' in check ? 'judge' : 'command'
    await team.reply({ to: id, text: checkReport(outcome, attempt, check.attempts, kind) }).catch(() => {})
    // No verdict on work nobody looked at: running the agent again wouldn't bring the check back, so a person decides.
    if (outcome.unavailable) {
      const reason = `${kind === 'judge' ? 'its judge' : 'its check'} couldn't run, so no attempt was used: ${outcome.reason}`.slice(0, 900)
      const held = await team.taskBlock({ id, token: options.token, kind: CHECK_UNAVAILABLE, reason }).then(() => true, () => false)
      return end(false, held ? CHECK_UNAVAILABLE : undefined)
    }
    const answered = await team.taskVerdict({ id, token: options.token, pass: outcome.pass, reason: outcome.reason.slice(0, 900), ...(options.verifier ? { verifier: options.verifier } : {}), ...(outcome.usage ? { usage: outcome.usage } : {}) })
    if (outcome.pass && answered.task.state === 'completed') return { ...end(false), passed: true }
    if (outcome.pass || answered.task.state !== 'claimed') return end(false)
    run = await options.again(attempt, check.attempts)
  }
}
