import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, isAbsolute, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomBytes } from 'node:crypto'
import { afterAll } from 'vitest'
import { board, file, http, listen, mint, type Board, type BoardOptions } from '../src/index.ts'

/** A clock a test moves by hand. */
export function clock(start = '2026-01-01T00:00:00.000Z') {
  let now = Date.parse(start)
  return {
    now: () => new Date(now),
    advance(ms: number) {
      now += ms
    },
  }
}

export const tempDir = () => mkdtempSync(join(tmpdir(), 'muster-test-'))

/**
 * A folder in `dir` for an agent to work in. `cli` keeps the config folder in `dir`, and a confined run refuses a working folder
 * that holds it (`cwd_holds_config`), so `dir` itself won't do.
 */
export function workFolder(dir: string): string {
  const work = join(dir, 'work')
  mkdirSync(work, { recursive: true })
  return work
}

/**
 * Windows, where some of what muster does elsewhere isn't there: a signal one process sends another (a
 * kill there ends the process at once, so it can't exit cleanly), Unix file modes, `mkfifo`, and running
 * a `#!/bin/sh` script by its path. A test that rests on one of those skips there, and says which.
 */
export const WINDOWS = process.platform === 'win32'

/** What a process told to stop with SIGTERM exits with: 0 when it stops cleanly, nothing on Windows, where it is ended at once. */
export const STOPPED = WINDOWS ? null : 0

/**
 * This machine's PATH, its absolute entries only: a confined agent's `mu run` refuses a relative or empty one (`path_relative`), so
 * one on a developer's PATH (`./node_modules/.bin`, a stray `:`) would fail tests that are about something else. Nor one with a
 * `..` after a part that isn't there, which `board_folder_unsafe` can't judge. Nor one in the folder the tests run in, where `cli`
 * runs `mu` unless told otherwise, such as the node_modules/.bin the test runner puts on PATH: a sandboxed agent's PATH leaves
 * those out (`runFolder`).
 */
const judged = (entry: string) => entry.split(WINDOWS ? /[\\/]/ : '/').every((part, i, parts) => part !== '..' || existsSync(parts.slice(0, i).join('/') || '/'))
const inRunFolder = (entry: string) => entry === process.cwd() || entry.startsWith(`${process.cwd()}${sep}`)
export const ABSOLUTE_PATH = (process.env.PATH ?? '')
  .split(delimiter)
  .filter((entry) => isAbsolute(entry) && judged(entry) && !inRunFolder(entry))
  .join(delimiter)

/** Which backend the suite runs on: the file in this process, or the same board behind `mu serve`. */
export const HTTP = process.env.MUSTER_BACKEND === 'http'
const closers: (() => Promise<void>)[] = []
afterAll(async () => {
  await Promise.all(closers.splice(0).map((close) => close()))
})

/**
 * A board in memory, as Ada, on a clock the test holds. With MUSTER_BACKEND=http the same board is
 * reached through a server and tokens, so one suite checks both backends.
 */
export function memoryBoard(options: BoardOptions = {}) {
  const time = clock()
  const alive = new Set<string>()
  const backend = file({ memory: true, principal: 'local:user:ada', now: time.now, alive: (pid, start) => alive.has(`${pid}@${start}`), ...options })
  if (!HTTP) {
    /** The same board as another principal: someone who isn't its owner. */
    const as = (principal: string): Board => board({ backend: { ...backend, self: async (profile) => ({ principal, profile }) } })
    return { team: board({ backend }), time, alive, as }
  }
  const key = randomBytes(32)
  const serving = listen({ backend, key, now: () => time.now().getTime() })
  closers.push(async () => (await serving).close())
  const url = serving.then((server) => server.url)
  const token = (principal: string) => mint(key, { sub: principal, profile: null, exp: Math.floor(time.now().getTime() / 1000) + 10 * 365 * 86_400 })
  const as = (principal: string): Board => board({ backend: http({ url, token: token(principal) }) })
  const team = as('local:user:ada')
  // The ticker is the server's own: tests that send what is due call the board behind it.
  ;(team as { scheduleTick: unknown }).scheduleTick = () => backend.scheduleTick({ principal: 'board', profile: null })
  return { team, time, alive, as }
}

export const BIN = fileURLToPath(new URL('../src/cli/bin.ts', import.meta.url))

/**
 * What a child process needs beside PATH on Windows to start at all (its system folder, temporary folders,
 * how a name finds an .exe or .cmd, where programs install, so a task's check finds Git's sh), with the test's folder as its home, as HOME is elsewhere. Nothing elsewhere.
 */
