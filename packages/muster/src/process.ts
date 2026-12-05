import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * When a process started, or null when there is no such process. A pid alone can be recycled; a pid with
 * its start time names one process. The value is only ever compared with another read on the same machine,
 * so its form is this module's own, but it must read the same from every process that asks: a claim is
 * recorded from a person's shell and checked from a daemon that has another time zone and language.
 * Where there is a /proc (Linux, and any container), it is read from there; elsewhere from `ps`.
 */
export function processStart(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null
  hasProc ??= existsSync('/proc/self/stat')
  // One source per machine, never one per pid: a value read one way is never compared with one read the other.
  return hasProc ? startFromProc(pid) : startFromPs(pid)
}

let hasProc: boolean | undefined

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
 */
export function startFromPs(pid: number): string | null {
  try {
    const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } }).trim()
    return out.length > 0 ? out : null
  } catch {
    return null
  }
}

/** Whether the process that recorded `start` is still the one running under `pid`. */
export const sameProcess = (pid: number, start: string) => processStart(pid) === start
