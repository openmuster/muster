import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import { posix, win32 } from 'node:path'

/**
 * A path as the system resolves it, links followed, and spelled as the disk spells it: the system's own
 * realpath gives a folder that ignores case its stored case, and a Windows short (8.3) name its long one, so
 * the same folder spelled another way is still the same folder. Itself when it can't be read.
 */
const real = (path: string) => {
  try {
    return realpathSync.native(path)
  } catch {
    return path
  }
}

/**
 * Whether `path` is one of `trees`, or inside one, each as given and as it really is, links followed. A path given inside a tree goes
 * through it wherever it leads: whoever writes the tree chooses where a link there points, and can point it elsewhere before the
 * program is started.
 */
export function insideAny(path: string, trees: string[], platform: string = process.platform): boolean {
  const paths = platform === 'win32' ? win32 : posix
  const forms = (one: string) => [paths.resolve(one), real(one)]
  const at = forms(path)
  return trees.some((tree) =>
    forms(tree).some((top) =>
      at.some((one) => {
        const inside = paths.relative(top, one)
        return inside === '' || (inside !== '..' && !inside.startsWith(`..${paths.sep}`) && !paths.isAbsolute(inside))
      }),
    ),
  )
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
    return insideAny(name, within, platform) ? { inside: name } : { found: name }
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
      if (insideAny(dir, within, platform) || insideAny(path, within, platform)) inside ??= path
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
