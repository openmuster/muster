import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { Failure } from '../failure.ts'
import { watcherEnv } from '../watch/command.ts'
import { jittered } from './rate.ts'
import type { CheckedExec, SourceApi, SourceItem } from './source.ts'

/**
 * `source.exec()`: a command run every so often, each line it prints an item. What it printed on the last good
 * look is its cursor, kept on the board, so a line is new when the look before didn't have it, and the first
 * look ever, or the first after its command changed, is the baseline and writes nothing.
 */

/** The most one run may print. More is a failed look, never a cut one: a line cut off would come back as new. */
export const OUTPUT_MAX = 1024 * 1024
/** The most lines one look may have: what it saw is its cursor, and a cursor is kept small. */
export const LINES_MAX = 5000
/** The longest title a plain line gives: a longer line is the body too. */
const TITLE_MAX = 200
/** How long a run told to stop has before it is killed. */
const GRACE = 5000
/** How much of what a failed run wrote to stderr is said in the log. */
const ERR_KEPT = 400

/** What an exec source keeps between looks: which command it ran, and the keys of what that printed, hashed. */
type Cursor = { run: string; keys: string[] }

const hash = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 32)
/** The command a cursor was made by: a cursor made by another one is no baseline for this one. */
export const runPrint = (run: readonly string[]) => hash(JSON.stringify(run))

/** A failure with a short code, which its `source.failing` event says: `start`, `timeout`, `output`, `lines` or `exit`. */
const failed = (code: string, message: string) => Object.assign(new Error(message), { code })

/** A sleep that `signal` cuts short. */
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

/** The command started in a process group of its own, and what stops that group: SIGTERM, then SIGKILL after a grace. */
function started(spec: Pick<CheckedExec, 'name' | 'run' | 'env'>) {
  const child = spawn(spec.run[0]!, spec.run.slice(1), { env: watcherEnv({ MUSTER_SOURCE: spec.name }, spec.env), stdio: ['ignore', 'pipe', 'pipe'], detached: true })
  const group = (name: NodeJS.Signals) => {
    try {
      // Windows has no process groups: there the command itself is killed.
      if (process.platform === 'win32') child.kill(name)
      else if (child.pid !== undefined) process.kill(-child.pid, name)
    } catch {
      // Gone already.
    }
  }
  const kill = () => {
    group('SIGTERM')
    setTimeout(() => group('SIGKILL'), GRACE).unref()
  }
  return { child, kill }
}

/**
 * Runs the command once, in a process group of its own, and answers with what it printed. A run that exits with
 * anything but 0, prints more than `OUTPUT_MAX`, or is still going at `timeout` is a failure. Null when `signal`
 * stopped it: there is nothing to look at.
 */
export function runOnce(spec: Pick<CheckedExec, 'name' | 'run' | 'timeout' | 'env'>, signal: AbortSignal): Promise<string | null> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return resolve(null)
    const out: Buffer[] = []
    let size = 0
    let err = ''
    let why: string | null = null
    let settled = false
    const { child, kill } = started(spec)
    const stop = (reason: string | null) => {
      if (why === null) why = reason
      kill()
    }
    const onAbort = () => stop('stopped')
    const timer = setTimeout(() => stop(`took longer than ${Math.round(spec.timeout / 1000)}s, and was stopped`), spec.timeout)
    signal.addEventListener('abort', onAbort, { once: true })
    const settle = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      fn()
    }
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > OUTPUT_MAX) return stop(`printed more than ${OUTPUT_MAX / 1024 / 1024} MiB`)
      out.push(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      err = (err + chunk.toString()).slice(-ERR_KEPT)
    })
    child.on('error', (error) => settle(() => reject(failed('start', `${spec.run[0]} couldn't start: ${error.message}`))))
    child.on('close', (code, killed) =>
      settle(() => {
        if (why === 'stopped') return resolve(null)
        const said = err.trim() ? `: ${err.trim().split('\n').at(-1)}` : ''
        if (why !== null) return reject(failed(why.startsWith('took') ? 'timeout' : 'output', `${spec.run[0]} ${why}`))
        if (code !== 0) return reject(failed('exit', `${spec.run[0]} ended with ${code === null ? `killed by ${killed ?? 'a signal'}` : `exit ${code}`}${said}`))
        resolve(Buffer.concat(out).toString('utf8'))
      }),
    )
  })
}

