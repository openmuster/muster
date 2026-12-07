import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { accessSync, appendFileSync, closeSync, constants, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync, type Stats } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { Failure, misuse } from '../failure.ts'
import { programFor, runFolder } from './program.ts'

/**
 * The branch a task works on: `muster/<board>/<task>`, the board by the first 8 characters of its mark.
 * Task IDs are a board's own, so two boards' task 1 are two branches.
 */
export const branchOf = (board: string, task: number) => `muster/${short(board)}/${task}`
const short = (board: string) => board.slice(0, 8)

/** Where task worktrees go in a repository, unless the run names another folder. */
export const DEFAULT_ROOT = join('.muster', 'worktrees')
/** Where they go instead when the board's own folder would hold `DEFAULT_ROOT`, as with `--dir ./.muster`. */
export const SIBLING_ROOT = '.muster-worktrees'

/**
 * Git as muster runs it. A task's agent writes all of its clone, `.git` included, so nothing it could have
 * set runs code here: hooks, fsmonitor, an ssh command, an external diff, a pager and an alternate's refs
 * command are turned off for each call, no config but the repository's own is read (not the machine's, not
 * the user's global one), no replace ref is honoured, nothing is fetched lazily, and no `GIT_*` variable of
 * this process's own reaches git. Those keys are depth, not the control: no list of keys can be complete, so
 * muster's git must never take config from a folder an agent writes. It never runs with a clone's own `.git`
 * as its git folder (see `withView`), nor where a `commondir` would point it elsewhere (see `commonByShape`),
 * and reaches the repository through a git folder of its own (see `repoGit`).
 */
const SAFE = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.sshCommand=', '-c', 'diff.external=', '-c', 'core.pager=cat', '-c', 'core.askPass=', '-c', 'credential.helper=', '-c', 'core.alternateRefsCommand=', '-c', 'core.alternateRefsPrefixes=']
const gitEnv = (extra: Record<string, string> = {}) => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))),
  // A replace ref would swap one object for another in what muster reads.
  GIT_NO_REPLACE_OBJECTS: '1',
  GIT_NO_LAZY_FETCH: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_ATTR_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
  ...extra,
})
/**
 * git by its absolute path, found on this process's own PATH and never in the folder it runs in: that folder is
 * the repository or a task's clone, which an agent writes, and Windows would look for a bare `git` there first.
 * `also` names more such folders: the repository, for a call in a clone; for a run, every folder its agent may write, the folder
 * `--cwd` names among them, for its plan (`repoOf`, `workspaceRoot`, `treeFolder`) and its task's clone (`openTree`,
 * `importBranch`, `closeTree`); and for `mu worktrees`, the folder `--cwd` names, for every git it runs on task worktrees. Nor in
 * the folder `mu` runs in. In either, a confined agent may have worked: a linked worktree outside the repository's top folder, or one
 * of a bare repository, isn't the repository's own folder, and tools such as npx, direnv and mise put its `node_modules/.bin`
 * first on PATH. The folder `mu` runs in is let go when it is your home folder, or one that holds it, such as `/`: it may hold
 * the git you installed, or every git, and `mu run` confines no agent there while it holds muster's config folder
 * (`cwd_holds_config`). Only when it is seen to hold it: a home folder that can't be judged lets nothing go, nor does an empty or
 * relative `HOME` (`runFolder`). A `HOME` inside a folder a confined agent may write, such as `/tmp` in a container, lets
 * that folder go too: the agent could write your shell's startup files there already. `pushBundle` finds its git here too: it
 * runs with the GitHub token in its environment. See program.ts.
 */
export const gitIn = (within: string[]) => {
  const found = programFor('git', [...within, ...runFolder()])
  if ('refused' in found) throw new Failure(found.refused.kind, `muster won't run git from where an agent can write: ${found.refused.message}`)
  return found.path
}
/**
 * The one way muster runs git. Before each call, every git folder the call uses is judged by its shape (`commonByShape`), read from
 * the filesystem: the one `GIT_DIR` or `--git-dir` names, a view's common folder, or the one git would find from where it runs. A
 * hostile `commondir` there throws `commondir_unsafe`, and no git runs. git itself is found as `gitIn` finds it, outside `cwd` and
 * `also`.
 */
function run(args: string[], cwd: string, env: Record<string, string | undefined>, also: string[] = []): string {
  const named = args.indexOf('--git-dir')
  if (env.GIT_COMMON_DIR !== undefined) ownCommon(env.GIT_COMMON_DIR)
  else if (env.GIT_DIR !== undefined) commonByShape(env.GIT_DIR)
  else if (named >= 0) commonByShape(resolve(cwd, args[named + 1]!))
  else gitFoldersByShape(args[0] === '-C' ? args[1]! : cwd)
  return execFileSync(gitIn([cwd, ...also]), [...SAFE, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env }).trim()
}
const git = (cwd: string, args: string[], also: string[] = []) => run(['-C', cwd, ...args], cwd, gitEnv(), also)
/** `git`, or null when git fails. A hostile `commondir` is never a null: it throws, so the caller holds or refuses. */
const tryGit = (cwd: string, args: string[], also: string[] = []): string | null => {
  try {
    return git(cwd, args, also)
  } catch (error) {
    // git that wasn't run says nothing about the repository: that is said, never read as a no.
    if (error instanceof Failure) throw error
    return null
  }
}

/** The longest `commondir`, gitfile or HEAD muster reads: git writes a short path or a ref. */
const SMALL = 4096

/** Why muster runs no git where a `commondir` would point it elsewhere: see `commonByShape`. */
export const COMMONDIR_UNSAFE = 'commondir_unsafe'

/**
 * How a person deletes a hostile `commondir` (a file, a folder or a link), for this machine's stderr alone, never a hold's reason or
 * a thread. A command to paste, its folder's owner bits given back first, only when that folder and each folder above it up to the
 * git folder are real folders as lstat sees them: through a link, `chmod` and `rm` would act where it leads. Otherwise no command,
 * and the folder muster couldn't vouch for, named as found.
 */
export function howToDelete(file: string): { command: string } | { why: string } {
  return throughFolders(dirname(file), gitFolderOf(file), `chmod u+rwx ${quoted(dirname(file))} && rm -rf ${quoted(file)}`)
}
/**
 * How a person lets muster look for a `commondir` where it couldn't (see `unseen`), for this machine's stderr alone, and nothing
 * removed, as muster can't tell whether the file there is git's own: what to `give` back and the command that does it. A plain file
 * lstat sees gets its owner's read bit back; else the folder muster couldn't look in, the nearest above `file` that lstat sees, its
 * owner's bits. A command only through real folders, as `howToDelete`, and, for a folder above the git folder, only that one.
 */
export function howToLook(file: string): { command: string; give: string } | { why: string } {
  const top = gitFolderOf(file)
  const dir = closedFolder(file)
  if (dir === undefined) {
    const how = throughFolders(dirname(file), top, `chmod u+r ${quoted(file)}`)
    return 'command' in how ? { ...how, give: "give the file its owner's read bit back" } : how
  }
  // Above the git folder (a checkout muster can't look in), only the folder the command acts on is checked, never each one up to
  // `/`, where a link such as macOS's /var is no one's doing.
  const above = top.startsWith(dir.endsWith(sep) ? dir : `${dir}${sep}`)
  const how = throughFolders(dir, above ? dir : top, `chmod u+rwx ${quoted(dir)}`)
  return 'command' in how ? { ...how, give: "give the folder muster can't look in its owner's bits back" } : how
}
/**
 * The folder muster couldn't look in for a `commondir` at `file`: the nearest above it that lstat sees. Undefined when lstat sees the
 * file itself, which muster then couldn't read.
 */
