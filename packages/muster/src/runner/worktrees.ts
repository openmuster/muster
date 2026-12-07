import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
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
 * set runs code here: hooks, fsmonitor, an ssh command, an external diff and a pager are turned off for each
 * call, no config but the repository's own is read (not the machine's, not the user's global one), no
 * replace ref is honoured, nothing is fetched lazily, and no `GIT_*` variable of this process's own reaches
 * git. muster never runs git with a clone's own `.git` as its git folder: see `withView`.
 */
const SAFE = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.sshCommand=', '-c', 'diff.external=', '-c', 'core.pager=cat', '-c', 'core.askPass=', '-c', 'credential.helper=']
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
 * `also` names more such folders: the repository, for a call in a clone, and the folder `mu run` and `mu worktrees` name with
 * `--cwd`, for every git they run on task worktrees (`repoOf`, `planTree`, `openTree`, `listTrees` and the rest). Nor in the
 * folder `mu` runs in. In either, a confined agent may have worked: a linked worktree outside the repository's top folder, or one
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
const run = (args: string[], cwd: string, env: Record<string, string | undefined>, also: string[] = []) => execFileSync(gitIn([cwd, ...also]), [...SAFE, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env }).trim()
const git = (cwd: string, args: string[], also: string[] = []) => run(['-C', cwd, ...args], cwd, gitEnv(), also)
const tryGit = (cwd: string, args: string[], also: string[] = []): string | null => {
  try {
    return git(cwd, args, also)
  } catch (error) {
    // git that wasn't run says nothing about the repository: that is said, never read as a no.
    if (error instanceof Failure) throw error
    return null
  }
}

/**
 * Makes `path` a linked worktree of `repo` on a new branch, for `mu run --worktree`, with git as muster runs it: no hook runs
 * (the repository's `post-checkout` would run here, outside any agent's sandbox), nor fsmonitor, and no `GIT_*` variable of this
 * process's own reaches git. Nor is your global or system config read, as for task clones: `SAFE` doesn't turn off a filter it
 * names, which runs here, and it may include a file in the board's folder. A filter such as Git LFS's could also take where to
 * fetch from the branch checked out (`.lfsconfig`), which an agent may have written. So a filter set only there doesn't run.
 * git is found as `gitIn` finds it, never in the repository or this process's own folder, either of which can be an agent's:
 * `gitIn` adds that one, and lets it go as it does for every git, when it is your home folder or holds it. Nor in `also`: the
 * other folders the run gives the agent to write.
 */
export function addWorktree(repo: string, branch: string, path: string, from?: string, also: string[] = []) {
  run(['-C', repo, 'worktree', 'add', '-b', branch, path, ...(from ? [from] : [])], dirname(path), gitEnv(), [repo, ...also])
}

