import type { Board } from '../handle.ts'
import { misuse } from '../failure.ts'
import { duration } from '../cli/args.ts'
import type { Agent } from './agents.ts'

/** What a timer needs: injected, so a test runs it on a clock it holds. */
export type Timers = { now(): number; setTimeout(run: () => void, ms: number): unknown; clearTimeout(handle: unknown): void }

const REAL: Timers = { now: () => Date.now(), setTimeout: (run, ms) => setTimeout(run, ms).unref(), clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) }

/** When the warning comes: this share of the way to the idle timeout. */
export const WARN_AT = 0.8

/** Terminal escapes: colour, cursor moves, clearing a line. They draw; they say nothing. */
const ESCAPES = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g

/**
 * Reads output as it comes and says when it shows progress: a line it finishes with text in it. What only
 * redraws the line it is on (a spinner or a progress bar: carriage returns, backspaces and escapes with no
 * line feed) shows the process is alive, not that it is getting anywhere, and doesn't count. A line may
 * come in pieces, so what is written since the last line feed is kept, and a carriage return wipes it.
 */
export function activity(): (chunk: string) => boolean {
  let line = false
  let returned = false
  return (chunk) => {
    let moved = false
    for (const char of chunk.replace(ESCAPES, '')) {
      if (char === '\n') {
        if (line) moved = true
        line = false
        returned = false
        continue
      }
      // A carriage return not followed by a line feed starts the line again: what comes next writes over it.
      // A backspace takes back what was written: a spinner drawn with them is no line at all.
      if (returned || char === '\b') line = false
      returned = char === '\r'
      if (!returned && char !== '\b' && /\S/.test(char)) line = true
    }
    return moved
  }
}

/**
 * Watches a run's output for silence. Each chunk is passed to `saw`; one that shows progress starts the
 * wait again. Once nothing has for `warnAt` of `idleMs`, `onWarn` is called, once; at `idleMs`, `onIdle`.
 * `stop` ends the watch. Timers are injected, so a test moves the clock itself.
 */
export function idleWatch(options: { idleMs: number; onWarn: (silentMs: number) => void; onIdle: () => void; timers?: Timers }): { saw(chunk: Buffer | string): void; stop(): void } {
  const timers = options.timers ?? REAL
  const moved = activity()
  const warnMs = Math.floor(options.idleMs * WARN_AT)
  let since = timers.now()
  let warned = false
  let done = false
  let timer: unknown = null
  // One timer, never moved by output: when it fires it looks at how long the output has been silent, and
  // sets itself again for what is left. So a run that prints a line a second costs nothing here.
  const tick = () => {
    timer = null
    if (done) return
    const silent = timers.now() - since
    if (silent >= options.idleMs) {
      done = true
      return options.onIdle()
    }
    // Armed before the warning is said: a warning that can't be written (a terminal that went away) must
    // never leave the agent running for good.
    timer = timers.setTimeout(tick, (warned || silent >= warnMs ? options.idleMs : warnMs) - silent)
    if (!warned && silent >= warnMs) {
      warned = true
      try {
        options.onWarn(silent)
      } catch {
        // The stop is armed; only the warning is lost.
      }
    }
  }
  timer = timers.setTimeout(tick, warnMs)
  return {
    saw(chunk) {
      if (done || !moved(typeof chunk === 'string' ? chunk : chunk.toString('utf8'))) return
      since = timers.now()
      // A new silence gets its own warning.
      warned = false
    },
    stop() {
      done = true
      if (timer !== null) timers.clearTimeout(timer)
    },
  }
}

/** How long a named agent may print nothing before it is taken to be stuck, unless told otherwise. */
export const IDLE_DEFAULT_MS = 30 * 60_000

/**
 * How long a run's agent may print nothing that shows progress, in ms, or 0 for no limit: `--idle-timeout`,
 * else MUSTER_IDLE_TIMEOUT, else 30 minutes for Claude Code and Codex, which print an event for every step
 * and whose own commands time out within 10 minutes, and no limit for any other command, whose habits
 * muster can't know. `0` or `off` turns it off. Only a run on this machine is watched.
 */
export function idleTimeout(flag: string | undefined, env: string | undefined, agent: Agent, where: string): number {
  const given = flag ?? env
  if (flag !== undefined && where !== 'local') throw misuse('unknown_flag', `--idle-timeout is for a run on this machine, and this run is on ${where}.`, 'Leave it out: a cloud run has --timeout.')
  if (where !== 'local') return 0
  if (given === undefined) return agent.name === 'claude' || agent.name === 'codex' ? IDLE_DEFAULT_MS : 0
  if (given === 'off' || given === '0') return 0
  const ms = duration(given, 'idle-timeout') * 1000
  if (ms < 1000) throw misuse('invalid_duration', '--idle-timeout is 1s or more, or off.')
  return ms
}

/** Says on the task's thread that its agent was stopped for printing nothing, and fails it with kind `idle_timeout`. */
export async function failIdle(team: Board, task: number, token: string, idleMs: number): Promise<void> {
  const minutes = idleMs >= 60_000 ? `${Math.round(idleMs / 60_000)}m` : `${Math.round(idleMs / 1000)}s`
  const reason = `the agent printed nothing for ${minutes}, so it was taken to be stuck and stopped`
  await team.reply({ to: task, text: `${reason} (idle_timeout). Its log is on the runner's machine.` }).catch(() => {})
  await team.taskFail({ id: task, token, reason, kind: 'idle_timeout' })
}
