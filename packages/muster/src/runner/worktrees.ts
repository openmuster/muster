import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { Failure, misuse } from '../failure.ts'

/**
 * The branch a task's worktree is on: `muster/<board>/<task>`, the board by the first 8 characters of its
 * mark. Task IDs are a board's own, so two boards' task 1 are two branches.
 */
export const branchOf = (board: string, task: number) => `muster/${short(board)}/${task}`
const short = (board: string) => board.slice(0, 8)

/** Where task worktrees go in a repository, unless the run names another folder. */
export const DEFAULT_ROOT = join('.muster', 'worktrees')
/** Where they go instead when the board's own folder would hold `DEFAULT_ROOT`, as with `--dir ./.muster`. */
export const SIBLING_ROOT = '.muster-worktrees'

/**
 * Git as muster runs it. An agent can write its worktree, and with Codex, what a commit needs in the git
 * folder, so nothing it could have set runs code here: hooks, fsmonitor, an ssh command, an external diff
 * and a pager are turned off for each call, the machine-wide config and attributes aren't read, and no
 * `GIT_*` variable of this process's own reaches git. On a task's worktree, `treeGit` goes further.
 */
const SAFE = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.sshCommand=', '-c', 'diff.external=', '-c', 'core.pager=cat', '-c', 'core.askPass=', '-c', 'credential.helper=']
const gitEnv = (extra: Record<string, string> = {}) => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))),
  // A replace ref, which an agent may have written, would swap one object for another in what muster reads.
  GIT_NO_REPLACE_OBJECTS: '1',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_ATTR_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
  ...extra,
})
const run = (args: string[], cwd: string, env: Record<string, string | undefined>) => execFileSync('git', [...SAFE, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env }).trim()
const git = (cwd: string, args: string[]) => run(['-C', cwd, ...args], cwd, gitEnv())
const tryGit = (cwd: string, args: string[]): string | null => {
  try {
    return git(cwd, args)
  } catch {
    return null
  }
}

/**
 * A task worktree as muster finds it from the repository's side: its folder, its admin folder in the
 * repository's `worktrees/`, and the repository's git folder. Found by the admin folder whose `gitdir`
 * names this worktree, never through the worktree's own `.git` file, which the agent can rewrite.
 */
type Admin = { path: string; admin: string; common: string }

