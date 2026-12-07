import { accessSync, constants, lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, parse as parsePath, posix, resolve as resolvePath, sep, win32 } from 'node:path'
import { Failure } from '../failure.ts'

/** `path` as it really is, for one that may not exist yet: its nearest folder that does, resolved, with the rest after it. */
export function realish(path: string): string {
  try {
    return realpathSync.native(path)
  } catch {
    const parent = dirname(path)
    return parent === path ? path : join(realish(parent), basename(path))
  }
}

/** The most links a path is followed through, as the OS allows: past it, as at a loop, the path can't be judged. */
export const MAX_LINKS = 40

const WINDOWS = process.platform === 'win32'

/** The names in `path`, in order: on Windows, `\` and `/` alike part them. */
const partsOf = (path: string) => path.split(WINDOWS ? /[\\/]/ : sep).filter(Boolean)

/**
 * A Windows path without the `\\?\`, `\\.\` or `\??\` before it, down to the root it names: `C:\` for `\\?\C:\` or `\??\C:`, and
 * `\\server\share\` for `\\?\UNC\server\share\`. Any other such path (a volume's GUID) is put as `\\?\`, which Node can open. A bare
 * `C:` is that drive's root: what Node reads from a link to `\??\C:`. Elsewhere, as given.
 */
function plain(path: string): string {
  if (!WINDOWS) return path
  const named = /^(?:\\\\[?.]\\|\\\?\?\\)(.*)$/.exec(path)
  const rest = named ? named[1]! : path
  if (/^[a-z]:$/i.test(rest)) return `${rest}\\`
  if (!named || /^[a-z]:\\/i.test(rest)) return rest
  if (/^unc\\/i.test(rest)) return `\\\\${rest.slice(4)}`
  return `\\\\?\\${rest}`
}

/** Where an absolute path starts: its root, as `C:\`, `\\server\share\` or `/`. On Windows, a root with no drive (`\x`) is `from`'s drive. */
function rootOf(path: string, from: string): string {
  const root = parsePath(path).root
  return WINDOWS && /^[\\/]$/.test(root) ? parsePath(from).root : root
}

/**
 * Where `path` leads, followed one part at a time as the OS follows it: each link met on the way, judged by where it sits (its
 * folder as it really is, in its on-disk case, plus its own name), each folder stepped into that isn't a link, where it sits and as
 * it really is (a Windows mount point, which isn't a link, leads elsewhere), and where the path ends, as far as it exists, with the
 * rest as given. `loop` at a loop or past `MAX_LINKS` links, and `gap` at a `..` after a part that isn't there, which the OS takes
 * from where that part would lead. From the path's own root (`C:\` on Windows), as a link that names a root starts again from it.
 */
function walk(path: string): { links: string[]; steps: string[]; end: string } | 'loop' | 'gap' {
  const links: string[] = []
  const steps: string[] = []
  // Absolute, with its `..` kept: the OS takes one from where the link before it led, not from the name.
  const absolute = plain(isAbsolute(path) ? path : `${process.cwd()}${sep}${path}`)
  let at = rootOf(absolute, process.cwd())
  let rest = partsOf(absolute.slice(parsePath(absolute).root.length))
  while (rest.length) {
    const part = rest.shift()!
    if (part === '.') continue
    if (part === '..') {
      at = dirname(at)
      continue
    }
    const next = join(at, part)
    let target: string
    try {
      if (!lstatSync(next).isSymbolicLink()) {
        at = realpathSync.native(next)
        steps.push(next, at)
        continue
      }
      target = readlinkSync(next)
    } catch {
      // Not there yet, or not to be looked in: the rest is as given, so a part missing in the board's folder ends in it. A `..`
      // later can't be followed, as no one can say where the missing part leads: it could be made a link to anywhere.
      if (rest.includes('..')) return 'gap'
      return { links, steps, end: join(next, ...rest) }
    }
    links.push(next)
    if (links.length > MAX_LINKS) return 'loop'
    // A target that names a root starts there, a relative one from the link's folder. What Node reads from a Windows link may
    // start `\\?\` or `\??\`.
    const aimed = plain(target)
    if (isAbsolute(aimed)) {
      at = rootOf(aimed, at)
      rest = [...partsOf(aimed.slice(parsePath(aimed).root.length)), ...rest]
    } else rest = [...partsOf(aimed), ...rest]
  }
  return { links, steps, end: at }
}

/** A path as Windows compares it, without regard to case. Elsewhere, as given. */
export const folded = (path: string) => (WINDOWS ? path.toLowerCase() : path)

/**
 * Whether the folder `dir` holds `path`, as an agent that may write `dir` could make it lead. `held` when the path lies in the
 * folder as given, when any link met on the way to it lies in the folder, when it steps into a folder inside the folder (and
 * leaves by a `..`), or when where it ends does, the folder taken as given and as it really is (on Windows, in any case). A link
 * in the folder is the agent's to point somewhere else, and so is any other entry there, which it can make a link: muster, or
 * you, would follow it there. `walk`'s `loop` or `gap` when the path can't be judged. The path is walked as given, as the OS and
 * git follow it, and tidied, as muster names some paths to them. Undefined when the folder doesn't hold it.
 */
