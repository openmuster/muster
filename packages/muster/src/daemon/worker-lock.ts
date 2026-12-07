import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, linkSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { Failure, misuse } from '../failure.ts'
import { channelPath } from '../model.ts'
import { processStart, running } from '../process.ts'

/**
 * Who is working a run on this machine, kept per board and channel: every new board's card run is
 * `cards/card-<n>`, so a worker found by its command line alone could be another board's. The record is
 * a folder beside the board's file, `<board>.workers/<channel>/`, its owner's alone. In it, a file per
 * worker the daemon started (`worker-<pid>`), which the run's other workers never wait on, and `lock`,
 * taken only while none of them is going, for a worker that must be the run's only one. Each file names
 * a process by its pid and the time it started: a process that ended, or a pid the system has since
 * given to another, holds nothing, and the next taker clears it.
 */
export type Holder = { pid: number; start: string }

/** Encoded channels never start with `%`, so a long one's hash can't be taken for a channel's name. */
const NAME_MOST = 200

/** The folder a board keeps a channel's workers in. `where` is the board's file, as its backend says. */
export function workersDir(where: string, channel: string): string {
  const path = channelPath(channel)
  // One board reached by two spellings of its folder (a symlink, macOS's /var) is still one board.
  const dir = real(dirname(where))
  const encoded = encodeURIComponent(path)
  const name = encoded.length <= NAME_MOST ? encoded : `%${createHash('sha256').update(path).digest('hex')}`
  return join(dir, `${basename(where, '.db')}.workers`, name)
}

/** A path with the links in the part of it that exists resolved: the same, whether its last folders are made yet or not. */
function real(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    const above = dirname(path)
    return above === path ? path : join(real(above), basename(path))
  }
}

/** Whether `where` is a board's file, which a worker lock can be kept beside: not a URL, not memory. */
export const hasFolder = (where: string) => isAbsolute(where) && where.endsWith('.db')

/** The process `pid` as a holder, or a refusal when there is no such process. */
function holderOf(pid: number): Holder {
  const start = processStart(pid)
  if (start === null) throw misuse('invalid_pid', `${pid} isn't a running process.`, 'Pass the pid of the process that holds the lock while it runs: in a shell script, $$.')
  return { pid, start }
}

function read(path: string): Holder | null {
  try {
    const kept = JSON.parse(readFileSync(path, 'utf8')) as Partial<Holder>
    return Number.isInteger(kept.pid) && typeof kept.start === 'string' ? { pid: kept.pid!, start: kept.start } : null
  } catch {
    return null
  }
}

const same = (a: Holder | null, b: Holder | null) => a !== null && b !== null && a.pid === b.pid && a.start === b.start
/**
 * Whether `holder` still works: its process runs with the start the record names. A start that can't be read
 * (no `ps`, or only one muster passes over) from a process that runs is held, not cleared: clearing it would let a
 * second worker start beside a first that still works. Gone, or a start that is read and differs, holds nothing.
 */
const alive = (holder: Holder | null): holder is Holder => {
  if (holder === null) return false
  const start = processStart(holder.pid)
  return start === null ? running(holder.pid) : start === holder.start
}

function ensure(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  // The folders' modes, whatever an umask or an older folder left them as: the owner's alone.
  chmodSync(dirname(dir), 0o700)
  chmodSync(dir, 0o700)
}

/**
 * Puts `holder` in `dir/name` with its contents already whole, so no reader ever finds it empty: written
 * to a file of its own first, then linked into place (refused when the name is taken) or renamed over it.
 */
function place(dir: string, name: string, holder: Holder, over: boolean): boolean {
  const temp = join(dir, `.${name}.${process.pid}.${randomBytes(6).toString('hex')}`)
  writeFileSync(temp, `${JSON.stringify(holder)}\n`, { mode: 0o600, flag: 'wx' })
  try {
    if (over) renameSync(temp, join(dir, name))
    else linkSync(temp, join(dir, name))
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw error
  } finally {
    rmSync(temp, { force: true })
  }
}

/**
 * Clears `dir/name`, judged to hold `stale`, unless it changed hands since: it is moved aside first, which
 * only one taker can do, and put back if what was moved isn't what was judged.
 */
function evict(dir: string, name: string, stale: Holder | null) {
  const aside = join(dir, `.${name}.stale.${process.pid}.${randomBytes(6).toString('hex')}`)
  try {
    renameSync(join(dir, name), aside)
  } catch {
    return // gone already
  }
  const moved = read(aside)
  if (moved !== null && !same(moved, stale)) {
    try {
      linkSync(aside, join(dir, name))
    } catch {
      // Taken again meanwhile: that holder is the run's now.
    }
  }
  rmSync(aside, { force: true })
}

/** The processes working the channel's run on this board now: the daemon's workers, and the lock's holder. Stale entries are cleared. */
export function workersOf(where: string, channel: string): Holder[] {
  const dir = workersDir(where, channel)
  let names: string[] = []
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  const found: Holder[] = []
  for (const name of names) {
    if (name !== 'lock' && !/^worker-\d+$/.test(name)) continue
    const holder = read(join(dir, name))
    if (alive(holder)) found.push(holder)
    else evict(dir, name, holder)
  }
  return found
}

/**
 * Records a worker the daemon started on the channel's run. Never refused: a run's workers work it side
 * by side. A file left by an earlier process with the same pid is that process's, which has ended.
 */
export function addWorker(where: string, channel: string, pid: number) {
  const dir = workersDir(where, channel)
  ensure(dir)
  place(dir, `worker-${pid}`, holderOf(pid), true)
}

/** Takes a worker that ended off the channel's run. */
export function dropWorker(where: string, channel: string, pid: number) {
  rmSync(join(workersDir(where, channel), `worker-${pid}`), { force: true })
}

/**
 * Takes the channel's lock for `pid`, only while nothing else works the run on this board. Returns null
 * once it is held, or the holder that is working the run. Taken again by its own holder, it is held.
 */
export function takeLock(where: string, channel: string, pid: number): Holder | null {
  const me = holderOf(pid)
  const dir = workersDir(where, channel)
  ensure(dir)
  const lock = join(dir, 'lock')
  // A lock cleared as stale is tried again; one cleared from under each try by another taker is that taker's.
  for (let tries = 0; tries < 3; tries++) {
    const held = read(lock)
    if (same(held, me) || place(dir, 'lock', me, false)) {
      // Held: now, with no other worker of the run going, it is this process's alone.
      const other = workersOf(where, channel).find((each) => !same(each, me))
      if (other === undefined) return null
      releaseLock(where, channel, pid)
      return other
    }
    const now = read(lock)
    if (alive(now)) return now
    evict(dir, 'lock', now)
  }
  const now = read(lock)
  if (now !== null) return now
  throw new Failure('busy', `Other takers kept clearing the lock of ${channel}: run it again.`)
}

/** Lets the channel's lock go, when `pid` holds it. A lock someone else holds is left as it is. */
export function releaseLock(where: string, channel: string, pid: number) {
  const dir = workersDir(where, channel)
  const held = read(join(dir, 'lock'))
  if (held !== null && held.pid === pid) evict(dir, 'lock', held)
}