/** The repository's git folder: `.git`, or a bare repository's own folder. */
const commonOf = (repo: string, also: string[] = []) => real(git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir'], also))

/**
 * The repository a folder is in, whichever of its worktrees the folder is in: its main checkout's top
 * folder, or for a bare repository (a bare clone with worktrees of it), the repository's own folder.
 * Refused when the folder is in no repository. The git it asks is never in `also` either (see `gitIn`).
 */
export function repoOf(cwd: string, also: string[] = []): string {
  const common = tryGit(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'], also)
  if (common === null) throw new Failure('not_a_repo', `${cwd} isn't in a git repository.`, { hint: 'Give --cwd a folder in the repository.' })
  // git runs here from the git folder, so the folder named is ruled out too: a git an agent left there isn't run.
  return bare(common, [cwd, ...also]) ? common : dirname(common)
}

const bare = (repo: string, also: string[] = []) => tryGit(repo, ['rev-parse', '--is-bare-repository'], also) === 'true'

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
  const file = join(commonOf(repo, also), 'info', 'exclude')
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
const record = (repo: string, branch: string, key: 'musterBoard' | 'musterBase' | 'musterClone' | 'musterTip', also: string[] = []) => tryGit(repo, ['config', '--local', '--get', `branch.${branch}.${key}`], also)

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
  const common = commonOf(repo, also)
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
    const sha256 = tryGit(repo, ['rev-parse', '--show-object-format'], also) === 'sha256'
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
function locked<T>(repo: string, body: () => T, also: string[] = []): T {
  const dir = join(commonOf(repo, also), 'muster')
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
  git(repo, ['config', '--local', `branch.${branch}.musterTip`, id], also)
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
  if (tryGit(repo, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`], also) === null) throw new Failure('unknown_base', `There is no "${base}" in ${repo} to start the task's branch from.`, { hint: 'Name a branch, tag or commit: --base main.' })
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
  const start = () => {
    const had = tryGit(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`], also)
    if (had !== null) {
      claimedBranch(repo, branch, board, options.explicit ? base : null, also)
      // The new clone starts from the branch as it is: that is what muster brings its work in on top of.
      recordTip(repo, branch, had, also)
      return had
    }
    const id = git(repo, ['rev-parse', `${base}^{commit}`], also)
    // Made only when no branch of that name is there: never one moved under it.
    git(repo, ['update-ref', `refs/heads/${branch}`, id, ''], also)
    // Who the branch is for and where it started, in the repository's config, which an agent can't write.
    git(repo, ['config', '--local', `branch.${branch}.musterBoard`, board], also)
    git(repo, ['config', '--local', `branch.${branch}.musterBase`, id], also)
    recordTip(repo, branch, id, also)
    return id
  }
  const tip = locked(repo, start, also)
  mkdirSync(path, { mode: 0o700 })
  try {
    makeClone(repo, path, branch, tip, also)
  } catch (error) {
    // A clone half made is muster's own trouble, never the task's: it goes, and the claim is given back.
    rmSync(path, { recursive: true, force: true })
    throw error
  }
  locked(repo, () => git(repo, ['config', '--local', `branch.${branch}.musterClone`, real(path)], also), also)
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
  const format = tryGit(repo, ['rev-parse', '--show-object-format'], also) ?? 'sha1'
  const inClone = (args: string[]) => git(path, args, [repo, ...also])
  inClone(['init', '-q', '--template=', `--object-format=${format}`, path])
  const gitDir = join(path, '.git')
  writeFileSync(join(gitDir, 'objects', 'info', 'alternates'), `${join(commonOf(repo, also), 'objects')}\n`)
  mkdirSync(join(gitDir, 'hooks'), { recursive: true })
  const at = ['--git-dir', gitDir]
  for (const [key, value] of [['core.hooksPath', join(real(gitDir), 'hooks')], ['core.fsmonitor', 'false'], ['transfer.fsckObjects', 'true']]) inClone([...at, 'config', key!, value!])
  // Who commits, as your repository says: its own config isn't the clone's.
  for (const key of ['user.name', 'user.email', 'commit.gpgsign']) {
    const value = tryGit(repo, ['config', '--local', '--get', key], also)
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
  const descends = from !== null && tryGit(repo, ['merge-base', '--is-ancestor', from, `refs/heads/${branch}`], also) !== null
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
  const ours = tryGit(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], also)
  if (tip === ours) return 0
  try {
    return Number(withView(repo, gitDir, {}, tip, (env, view) => run(['rev-list', '--count', tip, ...(ours ? ['--not', ours] : [])], view, env, [repo, ...also]), also))
  } catch {
    return null
  }
}

/** Commits only this branch has, on no remote and no other branch: what deleting it would lose. */
export function unpushed(repo: string, branch: string, also: string[] = []): number {
  const out = tryGit(repo, ['rev-list', '--count', `refs/heads/${branch}`, '--not', `--exclude=${branch}`, '--branches', '--remotes'], also)
  return out === null ? 0 : Number(out)
}

/** `git diff --stat` of the branch against the commit it started from, in the repository, never the clone. */
export function diffStat(repo: string, branch: string, base: string, also: string[] = []): string {
  return tryGit(repo, ['diff', '--no-ext-diff', '--no-textconv', '--stat', `${base}...${branch}`], also) ?? ''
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
  const bring = () => {
    const now = tryGit(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${tree.branch}`], also)
    if (now !== record(repo, tree.branch, 'musterTip', also)) return { imported: false, why: `${tree.branch} in the repository was changed since muster last set it` }
    if (now === tip) return { imported: true }
    const ref = `refs/heads/${tree.branch}`
    // A branch checked out in one of your worktrees is never moved under it: its files would no longer match.
    if ((tryGit(repo, ['worktree', 'list', '--porcelain'], also) ?? '').split('\n').includes(`branch ${ref}`)) return { imported: false, why: `${tree.branch} is checked out in a worktree of the repository` }
    try {
      const fetch = (view: string) => git(repo, ['-c', 'transfer.fsckObjects=true', '-c', 'fetch.fsckObjects=true', 'fetch', '--quiet', '--no-tags', '--no-prune', '--no-write-fetch-head', '--no-recurse-submodules', '--no-auto-maintenance', view, `+${ref}:${ref}`], also)
      withView(repo, clone.gitDir, { [ref]: tip }, `ref: ${ref}`, (_, view) => fetch(view), also)
    } catch (error) {
      const detail = String((error as { stderr?: unknown }).stderr ?? error).trim()
      const failedChecks = /expected object|index-pack|fsck|did not send all necessary objects|bad object|corrupt|hash mismatch|error in (commit|tree|blob|tag)|missing (commit|tree|blob|tag)/i.test(detail)
      return { imported: false, why: failedChecks ? "its commits didn't pass git's checks, so none were taken into the repository" : "git couldn't bring it in", detail }
    }
    if (tryGit(repo, ['rev-parse', '--verify', '--quiet', ref], also) !== tip) return { imported: false, why: `git didn't set ${tree.branch} to the clone's commit` }
    recordTip(repo, tree.branch, tip, also)
    return { imported: true }
  }
  return locked(repo, bring, also)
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
  locked(repo, () => tryGit(repo, ['config', '--local', '--unset', `branch.${clone.branch}.musterClone`], also), also)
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
export function planTree(options: { on: boolean; cwd: string; where: string; worktree?: string | undefined; base?: string | undefined; root?: string | undefined; boardDir?: string | null }): TreePlan | null {
  if (!options.on) {
    if (options.base !== undefined) throw misuse('invalid_args', '--base is where a task worktree starts: give --task-worktree with it.')
    return null
  }
  if (options.where !== 'local') throw misuse('unknown_flag', `--task-worktree is for a run on this machine, and this run is on ${options.where}.`, 'A cloud run clones the repository in its sandbox: leave --task-worktree out.')
  if (options.worktree !== undefined) throw misuse('invalid_args', '--task-worktree makes the worktree itself: leave out --worktree and --branch.')
  const repo = repoOf(options.cwd)
  const base = options.base ?? tryGit(options.cwd, ['rev-parse', '--short', 'HEAD']) ?? 'HEAD'
  // Never a git in the folder the run names, which a linked worktree's lies outside the repository's: its agent may write it.
  if (tryGit(repo, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`], [options.cwd]) === null) throw new Failure('unknown_base', `There is no "${base}" in ${repo} to start a task's branch from.`, { hint: 'Name a branch, tag or commit: --base main.', exit: 2 })
  return { repo, base, explicit: options.base !== undefined, root: options.root ?? defaultRoot(repo, options.boardDir ?? null, [options.cwd]) }
}

/**
 * The repository's refs, every one (branches, tags, remotes, notes, replace refs, stash), and what its own
 * checkout has out: what a task's run must leave as it was. Read by name and ID alone, under muster's lock.
 */
export function refsOf(repo: string, also: string[] = []): Map<string, string> {
  return locked(repo, () => readRefs(repo, also), also)
}
function readRefs(repo: string, also: string[] = []): Map<string, string> {
  const refs = new Map<string, string>()
  for (const line of (tryGit(repo, ['for-each-ref', '--format=%(refname) %(objectname)'], also) ?? '').split('\n')) {
    const [name, id] = line.split(' ')
    if (name && id) refs.set(name, id)
  }
  refs.set('HEAD', tryGit(repo, ['symbolic-ref', '--quiet', 'HEAD'], also) ?? tryGit(repo, ['rev-parse', '--verify', '--quiet', 'HEAD'], also) ?? '')
  return refs
}

/**
 * The refs made, moved or deleted since `before`, by name, the task's own branch included: no agent may write
 * any ref of the repository. The one writer is muster (a task branch made, or brought in from its clone), and
 * a branch that now is just what muster last set it to is muster's doing, whichever run did it.
 */
export function movedRefs(repo: string, before: Map<string, string>, also: string[] = []): string[] {
  const compare = () => {
    const after = readRefs(repo, also)
    const set = new Map<string, string>()
    for (const line of (tryGit(repo, ['config', '--local', '--get-regexp', '^branch\\..*\\.mustertip$'], also) ?? '').split('\n')) {
      const match = /^branch\.(.+)\.mustertip (\S+)$/.exec(line)
      if (match) set.set(`refs/heads/${match[1]}`, match[2]!)
    }
    return [...new Set([...before.keys(), ...after.keys()])].filter((name) => before.get(name) !== after.get(name) && !(after.has(name) && set.get(name) === after.get(name))).sort()
  }
  return locked(repo, compare, also)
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
 * Anything else gives the claim back (`release`) and throws: a run that can't make its folder does no work.
 * Its gits are never in `also` (see `gitIn`).
 */
export async function openTreeOr(plan: TreePlan, task: number, board: string, on: { hold: (reason: string, detail: string) => Promise<unknown>; release: () => Promise<unknown> }, also: string[] = []) {
  try {
    return openTree({ repo: plan.repo, task, board: boardMark(board), base: plan.base, explicit: plan.explicit, root: plan.root, also })
  } catch (error) {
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