export function judge(dir: string, path: string): 'held' | 'loop' | 'gap' | undefined {
  const given = plain(resolvePath(dir))
  const folders = [given, realish(given)].map(folded)
  const within = (at: string) => folders.some((folder) => folded(at).startsWith(folder.endsWith(sep) ? folder : folder + sep))
  const inside = (at: string) => folders.includes(folded(at)) || within(at)
  const walks = [...new Set([path, resolvePath(path)])].map((form) => walk(form))
  if (inside(plain(resolvePath(path))) || walks.some((walked) => typeof walked !== 'string' && (walked.links.some(inside) || walked.steps.some(within) || inside(walked.end)))) return 'held'
  return walks.find((walked) => typeof walked === 'string')
}

/**
 * Whether `path` is one of `trees`, or inside one, as `judge` holds it: as given, at every link on the way to where it ends,
 * through a folder in a tree that it leaves by `..`, or where it ends. Whoever writes a tree chooses where a link there points,
 * and can make any folder there a link, before the program is started. A path that can't be judged counts as inside.
 */
export function insideAny(path: string, trees: string[]): boolean {
  return trees.some((tree) => judge(tree, path) !== undefined)
}

/** A variable of `from` by name, as the system reads it: Windows reads `Path` for `PATH`. */
function variable(from: NodeJS.ProcessEnv, name: string, platform: string): string | undefined {
  if (platform !== 'win32') return from[name]
  const key = Object.keys(from).find((each) => each.toUpperCase() === name)
  return key === undefined ? undefined : from[key]
}

/** `from`'s `PATH` as the system reads it, `Path` on Windows too: what programs are found on, and what `mu run` checks. */
export const pathOf = (from: NodeJS.ProcessEnv, platform: string = process.platform) => variable(from, 'PATH', platform)

/**
 * The folders `PATH` names, each as a program is looked for in it: on Windows trimmed and taken out of quotes. An entry that
 * isn't absolute is kept, as given: the caller passes over it, or refuses it.
 */
export function pathFolders(path: string | undefined, platform: string = process.platform): string[] {
  const windows = platform === 'win32'
  return (path ?? '').split((windows ? win32 : posix).delimiter).map((entry) => (windows ? entry.trim().replace(/^"(.*)"$/, '$1') : entry))
}

function runnable(path: string, platform: string): boolean {
  try {
    if (!statSync(path).isFile()) return false
    if (platform !== 'win32') accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * What a program called by `name` is, by its absolute path, found on `from`'s PATH as the system would find it,
 * but never in a folder an agent could have written. Windows looks for a bare name in the child's working
 * folder before PATH, and a PATH entry that isn't absolute (`.`, or empty) names that folder everywhere: an
 * agent, or a repository it cloned, could leave a program there for the next process muster starts by that
 * name. So entries that aren't absolute are skipped, and so is anything inside `within`, the agent's tree.
 * A PATH folder's program is judged as it is started, `join(dir, name)`, tidied: a `..` in the entry is gone
 * from what runs. An absolute `name` is started as given, so it is judged as given (see `judge`).
 *
 * On Windows the extensions are PATHEXT's, in its order, of those a program starts with no shell between it
 * and muster (`.exe`, `.com`): a `.cmd` or `.bat` needs one. `found` is the program; `inside` is the first
 * match inside `within` when it is the only kind there is; null when there is none. A name with a folder in
 * it is the caller's own choice of path, and is answered as given.
 */
export function findProgram(name: string, within: string[], from: NodeJS.ProcessEnv = process.env, platform: string = process.platform): { found: string } | { inside: string } | null {
  const windows = platform === 'win32'
  const paths = windows ? win32 : posix
  if (paths.isAbsolute(name)) {
    if (!runnable(name, platform)) return null
    return insideAny(name, within) ? { inside: name } : { found: name }
  }
  if (name.includes('/') || (windows && name.includes('\\'))) return { found: name }
  const extensions = windows
    ? (variable(from, 'PATHEXT', platform) ?? '.COM;.EXE;.BAT;.CMD')
        .split(';')
        .map((each) => each.trim().toLowerCase())
        .filter((each) => each === '.exe' || each === '.com')
    : ['']
  const names = windows && /\.(exe|com)$/i.test(name) ? [name] : extensions.map((each) => name + each)
  let inside: string | null = null
  for (const dir of pathFolders(pathOf(from, platform), platform)) {
    if (!dir || !paths.isAbsolute(dir)) continue
    for (const each of names) {
      const path = paths.join(dir, each)
      if (!runnable(path, platform)) continue
      if (insideAny(path, within)) inside ??= path
      else return { found: path }
    }
  }
  return inside === null ? null : { inside }
}

/** The variables that name an agent's CLI by absolute path, in place of finding it on PATH. */
export const PROGRAM_SETTING: Record<string, string> = { claude: 'MUSTER_CLAUDE', codex: 'MUSTER_CODEX' }

export type ProgramRefusal = { kind: 'program_in_tree' | 'program_not_found' | 'program_setting_invalid'; message: string }

/**
 * The program to start for `bin`, by absolute path, or why none is started. `setting` names a variable of
 * `from` that names it outright (`MUSTER_CLAUDE`), by an absolute path outside `within`.
 */
export function programFor(bin: string, within: string[], options: { setting?: string; from?: NodeJS.ProcessEnv; platform?: string } = {}): { path: string } | { refused: ProgramRefusal } {
  const from = options.from ?? process.env
  const platform = options.platform ?? process.platform
  const set = options.setting ? from[options.setting] : undefined
  if (set) {
    const paths = platform === 'win32' ? win32 : posix
    if (!paths.isAbsolute(set)) return { refused: { kind: 'program_setting_invalid', message: `${options.setting} must name ${bin} by its absolute path, not "${set}".` } }
    const named = findProgram(set, within, from, platform)
    if (named === null) return { refused: { kind: 'program_not_found', message: `${options.setting} names ${set}, which isn't a program that can be started.` } }
    if ('inside' in named) return { refused: { kind: 'program_in_tree', message: `${options.setting} names ${set}, inside the folder the agent works in, where the agent could have changed it.` } }
    return { path: named.found }
  }
  const found = findProgram(bin, within, from, platform)
  if (found === null) return { refused: { kind: 'program_not_found', message: `${bin} isn't on PATH${platform === 'win32' ? ' as an .exe' : ''}, outside the folder the agent works in.` } }
  if ('inside' in found) return { refused: { kind: 'program_in_tree', message: `the only ${bin} on PATH is ${found.inside}, inside the folder the agent works in, where the agent could have put it. Install it elsewhere${options.setting ? `, or set ${options.setting} to it by its absolute path` : ''}.` } }
  return { path: found.found }
}

/**
 * An agent's CLI, `bin`, as muster starts it: by its absolute path, from its setting (`MUSTER_CLAUDE`) or `path`, never inside
 * `within`, the folders the agent writes. `path` is a sandboxed agent's PATH (see `agentPath` in sandbox.ts); this process's PATH
 * when not given. The one lookup for both the run and anything asked of the CLI before it.
 */
export function agentProgram(agent: string, bin: string, within: string[], path?: string): ReturnType<typeof programFor> {
  const from = path === undefined ? process.env : { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'PATH')), PATH: path }
  return programFor(bin, within, { setting: PROGRAM_SETTING[agent], from })
}