/**
 * The item a line is. A line that is a JSON object is one, its key the line itself unless it gives one; any other
 * line is its own key and title, with the whole line as its body when the title is cut. Null for an empty line.
 */
export function lineItem(line: string): SourceItem | null {
  const text = line.trim()
  if (text === '') return null
  if (text.startsWith('{')) {
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = undefined
    }
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const object = parsed as Record<string, unknown>
      return { ...(object as SourceItem), key: typeof object.key === 'string' && object.key !== '' ? object.key : text }
    }
  }
  if (text.length <= TITLE_MAX) return { key: text, title: text }
  return { key: text, title: `${text.slice(0, TITLE_MAX - 1)}…`, body: text }
}

/**
 * One look: runs the command, and writes each line the look before didn't have. The first look, or the first since
 * the command changed, writes nothing. Items are written before the cursor moves, so a look cut short by a failed
 * write is taken again, and the board's own record of each key keeps it from being written twice. A line the board
 * won't take is said in the log and counted as seen: it is the command's, and would fail every look after.
 */
export async function look(spec: CheckedExec, api: SourceApi): Promise<{ written: number; baseline: boolean } | null> {
  const printed = await runOnce(spec, api.signal)
  if (printed === null) return null
  const lines = printed.split(/\r?\n/)
  const items = lines.map(lineItem).filter((item): item is SourceItem => item !== null)
  if (items.length > LINES_MAX) throw failed('lines', `${spec.run[0]} printed ${items.length} lines: a look takes at most ${LINES_MAX}.`)
  const run = runPrint(spec.run)
  const before = (await api.cursor.get()) as Cursor | null
  const keys = [...new Set(items.map((item) => hash(item.key)))]
  const baseline = before === null || typeof before !== 'object' || before.run !== run || !Array.isArray(before.keys)
  let written = 0
  if (!baseline) {
    const seen = new Set(before.keys)
    for (const item of items) {
      const key = hash(item.key)
      if (seen.has(key)) continue
      seen.add(key)
      try {
        if ((await api.emit(item)).id !== null) written += 1
      } catch (error) {
        if (!(error instanceof Failure) || error.reason !== 'invalid_item') throw error
        api.log(`skipped a line: ${error.message}`)
      }
    }
  }
  await api.cursor.set({ run, keys } satisfies Cursor)
  if (baseline) api.log(`first look: ${keys.length} seen, none written. What it prints from now on that is new is.`)
  return { written, baseline }
}

/** The longest line a followed command may print: past this, the line is dropped up to its end, and the log says so. */
export const FOLLOW_LINE_MAX = 64 * 1024
/** How many lines may wait to be written before the command's output is paused: it waits, rather than lines being lost. */
const FOLLOW_QUEUE = 100

/** One item for a followed line: a JSON line with a key keeps it, and any other line is new each time it comes. */
export function followItem(line: string, at: string): SourceItem | null {
  const item = lineItem(line)
  if (item === null) return null
  const keyed = line.trim().startsWith('{') && item.key !== line.trim()
  return keyed ? item : { ...item, key: `${at}\n${item.key}` }
}

/**
 * Runs a followed command until it ends or the source stops: each line is written as it comes, one at a time, in
 * order. Resolves when stopped. Rejects when the command ends, however it ends, or a write fails: the host then
 * starts it again after a pause. Its process group is stopped either way.
 */
