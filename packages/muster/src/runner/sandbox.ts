import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, closeSync, constants, existsSync, fchmodSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, watch, type FSWatcher } from 'node:fs'
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { Failure } from '../failure.ts'
import { PACKAGE_ROOT } from '../version.ts'
import { findProgram, pathFolders } from './program.ts'
import { gitFoldersByShape } from './worktrees.ts'

export type SandboxSupport = { ok: true; detail: string } | { ok: false; detail: string; fix: string }

/** What bwrap is asked to do to find out whether this machine lets it: a read-only root and no network. */
export const SANDBOX_PROBE: readonly string[] = ['--ro-bind', '/', '/', '--unshare-net', 'true']

/** The oldest Claude Code whose sandbox settings behave as this file writes them. */
export const CLAUDE_FLOOR = '2.1.336'

/** What an agent must never read, relative to the home folder: credentials of the person, not of the project. */
export const SECRET_PATHS: readonly string[] = ['.ssh', '.aws', '.gnupg', '.netrc', '.npmrc', '.docker/config.json', '.config/gh', '.kube', '.claude/.credentials.json', '.git-credentials', '.config/git/credentials', '.cargo/credentials.toml']

/** A sandboxed agent's PATH (`path`), and the entries of the run's own it leaves out (`left`), as `agentPath` makes it. */
export type AgentPath = { path: string; left: string[] }

/**
 * The PATH a sandboxed agent gets, and that muster finds what it runs for that run on: `path` without each entry that is or lies in
 * one of `folders`, the folders the agent works in or may write, as `lies` judges it. The CLI passes the judge it holds the board's
 * folder to (main.ts): at every link on the way and every `..` after a part that could be one, in the case the disk keeps. Claude
 * Code looks its own programs up on that PATH (git; bwrap and socat on Linux) before it enters its sandbox: one the agent left in
 * such a folder, node_modules/.bin under direnv or mise, would run outside it. So is each entry that isn't absolute. The rest keep
 * their order, as given; when none is left, the agent gets the system's own folders (`SYSTEM_PATH`). `left` is what was left out.
 */
export function agentPath(path: string | undefined, folders: string[], lies: (entry: string, folders: string[]) => boolean): AgentPath {
  const entries = path === undefined ? [] : path.split(delimiter)
  const named = path === undefined ? [] : pathFolders(path)
  // Not absolute (relative, or empty): a folder found from wherever a program runs. `path_relative` refuses it first.
  const out = entries.map((_, i) => !isAbsolute(named[i]!) || lies(named[i]!, folders))
  const kept = entries.filter((_, i) => !out[i])
  // None left, or none at all, is the system's own folders: a shell started with no PATH takes its own, which can end in `.`.
  return { path: (kept.length ? kept : SYSTEM_PATH.filter((dir) => !lies(dir, folders))).join(delimiter), left: named.filter((_, i) => out[i]) }
}

/** What a sandboxed agent's PATH is when none of the run's is left: the system's own folders, which no agent writes. */
const SYSTEM_PATH = ['/usr/bin', '/bin']

/**
 * Refuses a sandboxed agent a PATH with no entry left (see `agentPath`): every folder on it, the system's own included, is one the
 * agent works in or may write, as with a working folder of /usr where /bin links into it. With an empty PATH, a lookup by name
 * searches the folder it runs in: Claude Code, and the agent, would run a program the agent left there.
 */
export function refuseEmptyPath(ask: AgentPath): void {
  if (ask.path === '') throw new Failure('sandbox_unavailable', "muster won't start a sandboxed agent with an empty PATH: every folder on it, /usr/bin and /bin included, is one the agent works in or may write.", { hint: 'Give it a working folder, and a board, that hold neither /usr/bin nor /bin. Or run it without --sandbox.', exit: 2 })
}

/**
 * A program on `path` (this process's PATH when not given) by its absolute path, never in `within`: a folder the agent works in or
 * writes, where it could have left one of that name for muster to run outside the sandbox. One found only there is none.
 */
const outsideOf = (within: string[], path?: string) => (bin: string): string | undefined => {
  const found = findProgram(bin, within, path === undefined ? process.env : { PATH: path })
  return found && 'found' in found ? found.found : undefined
}

/**
 * Whether this machine can sandbox a run, and if not, what the person can do about it. On Linux, bwrap and socat are found on `path`,
 * the agent's (see `agentPath`), outside `within` (see `outsideOf`), and the probe runs the bwrap found, by its path.
 */
export function sandboxSupport(options: { platform?: NodeJS.Platform; within?: string[]; path?: string; find?: (bin: string) => string | undefined; probe?: (bwrap: string) => boolean } = {}): SandboxSupport {
  const platform = options.platform ?? process.platform
  if (platform === 'darwin') {
    return existsSync('/usr/bin/sandbox-exec') ? { ok: true, detail: 'sandbox-exec' } : { ok: false, detail: 'no sandbox-exec', fix: 'Run on a Mac that has /usr/bin/sandbox-exec, or on Linux.' }
  }
  if (platform === 'linux') {
    const find = options.find ?? outsideOf(options.within ?? [], options.path)
    const found = { bwrap: find('bwrap'), socat: find('socat') }
    const bwrap = found.bwrap
    const missing = (['bwrap', 'socat'] as const).filter((bin) => !found[bin])
    if (!bwrap || missing.length) return { ok: false, detail: `missing ${missing.join(' and ')}`, fix: 'Install them: sudo apt install bubblewrap socat' }
    const probe = options.probe ?? ((bin: string) => spawnSync(bin, SANDBOX_PROBE, { stdio: 'ignore', timeout: 10_000 }).status === 0)
    if (!probe(bwrap)) {
      return { ok: false, detail: 'bwrap cannot start', fix: 'The AppArmor setting held back the user namespaces bwrap needs. Add the AppArmor profile for bwrap that the running-agents guide gives.' }
    }
    return { ok: true, detail: 'bwrap and socat' }
  }
  return { ok: false, detail: `no sandbox for ${platform}`, fix: 'Run on macOS, Linux or WSL.' }
}