/**
 * The folder this process runs in, as one to pass over when muster looks a program up: a confined agent may have worked
 * there, and tools such as npx, direnv and mise put its `node_modules/.bin` first on PATH. None when it is your home folder,
 * or one that holds it, such as `/`: it may hold the programs you installed. Only when it is seen to hold it: a home folder
 * that can't be judged lets nothing go, nor does a `HOME` that is empty or relative, which would be read against this folder.
 */
export const runFolder = (): string[] => {
  const home = homedir()
  return [process.cwd()].filter((folder) => !(isAbsolute(home) && judge(folder, home) === 'held'))
}

/**
 * A system program muster starts for you, such as `launchctl` or `systemctl`, by its absolute path: found on PATH as `ps` is
 * (`startFromPs`), never in the folder this process runs in (`runFolder`), where an agent may have left one. `setting` names a
 * variable that names it outright, by an absolute path outside that folder. A `Failure` with the refusal's kind otherwise, that
 * names the folder or the setting, with what to do.
 */
export function systemProgram(bin: string, setting?: string): string {
  const within = runFolder()
  const set = setting ? process.env[setting] : undefined
  const instead = setting ? `, or set ${setting} to its absolute path` : ''
  if (set) {
    if (!isAbsolute(set)) throw new Failure('program_setting_invalid', `${setting} must name ${bin} by its absolute path, not "${set}".`, { hint: `Set ${setting} to the absolute path of ${bin}, or unset it.` })
    const named = findProgram(set, within)
    if (named === null) throw new Failure('program_not_found', `${setting} names ${set}, which isn't a program that can be started.`, { hint: `Set ${setting} to the absolute path of ${bin}, or unset it.` })
    if ('inside' in named) throw new Failure('program_in_tree', `${setting} names ${set}, in the folder mu runs in, where an agent may have put it.`, { hint: `Set ${setting} to a ${bin} outside it, or run mu from another folder.` })
    return named.found
  }
  const found = findProgram(bin, within)
  if (found === null) throw new Failure('program_not_found', `${bin} isn't on PATH, outside the folder mu runs in.`, { hint: `Install ${bin}${instead}.` })
  if ('inside' in found) throw new Failure('program_in_tree', `The only ${bin} on PATH is ${found.inside}, in the folder mu runs in, where an agent may have left it. muster won't run it.`, { hint: `Run mu from another folder${instead}.` })
  return found.found
}

/**
 * Whether `error` is `systemProgram` refusing a program that is there: one only where an agent may have left it, or a setting that
 * isn't an absolute path. Said as itself, never read as the service not being there; a program that isn't there at all is.
 */
export const refusedProgram = (error: unknown): error is Failure => error instanceof Failure && (error.reason === 'program_in_tree' || error.reason === 'program_setting_invalid')
