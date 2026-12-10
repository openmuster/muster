import { constants, watch, type FSWatcher } from 'node:fs'
import { lstat, open, readdir, stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { FILE_MAX } from '../core/files.ts'
import { STATE_MAX } from '../core/source-state.ts'
import { Failure } from '../failure.ts'
import { fileNameProblem } from '../model.ts'
import { lookAfter, sleep } from './exec.ts'
import type { CheckedFolder, SourceApi, SourceItem } from './source.ts'

/**
 * `source.folder()`: a folder on this machine, each file that appears in it or changes an item. The folder is looked
 * at in full every so often (`every`), and that look is the truth: what the system says changed (`fs.watch`) only
 * brings the next look forward, so a change it never reports, or one made while nothing ran, is still found. What
 * the last look saw, each file's size and time, is the cursor. A file is written once a later look finds the same
 * size and time at least `settle` after the first found them, so one still being written waits.
 */

/** The most files a folder source keeps track of: past it, a look fails with the code `size`. */
export const FILES_MAX = 10_000
/** How soon after the system says something changed the folder is looked at: changes come in bursts, and a file being written is one. */
const POKE_DELAY = 1000

/** What a folder source keeps between looks: the folder, what it was told to look for, and each file's size and time. */
type Cursor = { dir: string; print: string; files: Record<string, [number, number]> }

/** A file found changed, and since when it has looked like this: in memory only, so a restart waits for it again. */
type Pending = { size: number; mtime: number; since: number }
/** What a folder source keeps between looks in this process. */
export type FolderState = { pending: Map<string, Pending> }

/** A failure with a short code, which its `source.failing` event says: `dir`, `size` or `attach`. */
const failed = (code: string, message: string) => Object.assign(new Error(message), { code })

/** What a cursor was made for: a cursor made for another folder, or other globs, is no baseline for this one. */
const printOf = (spec: Pick<CheckedFolder, 'mask' | 'ignore' | 'recursive'>) => createHash('sha256').update(JSON.stringify([spec.mask, spec.ignore, spec.recursive])).digest('hex').slice(0, 16)

/** Why `glob` isn't one a folder source takes, or undefined. */
export function globProblem(glob: string): string | undefined {
  if (glob === '' || glob.trim() !== glob) return 'a glob is a pattern with no spaces around it'
  if (glob.includes('\0') || glob.includes('\\')) return 'use / between folders'
  if (glob.startsWith('/')) return "it is matched against paths inside the folder, so it doesn't start with /"
  const parts = glob.split('/')
  if (parts.some((part) => part === '' || part === '.' || part === '..')) return 'a path inside the folder has no empty, "." or ".." parts'
  if (parts.some((part) => part.includes('**') && part !== '**')) return '** is a whole part of the path: "invoices/**", "**/*.pdf"'
  return undefined
}

/** A glob as a regular expression over a path inside the folder, `/` between its parts. */
function globRegex(glob: string): RegExp {
  const parts = glob.split('/')
  let source = ''
  parts.forEach((part, at) => {
    const last = at === parts.length - 1
    if (part === '**') {
      // Any number of folders, none included: "a/**/b" matches "a/b", "**/x" matches "x", "a/**" everything under a.
      source += last ? (at === 0 ? '.*' : '(?:/.*)?') : at === 0 ? '(?:.*/)?' : '(?:/.*)?/'
      return
    }
    if (at > 0 && parts[at - 1] !== '**') source += '/'
    source += part.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')
  })
  return new RegExp(`^${source}$`, 's')
}

/** Whether a path inside the folder matches any of `globs`: a glob with no `/` is matched against the last part, at any depth. */
export function matches(globs: readonly string[], path: string): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1)
  return globs.some((glob) => globRegex(glob).test(glob.includes('/') ? path : name))
}

/** A name always left out: a dotfile or dot-folder, and what a download, a scanner or an editor writes before the file is done. */
const temporary = (name: string) => name.startsWith('.') || name.startsWith('~$') || /\.(part|crdownload|tmp)$/i.test(name)

const codeOf = (error: unknown) => String((error as { code?: unknown }).code ?? 'error')
const gone = (error: unknown) => codeOf(error) === 'ENOENT'

/**
 * Every file in the folder that counts, by its path inside it, with its size and time (whole milliseconds). Regular
 * files only: a link is never followed, to a file or a folder, so nothing outside the folder is ever read. A folder
 * that isn't there or can't be read, the top or any inside it, fails the whole look with the code `dir`: a look that
 * skipped a part would forget its files, and write them all again once it could read them.
 */