export type SandboxPlan = {
  /** The claim held by this local runner. Never supplied by the brief or agent environment. */
  completionTask?: number
  home: string
  cwd: string
  /**
   * The agent's PATH, as the plan was asked to make it: the run's, without the entries in folders the agent may write (see
   * `agentPath`). The agent is started with it, and found on it.
   */
  path: string
  /** Folders the agent may write. */
  writable: string[]
  /** Paths inside home the agent may read. Everything else under home is closed. */
  readable: string[]
  /** Paths inside a writable folder that stay read-only: what would run outside the sandbox later. */
  locked: string[]
  /**
   * Where a `commondir` in the run's git folders would be hostile (see `commonByShape` in worktrees.ts): the common folder's, which
   * is the run's git folder unless that is a linked worktree's. The Linux sandbox can't keep the agent from making one there. muster
   * watches them from the agent's start until its own steps for the run are over, and looks again before each git or check it runs
   * there. See `watchHostile` and `removeHostile`.
   */
  commondirs: string[]
  /** Never read, never written. */
  secrets: string[]
  /** The hosts the agent may reach. */
  hosts: string[]
  /** Variables of the agent's environment it may not read. */
  hiddenEnv: string[]
  /** Added to the agent's environment. */
  env: Record<string, string>
  /** The text of the folder's CLAUDE.md, read by muster: Claude Code would read a path from outside the sandbox. */
  claudeMd?: string
}

/** A path as given and as it really is. Where it doesn't exist yet, as its nearest folder that does, plus the rest. */
const forms = (path: string): string[] => {
  const rest: string[] = []
  let at = path
  for (;;) {
    try {
      const target = join(realpathSync(at), ...rest)
      return target === path ? [path] : [path, target]
    } catch {
      const up = dirname(at)
      if (up === at) return [path]
      rest.unshift(basename(at))
      at = up
    }
  }
}

/** Whether `path` is `of` or lies inside it, by path segment. */
const within = (path: string, of: string) => path === of || path.startsWith(of.endsWith('/') ? of : `${of}/`)

/** The first secret a working folder is, holds or sits inside, as the entry's path: the folder is closed to a sandboxed agent then. Needs no plan. */
export function secretIn(cwd: string, home: string, config?: string): string | undefined {
  const folders = forms(resolve(cwd))
  const secrets = [...SECRET_PATHS.map((path) => join(resolve(home), path)), ...(config ? [join(resolve(config), 'keys')] : [])].flatMap(forms)
  return secrets.find((secret) => folders.some((folder) => within(secret, folder) || within(folder, secret)))
}

/** Whether `path` is or lies inside one of `folders`, each as given and as it really is: one that isn't there yet as its nearest folder that is, plus the rest. */
export function liesIn(path: string, folders: string[]): boolean {
  const all = folders.flatMap((folder) => forms(resolve(folder)))
  return forms(resolve(path)).some((one) => all.some((folder) => within(one, folder)))
}

/** The paths of a list, each as its forms; an entry any of whose forms meets a secret is dropped in all of them. */
const clear = (paths: string[], secrets: string[]): string[] =>
  [...new Set(paths.map(forms).filter((all) => !all.some((one) => secrets.some((secret) => within(secret, one) || within(one, secret)))).flat())]

/** git's own variables would point it somewhere else than where it is asked. */
const cleanEnv = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({ ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))), ...extra })

/**
 * The git a sandboxed run's planning runs (`git` below), by its absolute path from `path`, the agent's PATH (see `agentPath`), never
 * in `within`: the folders its agent works in and writes, where it could have left a git (node_modules/.bin on PATH) to run outside the
 * sandbox. Without `path`, from this process's PATH. `git` is null when there is none at all, and nothing is asked of one; `inside` is
 * the only one there is, in such a folder or an entry `path` left out, for the caller to refuse.
 */
export function hostGit(within: string[], path?: AgentPath): { git: string | null } | { inside: string } {
  const found = findProgram('git', within, path === undefined ? process.env : { PATH: path.path })
  if (found !== null) return 'inside' in found ? { inside: found.inside } : { git: found.found }
  const left = path ? findProgram('git', [], { PATH: path.left.join(delimiter) }) : null
  return left && 'found' in left ? { inside: left.found } : { git: null }
}

/**
 * Where the run's PATH finds `bin` only in an entry `path`, the agent's PATH, left out: a folder the agent may write, where it could
 * have put it, and which a sandboxed agent can't run it from by name. Null when the agent's PATH finds one, or neither finds any.
 */
export function onlyLeftOut(bin: string, within: string[], path: AgentPath): string | null {
  if (findProgram(bin, within, { PATH: path.path }) !== null) return null
  const left = findProgram(bin, [], { PATH: path.left.join(delimiter) })
  return left && 'found' in left ? left.found : null
}

/**
 * The repository's linked worktrees, as `git` (see `hostGit`) lists them from `cwd`, each as it really is: not the main checkout (or
 * bare repository), which git lists first. None when git can't say. `-z` needs git 2.36; an older one is asked for lines.
 */
