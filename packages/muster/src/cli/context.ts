// What every command is run with, and the small plumbing the commands share: the terminal a command prints to
// (`Io`), the board it was given (`Run`), the flags the reading and writing commands take, and the helpers that
// print, filter and attach. It sits apart from main.ts so a file that only needs these types need not load all of it.
import { readFileSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import type { Filter } from '../core/reads.ts'
import { bounded } from '../backend/http.ts'
import { Failure, misuse } from '../failure.ts'
import { FAILING_PAUSE } from '../daemon/daemon.ts'
import { FillRefused, fillResults } from '../daemon/steps.ts'
import type { Board } from '../handle.ts'
import { duration, id, list, on, str, type Flags, type Parsed, type Spec } from './args.ts'
import { keepClaim, type Holder } from './claims.ts'
import type { Paint } from './colour.ts'
import type { ModulePath } from './module.ts'

export type Io = {
  out: (text: string) => void
  err: (text: string) => void
  stdin: () => string
  env: NodeJS.ProcessEnv
  /** Whether what is printed goes to a terminal, and so to a person and not a file. */
  tty?: boolean
  /** Whether stdout is coloured (`colourWanted`): bin.ts decides it, and nothing else sets it, so MCP output is plain. */
  colour?: boolean
  /** How `main` colours this command's lines; plain unless `colour` is set and the output isn't `--json`. */
  paint?: Paint
  /** Aborts when the process is told to stop, with the signal that said so. */
  stop: AbortSignal
}

/**
 * The board module a command runs with. `error` is set when it didn't load, and the command went on
 * without it (`mu serve` serves the board, `mu daemon status` says so): `team` is then not its board.
 */
export type Module = ModulePath & { error?: Failure }

export type Run = { team: Board; json: boolean; io: Io; now: () => number; paint: Paint; module?: Module }

/** An argument as a shell takes it, quoted only when it has to be. */
export const shell = (arg: string) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`)

export function textOf(parsed: Parsed, at: number, io: Io): string {
  const file = str(parsed.flags, 'file')
  if (file !== undefined) return file === '-' ? io.stdin() : readFileSync(file, 'utf8')
  const text = parsed.positionals[at]
  if (text === undefined) throw misuse('empty_text', 'Give the text, or --file <path>.')
  return text === '-' ? io.stdin() : text
}

const TYPES: Record<string, string> = { txt: 'text/plain', md: 'text/markdown', json: 'application/json', log: 'text/plain', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', pdf: 'application/pdf', html: 'text/html', csv: 'text/csv', zip: 'application/zip', gz: 'application/gzip' }
const FILE_MAX = 25 * 1024 * 1024

/** Stores the files a message carries, through the board, and returns their records. */
export async function attach(run: Run, paths: string[]) {
  if (paths.length === 0) return {}
  if (paths.length > 10) throw new Failure('too_many_attachments', 'A message carries at most 10 files.', { hint: 'Attach the rest in another reply.' })
  const attachments = []
  for (const path of paths) {
    let size: number
    try {
      size = statSync(path).size
    } catch {
      throw misuse('no_such_file', `No file at ${path}.`)
    }
    const name = basename(path)
    if (size > FILE_MAX) throw new Failure('file_too_large', `${name} is over 25 MB.`, { hint: 'Compress it, or link to it.' })
    attachments.push(await run.team.filePut({ name, type: TYPES[name.split('.').pop()!.toLowerCase()] ?? 'application/octet-stream', data: readFileSync(path).toString('base64') }))
  }
  return { attachments }
}

export const print = (run: Run, value: unknown, text: () => string): void => {
  run.io.out(run.json ? JSON.stringify(value, null, 2) : text())
}

export const filterOf = (parsed: Parsed, channelAt: number): Filter => {
  const filter: Filter = {}
  const channel = parsed.positionals[channelAt]
  if (channel !== undefined) filter.channel = channel
  const re = str(parsed.flags, 're')
  if (re !== undefined) filter.re = id(re)
  const labels = list(parsed.flags, 'label')
  if (labels.length) filter.labels = labels
  for (const key of ['by', 'mentions', 'text', 'for'] as const) {
    const value = str(parsed.flags, key)
    if (value !== undefined) filter[key] = value
  }
  const types = list(parsed.flags, 'type')
  if (types.length) filter.types = types
  if (on(parsed.flags, 'root')) filter.root = true
  const kinds = list(parsed.flags, 'kind')
  if (kinds.length) filter.kinds = kinds
  return filter
}

export const FEED: Spec = { value: ['re', 'by', 'mentions', 'text', 'for', 'after', 'timeout', 'last'], many: ['label', 'type', 'kind'], bool: ['root'] }

/** A command, and how it is run. One with `board: false` reads nothing of a board's, and runs with none opened. */
export type Command = { spec: Spec; board?: false; run: (run: Run, parsed: Parsed) => Promise<number | void> }

/** The board a command that opens none is given: it has no reason to touch it. */
export const NO_BOARD = new Proxy({} as Board, {
  get(_, key) {
    throw new Error(`This command opens no board, and read its ${String(key)}.`)
  },
})

export const WRITE: Spec = { value: ['file', 'idempotency-key', 'after', 'if-revision'], many: ['label', 'attach'], bool: ['no-sync'] }

export const key = (flags: Flags) => {
  const value = str(flags, 'idempotency-key')
  return value === undefined ? {} : { idempotencyKey: value }
}

export const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve()
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done)
  })

export const stopCode = (signal: AbortSignal) => (signal.reason === 'SIGTERM' ? 143 : 130)

/**
 * Fills a workflow task's `{steps.<key>.result}` once it is claimed, before any agent reads it. A task
 * whose text was changed since the daemon made it is held (`workflow.edited`) for a person to read; one this
 * caller can't fill, or whose filled text the board won't take (too long, say), fails with why. Either way
 * no agent works it, and why is returned. When the board couldn't answer (out of reach, busy, a token that
 * ran out) the claim is given back and the error thrown: the task is taken again later. Null when all is well.
 */
export async function filled(run: Run, task: number, owner: string, token: string, team: Board = run.team): Promise<string | null> {
  try {
    await fillResults(run.team, task, owner)
    return null
  } catch (error) {
    if (!(error instanceof Failure) || RELEASE_ON.has(error.reason)) {
      await team.taskRelease({ id: task, token }).catch(() => {})
      throw error
    }
    if (error instanceof FillRefused && error.why === 'edited') {
      await team.taskBlock({ id: task, token, kind: 'workflow.edited', reason: error.message })
      return error.message
    }
    const reason = `couldn't quote the earlier steps' results into it: ${error.message}`
    await team.taskFail({ id: task, token, reason })
    return reason
  }
}

/** What the board says when it couldn't answer, rather than answering no: a task claimed meanwhile is given back, not failed. */
const RELEASE_ON = new Set(['network_error', 'busy', 'bad_answer', 'unauthorized', 'internal'])

/** Failures that mean the board is out of reach for now, not that anything is wrong with this daemon. */
export const UNREACHABLE = new Set(['network_error', 'bad_answer'])

/**
 * Rides out a board that is out of reach for now, for a command that waits: a gateway's 502 or a dropped
 * connection isn't an answer, so the poll goes again after a pause that doubles, as the daemon's does.
 * Only once the command has reached the board (`ok`): a board out of reach from the start is said at
 * once, as any command says it. `failed` rethrows what isn't an outage, and an outage whose next try
 * would come after the deadline, so the command says what went wrong rather than that nothing came.
 * With no deadline it waits for as long as the command runs. A stop ends the pause at once, and
 * `failed` returns: the caller checks the stop and exits as stopped.
 */
export function outages(run: Run, deadline?: number) {
  let failing = 0
  let reached = false
  return {
    ok() {
      reached = true
      failing = 0
    },
    async failed(error: unknown): Promise<void> {
      if (run.io.stop.aborted) return
      if (!reached || !(error instanceof Failure) || !UNREACHABLE.has(error.reason)) throw error
      const pause = Math.min(FAILING_PAUSE, 500 * 2 ** failing++)
      if (deadline !== undefined && Date.now() + pause >= deadline) throw error
      // Said on the first failure and then less and less often, as the daemon does; a --json run's stderr is kept for its one document.
      if (!run.json && (failing & (failing - 1)) === 0) run.io.err(`error     ${error.message} Trying again.${failing > 1 ? `  (${failing} tries in a row)` : ''}`)
      await sleep(pause, run.io.stop)
    },
  }
}

/** How long telling the board a wait opened or closed may take: past this, the request is ended and the wait goes on. */
const PRESENCE_WAIT = 2000

/**
 * Runs `wait`, a command that waits up to `ms` for something on the board, and tells the board it is listening: that a
 * wait is open before, and that it closed after, however it ends. What `mu actors` shows as `listening`. Neither is let
 * fail or hold up the command: an older board has no such route, a sandbox may refuse it, and a wait that is stopped
 * before it says it closed reads as closed once its time is up.
 */
export async function listening<T>(run: Run, ms: number, wait: () => Promise<T>): Promise<T> {
  const say = async (waiting: number | null) => {
    try {
      await bounded(AbortSignal.timeout(PRESENCE_WAIT), () => run.team.presence({ waiting }))
    } catch {
      // Unsaid: see above.
    }
  }
  await say(Math.ceil(ms / 1000))
  try {
    return await wait()
  } finally {
    await say(null)
  }
}

export const lease = (flags: Flags) => {
  const value = str(flags, 'lease')
  return value === undefined ? {} : { lease: duration(value, 'lease') }
}

/**
 * A claim token the caller chose, from the environment and never from a flag, where any user on the
 * machine could read it. A run that can't keep a token between its processes derives the same one in
 * each: it claims under it, and settles with it wherever it next runs.
 */
export const chosenClaim = (run: Run) => run.io.env.MUSTER_CLAIM_TOKEN || undefined

/** Keeps a claim for the commands that follow. With a chosen token the store is a convenience, so a host with nowhere to write still claims. */
export function keep(run: Run, me: Holder, task: number, claim: { token: string; until: string }) {
  try {
    keepClaim(me, task, claim)
  } catch (error) {
    if (chosenClaim(run) === undefined) throw error
  }
}

/** `--by` narrows which ready task is taken. A task named by its ID is that task, whoever made it, so --by there would be ignored: it is refused. */
export function refuseByWithoutReady(parsed: Parsed) {
  if (str(parsed.flags, 'by') !== undefined && str(parsed.flags, 'ready') === undefined) {
    throw misuse('invalid_by', '--by narrows which ready task you take: use it with --ready <channel>.', 'A task named by its ID is that task, whoever made it: leave --by out.')
  }
}

/**
 * The commands table, joined from the tables the command files hold, in the order given. A name two of them both give would
 * let one command quietly stand in for another, so it is refused when the CLI loads.
 */
export function joined(...tables: Record<string, Command>[]): Record<string, Command> {
  const all: Record<string, Command> = {}
  for (const table of tables) {
    for (const [name, command] of Object.entries(table)) {
      if (Object.hasOwn(all, name)) throw new Error(`Two commands are named ${name}.`)
      all[name] = command
    }
  }
  return all
}