export function closedFolder(file: string): string | undefined {
  if (seen(file) !== undefined) return undefined
  let dir = dirname(file)
  while (seen(dir) === undefined && dirname(dir) !== dir) dir = dirname(dir)
  return dir
}
const seen = (path: string) => {
  try {
    return lstatSync(path)
  } catch {
    return undefined
  }
}
/** `command`, when `from` and each folder above it up to `top` are real folders as lstat sees them; else the one that isn't, as found. */
function throughFolders(from: string, top: string, command: string): { command: string } | { why: string } {
  for (let dir = from; ; dir = dirname(dir)) {
    let found: Stats
    try {
      found = lstatSync(dir)
    } catch {
      return { why: `muster can't look at ${dir}: check whether it is a link, and where it leads, before you remove the link or the file` }
    }
    if (found.isSymbolicLink()) return { why: `${dir} is a link: check where it leads before you remove the link or the file` }
    if (!found.isDirectory()) return { why: `${dir} isn't a folder: check what it is before you remove anything there` }
    if (dir === top || dirname(dir) === dir) return { command }
  }
}
/** The git folder a `commondir` is in: the `.git` above it, else a linked worktree's common folder, else its own folder. */
const gitFolderOf = (file: string) => {
  for (let dir = dirname(file); dirname(dir) !== dir; dir = dirname(dir)) if (basename(dir) === '.git') return dir
  const own = dirname(file)
  return basename(dirname(own)) === 'worktrees' ? dirname(dirname(own)) : own
}
const quoted = (path: string) => `'${path.replaceAll("'", `'\\''`)}'`
/** The refusal of a hostile `commondir` at `file`, judged by its shape: its hint deletes it (`howToDelete`). */
const unsafe = (file: string) => {
  const how = howToDelete(file)
  return new Failure(COMMONDIR_UNSAFE, `${file} is a commondir file git would never make: it would point git at the config and hooks of a folder someone chose, so muster runs no git there.`, {
    hint: 'command' in how ? `Delete it, then run again: ${how.command}` : `${how.why}. Then run again.`,
    exit: 2,
    data: { path: file },
  })
}
/**
 * The refusal of a `commondir` at `file` that muster may not look for, or may not read (EACCES): its hint deletes nothing, as the
 * file may be git's own, and gives only the owner's bits back (`howToLook`), so the next run can judge it.
 */
const unseen = (file: string) => {
  const how = howToLook(file)
  return new Failure(COMMONDIR_UNSAFE, `muster may not look for, or read, a commondir file at ${file}, so it can't tell whether it is git's own or one that would point git at the config and hooks of a folder someone chose: muster runs no git there.`, {
    hint: 'command' in how ? `${how.give[0]!.toUpperCase()}${how.give.slice(1)}, then run again so muster can judge the file: ${how.command}` : `${how.why}. Then run again.`,
    exit: 2,
    data: { path: file, unseen: true },
  })
}
/** The refusal of a `commondir` at `file` that muster couldn't look for or read for another reason (`code`): no command, as no mode would help. */
const unreadable = (file: string, code: string) =>
  new Failure(COMMONDIR_UNSAFE, `muster couldn't look for, or read, a commondir file at ${file} (${code}), so it can't tell whether it is git's own or one that would point git at the config and hooks of a folder someone chose: muster runs no git there.`, {
    hint: `Find out why muster can't read it (${code}), then run again.`,
    exit: 2,
    data: { path: file, code },
  })
/** Why muster couldn't look for or read a `commondir`: unseen when it may not (EACCES), else the error's code. */
const unlooked = (file: string, code: string) => (code === 'EACCES' ? unseen(file) : unreadable(file, code))

/** A path's lstat, null when nothing is there; anything else that stops muster looking fails closed. */
const lstatOr = (file: string) => {
  try {
    return lstatSync(file)
  } catch (error) {
    const code = (error as { code?: string }).code ?? 'EIO'
    if (['ENOENT', 'ENOTDIR'].includes(code)) return null
    throw unlooked(file, code)
  }
}

