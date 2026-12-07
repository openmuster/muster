import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Failure } from '../failure.ts'
import { signingOff, type SandboxPlan } from './sandbox.ts'
import type { Agent, ExitKind, Parsed, PermissionMode } from './agents.ts'
import { idleWatch } from './idle.ts'
import { agentLogs } from './logs.ts'
import { WINDOWS_ENV } from '../process.ts'
import { agentProgram, type ProgramRefusal } from './program.ts'
import { addWorktree } from './worktrees.ts'

export type RunRequest = {
  agent: Agent
  /** What the agent is told. A pointer to the task, never its content. */
  prompt: string
  /** Where it works. */
  cwd: string
  /** Makes `cwd` a git worktree of this repository on a new branch, when it doesn't exist yet. */
  worktree?: { repo: string; branch: string; from?: string }
  /** What the agent's environment carries, beside PATH, HOME and what the agent itself names. */
  env?: Record<string, string>
  /** Names to pass through from this process's environment. Nothing else is inherited. */
  envAllow?: string[]
  permissionMode?: PermissionMode
  /** Folders beside `cwd` the agent must be able to write: the board's, so its own `mu` commands work in a sandbox. */
  writable?: string[]
  /** What a `sandboxed` run is allowed; its `env` is added to the agent's environment. */
  sandbox?: SandboxPlan
  /** Load the person's whole agent setup instead of the lean one. */
  full?: boolean
  model?: string
  resume?: string
  /** Where its output is kept. */
  logDir: string
  /** Stops it after this long. */
  timeoutMs?: number
  /** Stops it once it has printed nothing that shows progress for this long (see idle.ts), after `onIdleWarning` at 80%. */
  idleMs?: number
  onIdleWarning?: (silentMs: number) => void
  signal?: AbortSignal
  /** How long it gets between being asked to stop and being killed. */
  graceMs?: number
  /** Removes the logs of earlier runs kept beside this one's (folders named `<task>-<time>`) once they are older than this. Left out, nothing is removed. */
  keepLogsMs?: number
  now?: () => number
}

/** How long `mu run` keeps a run's log: it is the agent's whole transcript, with whatever it read. */
export const KEEP_LOGS_MS = 30 * 86_400_000

/** Removes the logs of runs older than `keepMs` from the folder runs are kept in. Only folders named as a run's are touched. */
function pruneLogs(runs: string, keepMs: number, now: number) {
  let names: string[] = []
  try {
    names = readdirSync(runs)
  } catch {
    return
  }
  for (const name of names) {
    // A task's ID and the millisecond it started, as mu run names them: nothing else is touched.
    if (!/^\d+-\d{13}$/.test(name)) continue
    try {
      if (statSync(join(runs, name)).mtimeMs < now - keepMs) rmSync(join(runs, name), { recursive: true, force: true })
    } catch {
      // Gone already, or not ours to remove.
    }
  }
}

export type RunResult = { kind: ExitKind; code: number | null; signal: NodeJS.Signals | null; parsed: Parsed; stdoutPath: string; stderrPath: string; pid: number; notStarted?: boolean; refused?: ProgramRefusal }

// DO_NOT_TRACK is the opt-out every tool is asked to honour: an agent started here keeps it.
const ALWAYS = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TMPDIR', 'TERM', 'DO_NOT_TRACK']

/**
 * The environment an agent starts with: built from nothing, then PATH and HOME, what the agent itself
 * needs, and what the caller allows by name. Secrets in this process's environment don't reach it by
 * accident, and no marker makes it think it runs inside another agent.
 */
export function agentEnv(agent: Agent, request: Pick<RunRequest, 'env' | 'envAllow'>, from: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {}
  for (const name of [...ALWAYS, ...(process.platform === 'win32' ? WINDOWS_ENV : []), ...agent.envKeys, ...(request.envAllow ?? [])]) {
    const value = from[name]
    if (value !== undefined) env[name] = value
  }
  return { ...env, ...request.env }
}

/** What a sandboxed agent's environment holds: the plan's and its PATH, then signing turned off on top of the whole. */
const sandboxEnv = (env: Record<string, string>, plan: SandboxPlan) => {
  // NODE_OPTIONS is the one the plan adds to rather than replaces: the run's own may carry flags it needs.
  const all: Record<string, string> = { ...env, ...plan.env, ...(env.NODE_OPTIONS && plan.env.NODE_OPTIONS ? { NODE_OPTIONS: `${env.NODE_OPTIONS} ${plan.env.NODE_OPTIONS}` } : {}), PATH: plan.path }
  // An empty PATH would name the folder a program runs from, the agent's own: none is left to the system's default.
  if (!plan.path) delete all.PATH
  return { ...all, ...signingOff(all) }
}

export function ensureWorktree(cwd: string, worktree: NonNullable<RunRequest['worktree']>, also: string[] = []) {
  if (existsSync(join(cwd, '.git'))) return
  mkdirSync(dirname(cwd), { recursive: true })
  // git by its absolute path, as worktrees.ts runs it: Windows would look for a bare `git` in this process's folder first, which can be
  // the agent's, as can `also`.
  addWorktree(worktree.repo, worktree.branch, cwd, worktree.from, also)
}

