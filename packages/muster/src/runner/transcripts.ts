import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, writeFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import { Failure, misuse } from '../failure.ts'
import type { ModelUsage } from '../model.ts'
import { AGENTS } from './agents.ts'
import { boardMark } from './worktrees.ts'

/**
 * A run's log, as `mu run` keeps it on the machine that ran it: a folder `<task>-<ms it started>` under the
 * runs folder, holding `stdout.log`, `stderr.log`, and `run.json`, which says which board and task the run was
 * for and which agent ran. The runs folder is every board's, so a log is read only when its `run.json` names
 * the board asked about: a task 5 on another board is not this one's.
 */
const META = 'run.json'
/** A run's folder, as `mu run` names it: the task's ID and the millisecond it started. */
const FOLDER = /^([1-9][0-9]*)-([0-9]{13})$/
/** The most of `run.json` that is read: it holds three short values. */
const META_MAX = 4096

export type RunLog = {
  /** Which run, counted back from the latest, which is 1. */
  run: number
  started: string
  agent: string | null
  /** The size of what the agent printed to stdout, in bytes. */
  bytes: number
}

export type Transcript = RunLog & {
  /** How many runs of the task are logged here. */
  runs: number
  /** What the agent printed, or its end when `limit` cut it: from the first whole line within the limit. */
  stdout: string
  stderr: string
  /** Whether the start of stdout or stderr was left out. */
  cut: boolean
  /** The models the log says answered, the one that used the most tokens first: none for an agent that names none. */
  models: ModelUsage[]
}

/** Makes the folder a run's log goes in, owner only, and says in it which board, task and agent it is for. */
export function runLogFolder(runs: string, run: { task: number; board: string; agent: string }, now: number = Date.now()): string {
  mkdirSync(runs, { recursive: true, mode: 0o700 })
  const folder = join(runs, `${run.task}-${now}`)
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  writeFileSync(join(folder, META), JSON.stringify({ board: boardMark(run.board), task: run.task, agent: run.agent }), { mode: 0o600 })
  return folder
}

const uid = () => (typeof process.getuid === 'function' ? process.getuid() : null)

/**
 * The end of a file in a run's folder, at most `limit` bytes, or null. It is opened without following a link,
 * and read only if it is a plain file this user owns that resolves inside the runs folder.
 */
function readEnd(root: string, path: string, limit?: number): { text: string; size: number; cut: boolean } | null {
  let fd: number
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch {
    return null
  }
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || (uid() !== null && stat.uid !== uid())) return null
    if (!realpathSync(path).startsWith(root + sep)) return null
    const start = limit === undefined ? 0 : Math.max(0, stat.size - limit)
    const buffer = Buffer.alloc(stat.size - start)
    let read = 0
    while (read < buffer.length) {
      const got = readSync(fd, buffer, read, buffer.length - read, start + read)
      if (got === 0) break
      read += got
    }
    const text = buffer.subarray(0, read).toString('utf8')
    // Cut, it starts at its first whole line, so neither a line nor a character is shown in part.
    return start > 0 ? { text: text.slice(text.indexOf('\n') + 1), size: stat.size, cut: true } : { text, size: stat.size, cut: false }
  } catch {
    return null
  } finally {
    closeSync(fd)
  }
}

/** The task's ID, as a whole number, or misuse: nothing else is ever made into a path. */
function taskId(task: unknown): number {
  if (typeof task !== 'number' || !Number.isSafeInteger(task) || task < 1) throw misuse('invalid_id', `"${String(task)}" isn't a task ID.`)
  return task
}

/** The runs of a task on a board that are logged in `runs` on this machine, the latest first. */
export function runLogs(runs: string, request: { board: string; task: number }): (RunLog & { folder: string })[] {
  const task = taskId(request.task)
  let root: string
  let names: string[]
  try {
    root = realpathSync(runs)
    names = readdirSync(root)
  } catch {
    return []
  }
  const mark = boardMark(request.board)
  const found: { folder: string; at: number; agent: string | null; bytes: number }[] = []
  for (const name of names) {
    const match = FOLDER.exec(name)
    if (!match || Number(match[1]) !== task) continue
    const folder = join(root, name)
    try {
      // A link is never followed out of the runs folder, nor a folder another user made.
      const stat = lstatSync(folder)
      if (!stat.isDirectory() || (uid() !== null && stat.uid !== uid())) continue
    } catch {
      continue
    }
    const meta = readEnd(root, join(folder, META), META_MAX)
    if (!meta || meta.cut) continue
    let said: { board?: unknown; task?: unknown; agent?: unknown }
    try {
      said = JSON.parse(meta.text) as typeof said
    } catch {
      continue
    }
    if (said.board !== mark || said.task !== task) continue
    let bytes = 0
    try {
      const out = lstatSync(join(folder, 'stdout.log'))
      bytes = out.isFile() ? out.size : 0
    } catch {
      // No output: a run that never started.
    }
    found.push({ folder, at: Number(match[2]), agent: typeof said.agent === 'string' ? said.agent : null, bytes })
  }
  return found
    .sort((a, b) => b.at - a.at)
    .map((log, index) => ({ run: index + 1, started: new Date(log.at).toISOString(), agent: log.agent, bytes: log.bytes, folder: log.folder }))
}

/** What `mu run log` says when this machine has no log of the run asked for. */
export function noRunLog(task: number, kept: number, run: number): Failure {
  if (kept === 0) {
    return new Failure('no_run_log', `This machine has no log of a run of task ${task}.`, {
      hint: 'A run is logged on the machine that ran it, and kept 30 days: another machine ran it, or it was removed. A log from before muster noted its board isn\'t read.',
    })
  }
  return new Failure('no_run_log', `This machine has ${kept === 1 ? 'one run' : `${kept} runs`} of task ${task} logged, not a run ${run}.`, { next: [`mu run log ${task} --list`] })
}

/**
 * The log of one run of a task, `run` counted back from the latest (1), with at most `limit` bytes of its
 * stdout and of its stderr, from their ends. Null when this machine has none for that board.
 */
export function readRunLog(runs: string, request: { board: string; task: number; run?: number; limit?: number }): Transcript | null {
  const logs = runLogs(runs, request)
  const run = request.run ?? 1
  const log = Number.isSafeInteger(run) && run >= 1 ? logs[run - 1] : undefined
  if (!log) return null
  let root: string
  try {
    root = realpathSync(runs)
  } catch {
    return null
  }
  const out = readEnd(root, join(log.folder, 'stdout.log'), request.limit)
  const err = readEnd(root, join(log.folder, 'stderr.log'), request.limit)
  const agent = log.agent !== null && Object.hasOwn(AGENTS, log.agent) ? AGENTS[log.agent]! : null
  const { folder: _folder, ...shown } = log
  return {
    ...shown,
    runs: logs.length,
    stdout: out?.text ?? '',
    stderr: err?.text ?? '',
    cut: Boolean(out?.cut || err?.cut),
    models: agent?.parse(out?.text ?? '').models ?? [],
  }
}