async function scan(spec: CheckedFolder): Promise<Map<string, [number, number]>> {
  const files = new Map<string, [number, number]>()
  try {
    if (!(await stat(spec.dir)).isDirectory()) throw failed('dir', `${spec.dir} isn't a folder`)
  } catch (error) {
    if ((error as { code?: unknown }).code === 'dir') throw error
    throw failed('dir', gone(error) ? `${spec.dir} isn't there` : `${spec.dir} can't be read (${codeOf(error)})`)
  }
  const walk = async (inside: string) => {
    let names: string[]
    try {
      names = (await readdir(join(spec.dir, inside))).sort()
    } catch (error) {
      // A folder inside it removed while it was looked at is gone, not failing.
      if (inside !== '' && gone(error)) return
      throw failed('dir', `${join(spec.dir, inside)} can't be read (${codeOf(error)})`)
    }
    for (const name of names) {
      const path = inside === '' ? name : `${inside}/${name}`
      if (temporary(name) || matches(spec.ignore, path)) continue
      let found
      try {
        found = await lstat(join(spec.dir, path))
      } catch (error) {
        if (gone(error)) continue
        throw failed('dir', `${join(spec.dir, path)} can't be read (${codeOf(error)})`)
      }
      if (found.isDirectory()) {
        if (spec.recursive) await walk(path)
        continue
      }
      if (!found.isFile() || (spec.mask.length > 0 && !matches(spec.mask, path))) continue
      files.set(path, [found.size, Math.trunc(found.mtimeMs)])
      if (files.size > FILES_MAX) throw failed('size', `${spec.dir} has more than ${FILES_MAX.toLocaleString('en-US')} files that count: narrow it with mask or ignore, or watch a folder inside it`)
    }
  }
  await walk('')
  return files
}

/** A size as people read it. */
const sized = (bytes: number) => (bytes < 1024 ? `${bytes} bytes` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`)

/**
 * The file's bytes, read without following a link, when it is still the size and time it settled at; null when it
 * isn't (it changed, or went, since the look), so it waits to settle again.
 */
async function settledBytes(spec: CheckedFolder, path: string, size: number, mtime: number): Promise<Buffer | null> {
  let handle
  try {
    // O_NOFOLLOW: a file swapped for a link since the look is refused here, not followed. Windows has no such flag.
    handle = await open(join(spec.dir, path), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  } catch (error) {
    if (gone(error) || codeOf(error) === 'ELOOP') return null
    throw failed('attach', `${path} can't be read (${codeOf(error)})`)
  }
  try {
    const now = await handle.stat()
    if (!now.isFile() || now.size !== size || Math.trunc(now.mtimeMs) !== mtime) return null
    const data = Buffer.alloc(size)
    let read = 0
    while (read < size) {
      const { bytesRead } = await handle.read(data, read, size - read, read)
      if (bytesRead === 0) return null
      read += bytesRead
    }
    return data
  } finally {
    await handle.close()
  }
}

/** A path as a title: one line, whatever its name holds. */
const titled = (path: string) => path.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, '?')

/**
 * One look: the whole folder, compared with the cursor. The first look, or the first since `dir`, `mask`, `ignore` or
 * `recursive` changed, writes nothing. After that, a file not in the cursor, or with another size or time, waits until
 * a later look finds it the same at least `settle` after it was first found so, and is then written, oldest first.
 * A file that went is forgotten, so one put back is new again. The items are written before the cursor moves.
 */
