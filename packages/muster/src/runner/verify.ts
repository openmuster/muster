import { spawn } from 'node:child_process'
import { redact } from '../config/redact.ts'
import type { TaskCheck } from '../core/tasks.ts'
import type { Board } from '../handle.ts'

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

/** What a judge answers on stdout: one JSON object, the last line of its output that is one. */
export type JudgeVerdict = { pass: boolean; reason: string }

/** How a check ended: its verdict, why, and the end of what it printed, with every known secret cut out. */
export type CheckOutcome = { pass: boolean; reason: string; output: string; aborted: boolean }

/** How much of a check's output is kept and posted: its last part, where a failure says what failed. */
export const OUTPUT_MAX = 6000

/** How long a check has between being asked to stop and being killed. */
const GRACE_MS = 5000

/** The verdict a judge printed: the last line of its output that is a JSON object with a boolean `pass`. */
export function judgeVerdict(stdout: string): JudgeVerdict | null {
  const lines = stdout.split('\n').map((line) => line.trim()).filter(Boolean)
  for (const line of [stdout.trim(), ...lines.reverse()]) {
    try {
      const parsed = JSON.parse(line) as unknown
      if (parsed && typeof parsed === 'object' && typeof (parsed as { pass?: unknown }).pass === 'boolean') {
        const reason = (parsed as { reason?: unknown }).reason
        return { pass: (parsed as { pass: boolean }).pass, reason: typeof reason === 'string' ? reason : '' }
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
 * before it runs a check after a confined agent.
 */
export type Confine = (argv: string[]) => string[]

const tail = (text: string) => (text.length > OUTPUT_MAX ? `…${text.slice(-OUTPUT_MAX)}` : text)

/**
 * Runs a task's check in its own process group, in `cwd`, with only `env`: what the agent had, never this
 * process's own secrets. A command passes when it exits 0. A judge reads `input` on stdin and passes when it
 * answers `{ "pass": true }`; one that answers nothing that parses, or exits other than 0, fails. A check
 * past its timeout is stopped and fails. One stopped by `signal` is aborted: it has no verdict.
 */
export function runCheck(check: TaskCheck, options: { cwd: string; env: Record<string, string>; input?: JudgeInput; signal?: AbortSignal; graceMs?: number; confine?: Confine }): Promise<CheckOutcome> {
  const judge = 'judge' in check
  const command = 'judge' in check ? check.judge : check.command
  return new Promise((resolve) => {
    if (options.signal?.aborted) return resolve({ pass: false, reason: 'stopped before it started', output: '', aborted: true })
    const [bin, ...args] = (options.confine ?? ((argv) => argv))(['/bin/sh', '-c', command])
    const child = spawn(bin!, args, { cwd: options.cwd, env: options.env, stdio: 'pipe', detached: true })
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
      // Whatever it started goes with it.
      if (!error) killGroup('SIGKILL')
      const output = redact(tail(both))
      if (aborted) return resolve({ pass: false, reason: 'stopped', output, aborted: true })
      if (error) return resolve({ pass: false, reason: `couldn't start: ${redact(error.message)}`, output, aborted: false })
      if (timedOut) return resolve({ pass: false, reason: `ran past its timeout of ${check.timeout}s and was stopped`, output, aborted: false })
      const ended = signal ? `killed by ${signal}` : `exited ${code}`
      if (!judge) return resolve({ pass: code === 0, reason: code === 0 ? 'exited 0' : ended, output, aborted: false })
      if (code !== 0) return resolve({ pass: false, reason: `the judge ${ended}`, output, aborted: false })
      const verdict = judgeVerdict(stdout)
      if (!verdict) return resolve({ pass: false, reason: 'the judge answered no verdict: it prints { "pass": true|false, "reason": "..." }', output, aborted: false })
      resolve({ pass: verdict.pass, reason: redact(verdict.reason).slice(0, 500) || (verdict.pass ? 'passed' : 'failed'), output, aborted: false })
    }
    child.on('error', (error) => finish(null, null, error))
    child.on('exit', (code, signal) => finish(code, signal))
  })
}

/** What a check's verdict says on the task's thread: one line, then the end of its output. */
export function checkReport(outcome: CheckOutcome, attempt: number, attempts: number, kind: 'command' | 'judge'): string {
  const head = `${kind === 'judge' ? 'judge' : 'check'} ${outcome.pass ? 'passed' : 'failed'} (attempt ${attempt} of ${attempts}): ${outcome.reason}`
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
}

/**
 * Runs a verifying task's check, says on its thread how it went, and answers it on the board, for as long as
 * the work keeps saying done and the check keeps failing: a fail sends the task back to the work, still
 * claimed, until the board fails it once the check has failed as many times as it allows. Returns the last
 * run, and whether the check was stopped (no verdict written). A task that isn't verifying under this claim
 * is left as it is: the caller settles it as it would have without a check.
 */
export async function verifyUntilDone<R>(options: VerifyOptions<R>): Promise<{ run: R; stopped: boolean }> {
  const { team, task: id } = options
  let run = options.run
  for (;;) {
    const task = await team.task(id)
    if (!task || task.state !== 'claimed' || !task.verifying || task.check === null || task.claim?.epoch !== options.epoch) return { run, stopped: false }
    if (options.guard && !(await options.guard())) return { run, stopped: false }
    const check = task.check
    const attempt = check.failed + 1
    const root = (await team.readThread({ id })).message
    const input: JudgeInput = {
      version: 1,
      task: { id, channel: task.channel, text: root.text, result: task.verifying.result },
      check: { attempt, attempts: check.attempts },
      run: options.describe(run),
    }
    const outcome = await runCheck(check, { cwd: options.cwd, env: options.env, input, signal: options.signal, ...(options.confine ? { confine: options.confine } : {}) })
    if (outcome.aborted || options.signal.aborted) return { run, stopped: true }
    if (options.guard && !(await options.guard())) return { run, stopped: false }
    await team.reply({ to: id, text: checkReport(outcome, attempt, check.attempts, 'judge' in check ? 'judge' : 'command') }).catch(() => {})
    const answered = await team.taskVerdict({ id, token: options.token, pass: outcome.pass, reason: outcome.reason.slice(0, 900), ...(options.verifier ? { verifier: options.verifier } : {}) })
    if (outcome.pass || answered.task.state !== 'claimed') return { run, stopped: false }
    run = await options.again(attempt, check.attempts)
  }
}