const commonOf = (repo: string) => real(git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']))

/**
 * The admin folder of a worktree of this repository, null when git keeps none for that folder, or why it
 * isn't as muster made it: its `commondir` points elsewhere, or it has a `config.worktree`, which would
 * give it config of its own. Such a worktree is left alone.
 */
function adminOf(repo: string, path: string): Admin | { changed: string } | null {
  const common = commonOf(repo)
  const folder = join(common, 'worktrees')
  let names: string[] = []
  try {
    names = readdirSync(folder)
  } catch {
    return null
  }
  const want = real(path)
  for (const name of names) {
    const admin = join(folder, name)
    let gitdir = ''
    try {
      gitdir = readFileSync(join(admin, 'gitdir'), 'utf8').trim()
    } catch {
      continue
    }
    if (real(dirname(resolve(admin, gitdir))) !== want) continue
    let commondir = ''
    try {
      commondir = readFileSync(join(admin, 'commondir'), 'utf8').trim()
    } catch {
      return { changed: "its git folder isn't as muster made it" }
    }
    if (real(resolve(admin, commondir)) !== common || existsSync(join(admin, 'config.worktree'))) return { changed: "its git folder isn't as muster made it" }
    return { path: want, admin, common }
  }
  return null
}

/**
 * Git on a task's worktree, which an agent has worked in: its git folder, work tree and repository given
 * outright, as muster found them, so a `.git` file the agent rewrote is never read; no config but the
 * repository's own, which the agent can't write; and the calls above's limits.
 */
const treeGit = (tree: Admin, args: string[]) => run(args, tree.path, gitEnv({ GIT_DIR: tree.admin, GIT_WORK_TREE: tree.path, GIT_COMMON_DIR: tree.common, GIT_CONFIG_GLOBAL: '/dev/null' }))
const tryTreeGit = (tree: Admin, args: string[]): string | null => {
  try {
    return treeGit(tree, args)
  } catch {
    return null
  }
}

/**
 * The repository a folder is in, whichever of its worktrees the folder is in: its main checkout's top
 * folder, or for a bare repository (a bare clone with worktrees of it), the repository's own folder.
 * Refused when the folder is in no repository.
 */
export function repoOf(cwd: string): string {
  const common = tryGit(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  if (common === null) throw new Failure('not_a_repo', `${cwd} isn't in a git repository.`, { hint: 'Give --cwd a folder in the repository.' })
  return bare(common) ? common : dirname(common)
}

const bare = (repo: string) => tryGit(repo, ['rev-parse', '--is-bare-repository']) === 'true'

/** Where a relative root is taken from: the main checkout, or beside a bare repository's folder, as it has none. */
const home = (repo: string) => (bare(repo) ? dirname(repo) : repo)

/** The folder a task's worktree is in: `<root>/<task>`, the root relative to the repository unless absolute. */
export function treeFolder(repo: string, board: string, task: number, root = DEFAULT_ROOT): string {
  return join(isAbsolute(root) ? root : resolve(home(repo), root), short(board), String(task))
}

/** Keeps the worktrees' folder out of the repository's status, in its own exclude file: no tracked file changes. */
function exclude(repo: string, root: string) {
  const inside = resolve(repo, root)
  if (bare(repo) || !inside.startsWith(repo + '/')) return
  const pattern = `/${inside.slice(repo.length + 1)}/`
  const file = join(git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']), 'info', 'exclude')
  const kept = existsSync(file) ? readFileSync(file, 'utf8') : ''
  if (kept.split('\n').includes(pattern)) return
  mkdirSync(dirname(file), { recursive: true })
  appendFileSync(file, `${kept && !kept.endsWith('\n') ? '\n' : ''}# muster's task worktrees\n${pattern}\n`)
}

/**
 * Which board a worktree was made for: a hash of where the board is (its file, or its address), so the
 * marker says nothing of either. Two boards can each have a task 12 in one repository.
 */
export const boardMark = (where: string) => createHash('sha256').update(where).digest('hex').slice(0, 16)

/** The board a worktree was made for, kept in its admin folder: never in the work tree, nor where an agent may write. */
const markOf = (tree: Admin): string | null => {
  try {
    return readFileSync(join(tree.admin, 'muster-board'), 'utf8').trim() || null
  } catch {
    return null
  }
}

/**
 * A task's worktree. `writable` is what a commit there writes, for an agent whose own sandbox has to be
 * told: the repository's objects, this task's branch and its reflog, and in the worktree's admin folder
 * only its index, HEAD, ORIG_HEAD, the commit message and its reflog, with their lock files. Never the
 * admin folder itself (its `gitdir`, `commondir` and `config.worktree` say where git looks and what it
 * reads), nor the repository's config, hooks, `info` or `packed-refs`, where what is written runs code.
 */
export type Tree = { path: string; branch: string; base: string; writable: string[]; made: boolean }

/**
 * The worktree a task works in, made when it isn't there: on branch `muster/<task>`, made from `base` the
 * first time and taken as it is after that, so a round or a retry goes on from the work before it. A folder
 * already there is used only when it is that branch's worktree of this repository, made for this board.
 * The main checkout is never changed.
 */
export function openTree(options: { repo: string; task: number; board: string; base?: string; root?: string; explicit?: boolean }): Tree {
  const { repo, task, board } = options
  const branch = branchOf(board, task)
  const path = treeFolder(repo, board, task, options.root)
  const base = options.base ?? 'HEAD'
  if (tryGit(repo, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`]) === null) throw new Failure('unknown_base', `There is no "${base}" in ${repo} to start the task's branch from.`, { hint: 'Name a branch, tag or commit: --base main.' })
  if (existsSync(path)) {
    const tree = adminOf(repo, path)
    if (tree !== null && 'changed' in tree) throw new Failure('worktree_taken', `${path} is ${branch}'s worktree, but ${tree.changed}, so muster leaves it alone.`, { hint: 'Look at what is in it, then move it away.' })
    if (tree === null || tryTreeGit(tree, ['symbolic-ref', '--short', 'HEAD']) !== branch) throw new Failure('worktree_taken', `${path} is there already, and isn't ${branch}'s worktree of this repository.`, { hint: 'Move it away, or run mu worktrees to see what is there.' })
    if (markOf(tree) !== board) throw new Failure('worktree_taken', `${path} was made for task ${task} of another board.`, { hint: 'Give this board its own folder: --worktree-root <dir>.' })
    return { path, branch, base, writable: writable(tree, branch), made: false }
  }
  if (options.root === undefined || !isAbsolute(options.root)) exclude(repo, options.root ?? DEFAULT_ROOT)
  mkdirSync(dirname(path), { recursive: true })
  const exists = tryGit(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]) !== null
  if (exists) claimedBranch(repo, branch, board, options.explicit ? base : null)
  git(repo, ['worktree', 'add', ...(exists ? [path, branch] : ['-b', branch, path, base])])
  if (!exists) {
    // Who the branch is for and where it started, in the repository's config, which an agent can't write.
    git(repo, ['config', `branch.${branch}.musterBoard`, board])
    git(repo, ['config', `branch.${branch}.musterBase`, git(repo, ['rev-parse', `${base}^{commit}`])])
  }
  const tree = adminOf(repo, path)
  // muster's own trouble, not the task's: a plain error, so a run gives the task back rather than holding it.
  if (tree === null || 'changed' in tree) throw new Error(`git made ${path}, but muster can't find its admin folder.`)
  writeFileSync(join(tree.admin, 'muster-board'), `${board}\n`)
  return { path, branch, base, writable: writable(tree, branch), made: true }
}

/**
 * A branch already there is taken up only when muster made it for this board's task and it still starts
 * where it started: from `base` when the run named one, else from the commit it was made from. Anything
 * else (a branch someone made by hand, another board's, or one whose history was rewritten) is refused.
 */
function claimedBranch(repo: string, branch: string, board: string, base: string | null) {
  const owner = tryGit(repo, ['config', '--get', `branch.${branch}.musterBoard`])
  const from = base ?? tryGit(repo, ['config', '--get', `branch.${branch}.musterBase`])
  const descends = from !== null && tryGit(repo, ['merge-base', '--is-ancestor', from, `refs/heads/${branch}`]) !== null
  if (owner !== board || !descends) {
    throw new Failure('worktree_taken', `There is a branch ${branch} already that muster didn't make for this board's task, or that doesn't start from ${base ?? 'where it was made'}, so muster won't work on it.`, { hint: 'Rename or delete that branch, or name the --base it starts from.' })
  }
}

const ADMIN_FILES = ['index', 'index.lock', 'HEAD', 'HEAD.lock', 'ORIG_HEAD', 'ORIG_HEAD.lock', 'AUTO_MERGE', 'AUTO_MERGE.lock', 'MERGE_RR', 'MERGE_RR.lock', 'COMMIT_EDITMSG', 'logs']
/**
 * Only this task's branch and its reflog, never the folder they are in: one task's agent can't move or
 * delete another's branch. The objects folder is the one shared grant: a commit adds to it, and an object
 * changes no branch. The reflog's folder is made here, as it isn't granted.
 */
function writable(tree: Admin, branch: string): string[] {
  const reflog = join(tree.common, 'logs', 'refs', 'heads', branch)
  mkdirSync(dirname(reflog), { recursive: true })
  const ref = join(tree.common, 'refs', 'heads', branch)
  return [join(tree.common, 'objects'), ref, `${ref}.lock`, reflog, ...ADMIN_FILES.map((name) => join(tree.admin, name))]
}

/** What a worktree holds that is nowhere else: changes not committed, including new files. Submodules aren't entered. */
function uncommitted(tree: Admin): string[] {
  const status = tryTreeGit(tree, ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=all', '--no-renames'])
  return status === null ? [] : status.split('\n').filter(Boolean)
}

/** Commits only this branch has, on no remote and no other branch: what deleting it would lose. */
export function unpushed(repo: string, branch: string): number {
  const out = tryGit(repo, ['rev-list', '--count', `refs/heads/${branch}`, '--not', `--exclude=${branch}`, '--branches', '--remotes'])
  return out === null ? 0 : Number(out)
}

/** `git diff --stat` of the branch against the commit it started from. */
export function diffStat(repo: string, branch: string, base: string): string {
  return tryGit(repo, ['diff', '--no-ext-diff', '--no-textconv', '--stat', `${base}...${branch}`]) ?? ''
}

/**
 * Removes a worktree. Its branch stays. One with uncommitted changes is removed only with `force`. What git
 * refuses (a locked worktree, one with submodules) is kept: never thrown, as a run that has settled its task
 * still has its labels to write. `why` is a fixed phrase, fit for a thread; what git said, which can name
 * folders on this machine, is only in `detail`, for this machine's own output.
 */
export function removeTree(repo: string, path: string, force = false): { removed: boolean; why?: string; dirty?: true; detail?: string } {
  const tree = adminOf(repo, path)
  if (tree === null) return { removed: false, why: "git doesn't know it as a worktree of this repository" }
  if ('changed' in tree) return { removed: false, why: tree.changed }
  const changes = uncommitted(tree)
  if (changes.length && !force) return { removed: false, why: `${changes.length} uncommitted ${changes.length === 1 ? 'change' : 'changes'}`, dirty: true }
  try {
    git(repo, ['worktree', 'remove', ...(force ? ['--force'] : []), path])
    return { removed: true }
  } catch (error) {
    const detail = String((error as { stderr?: unknown }).stderr ?? '').trim()
    const why = /locked/.test(detail) ? 'it is locked' : /does not point back/.test(detail) ? "its .git file doesn't point back to this repository" : /submodule/.test(detail) ? 'it has submodules' : /modified or untracked/.test(detail) ? 'it has changes git wouldn\'t throw away' : "git wouldn't remove it"
    return { removed: false, why, ...(detail ? { detail } : {}) }
  }
}

export type TreeRow = { task: number; path: string; branch: string | null; changes: number; unpushed: number; registered: boolean; board: string | null; changed?: string }

const real = (path: string) => {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/** The task worktrees under a repository's root, by task: what `mu worktrees` lists and prunes. */
export function listTrees(repo: string, root = DEFAULT_ROOT): TreeRow[] {
  const folder = isAbsolute(root) ? root : resolve(home(repo), root)
  let names: string[] = []
  try {
    names = readdirSync(folder)
  } catch {
    return []
  }
  // `<root>/<board>/<task>`: every board's, so `mu worktrees` shows what isn't this board's too.
  const found = names
    .filter((name) => /^[0-9a-f]{8}$/.test(name))
    .flatMap((mark) => {
      try {
        return readdirSync(join(folder, mark))
          .filter((name) => /^[1-9][0-9]*$/.test(name))
          .map((name) => ({ task: Number(name), path: join(folder, mark, name) }))
      } catch {
        return []
      }
    })
  return found
    .sort((a, b) => a.task - b.task || a.path.localeCompare(b.path))
    .map(({ task, path }) => {
      // A folder git doesn't know as a worktree is only listed: git run in it would answer for the checkout around it.
      const tree = adminOf(repo, path)
      if (tree === null) return { task, path, branch: null, changes: 0, unpushed: 0, registered: false, board: null }
      if ('changed' in tree) return { task, path, branch: null, changes: 0, unpushed: 0, registered: true, board: null, changed: tree.changed }
      const branch = tryTreeGit(tree, ['symbolic-ref', '--short', 'HEAD'])
      return { task, path, branch, changes: uncommitted(tree).length, unpushed: branch ? unpushed(repo, branch) : 0, registered: true, board: markOf(tree) }
    })
}

/**
 * What happens to a task's worktree once its run has ended, and what its thread is told. Completed, the
 * branch is kept and the worktree removed, unless it holds uncommitted changes, which are never thrown
 * away. Otherwise it is kept as it is, for a person to look at. Nothing here names a path on this machine:
 * the thread is read by everyone on it, and may be synced elsewhere.
 */
export function closeTree(repo: string, tree: { path: string; branch: string; base: string }, completed: boolean): { text: string; detail?: string } {
  if (!completed) return { text: `The worktree of ${tree.branch} is kept on the runner's machine for a look: mu worktrees lists it, and mu worktrees prune removes it once the task is settled.` }
  // `--stat` names files by their path in the repository, never where it is on this machine.
  const stat = diffStat(repo, tree.branch, tree.base)
  const removed = removeTree(repo, tree.path)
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
  if (at === around || at.startsWith(around.endsWith('/') ? around : `${around}/`)) return true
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
 * its board's folder, and one task's agent must not reach another task's worktree.
 */
export function defaultRoot(repo: string, boardDir: string | null): string {
  // Where they go must not change once the board's folder is made: one not made yet is compared by name.
  return boardDir !== null && within(resolve(home(repo), DEFAULT_ROOT), boardDir, false) ? SIBLING_ROOT : DEFAULT_ROOT
}

/** The folder a plan's worktrees go in, as an absolute path. */
const rootOf = (plan: { repo: string; root: string }) => (isAbsolute(plan.root) ? plan.root : resolve(home(plan.repo), plan.root))

/**
 * Refuses, before anything is claimed, a run whose agent could write the folder task worktrees go in: one of
 * the folders it is granted (the board's, the claims') holds it. There, one task's agent could put
 * instructions, settings or a `.git` file in another task's worktree.
 */
export function refuseWritableRoot(plan: { repo: string; root: string }, granted: readonly string[]): void {
  // Made first, as muster would make them, so each has an inode to compare.
  for (const folder of granted) mkdirSync(folder, { recursive: true, mode: 0o700 })
  const root = rootOf(plan)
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
  if (tryGit(repo, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`]) === null) throw new Failure('unknown_base', `There is no "${base}" in ${repo} to start a task's branch from.`, { hint: 'Name a branch, tag or commit: --base main.', exit: 2 })
  return { repo, base, explicit: options.base !== undefined, root: options.root ?? defaultRoot(repo, options.boardDir ?? null) }
}

/**
 * The repository's refs, every one (branches, tags, remotes, notes, replace refs, stash), and what its own
 * checkout has out: what a task's run must leave as it was. Read by name and ID alone.
 */
export function refsOf(repo: string): Map<string, string> {
  const refs = new Map<string, string>()
  for (const line of (tryGit(repo, ['for-each-ref', '--format=%(refname) %(objectname)']) ?? '').split('\n')) {
    const [name, id] = line.split(' ')
    if (name && id) refs.set(name, id)
  }
  refs.set('HEAD', tryGit(repo, ['symbolic-ref', '--quiet', 'HEAD']) ?? tryGit(repo, ['rev-parse', '--verify', '--quiet', 'HEAD']) ?? '')
  return refs
}

/** The refs a run made, moved or deleted, by name: any but its own task's branch. */
export function movedRefs(before: Map<string, string>, after: Map<string, string>, branch: string): string[] {
  return [...new Set([...before.keys(), ...after.keys()])].filter((name) => name !== `refs/heads/${branch}` && before.get(name) !== after.get(name)).sort()
}

/** The task of this board a task branch is for, from its name: null for any other ref. */
export function taskOfRef(ref: string, board: string): number | null {
  const match = /^refs\/heads\/muster\/([0-9a-f]{8})\/([1-9][0-9]*)$/.exec(ref)
  return match && match[1] === short(board) ? Number(match[2]) : null
}

/** What a task's run moved, for its hold or its thread: the refs' names only, never a folder on this machine. */
export function movedReason(moved: readonly string[], held: boolean): string {
  const shown = moved.slice(0, 10).join(', ') + (moved.length > 10 ? `, and ${moved.length - 10} more` : '')
  const said = `run changed refs other than its own branch: ${shown}. muster changed nothing back`
  return (held ? `its ${said}: look at them, then unblock it` : `This task's ${said}: look at them.`).slice(0, 900)
}

/** Why a task is held when its worktree or branch is taken: fixed, as the thread mustn't name folders on this machine. */
export const TAKEN = "its worktree or branch on the runner's machine is taken, so muster won't work on it there: mu worktrees on that machine shows what is in the way"

/**
 * Opens the task's worktree. One that is taken (`worktree_taken`) is the task's own trouble, which the next
 * run would meet too: the task is held (`hold`, with git's side of it, which names folders, for this machine
 * alone) and this gives false, so a worker goes on to the next task.
 * Anything else gives the claim back (`release`) and throws: a run that can't make its folder does no work.
 */
export async function openTreeOr(plan: TreePlan, task: number, board: string, on: { hold: (reason: string, detail: string) => Promise<unknown>; release: () => Promise<unknown> }) {
  try {
    return openTree({ repo: plan.repo, task, board: boardMark(board), base: plan.base, explicit: plan.explicit, root: plan.root })
  } catch (error) {
    if (error instanceof Failure && error.reason === 'worktree_taken') {
      await on.hold(TAKEN, error.message).catch(() => {})
      return false
    }
    await on.release().catch(() => {})
    throw error
  }
}

/** What `mu worktrees prune` did with one task's worktree. */
export type Pruned = TreeRow & { state: string; removed: boolean; why?: string; detail?: string }

/**
 * Removes the worktrees of this board's tasks that are over: completed, failed or canceled, and with
 * `gone`, those of tasks this board doesn't have. It fails closed:
 * - a worktree made for another board, or with no marker, is never touched, `force` or not
 * - a task whose state couldn't be read (`unknown`) or that is still open keeps its worktree, `force` or
 *   not: an agent may be in it
 * - without `force`, one with uncommitted changes, commits on its branch alone, or no branch, is kept
 * - a folder git doesn't know as a worktree of this repository is never touched, and no branch is deleted
 */
export function pruneTrees(repo: string, rows: Array<TreeRow & { state: string }>, options: { board: string; force?: boolean; gone?: boolean }): Pruned[] {
  const mark = boardMark(options.board)
  const force = options.force === true
  const kept = (row: TreeRow & { state: string }, why: string): Pruned => ({ ...row, removed: false, why })
  return rows.map((row) => {
    if (!row.registered) return kept(row, "git doesn't know it as a worktree of this repository")
    if (row.changed) return kept(row, `${row.changed}, so muster leaves it alone`)
    if (row.board !== mark) return kept(row, row.board === null ? 'it has no board marker, so it may not be a task worktree of this board' : 'it was made for another board')
    if (row.state === 'unknown') return kept(row, "the task's state couldn't be read")
    if (row.state === 'gone' && !options.gone) return kept(row, `this board has no task ${row.task}: --include-gone removes it`)
    if (!OVER.has(row.state)) return kept(row, `the task is ${row.state}`)
    if (!force) {
      if (row.branch === null) return kept(row, 'it is on no branch, so its commits would be lost')
      if (row.unpushed) return kept(row, `${row.unpushed} ${row.unpushed === 1 ? 'commit is' : 'commits are'} on its branch alone`)
    }
    return { ...row, ...removeTree(repo, row.path, force) }
  })
}

const OVER = new Set(['completed', 'failed', 'canceled', 'gone'])