export function worktreesOf(cwd: string, git: string | null): string[] {
  // Judged on the filesystem first, outside the `try`: a hostile `commondir` throws, never reads as no worktrees.
  gitFoldersByShape(cwd)
  if (git === null) return []
  for (const [z, end] of [[['-z'], '\0'], [[], '\n']] as const) {
    try {
      const listed = execFileSync(git, ['-C', cwd, 'worktree', 'list', '--porcelain', ...z], { stdio: ['ignore', 'pipe', 'ignore'], env: cleanEnv() }).toString()
      return listed.split(end).filter((line) => line.startsWith('worktree ')).slice(1).map((line) => resolve(line.slice('worktree '.length)))
    } catch {
      // Asked again without -z, then none.
    }
  }
  return []
}

const gitOut = (git: string | null, args: string[], env: NodeJS.ProcessEnv): string[] | undefined => {
  if (git === null) return undefined
  try {
    return execFileSync(git, args, { stdio: ['ignore', 'pipe', 'ignore'], env }).toString().split('\n').map((line) => line.trim()).filter(Boolean)
  } catch {
    return undefined
  }
}

/** How far a chain of includes is followed: git itself gives up at 10. */
const INCLUDE_DEPTH = 10

/** The keys that name a config file to include. */
const INCLUDE_KEYS = '^include(if\\..+)?\\.path$'

/** What marks a name git expands as a path optional: `--type=path` drops it when no file has the name without it. */
const OPTIONAL = ':(optional)'

/** The values of a `--get-regexp -z` without an origin: each entry is the key, a newline and the value. */
const valuesOf = (out: Buffer): string[] =>
  out.toString().split('\0').flatMap((entry) => {
    const at = entry.indexOf('\n')
    return at < 0 || at === entry.length - 1 ? [] : [entry.slice(at + 1)]
  })

/**
 * The task clones muster made from the repository `repo`, wherever their root was: each is recorded as `branch.<branch>.musterClone`
 * in the repository's own config, which a confined agent can't write. A clone is no worktree git lists. None when git can't say.
 */
export function clonesOf(repo: string, git: string | null): string[] {
  gitFoldersByShape(repo)
  if (git === null) return []
  const listed = spawnSync(git, ['-C', repo, 'config', '--local', '-z', '--get-regexp', '^branch\\..*\\.musterclone$'], { env: cleanEnv(), stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 })
  return listed.status === 0 ? valuesOf(listed.stdout).filter(isAbsolute) : []
}

/** What git prints on stdout in `dir`, or nothing when it fails or takes longer than 10 s (a planted FIFO can make it wait). */
const gitLines = (git: string | null, dir: string, args: string[]): string[] => {
  if (git === null) return []
  const ran = spawnSync(git, ['-C', dir, ...args], { env: cleanEnv(), stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 })
  return ran.status === 0 ? ran.stdout.toString().split('\n').filter(Boolean) : []
}

/**
 * The git folders of the repositories the task clone `top` was made from, for a run that works in `cwd` and lets its agent write
 * `writable`: what only ever adds locks, never a grant. Two hints are asked, and neither is trusted: the repository that holds the
 * clone's parent folder (true of the default roots), and the objects the clone names as borrowed (its alternates, locked for a
 * sandboxed Claude Code, but a bypassed agent or Codex can rewrite them). A hint is taken only when its git folder lies outside the clone, `cwd` and every folder in `writable`, where no
 * earlier confined run of the clone could have made one, and its own config records a clone at `top`. None for anything else.
 */