/** A run whose agent is never started, as its program would come from where the agent could have put it: the log says why. */
function notStarted(refused: ProgramRefusal, stdoutPath: string, stderrPath: string, logs: ReturnType<typeof agentLogs>): ReturnType<typeof runLocal> {
  const done = logs.closed().then((): RunResult => {
    writeFileSync(stderrPath, `${refused.message}\n`)
    return { kind: 'crash', code: null, signal: null, parsed: { terminal: false, error: refused.message }, stdoutPath, stderrPath, pid: 0, notStarted: true, refused }
  })
  return { pid: 0, done, stop: () => {} }
}

/** Runs an agent to its end in its own process group, and says how it ended. */
export function runLocal(request: RunRequest): { pid: number; done: Promise<RunResult>; stop(now?: boolean): void } {
  const sandboxed = request.permissionMode === 'sandboxed'
  if (sandboxed && !request.agent.sandboxes) throw new Failure('sandbox_unsupported', `${request.agent.name} can't run sandboxed: muster only knows how to confine Claude Code and Codex.`, { hint: 'Run it with the default permissions, or pick one of those agents.' })
  if (sandboxed && !request.sandbox) throw new Failure('sandbox_unsupported', 'A sandboxed run needs a sandbox plan.')
  // `mu run` makes it before this (`how.folders`); a caller that didn't gets one made passing over the folders the agent may write.
  if (request.worktree) ensureWorktree(request.cwd, request.worktree, request.writable)
  if (request.keepLogsMs !== undefined) pruneLogs(dirname(request.logDir), request.keepLogsMs, (request.now ?? Date.now)())
  // A log is everything the agent printed, and so everything it read: its owner's alone, whatever the folder above allows.
  mkdirSync(request.logDir, { recursive: true, mode: 0o700 })
  chmodSync(request.logDir, 0o700)
  const stdoutPath = join(request.logDir, 'stdout.log')
  const stderrPath = join(request.logDir, 'stderr.log')
  const logs = agentLogs(stdoutPath, stderrPath)
  const { bin, args } = request.agent.command({ permissionMode: request.permissionMode ?? 'safe', ...(request.full ? { full: true } : {}), ...(request.writable ? { writable: request.writable } : {}), ...(request.sandbox ? { sandbox: request.sandbox } : {}), ...(request.resume ? { resume: request.resume } : {}), ...(request.model ? { model: request.model } : {}) })
  // By its absolute path from this process's PATH, or a sandboxed agent's own, never from a folder the agent can write: see program.ts.
  const program = agentProgram(request.agent.name, bin, [request.cwd, ...(request.writable ?? [])], sandboxed ? request.sandbox!.path : undefined)
  if ('refused' in program) return notStarted(program.refused, stdoutPath, stderrPath, logs)
  const child = spawn(program.path, args, { cwd: request.cwd, env: sandboxed ? sandboxEnv(agentEnv(request.agent, request), request.sandbox!) : agentEnv(request.agent, request), stdio: 'pipe', detached: true })
  logs.attach(child)
  child.stdin!.on('error', () => {})
  child.stdin!.end(request.prompt)

  let timedOut = false
  let stopped = false
  const killGroup = (signal: NodeJS.Signals) => {
    try {
      process.kill(-child.pid!, signal)
    } catch {
      child.kill(signal)
    }
  }
  // Stopped, an agent gets `graceMs` after SIGTERM before SIGKILL; stopped `now`, it gets SIGKILL at once, as for a planted file.
  let killed = false
  const stop = (now = false) => {
    if (now) {
      if (killed) return
      killed = stopped = true
      killGroup('SIGKILL')
      return
    }
    if (stopped) return
    stopped = true
    killGroup('SIGTERM')
    setTimeout(() => killGroup('SIGKILL'), request.graceMs ?? 5000).unref()
  }
  const aborted = () => stop()
  const timer = request.timeoutMs ? setTimeout(() => ((timedOut = true), stop()), request.timeoutMs) : null
  let idledOut = false
  const idle = request.idleMs ? idleWatch({ idleMs: request.idleMs, onWarn: (silent) => request.onIdleWarning?.(silent), onIdle: () => ((idledOut = true), stop()) }) : null
  if (idle) for (const stream of [child.stdout, child.stderr]) stream?.on('data', (chunk: Buffer) => idle.saw(chunk))
  request.signal?.addEventListener('abort', aborted)

  const done = new Promise<RunResult>((resolve) => {
    const finish = async (code: number | null, signal: NodeJS.Signals | null, failedToStart = false) => {
      if (timer) clearTimeout(timer)
      idle?.stop()
      request.signal?.removeEventListener('abort', aborted)
      // Whatever it started goes with it.
      if (!failedToStart) killGroup('SIGKILL')
      // The log is read once all the agent printed is in it.
      await logs.closed()
      const read = (path: string) => {
        try {
          return readFileSync(path, 'utf8')
        } catch {
          return ''
        }
      }
      const parsed = request.agent.parse(read(stdoutPath))
      const kind: ExitKind = failedToStart ? 'crash' : timedOut ? 'timeout' : idledOut ? 'idle_timeout' : stopped ? 'stopped' : request.agent.classify({ code, signal, parsed, stderr: read(stderrPath).slice(-4000) })
      resolve({ kind, code, signal, parsed, stdoutPath, stderrPath, pid: child.pid ?? 0, ...(failedToStart ? { notStarted: true } : {}) })
    }
    child.on('error', () => finish(null, null, true))
    child.on('exit', (code, signal) => finish(code, signal))
  })
  return { pid: child.pid ?? 0, done, stop }
}