export async function look(spec: CheckedFolder, api: SourceApi, state: FolderState, now: () => number = Date.now): Promise<{ written: number; baseline: boolean } | null> {
  if (api.signal.aborted) return null
  const files = await scan(spec)
  const print = printOf(spec)
  const before = (await api.cursor.get()) as Cursor | null
  const keep = async (kept: Record<string, [number, number]>) => {
    const cursor: Cursor = { dir: spec.dir, print, files: kept }
    if (Buffer.byteLength(JSON.stringify(cursor)) > STATE_MAX) throw failed('size', `${spec.dir}: the paths of its files are too long to keep track of. Narrow it with mask or ignore`)
    await api.cursor.set(cursor)
  }
  const valid = before !== null && typeof before === 'object' && before.files !== null && typeof before.files === 'object'
  if (!valid || before.dir !== spec.dir || before.print !== print) {
    state.pending.clear()
    await keep(Object.fromEntries(files))
    api.log(`first look: ${files.size} file${files.size === 1 ? '' : 's'} in ${spec.dir} seen, none written. A file that appears or changes from now on is.`)
    return { written: 0, baseline: true }
  }
  // What the cursor will hold: each file as last written, or as the baseline saw it, until it is written again.
  const next: Record<string, [number, number]> = Object.create(null) as Record<string, [number, number]>
  const ready: string[] = []
  const at = now()
  for (const [path, [size, mtime]] of files) {
    const was = Object.hasOwn(before.files, path) ? before.files[path] : undefined
    if (was) next[path] = was
    if (was && was[0] === size && was[1] === mtime) {
      state.pending.delete(path)
      continue
    }
    let seen = state.pending.get(path)
    if (!seen || seen.size !== size || seen.mtime !== mtime) state.pending.set(path, (seen = { size, mtime, since: at }))
    if (at - seen.since >= spec.settle) ready.push(path)
  }
  for (const path of state.pending.keys()) if (!files.has(path)) state.pending.delete(path)
  ready.sort((a, b) => files.get(a)![1] - files.get(b)![1] || (a < b ? -1 : 1))
  let written = 0
  try {
    for (const path of ready) {
      if (api.signal.aborted) break
      const [size, mtime] = files.get(path)!
      const lines = [`${next[path] ? 'Changed' : 'New'}: ${sized(size)}, in ${spec.dir}.`]
      let file: SourceItem['file']
      if (spec.attach) {
        const name = path.slice(path.lastIndexOf('/') + 1)
        const problem = fileNameProblem(name)
        if (size > FILE_MAX) lines.push(`Not attached: it is over the board's 25 MB for one file.`)
        else if (problem) lines.push(`Not attached: ${problem}`)
        else {
          const data = await settledBytes(spec, path, size, mtime)
          if (data === null) {
            // It changed since the look: it settles again before it is written.
            state.pending.delete(path)
            continue
          }
          file = { name, data }
        }
      }
      const item: SourceItem = { key: JSON.stringify([spec.dir, path, size, mtime]), title: titled(path), body: lines.join('\n'), ...(file ? { file } : {}) }
      try {
        if ((await api.emit(item)).id !== null) written += 1
      } catch (error) {
        if (!(error instanceof Failure) || error.reason !== 'invalid_item') throw error
        api.log(`skipped ${titled(path)}: ${error.message}`)
      }
      next[path] = [size, mtime]
      state.pending.delete(path)
    }
  } finally {
    // What was written stays written however the rest went: a file that failed is not in it, and is tried again.
    await keep(next)
  }
  return { written, baseline: false }
}

/**
 * What a folder source starts: a look, then a wait, until it is stopped. The wait is `every`, or `settle` while a
 * file is waiting to settle, and the system's word that something in the folder changed cuts it short. A failed look
 * is said, and the wait after it grows while looks keep failing; the system's word doesn't cut that one short.
 */
export function folderStart(spec: CheckedFolder, random: () => number = Math.random) {
  return async (api: SourceApi): Promise<void> => {
    const state: FolderState = { pending: new Map() }
    let watcher: FSWatcher | null = null
    let poked = false
    let wake: (() => void) | null = null
    const poke = () => {
      poked = true
      wake?.()
    }
    const unwatch = () => {
      watcher?.close()
      watcher = null
    }
    // Only a hint, so anything wrong with it (no recursive watching here, too many folders watched) is the rescan's to cover.
    const rewatch = () => {
      if (watcher !== null) return
      try {
        watcher = watch(spec.dir, { recursive: spec.recursive, persistent: false }, poke)
        watcher.on('error', unwatch)
      } catch {
        watcher = null
      }
    }
    let failures = 0
    try {
      while (!api.signal.aborted) {
        // Watched before the look, so a file that comes during it is a word to look again.
        rewatch()
        poked = false
        try {
          if ((await look(spec, api, state)) !== null) await api.working()
          failures = 0
        } catch (error) {
          if (api.signal.aborted) break
          failures += 1
          // A folder removed and made again is another folder to the system: watched afresh once it is back.
          if ((error as { code?: unknown }).code === 'dir') unwatch()
          await api.failing(error)
        }
        const wait = failures > 0 ? lookAfter(spec.every, failures, random) : state.pending.size > 0 ? Math.min(spec.settle + POKE_DELAY, spec.every) : spec.every
        const cut = new AbortController()
        const stop = () => cut.abort()
        api.signal.addEventListener('abort', stop, { once: true })
        wake = failures > 0 ? null : stop
        if (poked && failures === 0) stop()
        await sleep(wait, cut.signal)
        wake = null
        api.signal.removeEventListener('abort', stop)
        if (!api.signal.aborted && poked && failures === 0) await sleep(POKE_DELAY, api.signal)
      }
    } finally {
      unwatch()
    }
  }
}
