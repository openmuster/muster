import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { programFor, runFolder } from './runner/program.ts'

/**
 * When a process started, or null when there is no such process. A pid alone can be recycled; a pid with
 * its start time names one process. The value is only ever compared with another read on the same machine,
 * so its form is this module's own, but it must read the same from every process that asks: a claim is
 * recorded from a person's shell and checked from a daemon that has another time zone and language.
 * Where there is a /proc (Linux, and any container), it is read from there; elsewhere from `ps`. Windows
 * has neither: there a pid alone names a process while it runs, so a pid the system has given to another
 * process since is taken for the one that had it.
 *
 * Null also when the start can't be read, and every caller takes it as "not that process". A lapsed claim then
 * ends with its lease (`kept` in core/tasks.ts), and a claim made with `--pid` is recorded without a start, which
 * keeps nothing past its lease. The worker lock refuses a holder it can't read (`invalid_pid`), and clears a record
 * it can't confirm (`workersOf`), unless the process is still running: a start that can't be read from a process that
 * runs (no usable `ps`) keeps its record as held (`alive` in worker-lock.ts), so a second worker doesn't start beside it.
 */
export function processStart(pid: number, platform: string = process.platform): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null
  if (platform === 'win32') return running(pid) ? 'running' : null
  hasProc ??= existsSync('/proc/self/stat')
  // One source per machine, never one per pid: a value read one way is never compared with one read the other.
  return hasProc ? startFromProc(pid) : startFromPs(pid)
}

let hasProc: boolean | undefined

/** Whether a process with this pid is running: asking it for signal 0 sends nothing, and fails when there is none. */
export function running(pid: number): boolean {
  // Not 0 or a negative: those name a process group, or every process this one may signal.
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // Running, as someone this process may not signal.
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Whether this process may signal `pid`: one of its own user's (or any, as root). Another user's answers EPERM. */
export function signallable(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * The parent of a process, or null when it can't be read: field 4 of `<root>/<pid>/stat` where there is a /proc,
 * `ps -o ppid=` elsewhere, found as `startFromPs` finds it.
 */
export function parentOf(pid: number, root = '/proc'): number | null {
  if (!Number.isInteger(pid) || pid <= 0) return null
  hasProc ??= existsSync('/proc/self/stat')
  let text: string | undefined
  if (hasProc || root !== '/proc') {
    try {
      const stat = readFileSync(join(root, String(pid), 'stat'), 'utf8')
      text = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]
    } catch {
      return null
    }
  } else {
    try {
      const ps = programFor('ps', runFolder())
      if (!('path' in ps)) return null
      text = execFileSync(ps.path, ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, LC_ALL: 'C' } }).trim()
    } catch {
      return null
    }
  }
  return text !== undefined && /^\d+$/.test(text) ? Number(text) : null
}

/**
 * Whether `pid` is one of the processes this one runs under: its parent, that one's parent, and so on, up to but
 * never including pid 1, which every process runs under. A parent that can't be read ends the search, unfound.
 */
export function isAncestor(pid: number): boolean {
  let at: number | null = process.ppid
  for (let hops = 0; at !== null && at > 1 && hops < 64; hops++) {
    if (at === pid) return true
    at = parentOf(at)
  }
  return false
}

/**
 * The start from `<root>/<pid>/stat`: its clock ticks since boot (field 22), with the boot's ID, so a pid and a
 * tick count that come round again after a reboot are another process. The fields are counted after the
 * last `)`, as the command's name in brackets before it may hold spaces and brackets of its own.
 */
export function startFromProc(pid: number, root = '/proc'): string | null {
  let stat: string
  try {
    stat = readFileSync(join(root, String(pid), 'stat'), 'utf8')
  } catch {
    return null
  }
  const ticks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]
  if (ticks === undefined || !/^\d+$/.test(ticks)) return null
  return `${bootId(root)}:${ticks}`
}

/** This boot's ID, or empty where it can't be read (a sandboxed kernel): then a start is its ticks alone. */
function bootId(root: string): string {
  try {
    return readFileSync(join(root, 'sys', 'kernel', 'random', 'boot_id'), 'utf8').trim()
  } catch {
    return ''
  }
}

/**
 * The start as `ps -o lstart=` writes it, in UTC and the C locale: otherwise `ps` writes it in its caller's
 * time zone and language (`Sa.  5 Dez. 13:11:20 2026` in Tokyo and German), and two callers disagree.
 * `ps` is found on PATH as git is (`gitIn`), never in the folder this process runs in (`runFolder`): one an agent
 * left there would run as you, with your environment. Null when there is no other `ps`, as when `ps` fails.
 */
export function startFromPs(pid: number): string | null {
  try {
    const ps = programFor('ps', runFolder())
    if (!('path' in ps)) return null
    const out = execFileSync(ps.path, ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } }).trim()
    return out.length > 0 ? out : null
  } catch {
    return null
  }
}

/**
 * What a program on Windows needs from its environment to start at all: its system folder, its temporary and
 * home folders, how a name finds an .exe or .cmd, and where programs install, with `MUSTER_SH`, so a `mu` started
 * there still finds the shell a task's check runs in. An environment built from nothing passes these on there.
 */
export const WINDOWS_ENV = ['SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'ProgramFiles', 'ProgramW6432', 'MUSTER_SH']

/** Whether the process that recorded `start` is still the one running under `pid`. */
export const sameProcess = (pid: number, start: string) => processStart(pid) === start