export function follow(spec: CheckedExec, api: SourceApi): Promise<void> {
  return new Promise((resolve, reject) => {
    if (api.signal.aborted) return resolve()
    const { child, kill } = started(spec)
    // Each line's own arrival, so a plain line that comes twice is written twice, and one key never stands for two lines.
    const run = `${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 8)}`
    let count = 0
    let partial = ''
    let dropping = false
    let err = ''
    let failure: Error | null = null
    let exited: { code: number | null; signal: NodeJS.Signals | null } | null = null
    let writing = false
    const queue: string[] = []
    let settled = false
    const settle = () => {
      if (settled || writing || queue.length > 0 || (exited === null && failure === null && !api.signal.aborted)) return
      settled = true
      api.signal.removeEventListener('abort', onAbort)
      if (api.signal.aborted) return resolve()
      if (failure) return reject(failure)
      const said = err.trim() ? `: ${err.trim().split('\n').at(-1)}` : ''
      reject(failed('exit', `${spec.run[0]} ended with ${exited!.code === null ? `killed by ${exited!.signal ?? 'a signal'}` : `exit ${exited!.code}`}${said}`))
    }
    const onAbort = () => {
      queue.length = 0
      kill()
      settle()
    }
    const drain = async () => {
      if (writing) return
      writing = true
      while (queue.length > 0 && failure === null && !api.signal.aborted) {
        const item = followItem(queue.shift()!, `${run}.${++count}`)
        if (queue.length < FOLLOW_QUEUE / 2) child.stdout.resume()
        if (item === null) continue
        try {
          await api.emit(item)
        } catch (error) {
          if (api.signal.aborted) break
          if (error instanceof Failure && error.reason === 'invalid_item') api.log(`skipped a line: ${error.message}`)
          else {
            failure = error as Error
            queue.length = 0
            kill()
          }
        }
      }
      writing = false
      settle()
    }
    child.stdout.on('data', (chunk: Buffer) => {
      const parts = (partial + chunk.toString('utf8')).split(/\r?\n/)
      partial = parts.pop()!
      for (const line of parts) {
        if (dropping) dropping = false
        else if (line.length > FOLLOW_LINE_MAX) api.log(`dropped a line longer than ${FOLLOW_LINE_MAX / 1024} KiB`)
        else queue.push(line)
      }
      if (partial.length > FOLLOW_LINE_MAX) {
        if (!dropping) api.log(`dropped a line longer than ${FOLLOW_LINE_MAX / 1024} KiB`)
        dropping = true
        partial = ''
      }
      if (queue.length >= FOLLOW_QUEUE) child.stdout.pause()
      void drain()
    })
    child.stderr.on('data', (chunk: Buffer) => {
      err = (err + chunk.toString()).slice(-ERR_KEPT)
    })
    child.on('error', (error) => {
      failure ??= failed('start', `${spec.run[0]} couldn't start: ${error.message}`)
      exited ??= { code: null, signal: null }
      settle()
    })
    child.on('close', (code, signal) => {
      // What it printed last, without a newline, is a line too.
      if (partial.trim() !== '' && !dropping && !api.signal.aborted) queue.push(partial)
      partial = ''
      exited = { code, signal }
      void drain()
    })
    api.signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * What an exec source starts. A followed one runs its command until it ends, and the host starts it again. Any
 * other takes a look, then waits, until it is stopped: a look that fails is said, and the next one comes on time.
 */
export function execStart(spec: CheckedExec, random: () => number = Math.random) {
  return async (api: SourceApi): Promise<void> => {
    if (spec.follow) return follow(spec, api)
    let failures = 0
    while (!api.signal.aborted) {
      // A look that fails says so once an outage, and the first good one after says it works again.
      try {
        if ((await look(spec, api)) !== null) await api.working()
        failures = 0
      } catch (error) {
        if (api.signal.aborted) break
        failures += 1
        await api.failing(error)
      }
      await sleep(lookAfter(spec.every, failures, random), api.signal)
    }
  }
}

/** The longest a failing source waits between looks, unless its `every` is longer still. */
export const LOOK_BACKOFF_MAX = 15 * 60_000

/**
 * How long to wait before the next look: `every`, and after failures in a row, `every` doubled with each, up to 15
 * minutes or `every` if that is longer, give or take a tenth, so what failed together doesn't all look again at once.
 */
export function lookAfter(every: number, failures: number, random: () => number = Math.random): number {
  if (failures === 0) return every
  return jittered(Math.min(every * 2 ** failures, Math.max(every, LOOK_BACKOFF_MAX)), random)
}