/** A small plain file's text, never through a link and never waiting on a writer (a FIFO); null when it isn't one. */
function small(file: string): string | null {
  const read = smallOr(file)
  return typeof read === 'string' ? read : null
}
/** `small`, or, when muster couldn't open or read the file, the error's code. */
function smallOr(file: string): string | null | { code: string } {
  let fd: number | undefined
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = fstatSync(fd)
    if (!info.isFile() || info.size > SMALL) return null
    return readFileSync(fd, 'utf8')
  } catch (error) {
    const code = (error as { code?: string }).code
    return code === undefined ? null : { code }
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/**
 * The common folder of the git folder `gitDir`, where git keeps its config, hooks, objects and refs, judged by the folder's shape
 * and read from the filesystem, never by asking git: git's answer already follows what is being judged. git makes a `commondir`
 * in one place only, a linked worktree's own folder `<common>/worktrees/<id>/`, and it names that `<common>`: `git worktree add`
 * (with `worktree.useRelativePaths` too), `move` and `repair` write `../..`, also for a bare repository's worktree and a
 * submodule's (`.git/modules/<name>/worktrees/<id>`), while `init`, `clone`, `--separate-git-dir` and a submodule itself make
 * none. Any other `commondir` is hostile, however and whenever it got there: one in a `.git` folder, in a task clone's, in a
 * common folder, or in a `worktrees/<id>` folder that names another folder. It throws `commondir_unsafe`, and muster runs no git
 * there. A sandboxed agent on Linux can make one in the git folder it writes (see `watchHostile` in sandbox.ts).
 *
 * Where this stops: muster defends against what one confined agent can do alone. What takes a second run in the same checkout
 * within an instant (its agent making one between this look and the git after it), or a layout git doesn't make, is in the docs,
 * not in code.
 */
export function commonByShape(gitDir: string): string {
  const file = join(gitDir, 'commondir')
  const found = lstatOr(file)
  if (found === null) return ownCommon(gitDir)
  const worktrees = dirname(gitDir)
  if (!found.isFile() || basename(worktrees) !== 'worktrees') throw unsafe(file)
  // One muster may not read, in the one place git makes one, may be git's own: nothing to delete there.
  const named = smallOr(file)
  if (typeof named === 'object' && named !== null) throw unlooked(file, named.code)
  // git takes the file's text without its line ends, relative to the folder it is in.
  const path = named?.replace(/[\r\n]+$/, '')
  if (!path || !sameFolder(resolve(gitDir, path), dirname(worktrees))) throw unsafe(file)
  return ownCommon(dirname(worktrees))
}
/** A common folder, which never has a `commondir` of its own. */
function ownCommon(common: string): string {
  const file = join(common, 'commondir')
  if (lstatOr(file) !== null) throw unsafe(file)
  return common
}
const sameFolder = (a: string, b: string) => {
  try {
    return realpathSync(a) === realpathSync(b)
  } catch {
    return false
  }
}

/** Whether `dir` has a HEAD git takes as one, as git asks before it reads a `commondir`: a ref, a commit's ID, or a link into refs. */
function headIn(dir: string): boolean {
  const head = join(dir, 'HEAD')
  try {
    if (lstatSync(head).isSymbolicLink()) return readlinkSync(head).startsWith('refs/')
  } catch {
    return false
  }
  const text = small(head) ?? ''
  return /^ref:\s*refs\//.test(text) || /^[0-9a-f]{40}(?:[0-9a-f]{24})?(?:\s|$)/.test(text)
}

/** Whether a common folder has what git looks for in one: objects and refs it can enter. */
const complete = (common: string) => ['objects', 'refs'].every((name) => {
  try {
    accessSync(join(common, name), constants.X_OK)
    return true
  } catch {
    return false
  }
})

/**
 * The git folder git would use in `cwd`, and its common folder, found as git finds them and read from the filesystem: from `cwd`
 * up, the first `.git` that is a git folder or a file naming one, else the level itself when it is a git folder (a bare
 * repository). Each `commondir` met on the way is judged (`commonByShape`) before anything else, as git would follow it. Undefined
 * when `cwd` is in no repository, or isn't a folder.
 */
export function gitFoldersByShape(cwd: string): { gitDir: string; common: string } | undefined {
  let at = resolve(cwd)
  if (statOf(at)?.isDirectory() !== true) return undefined
  for (;;) {
    const dotGit = join(at, '.git')
    const kind = statOf(dotGit)
    if (kind?.isFile()) {
      // A file names the git folder, as a linked worktree's or a submodule's does, on its one line: a `gitdir:` on a later line names
      // none. git fails, and looks no higher, when it names none.
      const named = /^gitdir: (.+?)\s*$/.exec(small(dotGit) ?? '')?.[1]
      if (named === undefined) return undefined
      const dir = resolve(at, named)
      // Its `commondir` is judged first, before its HEAD: one muster can't look at (the folder's bits taken away) refuses, never
      // reads as no repository.
      const common = commonByShape(dir)
      return headIn(dir) && complete(common) ? { gitDir: dir, common } : undefined
    }
    // A `.git` folder is never a linked worktree's, so any `commondir` in it is hostile, whatever else it holds: with a HEAD, git
    // would take it for a git folder and follow it.
    if (kind?.isDirectory() && headIn(ownCommon(dotGit)) && complete(dotGit)) return { gitDir: dotGit, common: dotGit }
    if (headIn(at)) {
      const common = commonByShape(at)
      if (complete(common)) return { gitDir: at, common }
    }
    const up = dirname(at)
    if (up === at) return undefined
    at = up
  }
}

/**
 * The nearest `.git` from `folder` up, when it isn't the one of the repository git would take there: git won't read it as one (a
 * folder whose HEAD, objects or refs aren't what git looks for, or a file naming none), so git found no repository, or one above
 * it. A confined agent can make its working folder's `.git` one by renaming HEAD. A run that took that for "in no repository", or
 * for the repository enclosing it, would lock none of its task worktrees. None is passed over, even outside the folders the agent
 * works in: the nearest `.git` is the git folder a sandboxed run from below it was given to write, for its commits, whenever it was
 * sound. So an empty `.git` left in a home folder counts too. Only the git folder as the claim found it (a follow-up) could tell
 * the two apart. Looked for from the nearest folder that is there: one not made yet (`--worktree`'s first round) is in the
 * repository above it, or in none. A `.git` muster may not look at counts. Undefined when there is none on the way, or it is the
 * repository's own, or a bare repository or git folder comes first.
 */
export function strayGit(folder: string): string | undefined {
  let at = resolve(folder)
  while (statOf(at) === null) {
    const up = dirname(at)
    if (up === at) return undefined
    at = up
  }
  const taken = gitFoldersByShape(at)
  for (;;) {
    const dotGit = join(at, '.git')
    let there = true
    try {
      lstatSync(dotGit)
    } catch (error) {
      there = !['ENOENT', 'ENOTDIR'].includes((error as { code?: string }).code ?? '')
    }
    if (there) {
      // Its own when git takes it from this level: the folder itself, or the git folder a file here names (git looks no higher).
      const here = gitFoldersByShape(at)
      return here !== undefined && (here.gitDir === dotGit || statOf(dotGit)?.isFile() === true) ? undefined : dotGit
    }
    if (taken !== undefined && taken.gitDir === at) return undefined
    const up = dirname(at)
    if (up === at) return undefined
    at = up
  }
}

/**
 * The folders task worktrees go in by default, that are there in `folder`, found without git: `DEFAULT_ROOT` and `SIBLING_ROOT`
 * as if `folder` were the top of its repository, and a relative `root` from the nearest folder up that holds a `.git` (else
 * `folder`), where git would take it from. For a sandbox whose agent changed `.git` after an earlier run made task worktrees there:
 * removed it, or made it a file naming another repository's git folder. One muster can't look at counts as there.
 */
export function rootsWithoutGit(folder: string, root?: string): string[] {
  const named = root !== undefined && !isAbsolute(root) ? [resolve(topOf(folder), root)] : []
  return [...[DEFAULT_ROOT, SIBLING_ROOT].map((one) => resolve(folder, one)), ...named].filter((one) => {
    try {
      lstatSync(one)
      return true
    } catch (error) {
      return !['ENOENT', 'ENOTDIR'].includes((error as { code?: string }).code ?? '')
    }
  })
}

/**
 * The nearest folder from `folder` up that holds a `.git` of any kind, read or not: its repository's top, as far as a path tells.
 * One muster can't look at counts.
 */
function topOf(folder: string): string {
  for (let at = resolve(folder); ; at = dirname(at)) {
    try {
      lstatSync(join(at, '.git'))
      return at
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes((error as { code?: string }).code ?? '')) return at
    }
    if (dirname(at) === at) return resolve(folder)
  }
}

/**
 * Refuses, before anything is claimed, a run whose folders hold a hostile `commondir` in their git folders (see `commonByShape`):
 * each of `folders` that is a folder is judged by `gitFoldersByShape`, which throws `commondir_unsafe` (exit 2). One in no repository
 * passes.
 */
export function refuseHostileCommondir(folders: readonly (string | undefined)[]): void {
  for (const folder of folders) if (folder !== undefined) gitFoldersByShape(folder)
}

/**
 * Makes `path` a linked worktree of `repo` on a new branch, for `mu run --worktree`, with git as muster runs it: no hook runs
 * (the repository's `post-checkout` would run here, outside any agent's sandbox), nor fsmonitor, and no `GIT_*` variable of this
 * process's own reaches git. Nor is your global or system config read, as for task clones: `SAFE` doesn't turn off a filter it
 * names, which runs here, and it may include a file in the board's folder. A filter such as Git LFS's could also take where to
 * fetch from the branch checked out (`.lfsconfig`), which an agent may have written. So a filter set only there doesn't run.
 * git is found as `gitIn` finds it, never in the repository or this process's own folder, either of which can be an agent's:
 * `gitIn` adds that one, and lets it go as it does for every git, when it is your home folder or holds it. Nor in `also`, the
 * folders a run's agent may write.
 */
export function addWorktree(repo: string, branch: string, path: string, from?: string, also: string[] = []) {
  run(['-C', repo, 'worktree', 'add', '-b', branch, path, ...(from ? [from] : [])], dirname(path), gitEnv(), [repo, ...also])
}

/**
 * The repository's git folder: `.git`, or a bare repository's own folder, read from the filesystem and judged by its shape (see
 * `gitFoldersByShape`). Refused when `repo` is in no repository.
 */
function commonOf(repo: string): string {
  const folders = gitFoldersByShape(repo)
  if (folders === undefined) throw new Failure('not_a_repo', `${repo} isn't in a git repository.`, { hint: 'Give --cwd a folder in the repository.' })
  return real(folders.common)
}

/**
 * Runs git in the repository `repo` through a git folder muster makes for the call, in the repository's own folder `muster` (which
 * no agent is given): `GIT_COMMON_DIR` names the repository's git folder, judged by its shape, and the view's `commondir` names it
 * too. git takes config, objects and refs from there, and never reads a `commondir` in the repository's `.git`, which a sandboxed
 * agent on Linux could make between muster's look and git's. The view has a copy of HEAD, so git takes it as a git folder; the
 * checkout's HEAD is `main-worktree/HEAD` through it, which holds for a repository whose refs are in a reftable too. Removed after.
 * git is found as `gitIn` finds it, never in `repo` or `also`.
 */
function repoGit(repo: string, args: string[], also: string[] = []): string {
  const common = commonOf(repo)
  const views = join(common, 'muster')
  mkdirSync(views, { recursive: true, mode: 0o700 })
  const view = mkdtempSync(join(views, 'git-'))
  try {
    writeFileSync(join(view, 'commondir'), `${common}\n`)
    writeFileSync(join(view, 'HEAD'), small(join(common, 'HEAD')) ?? 'ref: refs/heads/main\n')
    return run(['-C', repo, ...args], repo, gitEnv({ GIT_DIR: view, GIT_COMMON_DIR: common }), also)
  } finally {
    rmSync(view, { recursive: true, force: true })
  }
}
/** `repoGit`, or null when git fails. A hostile `commondir` throws, as for `tryGit`. */
const tryRepoGit = (repo: string, args: string[], also: string[] = []): string | null => {
  try {
    return repoGit(repo, args, also)
  } catch (error) {
    if (error instanceof Failure) throw error
    return null
  }
}

