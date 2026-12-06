import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import type { ProofEntry } from '../core/tasks.ts'
import { keyName } from '../serve/token.ts'

/**
 * A board's proof record: what the people and runners on this machine did to its gated tasks, in a file of its
 * own in the config folder (`proofs/`), one JSON line per fact. An agent may write the board's file, but a
 * confined one can't write here: so where the board and the record disagree, the record is believed, and
 * what the record lacks is unproven. Nothing here is a secret: it is kept from being written, not from being read.
 *
 * Every function here is quiet: a record that can't be written is skipped, and one that can't be read reads as
 * empty. A confined agent's own board writes try to append, and fail: that must never fail or slow them.
 */

/** Each entry's shape version: a reader skips a line with another. */
const VERSION = 1

/** Past this size, `mu board compact` rewrites the record with only what a proof still reads. */
export const PROOFS_COMPACT_BYTES = 1 << 20

/** The record's file for the board at `where`: named as its signing key is, from the board's real path. */
export function proofsFile(folder: string, where: string): string {
  let real = where
  try {
    real = realpathSync(where)
  } catch {
    // Not made yet: named as given, as the key is.
  }
  return join(folder, `${keyName(real)}.jsonl`)
}

const NOFOLLOW = constants.O_NOFOLLOW ?? 0
const uid = typeof process.getuid === 'function' ? process.getuid() : null

/** Whether `folder` is a real folder of this user's, never a link: made, 0700, when it isn't there. */
function ownFolder(folder: string, make: boolean): boolean {
  try {
    const stat = lstatSync(folder)
    return stat.isDirectory() && !stat.isSymbolicLink() && (uid === null || stat.uid === uid)
  } catch (error) {
    if (!make || (error as NodeJS.ErrnoException).code !== 'ENOENT') return false
    try {
      mkdirSync(folder, { recursive: true, mode: 0o700 })
      return ownFolder(folder, false)
    } catch {
      return false
    }
  }
}

/** Appends entries to the record, in one write. False when it couldn't: no folder of this user's, a link, no permission. */
export function appendProofs(folder: string, where: string, entries: readonly ProofEntry[]): boolean {
  if (entries.length === 0) return true
  if (!ownFolder(folder, true)) return false
  let fd: number | null = null
  try {
    fd = openSync(proofsFile(folder, where), constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | NOFOLLOW, 0o600)
    const stat = fstatSync(fd)
    if (!stat.isFile() || (uid !== null && stat.uid !== uid)) return false
    const at = new Date().toISOString()
    writeSync(fd, entries.map((entry) => JSON.stringify({ v: VERSION, at, ...entry }) + '\n').join(''))
    return true
  } catch {
    return false
  } finally {
    if (fd !== null) closeSync(fd)
  }
}

const isEntry = (value: unknown): value is ProofEntry & { v: number } => {
  if (!value || typeof value !== 'object') return false
  const entry = value as Record<string, unknown>
  return entry.v === VERSION && KINDS.has(entry.kind as string) && Number.isSafeInteger(entry.task)
}

const KINDS = new Set(['sealed', 'spec', 'claim', 'pass', 'vouch', 'reopened', 'dropped'])

/**
 * Whether the record begins with its seal: read from its first line alone, so a process asks this on opening the
 * board at the cost of one small read. False for no record, or one that can't be read as this user's own file.
 */
export function sealedProofs(folder: string, where: string): boolean {
  if (!ownFolder(folder, false)) return false
  let fd: number | null = null
  try {
    fd = openSync(proofsFile(folder, where), constants.O_RDONLY | NOFOLLOW)
    const stat = fstatSync(fd)
    if (!stat.isFile() || (uid !== null && stat.uid !== uid)) return false
    const head = Buffer.alloc(512)
    const length = readSync(fd, head, 0, head.length, 0)
    const line = head.subarray(0, length).toString('utf8').split('\n')[0]!
    const parsed = JSON.parse(line) as unknown
    return isEntry(parsed) && parsed.kind === 'sealed'
  } catch {
    return false
  } finally {
    if (fd !== null) closeSync(fd)
  }
}

/** The record's entries, in the order written. Empty when there is none, or it can't be read as this user's own file. */
export function readProofs(folder: string, where: string): ProofEntry[] {
  if (!ownFolder(folder, false)) return []
  let fd: number | null = null
  let text: string
  try {
    fd = openSync(proofsFile(folder, where), constants.O_RDONLY | NOFOLLOW)
    const stat = fstatSync(fd)
    if (!stat.isFile() || (uid !== null && stat.uid !== uid)) return []
    text = readFileSync(fd, 'utf8')
  } catch {
    return []
  } finally {
    if (fd !== null) closeSync(fd)
  }
  const entries: ProofEntry[] = []
  for (const line of text.split('\n')) {
    if (!line) continue
    try {
      const parsed = JSON.parse(line) as unknown
      if (!isEntry(parsed)) continue
      const { v: _v, at: _at, ...entry } = parsed as ProofEntry & { v: number; at?: string }
      entries.push(entry)
    } catch {
      // A line cut short by a crash mid-write: what it said is missing, so unproven.
    }
  }
  return entries
}

/**
 * Only what a proof still reads: the seal first, then per task, in their order, its last `spec`, its last
 * `dropped`, its last claim for a check after that spec, its last claim for a workspace after that drop, and its
 * last entry, whatever it is. A proof of the shorter record is the same.
 */
export function compactEntries(entries: readonly ProofEntry[]): ProofEntry[] {
  const seal = entries.find((entry) => entry.kind === 'sealed')
  const byTask = new Map<number, ProofEntry[]>()
  for (const entry of entries) if (entry.kind !== 'sealed') byTask.set(entry.task, [...(byTask.get(entry.task) ?? []), entry])
  const kept: ProofEntry[] = seal ? [seal] : []
  for (const list of byTask.values()) {
    const from = list.findLastIndex((entry) => entry.kind === 'spec')
    const dropped = list.findLastIndex((entry) => entry.kind === 'dropped')
    const checked = list.findLastIndex((entry, at) => at > from && entry.kind === 'claim' && entry.check !== null)
    const workspace = list.findLastIndex((entry, at) => at > dropped && entry.kind === 'claim' && entry.workspace)
    const keep = new Set([list.length - 1, from, dropped, checked, workspace])
    kept.push(...list.filter((_, at) => keep.has(at)))
  }
  return kept
}

/**
 * Rewrites the record with `compactEntries` once it is past `PROOFS_COMPACT_BYTES`, through a new file put in its
 * place. An entry appended while it runs may be lost: what it proved is then unproven, and held for a person.
 * Returns how many entries it dropped.
 */
export function compactProofs(folder: string, where: string, force = false): number {
  if (!ownFolder(folder, false)) return 0
  const path = proofsFile(folder, where)
  try {
    const stat = lstatSync(path)
    if (!stat.isFile() || (!force && stat.size < PROOFS_COMPACT_BYTES)) return 0
  } catch {
    return 0
  }
  const entries = readProofs(folder, where)
  const kept = compactEntries(entries)
  if (kept.length === entries.length) return 0
  const next = `${path}.${process.pid}.tmp`
  let fd: number | null = null
  try {
    fd = openSync(next, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600)
    const at = new Date().toISOString()
    writeSync(fd, kept.map((entry) => JSON.stringify({ v: VERSION, at, ...entry }) + '\n').join(''))
    closeSync(fd)
    fd = null
    renameSync(next, path)
    return entries.length - kept.length
  } catch {
    if (fd !== null) closeSync(fd)
    rmSync(next, { force: true })
    return 0
  }
}