export function originsOf(top: string, cwd: string, writable: string[], git: string | null): string[] {
  const own = forms(resolve(top))
  // Both folders git runs in are judged on the filesystem first: a hostile `commondir` throws.
  gitFoldersByShape(dirname(resolve(top)))
  gitFoldersByShape(top)
  const parent = gitLines(git, dirname(resolve(top)), ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  const borrowed = gitLines(git, top, ['count-objects', '-v']).flatMap((line) => (line.startsWith('alternate: ') ? [line.slice('alternate: '.length)] : [])).filter(isAbsolute).map(dirname)
  const hints = [...new Set([...parent, ...borrowed].filter(isAbsolute).map((git) => resolve(git)))]
  return hints.filter((hint) => !liesIn(hint, [top, cwd, ...writable]) && clonesOf(hint, git).some((clone) => forms(clone).some((one) => own.includes(one))))
}

/**
 * The objects folder of the repository `repo`, which its task clones borrow, and a sandboxed git in one must read. Read from the
 * repository's git folder, judged by its shape (a hostile `commondir` throws), never from a clone's `objects/info/alternates`: an
 * agent that isn't locked out of it can rewrite that, and a later run reuses the clone.
 */
export function objectsOf(repo: string): string[] {
  const common = gitFoldersByShape(repo)?.common
  return common ? [join(forms(resolve(common)).at(-1)!, 'objects')] : []
}

/**
 * Every config file git reads in `cwd`, as git's own `--includes` finds them, and every file an include in any of them names, read
 * now or not (a conditional include for another branch), followed to what those name in turn. Relative origins are resolved against
 * `base`, the folder git ran in. Nothing when git can't start or `cwd` isn't there; a failure when git can't list the config or
 * expand an include's name.
 */
function configFiles(bin: string | null, cwd: string, base: string, home: string): string[] {
  if (bin === null) return []
  const git = (args: string[]) => spawnSync(bin, args, { env: cleanEnv({ HOME: home }), stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 })
  const why = (result: ReturnType<typeof git>) => result.stderr?.toString().trim().split('\n')[0] || 'git gave no reason'
  const unreadable = (file: string, result: ReturnType<typeof git>) => new Failure('sandbox_unavailable', `A sandbox can't tell which config git would run: git can't read the includes in ${file} (${why(result)}).`, { hint: 'Fix or remove that include, then run it again.' })
  // A folder that isn't there has no config of its own, and no agent starts in it.
  if (!existsSync(cwd)) return []
  const read = git(['-C', cwd, 'config', '-z', '--list', '--show-origin', '--includes'])
  // A git that never started reads no config. One that started and failed (a bad line, includes nested more than 10 deep, an
  // include it reads now and can't expand) may be leaving out a file it would run.
  if (read.error && !read.pid) return []
  if (read.status !== 0) throw new Failure('sandbox_unavailable', `A sandbox can't tell which config git would run: git can't list the config in ${cwd} (${why(read)}).`, { hint: 'Fix the config or the include git names, then run it again.' })
  // With `--show-origin`: an origin, then the key, a newline and the value, each ended by a NUL.
  const parts = read.stdout.toString().split('\0')
  const files = new Set<string>()
  for (let i = 0; i + 1 < parts.length; i += 2) if (parts[i]!.startsWith('file:')) files.add(resolve(base, parts[i]!.slice('file:'.length)))
  // Each file is read on its own, so an include git skips now is still followed. A FIFO or a folder names nothing, and isn't opened.
  let next = [...files]
  for (let depth = 0; next.length && depth < INCLUDE_DEPTH; depth++) {
    const found: string[] = []
    for (const file of next) {
      if (!isFileAt(file)) continue
      // git expands each name as it does for an include (`~`, `~user/`, `%(prefix)/`): one left relative is the naming file's folder's.
      // In the working folder: git started in a repository it can't read fails there, whatever the file.
      const named = git(['-C', cwd, 'config', '-z', '--file', file, '--type=path', '--get-regexp', INCLUDE_KEYS])
      // The names as written too: git 2.55 reads one marked `:(optional)` as written, in the naming file's folder, where `--type=path`
      // takes the mark off, and drops the name when no file has it unmarked.
      const raw = git(['-C', cwd, 'config', '-z', '--file', file, '--get-regexp', INCLUDE_KEYS])
      for (const result of [named, raw]) if (result.status !== 0 && result.status !== 1) throw unreadable(file, result)
      const names = valuesOf(named.stdout)
      const written = valuesOf(raw.stdout)
      // A marked name, or every name once git has dropped one, is taken as written and as git expands it unmarked, file there or not.
      // So is a marked name's first folder: the agent could make it a link to a folder it writes.
      const dropped = names.length < written.length
      for (const value of written) {
        const marked = value.startsWith(OPTIONAL)
        if (!marked && !dropped) continue
        const bare = marked ? value.slice(OPTIONAL.length) : value
        const unmarked = git(['-C', cwd, 'config', '-z', '--file', '/dev/null', '--type=path', '--default', bare, '--get', 'muster.include'])
        if (unmarked.status !== 0 && unmarked.status !== 1) throw unreadable(file, unmarked)
        names.push(value, unmarked.stdout.toString().split('\0')[0] || bare, ...(marked ? [value.split('/')[0]!] : []))
      }
      for (const name of names) {
        const target = resolve(dirname(file), name)
        if (!files.has(target)) {
          files.add(target)
          found.push(target)
        }
      }
    }
    next = found
  }
  return [...files]
}

/** Whether a path is a regular file, through any link. */
const isFileAt = (path: string) => {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/** What a folder holds, as paths; nothing when it can't be read. */
const versionsIn = (folder: string): string[] => {
  try {
    return readdirSync(folder).map((name) => join(folder, name))
  } catch {
    return []
  }
}

const kind = (path: string) => {
  try {
    return lstatSync(path)
  } catch {
    return undefined
  }
}

/** Where a version manager keeps one tool per version: a `bin` in one has siblings (npm's lib) the tool needs. */
const INSTALL_TREES = ['/mise/installs/', '/.asdf/installs/', '/.nvm/versions/', '/fnm/node-versions/', '/.volta/tools/image/', '/.rbenv/versions/', '/.pyenv/versions/', '/.nodenv/versions/', '/.rustup/toolchains/']

/** A version manager whose `bin` holds shims that run the tools kept in the rest of its folder: that folder is opened whole. It holds toolchains, not secrets. */
const TOOL_HOMES = ['.volta']

/** Where such a folder keeps each version of a tool: each is an install prefix, with a global npmrc of its own. */
const TOOL_IMAGES = ['tools/image/node', 'tools/image/npm', 'tools/image/yarn']

/** Whether `path` lies inside home, as either is given or really is. */
const underHome = (path: string, home: string) => forms(home).some((one) => path !== one && within(path, one))

/**
 * The shims folders on PATH under home: a shim runs its tool through the manager's own files and config, which the sandbox closes
 * (asdf, mise's shims, pyenv, rbenv, nodenv), so tools from it may not run for an agent that can't read home.
 */
export function shimFolders(path: string, home: string): string[] {
  const at = resolve(home)
  return [...new Set(path.split(':').filter(isAbsolute).map((dir) => resolve(dir)).filter((dir) => basename(dir) === 'shims' && forms(dir).some((one) => underHome(one, at))))]
}

/** The host of a served board, which a sandboxed `mu` must reach; a board that is a file has none, and an address that isn't one is the board's own error to give. */
export function boardHost(url: string | undefined): string[] {
  if (!url) return []
  try {
    // An IPv6 address is bracketed in a URL and bare in a host list.
    return [new URL(url).hostname.replace(/^\[|\]$/g, '')]
  } catch {
    return []
  }
}

/** Whether a host is this machine: Claude Code's allowed domains have no ports, so such a host opens every port on it. */
export function isThisMachine(host: string): boolean {
  return host === 'localhost' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host)
}

/**
 * Everything a sandboxed run is allowed and denied, worked out once from where it runs. `treeRoots` are the folders task worktrees go in,
 * the task clones made from the repository and its linked worktrees, which are locked whole where the agent writes, unless it works
 * inside one. `readable`
 * is what the agent may read and not write beyond its own folders: the objects its task's clone borrows from the repository.
 * `platform` is the system whose sandbox the plan is for: this machine's, unless given. `git` is the git the plan asks, as `hostGit`
 * gives it; unless given, it is found that way here, outside `cwd` and `writable`, and the only one in them refuses the plan. `path` is
 * the agent's PATH, as `agentPath` gives it: the agent starts with it, and the plan opens the tools on it.
 */
export function sandboxPlan(options: { cwd: string; home: string; path: string; config: string; writable: string[]; cache: string; hosts?: string[]; hiddenEnv?: string[]; outside?: boolean; treeRoots?: string[]; readable?: string[]; platform?: NodeJS.Platform; git?: string | null }): SandboxPlan {
  // On Linux the sandbox closes a path that isn't there by making an empty file at it, with /dev/null over it that the agent can't
  // open: git dies on a `commondir` it can't read, inside the sandbox and outside it while the run lasts.
  const linux = (options.platform ?? process.platform) === 'linux'
  // Resolved first: containment is checked by segment, and `/home/ada/.`, `x/../.ssh` and `//.cargo` would slip past it.
  const home = resolve(options.home)
  const cwd = resolve(options.cwd)
  const cache = resolve(options.cache)
  const secrets = [...new Set([...SECRET_PATHS.map((path) => join(home, path)), join(resolve(options.config), 'keys')].flatMap(forms))]
  const asked = options.git === undefined ? hostGit([cwd, ...options.writable]) : { git: options.git }
  if ('inside' in asked) throw new Failure('program_in_tree', `muster won't run git from where an agent can write: the only git on PATH is ${asked.inside}, inside a folder the agent works in or may write.`, { hint: 'Install git elsewhere on PATH, or take that folder off PATH.' })
  const bin = asked.git

  // Judged on the filesystem before any git runs here (this plan's own, and git's in the folder below): a hostile `commondir` throws
  // `commondir_unsafe`, and no sandbox is made.
  gitFoldersByShape(cwd)
  const found = gitOut(bin, ['-C', cwd, 'rev-parse', '--absolute-git-dir', '--git-common-dir', '--show-toplevel'], cleanEnv())
  const [gitDir, commonDir] = (found ?? []).slice(0, 2).map((dir) => resolve(cwd, dir))
  const top = found?.[2]
  const pointer = join(cwd, '.git')
  const locked: string[] = []
  // `muster` holds muster's own lock and the view it brings a task's branch in through: written by muster alone.
  if (commonDir) for (const name of ['hooks', 'config', 'config.worktree', 'info', 'modules', 'muster']) locked.push(join(commonDir, name))
  // A git folder with a `commondir` takes its config, hooks, objects and refs from the folder that file names: one the agent made
  // names a config an unsandboxed git runs. A linked worktree's git folder has one, and it is locked; any other was refused above.
  // One that isn't there is locked too, except on Linux (see `linux`). Where one would be hostile is in `commondirs` on every
  // platform (Codex gets no locks anywhere): muster stops the agent the moment it sees one, removes it once the agent has exited,
  // looks again before it runs git or a check there, and holds the task.
  if (gitDir) {
    for (const name of ['hooks', 'config', 'config.worktree', 'commondir', 'gitdir']) {
      const path = join(gitDir, name)
      if (name === 'commondir' && linux && kind(path) === undefined) continue
      locked.push(path)
    }
  }
  const commondirs = [...new Set([...(gitDir && kind(join(gitDir, 'commondir')) === undefined ? [gitDir] : []), ...(commonDir ? [commonDir] : [])].map((git) => join(git, 'commondir')))]
  // Which objects a repository borrows: changed, a later git reads objects from a folder the agent chose, and a later run in a task's
  // clone can't tell which repository the clone came from. A commit, gc, repack or fetch never writes it. A task's clone always has
  // one. One that isn't there is locked too, except on Linux, where git inside the sandbox warns on every command that it can't read
  // what the sandbox puts there. A repository that borrows nothing gains nothing from one the agent adds: the agent writes its objects
  // folder anyway, and `originsOf` takes a repository one names only when it lies outside the folders the run writes and its own
  // config records the clone, and then only to add locks.
  for (const git of new Set([gitDir, commonDir])) {
    const alternates = git && join(git, 'objects', 'info', 'alternates')
    if (alternates && (!linux || kind(alternates) !== undefined)) locked.push(alternates)
  }
  // A worktree's pointer file names its git folder: rewritten, the next git outside the sandbox runs a folder the agent made.
  if (kind(pointer)?.isFile()) locked.push(pointer)
  // A `.git` that is not this run's own git folder is one the agent could make, with a config an unsandboxed git would run: when this
  // isn't a repository, is a folder inside one, or git can't say where it is, the name is closed (better one the agent can't commit to than one it can redirect).
  if (!found || !top || !forms(cwd).includes(resolve(top))) locked.push(pointer)
  // Where git really runs hooks from: `core.hooksPath` can name a folder in the working tree (husky's `.husky`), where a hook the
  // agent wrote would run outside the sandbox at the next commit or push. git answers relative to the folder it runs in, as that
  // folder really is, and reads the person's own config for it.
  const hooksAt = gitOut(bin, ['-C', cwd, 'rev-parse', '--git-path', 'hooks'], cleanEnv({ HOME: home }))?.[0]
  const real = forms(cwd).at(-1)!
  if (hooksAt) {
    // Each form: an absolute `core.hooksPath` can name the working folder through a link to it.
    const hooks = forms(resolve(real, hooksAt))
    locked.push(...hooks)
    // Inside the working folder and outside its git folder, the top folder under cwd that holds them is locked too: husky v9's
    // `.husky/_/<hook>` runs `.husky/<hook>`. (The git folder's own hooks are locked above, and the git folder must stay writable.)
    const own = hooks.some((hook) => [gitDir, commonDir].some((dir) => dir && forms(dir).some((form) => within(hook, form))))
    for (const inside of own ? [] : hooks.map((hook) => relative(real, hook))) {
      if (inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) continue
      const top = inside.split(sep)[0]!
      locked.push(join(cwd, top), join(real, top), join(cwd, inside))
    }
  }
  locked.push(join(cwd, '.claude'), join(cwd, '.mcp.json'))
  if (options.outside) locked.push(join(cwd, 'CLAUDE.md'), join(cwd, 'AGENTS.md'))

  // A worktree commits into the common folder's objects, refs and logs and its own folder, and nothing else there: the rest holds
  // the other worktrees' pointers and config, which an unsandboxed git would run. A plain repository lists its worktrees there.
  // A git folder outside cwd that is no worktree's (a subfolder of a repository, a submodule, a separate git dir) is its own common folder, and is written whole, with the locks above.
  const outside = commonDir && gitDir && !within(commonDir, cwd)
  const shared = !outside ? [] : commonDir !== gitDir ? [join(commonDir, 'objects'), join(commonDir, 'refs'), join(commonDir, 'reftable'), join(commonDir, 'logs'), gitDir] : [commonDir]
  if (commonDir && gitDir === commonDir) locked.push(join(commonDir, 'worktrees'))
  const writable = [...options.writable.map((path) => resolve(path)), cache, ...shared]
  // Every folder the agent writes, in every form: what lies in one is the agent's to fill.
  const agents = [cwd, ...writable].flatMap(forms)

  // The repository's other worktrees in a folder the agent writes, such as task worktrees a bypassed run made in the board's folder
  // or in the working folder: one task's agent could change another's work, and what a person's git there runs. And the folders task
  // worktrees go in, whole: a worktree another run makes there later, and a link planted where muster would make one. Never the run's
  // own folder, nor one that holds it. git names each as it really is: it is locked under every form of the folder it lies in.
  const own = forms(cwd)
  for (const tree of [...worktreesOf(cwd, bin), ...(options.treeRoots ?? []).map((root) => resolve(root))]) {
    const all = forms(tree)
    if (own.some((one) => all.some((form) => within(one, form)))) continue
    for (const folder of [cwd, ...writable]) {
      const each = forms(folder)
      const under = each.flatMap((form) => all.filter((one) => within(one, form)).map((one) => relative(form, one)))[0]
      if (under !== undefined) locked.push(...each.map((form) => join(form, under)))
    }
  }

  // A config file git includes (`include.path`, `includeIf`) from a folder the agent writes is config an unsandboxed git runs, as `.git/config` is.
  for (const file of configFiles(bin, cwd, top ? resolve(top) : real, home)) if (forms(file).some((one) => agents.some((folder) => within(one, folder)))) locked.push(file)

  // Git's own global files: the folder they sit in also holds the credential store, so only the files are opened.
  const global = gitOut(bin, ['config', '--global', '--get', 'core.excludesFile'], cleanEnv({ HOME: home }))?.[0]
  const excludes = global ? [global.startsWith('~/') ? join(home, global.slice(2)) : resolve(home, global)] : []
  const git = [join(home, '.gitconfig'), join(home, '.config/git/config'), join(home, '.config/git/ignore'), join(home, '.config/git/attributes'), ...excludes]

  // A toolchain on PATH needs its siblings (npm finds its lib beside bin), but only inside a version manager's tree: a bin elsewhere sits beside whatever else its owner keeps.
  // Each form of an entry is tested: fnm puts a link per shell on PATH (in home, or in the runtime folder outside it) to the install folder it really is.
  // Such a link is opened too, as macOS follows only a link it may read, and it opens nothing more than the folder it names. A parent that holds a
  // secret is dropped below, and the bin itself stays.
  // An entry in a folder the agent writes is its to fill: a link it planted there (in a folder mise's `_.path` or direnv's `PATH_add` puts on PATH,
  // or node_modules/.bin) would open what it names to the next run. Its tools still run, from a folder the agent reads anyway.
  const opened: string[] = []
  const tools = options.path
    .split(':')
    .filter(isAbsolute)
    .map((dir) => resolve(dir))
    .flatMap((dir) => {
      const all = forms(dir)
      if (!all.some((one) => underHome(one, home)) || all.some((one) => agents.some((folder) => within(one, folder)))) return []
      const parents = all.filter((one) => basename(one) === 'bin' && (INSTALL_TREES.some((tree) => `${dirname(one)}/`.includes(tree)) || TOOL_HOMES.includes(basename(dirname(one))))).map(dirname)
      const links = all.map(dirname).filter((parent) => !parents.includes(parent) && forms(parent).some((one) => parents.includes(one)))
      opened.push(...parents, ...links)
      return [dir, ...parents, ...links]
    })
  // An install folder holds the global npmrc, where `npm config set --global` keeps a registry token: closed like any secret. A tool
  // home opened whole holds one in each version it keeps, as it is when the run starts (the agent can't add one there).
  const images = opened.filter((parent) => TOOL_HOMES.includes(basename(parent))).flatMap((at) => TOOL_IMAGES.flatMap((tool) => versionsIn(join(at, tool))))
  const npmrcs = [...opened, ...images].map((parent) => join(parent, 'etc/npmrc')).flatMap(forms)

  return {
    home,
    cwd,
    writable: clear(writable, secrets),
    // allowRead beats denyRead, so nothing that is or holds a secret, or sits inside one, may be listed.
    // mu's own package too, so the agent runs the same `mu`: a global install under home sits in a folder nothing else here opens.
    readable: clear([cwd, ...writable, ...(commonDir ? [commonDir] : []), ...(gitDir ? [gitDir] : []), ...(options.readable ?? []).map((path) => resolve(path)), ...git, ...tools, ...(PACKAGE_ROOT ? [PACKAGE_ROOT] : [])], secrets),
    locked: [...new Set(locked.flatMap(forms))],
    commondirs,
    // After `clear`: the install folder that holds one stays readable.
    secrets: [...new Set([...secrets, ...npmrcs])],
    path: options.path,
    hosts: options.hosts ?? [],
    hiddenEnv: options.hiddenEnv ?? [],
    // Node 22 says on stderr that using a proxy from the environment is experimental, before any code of ours runs: only a flag hides it.
    env: { MUSTER_SANDBOXED: '1', NODE_USE_ENV_PROXY: '1', NODE_OPTIONS: '--disable-warning=UNDICI-EHPA', npm_config_cache: join(cache, 'npm'), XDG_CACHE_HOME: cache },
    ...claudeMdOf(cwd),
  }
}

/** Whether something is at `path`, or may be: one muster can't look at (an agent took its folder's search bit away) counts. */
const present = (path: string) => {
  try {
    lstatSync(path)
    return true
  } catch (error) {
    return !['ENOENT', 'ENOTDIR'].includes((error as { code?: string }).code ?? '')
  }
}

/** Whether `info` is the folder `seen` was, by device and inode, and this user's. */
const sameOwnFolder = (info: { dev: number; ino: number; uid: number; isDirectory(): boolean }, seen: { dev: number; ino: number }) =>
  info.isDirectory() && info.dev === seen.dev && info.ino === seen.ino && (process.getuid === undefined || info.uid === process.getuid())

/** A handle on a folder that needs no read bit, which `fs.constants` doesn't name: `O_SEARCH` on macOS, `O_PATH` on Linux. */
const O_SEARCH = 0x40000000
const O_PATH = 0o10000000

/**
 * Gives a folder of this user's its owner's read, write and search bits back, when it lacks one: through a handle opened without
 * following a link, and only when the handle is the folder lstat saw (by device and inode) and this user's. The new mode keeps the
 * group's and others' read and search bits, and drops what an agent may have added: their write bits, setuid, setgid and sticky.
 * The handle is a reading one when it opens; else, with the read bit taken away, one that needs none: `O_SEARCH` on macOS, which
 * needs the search bit, and `O_PATH` on Linux, which needs nothing, its mode changed through `/proc/self/fd`. Whether one opened:
 * none does on macOS with no search bit, or on another system. Nothing is ever changed by the folder's path, which could be swapped
 * for a link between a look and the change.
 */
export function reopen(dir: string): boolean {
  const seen = kind(dir)
  if (!seen?.isDirectory()) return false
  const handles: [number, (fd: number, mode: number) => void][] = [[constants.O_RDONLY, fchmodSync]]
  if (process.platform === 'darwin') handles.push([O_SEARCH, fchmodSync])
  if (process.platform === 'linux') handles.push([O_PATH, (fd, mode) => chmodSync(`/proc/self/fd/${fd}`, mode)])
  for (const [flag, change] of handles) {
    let fd: number
    try {
      fd = openSync(dir, flag | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    } catch (error) {
      if ((error as { code?: string }).code === 'EACCES') continue
      return false
    }
    try {
      const info = fstatSync(fd)
      if (!sameOwnFolder(info, seen)) return false
      if ((info.mode & 0o700) !== 0o700) change(fd, (info.mode & 0o755) | 0o700)
      return true
    } catch {
      return false
    } finally {
      closeSync(fd)
    }
  }
  return false
}

/** How deep in a `commondir` that is a folder muster gives folders their owner's bits back: what lies deeper is left, and said. */
const REOPEN_DEPTH = 16

/** A folder and each folder in it, down to `REOPEN_DEPTH`, opened to its owner (see `reopen`): never through a link, as lstat sees one. */
function reopenTree(dir: string, depth = 0): void {
  if (depth > REOPEN_DEPTH || !reopen(dir)) return
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return
  }
  for (const name of names) if (kind(join(dir, name))?.isDirectory()) reopenTree(join(dir, name), depth + 1)
}

/** A hostile `commondir` muster found, and why it is still there, when it is. */
export type Removed = { path: string; left?: string }

/**
 * Removes what is at each of `paths` (a plan's `commondirs`, or one muster's git refused), as it is: a link as a link and a folder
 * whole, never resolved first. When it returns, each is gone, or no git can reach it: its folder has no search bit, and muster
 * couldn't give it back. Each comes with why it is still there, when it is: then `commonByShape` in worktrees.ts refuses every later
 * run there. The paths are this machine's, never a thread's.
 *
 * Asked only once the agent has exited, never while it runs: nothing sandboxed outlives it (Claude Code's Linux sandbox runs each
 * command under bwrap with --die-with-parent), so the tree is still. The folder each is in must be a real folder, not a link an agent
 * put in place of `.git`. Each is removed first with no mode changed, which needs only the folder's write and search bits. When it is
 * still there, the folder gets its owner's bits back (see `reopen`), and so does one that is a folder, with its own folders (see
 * `reopenTree`), and it is removed again. Nothing wider is changed. A folder's name proves nothing (a main git folder made with
 * `--separate-git-dir` can sit at `<x>/worktrees/<id>`): each of `paths` is a place git writes none, or one `commonByShape`
 * judged hostile, and is removed.
 */
export function removeHostile(paths: readonly string[]): Removed[] {
  return [...new Set(paths)].filter(present).map((path) => {
    const dir = dirname(path)
    const parent = kind(dir)
    if (parent?.isSymbolicLink()) return { path, left: `${dir} is a link, not a folder: muster removes nothing through it` }
    if (!parent?.isDirectory()) return { path, left: `muster can't look at ${dir}` }
    let why: string | undefined
    const remove = () => {
      try {
        rmSync(path, { recursive: true, force: true })
      } catch (error) {
        why = error instanceof Error ? error.message : String(error)
      }
    }
    remove()
    if (present(path)) {
      reopen(dir)
      if (kind(path)?.isDirectory()) reopenTree(path)
      remove()
    }
    if (!present(path)) return { path }
    // Still there: say whether git can reach it, which takes the folder's search bit. muster couldn't give the bits back when no
    // handle on the folder opened (macOS with no search bit, Linux without /proc), or it isn't this user's.
    const now = kind(dir)
    if (now === undefined) return { path, left: `muster can't look at ${dir} now: no git can reach the file until it can` }
    if ((now.mode & 0o100) === 0) return { path, left: `${dir} has no search bit, and muster couldn't give its owner's bits back: no git can reach the file until it has one` }
    return { path, left: `${why ?? "muster couldn't remove it"}: git can still reach it` }
  })
}

/**
 * Watches `paths` (a plan's `commondirs`) while the run lasts, and says which are there to `seen`, every time it looks and finds one:
 * the caller stops the agent, and removes them once it has exited (see `removeHostile`). On Linux a `commondir` the agent makes is
 * live on the host until then: git a person runs in that repository, such as the one a shell prompt runs, would follow it. The
 * folders that hold them are watched, which Linux reports for writes made inside the sandbox too, and they are looked at every
 * `everyMs` besides, for a filesystem whose watching reports nothing, or a folder replaced since. Gives back what stops it all, for
 * when muster's own steps for the run are over.
 */
export function watchHostile(paths: readonly string[], seen: (found: string[]) => void, everyMs = 1000): () => void {
  if (!paths.length) return () => {}
  let over = false
  const look = () => {
    if (over) return
    const found = paths.filter(present)
    if (found.length) seen(found)
  }
  const watchers: FSWatcher[] = []
  for (const folder of new Set(paths.map((path) => dirname(path)))) {
    try {
      // A folder that can't be watched (gone, or past the system's limit on watches) is left to the look every `everyMs`.
      watchers.push(watch(folder, { persistent: false }, look).on('error', () => {}))
    } catch {
      // As above.
    }
  }
  const timer = setInterval(look, everyMs)
  timer.unref()
  // What the agent made before the folders were watched.
  look()
  return () => {
    over = true
    clearInterval(timer)
    for (const watcher of watchers) watcher.close()
  }
}

const INSTRUCTIONS_MAX = 100 * 1024

/** The folder's CLAUDE.md, when it is a plain file of a sensible size: a link could carry a secret into the prompt. */
function claudeMdOf(cwd: string): { claudeMd?: string } {
  let fd: number | undefined
  try {
    // Opened without following a link or waiting for a writer (a FIFO would block here for ever), and judged on the open handle: a hard link to a secret is a plain file with a second name.
    fd = openSync(join(cwd, 'CLAUDE.md'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = fstatSync(fd)
    if (!info.isFile() || info.nlink !== 1 || info.size > INSTRUCTIONS_MAX) return {}
    return { claudeMd: readFileSync(fd, 'utf8') }
  } catch {
    return {}
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/** Signing wants a key or an agent the sandbox can't reach: its commits are signed, if at all, by whoever merges them. Added after the rest of the environment is built, on top of whatever count it holds. */
export function signingOff(env: Record<string, string>): Record<string, string> {
  const count = env.GIT_CONFIG_COUNT
  const n = count !== undefined && /^\d+$/.test(count) ? Number(count) : 0
  return {
    [`GIT_CONFIG_KEY_${n}`]: 'commit.gpgsign',
    [`GIT_CONFIG_VALUE_${n}`]: 'false',
    [`GIT_CONFIG_KEY_${n + 1}`]: 'tag.gpgsign',
    [`GIT_CONFIG_VALUE_${n + 1}`]: 'false',
    GIT_CONFIG_COUNT: String(n + 2),
  }
}

/** Claude Code's `--settings` for a plan. Its paths start with `//` when they are absolute: one slash means relative to the settings file. */
export function claudeSettings(plan: SandboxPlan): Record<string, unknown> {
  const abs = (path: string) => `/${path}`
  const unique = (paths: string[]) => [...new Set(paths)].map(abs)
  return {
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: true,
      filesystem: {
        allowWrite: plan.writable.map(abs),
        denyWrite: unique([...plan.locked, ...plan.secrets]),
        denyRead: unique([...forms(plan.home), ...plan.secrets]),
        allowRead: plan.readable.map(abs),
      },
      network: { allowedDomains: plan.hosts },
      // Objects: a bare name fails Claude Code's validation and the run refuses to start.
      credentials: { envVars: plan.hiddenEnv.map((name) => ({ name, mode: 'deny' })) },
    },
    // A secret is often a file, and `/**` matches only what is inside a folder: both are denied.
    permissions: {
      ...(plan.completionTask && Number.isSafeInteger(plan.completionTask) && plan.completionTask > 0
        ? { allow: [`Bash(mu tasks complete ${plan.completionTask})`] }
        : {}),
      deny: [...plan.secrets.flatMap((path) => [`Read(${abs(path)})`, `Read(${abs(path)}/**)`]), ...plan.locked.flatMap((path) => [`Edit(${abs(path)})`, `Edit(${abs(path)}/**)`])],
    },
  }
}