/**
 * The repository a folder is in, whichever of its worktrees the folder is in: its main checkout's top
 * folder, or for a bare repository (a bare clone with worktrees of it), the repository's own folder.
 * Refused when the folder is in no repository. The git it asks is never in `also` either: the folders
 * a sandboxed run's agent may write, as for every git muster asks for its plan (see `gitIn`).
 */
export function repoOf(cwd: string, also: string[] = []): string {
  return found(cwd, also).repo
}

/** The repository a folder is in (see `repoOf`), and that repository's git folder, read from the filesystem (see `gitFoldersByShape`). */
function found(cwd: string, also: string[] = []): { repo: string; common: string } {
  const folders = gitFoldersByShape(cwd)
  if (folders === undefined) throw new Failure('not_a_repo', `${cwd} isn't in a git repository.`, { hint: 'Give --cwd a folder in the repository.' })
  const common = real(folders.common)
  // git runs here from the git folder, so the folder named is ruled out too: a git an agent left there isn't run.
  return { repo: bare(common, [cwd, ...also]) ? common : dirname(common), common }
}

/** Whether a repository is bare, as its config says: through a view, git takes any repository for a worktree of one. */
const bare = (repo: string, also: string[] = []) => tryRepoGit(repo, ['config', '--bool', 'core.bare'], also) === 'true'

/** Where a relative root is taken from: the main checkout, or beside a bare repository's folder, as it has none. git never from `also`. */
const home = (repo: string, also: string[] = []) => (bare(repo, also) ? dirname(repo) : repo)

/** The folder a task works in: `<root>/<board>/<task>`, the root relative to the repository unless absolute. git never from `also`. */
export function treeFolder(repo: string, board: string, task: number, root = DEFAULT_ROOT, also: string[] = []): string {
  return join(workspaceRoot({ repo, boardDir: null, root, also }), short(board), String(task))
}

/** Keeps the task folders out of the repository's status, in its own exclude file: no tracked file changes. */
function exclude(repo: string, root: string, also: string[] = []) {
  // Compared as the disk spells both, and written with git's own `/`: git on Windows names the repository with
  // `/` and its long folder names, where the root may come with `\` and a short one.
  const inside = relative(realish(resolve(repo)), realish(resolve(repo, root)))
  if (bare(repo, also) || inside === '' || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return
  const pattern = `/${inside.split(sep).join('/')}/`
  const file = join(commonOf(repo), 'info', 'exclude')
  const kept = existsSync(file) ? readFileSync(file, 'utf8') : ''
  if (kept.split('\n').includes(pattern)) return
  mkdirSync(dirname(file), { recursive: true })
  appendFileSync(file, `${kept && !kept.endsWith('\n') ? '\n' : ''}# muster's task worktrees\n${pattern}\n`)
}

/**
 * Which board a task's clone was made for: a hash of where the board is (its file, or its address), so the
 * mark says nothing of either. Two boards can each have a task 12 in one repository.
 */
export const boardMark = (where: string) => createHash('sha256').update(where).digest('hex').slice(0, 16)

/**
 * A task's clone, and what its agent may write: the clone's own folder, `.git` included, and nothing of the
 * repository's. The clone borrows the repository's objects read-only (`objects/info/alternates`), and has
 * refs, config, hooks and objects of its own.
 */
export type Tree = { path: string; branch: string; base: string; writable: string[]; made: boolean }

/**
 * What muster records of a task's branch, in the repository's config, which no agent is given: the board it
 * is for, the commit it started from, the clone it is worked in, and the commit muster last set it to.
 */
const record = (repo: string, branch: string, key: 'musterBoard' | 'musterBase' | 'musterClone' | 'musterTip', also: string[] = []) => tryRepoGit(repo, ['config', '--local', '--get', `branch.${branch}.${key}`], also)

/** Why a folder on the way to a clone is refused: fixed, as it can reach a hold's reason. */
const LINKED = "is a link, or isn't a folder of this user's, so muster won't make or read a task worktree through it"

/**
 * Checks each folder from the root down to a task's clone, without following a link: each must be a real
 * folder this user owns. With `make`, one that is missing is made (0700), one at a time, never through a
 * link. The root's own parents are the repository's, or the run's choice, and are made as they are.
 */
function walk(root: string, rest: string[], make: boolean): string | { refused: string } {
  let here = root
  const steps = [root, ...rest]
  for (const [at, name] of steps.entries()) {
    here = at === 0 ? root : join(here, name)
    let found = lstatOf(here)
    if (found === null && make && at < steps.length - 1) {
      if (at === 0) mkdirSync(dirname(here), { recursive: true })
      try {
        mkdirSync(here, { mode: 0o700 })
      } catch (error) {
        if ((error as { code?: string }).code !== 'EEXIST') throw error
      }
      found = lstatOf(here)
    }
    if (found === null) return here
    if (found.isSymbolicLink() || !found.isDirectory() || !ours(found.uid)) return { refused: `${here} ${LINKED}` }
  }
  return here
}
const lstatOf = (path: string) => {
  try {
    return lstatSync(path)
  } catch {
    return null
  }
}
const ours = (uid: number) => process.getuid === undefined || uid === process.getuid()

/** The clone's git folder, when it is still a real folder in it: an agent could put a link or a file there. */
function gitDirOf(path: string): string | null {
  const dir = join(path, '.git')
  const found = lstatOf(dir)
  return found !== null && found.isDirectory() && !found.isSymbolicLink() ? dir : null
}

/** A file in the clone's git folder, read only when it is a plain file there, not a link out of it. */
function readIn(gitDir: string, name: string): string | null {
  const file = join(gitDir, name)
  try {
    if (!lstatSync(file).isFile() || realpathSync(file) !== join(realpathSync(gitDir), name)) return null
    return readFileSync(file, 'utf8')
  } catch {
    return null
  }
}
const ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

/** A branch's commit in the clone, read from its files by muster, never by git there: loose, then packed. */
function idIn(gitDir: string, ref: string): string | null {
  const loose = readIn(gitDir, ref)?.trim()
  if (loose !== undefined) return ID.test(loose) ? loose : null
  for (const line of (readIn(gitDir, 'packed-refs') ?? '').split('\n')) {
    const [id, name] = line.split(' ')
    if (name === ref && id && ID.test(id)) return id
  }
  return null
}

/** What the clone has out: a branch and its commit, or a commit alone. Null when it can't be read. */
function headOf(gitDir: string): { branch: string | null; id: string | null } | null {
  const head = readIn(gitDir, 'HEAD')?.trim()
  if (head === undefined) return null
  if (ID.test(head)) return { branch: null, id: head }
  const match = /^ref: (refs\/heads\/\S+)$/.exec(head)
  if (!match) return null
  return { branch: match[1]!.slice('refs/heads/'.length), id: idIn(gitDir, match[1]!) }
}

/**
 * Runs git on a clone's work without reading anything the agent could have set: the git folder is one muster
 * makes for the call, in the repository's git folder (which no agent is given), with muster's config and
 * refs, the clone's objects and the repository's as alternates, the clone's work tree and index. Removed after.
 */
function withView<T>(repo: string, gitDir: string, refs: Record<string, string>, head: string, call: (env: Record<string, string>, view: string) => T, also: string[] = []): T {
  const common = commonOf(repo)
  const views = join(common, 'muster')
  mkdirSync(views, { recursive: true, mode: 0o700 })
  const view = mkdtempSync(join(views, 'view-'))
  try {
    mkdirSync(join(view, 'objects', 'info'), { recursive: true })
    mkdirSync(join(view, 'refs', 'heads'), { recursive: true })
    for (const [name, id] of Object.entries(refs)) {
      mkdirSync(dirname(join(view, name)), { recursive: true })
      writeFileSync(join(view, name), `${id}\n`)
    }
    writeFileSync(join(view, 'HEAD'), `${head}\n`)
    const sha256 = tryRepoGit(repo, ['rev-parse', '--show-object-format'], also) === 'sha256'
    writeFileSync(join(view, 'config'), `[core]\n\trepositoryformatversion = ${sha256 ? 1 : 0}\n\tbare = true\n\tcommitGraph = false\n\tmultiPackIndex = false\n${sha256 ? '[extensions]\n\tobjectFormat = sha256\n' : ''}`)
    writeFileSync(join(view, 'objects', 'info', 'alternates'), `${join(gitDir, 'objects')}\n${join(common, 'objects')}\n`)
    return call(gitEnv({ GIT_DIR: view, GIT_OPTIONAL_LOCKS: '0' }), view)
  } finally {
    rmSync(view, { recursive: true, force: true })
  }
}

/**
 * Holds the repository's muster lock while `body` runs: every ref muster writes in the repository, and every
 * look at the refs a run compares, happen under it, so one run's import is never taken for another's agent.
 * A lock whose process is gone is taken over.
 */
function locked<T>(repo: string, body: () => T): T {
  const dir = join(commonOf(repo), 'muster')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, 'lock')
  // Written whole first, then linked into place, so a lock is never seen without its holder in it.
  const mine = `${process.pid} ${randomBytes(8).toString('hex')}`
  const draft = join(dir, `lock-${process.pid}-${mine.slice(-16)}`)
  writeFileSync(draft, mine)
  const until = Date.now() + 120_000
  const pause = new Int32Array(new SharedArrayBuffer(4))
  try {
    for (;;) {
      try {
        linkSync(draft, file)
        break
      } catch (error) {
        if ((error as { code?: string }).code !== 'EEXIST') throw error
        const holder = readHolder(file)
        if (holder === null) continue
        if (!alive(Number(holder.split(' ')[0]))) {
          // Taken over only if it is still the dead holder's lock.
          if (readHolder(file) === holder) rmSync(file, { force: true })
          continue
        }
        if (Date.now() > until) throw new Error(`muster's lock in the repository's git folder is held by process ${holder.split(' ')[0]}`)
        Atomics.wait(pause, 0, 0, 25)
      }
    }
  } finally {
    rmSync(draft, { force: true })
  }
  try {
    return body()
  } finally {
    if (readHolder(file) === mine) rmSync(file, { force: true })
  }
}
const readHolder = (file: string) => {
  try {
    return readFileSync(file, 'utf8').trim()
  } catch {
    return null
  }
}
const alive = (pid: number) => {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as { code?: string }).code === 'EPERM'
  }
}