export function systemEnv(home: string): Record<string, string> {
  if (process.platform !== 'win32') return {}
  const env: Record<string, string> = { USERPROFILE: home }
  for (const name of ['SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP', 'ProgramFiles', 'ProgramW6432']) if (process.env[name] !== undefined) env[name] = process.env[name]!
  return env
}

export type Ran = { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }

/** Runs the CLI from source as a subprocess, on a board and a config folder of the test's own; in `cwd`, when given. A variable set to undefined is left out. */
export function cli(dir: string, args: string[], options: { input?: string; env?: Record<string, string | undefined>; timeout?: number; cwd?: string } = {}): Promise<Ran> {
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      [BIN, ...args],
      { env: { ...systemEnv(dir), PATH: ABSOLUTE_PATH, HOME: dir, MUSTER_DIR: join(dir, 'board'), MUSTER_CONFIG: join(dir, 'config'), USER: 'ada', LOGNAME: 'ada', ...options.env }, ...(options.timeout ? { timeout: options.timeout, killSignal: 'SIGKILL' as const } : {}), ...(options.cwd ? { cwd: options.cwd } : {}) },
      (error, stdout, stderr) => {
        const failed = error as (Error & { code?: number | string; signal?: NodeJS.Signals }) | null
        resolve({ code: failed ? (typeof failed.code === 'number' ? failed.code : null) : 0, signal: failed?.signal ?? null, stdout, stderr })
      },
    )
    if (options.input !== undefined) child.stdin?.end(options.input)
  })
}

/** Starts the CLI and leaves it running, for commands that wait. */
export function cliStart(dir: string, args: string[], extra: Record<string, string> = {}, options: { cwd?: string } = {}) {
  const child = spawn(process.execPath, [BIN, ...args], {
    env: { ...systemEnv(dir), PATH: ABSOLUTE_PATH, HOME: dir, MUSTER_DIR: join(dir, 'board'), MUSTER_CONFIG: join(dir, 'config'), USER: 'ada', LOGNAME: 'ada', ...extra },
    stdio: ['ignore', 'pipe', 'pipe'],
    ...(options.cwd ? { cwd: options.cwd } : {}),
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => (stdout += chunk))
  child.stderr.on('data', (chunk) => (stderr += chunk))
  const done = new Promise<Ran>((resolve) => child.on('exit', (code, signal) => resolve({ code, signal, stdout, stderr })))
  return { child, done, output: () => stdout, errors: () => stderr }
}

/**
 * What a process printed once `pattern` matches it, read as it arrives: no polling, and no time limit but the
 * test's own. Patterns end in a newline, so a line split between two chunks is never read half-written. A
 * process that exits first fails the wait with what it printed.
 */
export function printed(started: ReturnType<typeof cliStart>, stream: 'stdout' | 'stderr', pattern: RegExp): Promise<RegExpExecArray> {
  return new Promise((resolve, reject) => {
    const text = () => (stream === 'stdout' ? started.output() : started.errors())
    const look = () => {
      const found = pattern.exec(text())
      if (!found) return
      started.child[stream].off('data', look)
      resolve(found)
    }
    // Added after cliStart's own listener, so text() already holds each chunk this one is told about.
    started.child[stream].on('data', look)
    look()
    void started.done.then((ran) => reject(new Error(`exited (${ran.code ?? ran.signal}) before printing ${pattern}:\n${ran.stdout}${ran.stderr}`)))
  })
}

export const reason = async (run: Promise<unknown>): Promise<string> => {
  try {
    await run
  } catch (error) {
    return (error as { reason?: string }).reason ?? `threw: ${String(error)}`
  }
  return 'did not fail'
}

export type { Board }

/**
 * A request body as a platform got it, less the marker the board puts on what it sends (an HTML comment on
 * GitHub, Slack metadata, an ID it chose on Linear), for tests about what else the body says. The marker
 * has tests of its own.
 */
export function unmarked<T>(body: T): T {
  const strip = (value: unknown): unknown => {
    if (typeof value === 'string') return value.replace(/\n\n<!-- muster:[0-9a-f-]{36} -->$/, '')
    if (Array.isArray(value)) return value.map(strip)
    if (!value || typeof value !== 'object' || Buffer.isBuffer(value)) return value
    const out: Record<string, unknown> = {}
    for (const [key, each] of Object.entries(value)) {
      if (key === 'metadata' && (each as { event_type?: string })?.event_type === 'muster_message') continue
      if (key === 'id' && typeof each === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(each) && ('body' in value || 'title' in value)) continue
      out[key] = strip(each)
    }
    return out
  }
  return strip(body) as T
}