/** Sets a task's branch in the repository and records what muster set it to: the refs check reads that. */
function recordTip(repo: string, branch: string, id: string, also: string[] = []) {
  repoGit(repo, ['config', '--local', `branch.${branch}.musterTip`, id], also)
}

/**
 * The clone a task works in, made when it isn't there: on branch `muster/<board>/<task>`, made from `base`
 * the first time and taken as it is after that, so a round or a retry goes on from the work before it. The
 * branch is made in the repository too, at the base, so the commits the clone borrows stay reachable there
 * (`git gc` keeps them) and so muster knows whose it is. A folder already there is used only when muster made
 * it as this task's clone of this repository, for this board. Your own checkout is never changed.
 */
export function openTree(options: { repo: string; task: number; board: string; base?: string; root?: string; explicit?: boolean; also?: string[] }): Tree {
  const { repo, task, board } = options
  const also = options.also ?? []
  const branch = branchOf(board, task)
  const root = workspaceRoot({ repo, boardDir: null, root: options.root ?? DEFAULT_ROOT, also })
  const path = treeFolder(repo, board, task, options.root, also)
  const base = options.base ?? 'HEAD'
  if (tryRepoGit(repo, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`], also) === null) throw new Failure('unknown_base', `There is no "${base}" in ${repo} to start the task's branch from.`, { hint: 'Name a branch, tag or commit: --base main.' })
  const walked = walk(root, [short(board), String(task)], true)
  if (typeof walked !== 'string') throw new Failure('worktree_taken', walked.refused, { hint: 'Move it away, then run again.' })
  if (lstatOf(path) !== null) {
    const gitDir = gitDirOf(path)
    if (record(repo, branch, 'musterClone', also) !== real(path) || gitDir === null) throw new Failure('worktree_taken', `${path} is there already, and isn't a task worktree muster made for ${branch} in this repository.`, { hint: 'Move it away, or run mu worktrees to see what is there.' })
    if (record(repo, branch, 'musterBoard', also) !== board) throw new Failure('worktree_taken', `${path} was made for task ${task} of another board.`, { hint: 'Give this board its own folder: --worktree-root <dir>.' })
    if (headOf(gitDir)?.branch !== branch) throw new Failure('worktree_taken', `${path} is ${branch}'s worktree, but it isn't on that branch any more, so muster leaves it alone.`, { hint: 'Look at what is in it, then move it away.' })
    return { path, branch, base, writable: writable(path), made: false }
  }
  if (options.root === undefined || !isAbsolute(options.root)) exclude(repo, options.root ?? DEFAULT_ROOT, also)
  const tip = locked(repo, () => {
    const had = tryRepoGit(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`], also)
    if (had !== null) {
      claimedBranch(repo, branch, board, options.explicit ? base : null, also)
      // The new clone starts from the branch as it is: that is what muster brings its work in on top of.
      recordTip(repo, branch, had, also)
      return had
    }
    const id = repoGit(repo, ['rev-parse', `${base}^{commit}`], also)
    // Made only when no branch of that name is there: never one moved under it.
    repoGit(repo, ['update-ref', `refs/heads/${branch}`, id, ''], also)
    // Who the branch is for and where it started, in the repository's config, which an agent can't write.
    repoGit(repo, ['config', '--local', `branch.${branch}.musterBoard`, board], also)
    repoGit(repo, ['config', '--local', `branch.${branch}.musterBase`, id], also)
    recordTip(repo, branch, id, also)
    return id
  })
  mkdirSync(path, { mode: 0o700 })
  try {
    makeClone(repo, path, branch, tip, also)
  } catch (error) {
    // A clone half made is muster's own trouble, never the task's: it goes, and the claim is given back.
    rmSync(path, { recursive: true, force: true })
    throw error
  }
  locked(repo, () => repoGit(repo, ['config', '--local', `branch.${branch}.musterClone`, real(path)], also))
  return { path, branch, base, writable: writable(path), made: true }
}

/**
 * Makes a task's clone in the empty folder `path`, with its branch at `tip` checked out. It is `git clone
 * --shared --no-checkout` without the repository's refs or a remote: a repository of its own whose
 * `objects/info/alternates` names the repository's objects, read-only, so nothing is copied. No template, so
 * no hooks; its hooks path is an empty folder of its own and fsmonitor is off, so a hook or monitor in your
 * global config doesn't run in the agent's git either; and what it fetches is checked.
 */
function makeClone(repo: string, path: string, branch: string, tip: string, also: string[] = []) {
  const format = tryRepoGit(repo, ['rev-parse', '--show-object-format'], also) ?? 'sha1'
  const inClone = (args: string[]) => git(path, args, [repo, ...also])
  inClone(['init', '-q', '--template=', `--object-format=${format}`, path])
  const gitDir = join(path, '.git')
  writeFileSync(join(gitDir, 'objects', 'info', 'alternates'), `${join(commonOf(repo), 'objects')}\n`)
  mkdirSync(join(gitDir, 'hooks'), { recursive: true })
  const at = ['--git-dir', gitDir]
  for (const [key, value] of [['core.hooksPath', join(real(gitDir), 'hooks')], ['core.fsmonitor', 'false'], ['transfer.fsckObjects', 'true']]) inClone([...at, 'config', key!, value!])
  // Who commits, as your repository says: its own config isn't the clone's.
  for (const key of ['user.name', 'user.email', 'commit.gpgsign']) {
    const value = tryRepoGit(repo, ['config', '--local', '--get', key], also)
    if (value !== null) inClone([...at, 'config', key, value])
  }
  inClone([...at, 'update-ref', `refs/heads/${branch}`, tip])
  inClone([...at, 'symbolic-ref', 'HEAD', `refs/heads/${branch}`])
  inClone([...at, '--work-tree', path, 'reset', '-q', '--hard'])
}

/**
 * A branch already there is taken up only when muster made it for this board's task and it still starts
 * where it started: from `base` when the run named one, else from the commit it was made from. Anything
 * else (a branch someone made by hand, another board's, or one whose history was rewritten) is refused.
 */
function claimedBranch(repo: string, branch: string, board: string, base: string | null, also: string[] = []) {
  const owner = record(repo, branch, 'musterBoard', also)
  const from = base ?? record(repo, branch, 'musterBase', also)
  const descends = from !== null && tryRepoGit(repo, ['merge-base', '--is-ancestor', from, `refs/heads/${branch}`], also) !== null
  if (owner !== board || !descends) {
    throw new Failure('worktree_taken', `There is a branch ${branch} already that muster didn't make for this board's task, or that doesn't start from ${base ?? 'where it was made'}, so muster won't work on it.`, { hint: 'Rename or delete that branch, or name the --base it starts from.' })
  }
}

/** All the agent is given: its clone, and the clone's own git folder, named too for a sandbox that guards a `.git` inside what it grants. */
const writable = (path: string) => [path, join(path, '.git')]

/** What a clone holds that is in no commit: changes and new files, read through a view. Null when they can't be read. */
function uncommitted(gitDir: string, repo: string, path: string, also: string[] = []): string[] | null {
  const head = headOf(gitDir)
  if (!head || head.id === null) return null
  try {
    const status = withView(repo, gitDir, {}, head.id, (env) => run(['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=all', '--no-renames'], path, { ...env, GIT_WORK_TREE: path, GIT_INDEX_FILE: join(gitDir, 'index') }, [repo, ...also]), also)
    return status.split('\n').filter(Boolean)
  } catch {
    return null
  }
}

/** Commits on the clone's branch that the repository's branch doesn't have yet: what removing the clone would lose. */
function unimported(gitDir: string, repo: string, branch: string, also: string[] = []): number | null {
  const tip = idIn(gitDir, `refs/heads/${branch}`)
  if (tip === null) return null
  const ours = tryRepoGit(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], also)
  if (tip === ours) return 0
  try {
    return Number(withView(repo, gitDir, {}, tip, (env, view) => run(['rev-list', '--count', tip, ...(ours ? ['--not', ours] : [])], view, env, [repo, ...also]), also))
  } catch {
    return null
  }
}

/** Commits only this branch has, on no remote and no other branch: what deleting it would lose. */
export function unpushed(repo: string, branch: string, also: string[] = []): number {
  const out = tryRepoGit(repo, ['rev-list', '--count', `refs/heads/${branch}`, '--not', `--exclude=${branch}`, '--branches', '--remotes'], also)
  return out === null ? 0 : Number(out)
}

/** `git diff --stat` of the branch against the commit it started from, in the repository, never the clone. */
export function diffStat(repo: string, branch: string, base: string, also: string[] = []): string {
  return tryRepoGit(repo, ['diff', '--no-ext-diff', '--no-textconv', '--stat', `${base}...${branch}`], also) ?? ''
}

/** The parts of a task's clone muster checks before it reads or removes it, or why it won't. */
function cloneOf(repo: string, path: string, also: string[] = []): { gitDir: string; branch: string } | { why: string; unregistered?: true } {
  const task = basename(path)
  const mark = basename(dirname(path))
  const walked = walk(dirname(dirname(path)), [mark, task], false)
  if (typeof walked !== 'string') return { why: `it ${LINKED}` }
  const branch = `muster/${mark}/${task}`
  if (record(repo, branch, 'musterClone', also) !== real(path)) return { why: "muster has no record of making it in this repository", unregistered: true }
  const gitDir = gitDirOf(path)
  if (gitDir === null) return { why: "its git folder isn't as muster made it" }
  return { gitDir, branch }
}

/**
 * Brings a task's branch from its clone into the repository: `git fetch` of that one ref, with every object
 * checked (`transfer.fsckObjects`), so an object the agent changed or swapped fails and nothing is taken in.
 * It fetches from a view muster makes (`withView`), never from the clone's own git folder, whose config the
 * agent wrote. Refused, with a fixed reason fit for a thread, when the clone has no such branch, or the
 * repository's branch was moved since muster last set it; `detail` is what git said, for this machine only.
 */
export function importBranch(repo: string, tree: { path: string; branch: string }, also: string[] = []): { imported: boolean; why?: string; detail?: string } {
  const clone = cloneOf(repo, tree.path, also)
  if ('why' in clone) return { imported: false, why: clone.why }
  const tip = idIn(clone.gitDir, `refs/heads/${tree.branch}`)
  if (tip === null) return { imported: false, why: `its clone has no branch ${tree.branch} muster can read` }
  return locked(repo, () => {
    const now = tryRepoGit(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${tree.branch}`], also)
    if (now !== record(repo, tree.branch, 'musterTip', also)) return { imported: false, why: `${tree.branch} in the repository was changed since muster last set it` }
    if (now === tip) return { imported: true }
    const ref = `refs/heads/${tree.branch}`
    // A branch checked out in one of your worktrees is never moved under it: its files would no longer match.
    if ((tryRepoGit(repo, ['worktree', 'list', '--porcelain'], also) ?? '').split('\n').includes(`branch ${ref}`)) return { imported: false, why: `${tree.branch} is checked out in a worktree of the repository` }
    try {
      const fetch = (view: string) => repoGit(repo, ['-c', 'transfer.fsckObjects=true', '-c', 'fetch.fsckObjects=true', 'fetch', '--quiet', '--no-tags', '--no-prune', '--no-write-fetch-head', '--no-recurse-submodules', '--no-auto-maintenance', view, `+${ref}:${ref}`], also)
      withView(repo, clone.gitDir, { [ref]: tip }, `ref: ${ref}`, (_, view) => fetch(view), also)
    } catch (error) {
      // A hostile `commondir` is the caller's to hold the task for, never a refusal of the branch.
      if (error instanceof Failure) throw error
      const detail = String((error as { stderr?: unknown }).stderr ?? error).trim()
      const failedChecks = /expected object|index-pack|fsck|did not send all necessary objects|bad object|corrupt|hash mismatch|error in (commit|tree|blob|tag)|missing (commit|tree|blob|tag)/i.test(detail)
      return { imported: false, why: failedChecks ? "its commits didn't pass git's checks, so none were taken into the repository" : "git couldn't bring it in", detail }
    }
    if (tryRepoGit(repo, ['rev-parse', '--verify', '--quiet', ref], also) !== tip) return { imported: false, why: `git didn't set ${tree.branch} to the clone's commit` }
    recordTip(repo, tree.branch, tip, also)
    return { imported: true }
  })
}

/**
 * Removes a task's clone. Its branch in the repository stays. One with uncommitted changes, commits the
 * repository doesn't have yet, or not on its branch, is removed only with `force`; one muster has no record
 * of, or reached through a link, never. `why` is a fixed phrase, fit for a thread; `detail` is for this machine.
 */
export function removeTree(repo: string, path: string, force = false, also: string[] = []): { removed: boolean; why?: string; dirty?: true; detail?: string } {
  const clone = cloneOf(repo, path, also)
  if ('why' in clone) return { removed: false, why: clone.why }
  const changes = uncommitted(clone.gitDir, repo, path, also)
  const behind = unimported(clone.gitDir, repo, clone.branch, also)
  if (!force) {
    if (changes === null) return { removed: false, why: "its changes couldn't be read" }
    if (changes.length) return { removed: false, why: `${changes.length} uncommitted ${changes.length === 1 ? 'change' : 'changes'}`, dirty: true }
    if (headOf(clone.gitDir)?.branch !== clone.branch) return { removed: false, why: `it isn't on ${clone.branch}, so its commits would be lost` }
    if (behind === null) return { removed: false, why: "its branch couldn't be read" }
    if (behind) return { removed: false, why: `${behind} ${behind === 1 ? 'commit is' : 'commits are'} in it and not in the repository` }
  }
  try {
    // Never follows a link inside: one is removed as a link.
    rmSync(path, { recursive: true, force: true })
  } catch (error) {
    return { removed: false, why: "some of its files couldn't be removed", detail: String((error as { message?: unknown }).message ?? error) }
  }
  locked(repo, () => tryRepoGit(repo, ['config', '--local', '--unset', `branch.${clone.branch}.musterClone`], also))
  return { removed: true }
}

export type TreeRow = { task: number; path: string; branch: string | null; changes: number; unpushed: number; unimported: number; registered: boolean; board: string | null; changed?: string }

const real = (path: string) => {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/** The task clones under a repository's root, by task: what `mu worktrees` lists and prunes. No link is followed, nor git run from `also`. */
export function listTrees(repo: string, root = DEFAULT_ROOT, also: string[] = []): TreeRow[] {
  const folder = workspaceRoot({ repo, boardDir: null, root, also })
  const entries = (dir: string, pattern: RegExp) => {
    const found = lstatOf(dir)
    if (found === null || found.isSymbolicLink() || !found.isDirectory()) return []
    try {
      return readdirSync(dir).filter((name) => pattern.test(name))
    } catch {
      return []
    }
  }
  // `<root>/<board>/<task>`: every board's, so `mu worktrees` shows what isn't this board's too.
  const found = entries(folder, /^[0-9a-f]{8}$/).flatMap((mark) => entries(join(folder, mark), /^[1-9][0-9]*$/).map((name) => ({ task: Number(name), path: join(folder, mark, name) })))
  return found
    .sort((a, b) => a.task - b.task || a.path.localeCompare(b.path))
    .map(({ task, path }) => {
      const blank = { task, path, branch: null, changes: 0, unpushed: 0, unimported: 0, board: null }
      const clone = cloneOf(repo, path, also)
      if ('why' in clone) return clone.unregistered ? { ...blank, registered: false } : { ...blank, registered: true, changed: clone.why }
      const board = record(repo, clone.branch, 'musterBoard', also)
      const changes = uncommitted(clone.gitDir, repo, path, also)
      const behind = unimported(clone.gitDir, repo, clone.branch, also)
      const row = { ...blank, registered: true, board, branch: headOf(clone.gitDir)?.branch ?? null, changes: changes?.length ?? 0, unimported: behind ?? 0, unpushed: unpushed(repo, clone.branch, also) }
      if (changes === null) return { ...row, changed: "its changes couldn't be read" }
      if (behind === null) return { ...row, changed: "its branch couldn't be read" }
      return row
    })
}

/**
 * What happens to a task's clone once its run has ended, and what its thread is told. Completed, the branch
 * (already brought into the repository) is kept and the clone removed, unless it holds uncommitted changes or
 * commits the repository doesn't have, which are never thrown away. Otherwise it is kept as it is, for a
 * person to look at. Nothing here names a path on this machine: the thread is read by everyone on it.
 */
export function closeTree(repo: string, tree: { path: string; branch: string; base: string }, completed: boolean, also: string[] = []): { text: string; detail?: string } {
  if (!completed) return { text: `The worktree of ${tree.branch} is kept on the runner's machine for a look: mu worktrees lists it, and mu worktrees prune removes it once the task is settled.` }
  // `--stat` names files by their path in the repository, never where it is on this machine.
  const stat = diffStat(repo, tree.branch, tree.base, also)
  const removed = removeTree(repo, tree.path, false, also)
  const head = stat ? `Branch ${tree.branch}, from ${tree.base}:\n\n\`\`\`\n${stat}\n\`\`\`` : `Branch ${tree.branch} has no commits beyond ${tree.base}.`
  if (removed.removed) return { text: head }
  return { text: `${head}\n\nIts worktree is kept on the runner's machine: ${removed.dirty ? `it has ${removed.why}, which aren't on the branch` : removed.why}.`, ...(removed.detail ? { detail: removed.detail } : {}) }
}

/** A path with its links resolved, in its on-disk case, as far as it exists, and the rest as given. */
function realish(path: string): string {
  const parent = dirname(path)
  if (existsSync(path) || parent === path) return realpathSync.native(path)
  return join(realish(parent), basename(path))
}

/**
 * Whether `path`, or the folder it would be made in, is `folder` or inside it, failing closed. Both are
 * resolved through their links first, then compared by name and, from `path` up through each folder above it
 * that exists, by device and inode: a name in another case on a case-insensitive disk, or a link, is the same
 * folder. A `folder` with no inode to compare (not made yet) counts as holding it, unless `missing` is false.
 */
function within(path: string, folder: string, missing = true): boolean {
  const [at, around] = [realish(resolve(path)), realish(resolve(folder))]
  if (at === around || at.startsWith(around.endsWith(sep) ? around : `${around}${sep}`)) return true
  const target = statOf(around)
  if (target === null) return missing
  for (let here = at; ; here = dirname(here)) {
    const found = statOf(here)
    if (found !== null && found.dev === target.dev && found.ino === target.ino) return true
    if (dirname(here) === here) return false
  }
}
const statOf = (path: string) => {
  try {
    return statSync(path)
  } catch {
    return null
  }
}

/**
 * The folder task worktrees go in when the run names none: `.muster/worktrees`, or `.muster-worktrees` beside
 * it when the board's own folder (`boardDir`, for a board in a file) would hold that one. An agent may write
 * its board's folder, and one task's agent must not reach another task's clone.
 */
export function defaultRoot(repo: string, boardDir: string | null, also: string[] = []): string {
  // Where they go must not change once the board's folder is made: one not made yet is compared by name.
  return boardDir !== null && within(resolve(home(repo, also), DEFAULT_ROOT), boardDir, false) ? SIBLING_ROOT : DEFAULT_ROOT
}

/**
 * The folder a run's task worktrees go in, as an absolute path: `root` (from `--worktree-root` or
 * `MUSTER_WORKTREE_ROOT`) relative to the repository unless absolute, else `defaultRoot`. What `mu run` and
 * `mu worktrees` use, for a sandbox that has to know it too.
 */
export function workspaceRoot(options: { repo: string; boardDir: string | null; root?: string | undefined; also?: string[] }): string {
  const root = options.root ?? defaultRoot(options.repo, options.boardDir, options.also)
  return isAbsolute(root) ? root : resolve(home(options.repo, options.also), root)
}

/**
 * Refuses, before anything is claimed, a run whose agent could write the folder task worktrees go in: one of
 * the folders it is granted (the board's, the claims') holds it. There, one task's agent could put
 * instructions, settings or a link in another task's clone.
 */
export function refuseWritableRoot(plan: { repo: string; root: string }, granted: readonly string[], also: string[] = []): void {
  // Made first, as muster would make them, so each has an inode to compare.
  for (const folder of granted) mkdirSync(folder, { recursive: true, mode: 0o700 })
  const root = workspaceRoot({ repo: plan.repo, boardDir: null, root: plan.root, also })
  const holder = granted.find((folder) => within(root, folder))
  if (holder === undefined) return
  throw new Failure('worktree_root_writable', `Task worktrees would go in ${root}, inside ${holder}, which the agent may write: one task's agent could change another task's worktree.`, { hint: "Pass --worktree-root <dir> (or set MUSTER_WORKTREE_ROOT) outside the board's folder.", exit: 2 })
}

/** What a run asked of a task worktree, checked before anything is claimed. */
export type TreePlan = { repo: string; base: string; explicit: boolean; root: string }

/**
 * Checks `--task-worktree` before the claim: a run on this machine, not with `--worktree`, in a folder of a
 * repository that has `base`. Null when it wasn't asked for. With no `base`, it is the commit checked out
 * in that folder (which may be a worktree of its own), by its short hash, so the thread can say which.
 */
export function planTree(options: { on: boolean; cwd: string; where: string; worktree?: string | undefined; base?: string | undefined; root?: string | undefined; boardDir?: string | null; also?: string[] }): TreePlan | null {
  if (!options.on) {
    if (options.base !== undefined) throw misuse('invalid_args', '--base is where a task worktree starts: give --task-worktree with it.')
    return null
  }
  if (options.where !== 'local') throw misuse('unknown_flag', `--task-worktree is for a run on this machine, and this run is on ${options.where}.`, 'A cloud run clones the repository in its sandbox: leave --task-worktree out.')
  if (options.worktree !== undefined) throw misuse('invalid_args', '--task-worktree makes the worktree itself: leave out --worktree and --branch.')
  // Read from the filesystem, before muster runs any git there: a hostile `commondir` refuses the run before the claim.
  // Never a git in the folder the run names, which a linked worktree's lies outside the repository's, nor in `also`: an agent may
  // write them.
  const also = [options.cwd, ...(options.also ?? [])]
  const { repo } = found(options.cwd, also)
  const base = options.base ?? tryGit(options.cwd, ['rev-parse', '--short', 'HEAD'], also) ?? 'HEAD'
  if (tryRepoGit(repo, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`], also) === null) throw new Failure('unknown_base', `There is no "${base}" in ${repo} to start a task's branch from.`, { hint: 'Name a branch, tag or commit: --base main.', exit: 2 })
  return { repo, base, explicit: options.base !== undefined, root: options.root ?? defaultRoot(repo, options.boardDir ?? null, also) }
}

/**
 * The repository's refs, every one it shares between its worktrees (branches, tags, remotes, notes, replace
 * refs, stash), and what its own checkout has out: what a task's run must leave as it was. Read by name and ID
 * alone, under muster's lock, through a view (`repoGit`), which leaves out the checkout's own refs that no
 * worktree shares (`refs/bisect`, `refs/worktree`, `refs/rewritten`).
 */
export function refsOf(repo: string, also: string[] = []): Map<string, string> {
  return locked(repo, () => readRefs(repo, also))
}
function readRefs(repo: string, also: string[] = []): Map<string, string> {
  const refs = new Map<string, string>()
  for (const line of (tryRepoGit(repo, ['for-each-ref', '--format=%(refname) %(objectname)'], also) ?? '').split('\n')) {
    const [name, id] = line.split(' ')
    if (name && id) refs.set(name, id)
  }
  refs.set('HEAD', tryRepoGit(repo, ['symbolic-ref', '--quiet', 'main-worktree/HEAD'], also) ?? tryRepoGit(repo, ['rev-parse', '--verify', '--quiet', 'main-worktree/HEAD'], also) ?? '')
  return refs
}

/**
 * The refs made, moved or deleted since `before`, by name, the task's own branch included: no agent may write
 * any ref of the repository. The one writer is muster (a task branch made, or brought in from its clone), and
 * a branch that now is just what muster last set it to is muster's doing, whichever run did it.
 */
export function movedRefs(repo: string, before: Map<string, string>, also: string[] = []): string[] {
  return locked(repo, () => {
    const after = readRefs(repo, also)
    const set = new Map<string, string>()
    for (const line of (tryRepoGit(repo, ['config', '--local', '--get-regexp', '^branch\\..*\\.mustertip$'], also) ?? '').split('\n')) {
      const match = /^branch\.(.+)\.mustertip (\S+)$/.exec(line)
      if (match) set.set(`refs/heads/${match[1]}`, match[2]!)
    }
    return [...new Set([...before.keys(), ...after.keys()])].filter((name) => before.get(name) !== after.get(name) && !(after.has(name) && set.get(name) === after.get(name))).sort()
  })
}

/** What a task's run moved, for its hold or its thread: the refs' names only, never a folder on this machine. */
export function movedReason(moved: readonly string[], held: boolean): string {
  const shown = moved.slice(0, 10).join(', ') + (moved.length > 10 ? `, and ${moved.length - 10} more` : '')
  const said = `run changed refs in the repository: ${shown}. muster changed nothing back`
  return (held ? `its ${said}: look at them, then unblock it` : `This task's ${said}: look at them.`).slice(0, 900)
}

/** Why a task's branch wasn't brought in from its clone, for its hold or its thread: a fixed phrase, no folder. */
export function importReason(why: string, held: boolean): string {
  const said = `branch wasn't brought into the repository: ${why}. Its worktree is kept on the runner's machine`
  return (held ? `its ${said}: look at it, then unblock it` : `This task's ${said}: look at it.`).slice(0, 900)
}

/** Why a task is held when its worktree or branch is taken: fixed, as the thread mustn't name folders on this machine. */
export const TAKEN = "its worktree or branch on the runner's machine is taken, so muster won't work on it there: mu worktrees on that machine shows what is in the way"

/**
 * Opens the task's clone. One that is taken (`worktree_taken`) is the task's own trouble, which the next
 * run would meet too: the task is held (`hold`, with git's side of it, which names folders, for this machine
 * alone) and this gives false, so a worker goes on to the next task.
 * A hostile `commondir` (`commondir_unsafe`) throws with the claim still held, for the caller to hold the task.
 * Anything else gives the claim back (`release`) and throws: a run that can't make its folder does no work.
 * Its gits are never in `also`, the folders the run's agent may write (see `gitIn`).
 */
export async function openTreeOr(plan: TreePlan, task: number, board: string, on: { hold: (reason: string, detail: string) => Promise<unknown>; release: () => Promise<unknown> }, also: string[] = []) {
  try {
    return openTree({ repo: plan.repo, task, board: boardMark(board), base: plan.base, explicit: plan.explicit, root: plan.root, also })
  } catch (error) {
    if (error instanceof Failure && error.reason === COMMONDIR_UNSAFE) throw error
    if (error instanceof Failure && error.reason === 'worktree_taken') {
      await on.hold(TAKEN, error.message).catch(() => {})
      return false
    }
    await on.release().catch(() => {})
    throw error
  }
}

/** What `mu worktrees prune` did with one task's clone. */
export type Pruned = TreeRow & { state: string; removed: boolean; why?: string; detail?: string }

/**
 * Removes the clones of this board's tasks that are over: completed, failed or canceled, and with `gone`,
 * those of tasks this board doesn't have. It fails closed:
 * - a clone made for another board, or with no record, is never touched, `force` or not
 * - a task whose state couldn't be read (`unknown`) or that is still open keeps its clone, `force` or not:
 *   an agent may be in it
 * - a clone reached through a link, or whose git folder isn't as muster made it, is never touched
 * - without `force`, one with uncommitted changes, commits the repository doesn't have, commits on its branch
 *   alone, or no branch, is kept
 * - no branch is deleted
 *
 * Its gits are never in `also` (see `gitIn`).
 */
export function pruneTrees(repo: string, rows: Array<TreeRow & { state: string }>, options: { board: string; force?: boolean; gone?: boolean }, also: string[] = []): Pruned[] {
  const mark = boardMark(options.board)
  const force = options.force === true
  const kept = (row: TreeRow & { state: string }, why: string): Pruned => ({ ...row, removed: false, why })
  return rows.map((row) => {
    if (!row.registered) return kept(row, 'muster has no record of making it in this repository')
    if (row.changed) return kept(row, `${row.changed}, so muster leaves it alone`)
    if (row.board !== mark) return kept(row, row.board === null ? 'it has no board marker, so it may not be a task worktree of this board' : 'it was made for another board')
    if (row.state === 'unknown') return kept(row, "the task's state couldn't be read")
    if (row.state === 'gone' && !options.gone) return kept(row, `this board has no task ${row.task}: --include-gone removes it`)
    if (!OVER.has(row.state)) return kept(row, `the task is ${row.state}`)
    if (!force) {
      if (row.branch === null) return kept(row, 'it is on no branch, so its commits would be lost')
      if (row.unpushed) return kept(row, `${row.unpushed} ${row.unpushed === 1 ? 'commit is' : 'commits are'} on its branch alone`)
    }
    return { ...row, ...removeTree(repo, row.path, force, also) }
  })
}

const OVER = new Set(['completed', 'failed', 'canceled', 'gone'])
