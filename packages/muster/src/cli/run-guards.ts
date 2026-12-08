// What a run checks and holds before it trusts an agent: the holds and refusals a claimed task gets on the board (`held*`),
// the host folders and paths a confined agent must not be handed (`hostPaths`, `refuseHostFolder`, `refuseConfigIn`), and the
// run's own token (`runToken`, `agentRunToken`). A local run and a cloud run both call them, so they sit apart from main.ts and
// from each other: neither needs to load the other, and none of this reaches back into the commands.
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, resolve as resolvePath, sep } from 'node:path'
import type { Proof } from '../core/tasks.ts'
import { keepSecret, redact } from '../config/redact.ts'
import { Failure, misuse } from '../failure.ts'
import type { Board } from '../handle.ts'
import { profileName } from '../model.ts'
import type { Agent } from '../runner/agents.ts'
import { agentEnv } from '../runner/local.ts'
import { MAX_LINKS, folded, judge, pathFolders, pathOf, realish } from '../runner/program.ts'
import { removeHostile } from '../runner/sandbox.ts'
import { CHECK_NEEDS_TRUST, NEEDS_UNVERIFIED } from '../runner/verify.ts'
import { COMMONDIR_UNSAFE, howToDelete, howToLook, importReason, movedReason, type TreePlan } from '../runner/worktrees.ts'
import { REMOTE_TTL_MAX, type MintRequest, type TokenRecord } from '../serve/tokens.ts'
import { duration, on, pairs, list, str, type Parsed } from './args.ts'
import { configDir, dropClaim, type Holder } from './claims.ts'
import type { Run } from './context.ts'

/** Why a proof holds a task, or null for one it doesn't: see `Proof`. */
function proofHold(proof: Proof): { kind: string; reason: string } | null {
  if (proof.check === 'unrecorded') return { kind: CHECK_NEEDS_TRUST, reason: "no record on this machine says a person or a runner set its check: an agent may have written it into the board's file, or it was set before muster kept one. A person reads the check with mu tasks vouch, then unblocks the task with the token it gives" }
  if (proof.check === 'changed') return { kind: CHECK_NEEDS_TRUST, reason: "its check isn't the one recorded when it was set: it was changed, added or taken away in the board's file. A person reads the check with mu tasks vouch, then unblocks the task with the token it gives" }
  if (proof.unproven.length === 0) return null
  const ids = proof.unproven.map((need) => `#${need.id}`).join(', ')
  return { kind: NEEDS_UNVERIFIED, reason: `it needs ${ids}, which this machine has no passing verdict for: completed past its check or import, or not completed at all. A person reads ${proof.unproven.length === 1 ? 'it' : 'them'}, then reopens ${proof.unproven.length === 1 ? 'it' : 'them'}, or unblocks this task with the token mu tasks vouch gives` }
}

/**
 * Holds a task a runner just claimed when this machine's proof record says it can't be trusted: its check isn't
 * the one a person or runner set, or a task it needs was completed without a passing verdict recorded. The board's
 * own word isn't asked: an agent that writes its file writes that too. A served board has no record to ask, as it
 * answers its checks itself. Returns the hold, or null.
 */
export async function heldUnproven(run: Run, me: Holder, task: number, token: string, verifier: string): Promise<{ kind: string; reason: string } | null> {
  const proof = await run.team.backend.proof?.(task)
  const hold = proof ? proofHold(proof) : null
  if (hold === null) return null
  await run.team.taskBlock({ id: task, token, verifier, ...hold }).catch(() => {})
  dropClaim(me, task)
  return hold
}

/**
 * Holds a task whose run made, moved or deleted a ref in the repository, with kind `refs_changed`, and puts
 * nothing back: a person decides. A task the run already settled stays as it is, and its thread is told the same.
 */
export async function heldRefs(run: Run, me: Holder, task: number, token: string, moved: string[]): Promise<boolean> {
  if (!moved.length) return false
  const held = await run.team.taskBlock({ id: task, token, kind: 'refs_changed', reason: movedReason(moved, true) }).then(() => true, () => false)
  if (held) dropClaim(me, task)
  else await run.team.reply({ to: task, text: movedReason(moved, false) }).catch(() => {})
  run.io.err(`${held ? 'blocked' : 'warning'}  #${task}  ${movedReason(moved, held)}`)
  return true
}

/**
 * Brings the task's branch in from its clone, and holds the task with kind `import_refused` when that fails, as
 * heldRefs does: the thread gets a fixed reason, this machine what git said, and the clone is kept.
 */
export async function heldImport(run: Run, me: Holder, task: number, token: string, brought: () => { imported: boolean; why?: string; detail?: string }): Promise<boolean> {
  const done = (() => {
    try {
      return brought()
    } catch (error) {
      // A hostile `commondir` holds the task as that: see `refsMoved`.
      if (hostileIn(error) !== undefined) throw error
      return { imported: false, why: "muster couldn't run git on it", detail: String((error as { stderr?: unknown }).stderr ?? error) }
    }
  })()
  if (done.imported) return false
  const why = done.why ?? "muster couldn't run git on it"
  const held = await run.team.taskBlock({ id: task, token, kind: 'import_refused', reason: importReason(why, true) }).then(() => true, () => false)
  if (held) dropClaim(me, task)
  else await run.team.reply({ to: task, text: importReason(why, false) }).catch(() => {})
  run.io.err(`${held ? 'blocked' : 'warning'}  #${task}  ${importReason(why, held)}${done.detail ? `\n         ${redact(done.detail).split('\n').join('\n         ')}` : ''}`)
  return true
}

/** The hold a task gets when its sandboxed run made a hostile `commondir`: see `heldCommondir`. */
export const COMMONDIR_CREATED = 'commondir_created'

/** The path of the hostile `commondir` muster's git refused (`commondir_unsafe`, see `commonByShape`), when that is what `error` is. */
export const hostileIn = (error: unknown): string | undefined => (error instanceof Failure && error.reason === COMMONDIR_UNSAFE && typeof error.data?.path === 'string' ? error.data.path : undefined)

/**
 * How this machine's stderr says to delete a hostile `commondir` at `path`: `lead` and a command to paste, or, when a folder it is in
 * is a link (see `howToDelete`), no command, and which folder to look at first.
 */
const deleteLine = (path: string, lead: string) => {
  const how = howToDelete(path)
  return 'command' in how ? `${lead}: ${how.command}` : `${how.why}. Run no git there until it is gone.`
}

/** What this machine's stderr says of each hostile `commondir`: its path, and how to delete it when muster couldn't. */
const commondirLines = (made: ReadonlyMap<string, string | undefined>) =>
  [...made].map(([path, left]) => (left === undefined ? path : `${path}: not removed, ${redact(left)}\n         ${deleteLine(path, 'delete it before you run git there')}`)).join('\n         ')

/**
 * Why a task is held as `commondir_created`, for its hold or its thread: a fixed phrase that names no folder. One muster couldn't
 * remove is still there, so the text says to delete it first: git run there, a person's `git status` too, would follow it.
 */
const commondirReason = (held: boolean, removed: boolean) => {
  const said = `run made a commondir file in its git folder, which points git at the config and hooks of a folder the run chose. muster ${removed ? 'removed it' : "couldn't remove it"}, and ran no git and no check there after it`
  const then = removed ? (held ? ': unblock it to run it again' : '.') : held ? ": delete that file before you run git there (mu run's stderr names it), then unblock it" : ": delete that file before you run git there (mu run's stderr on the runner's machine names it)."
  return (held ? `its ${said}${then}` : `This task's ${said}${then}`).slice(0, 900)
}

/**
 * Holds a task whose run made a hostile `commondir` (see `commonByShape`: the Linux sandbox can't keep the agent from making one in
 * its git folder), with kind `commondir_created`, as heldRefs does. Asked only once the agent has exited, before muster runs any git
 * or check for the run, with what was met since the agent started (`seen`: what the watcher saw, see watchHostile, and what
 * muster's git judged hostile) and where one would be (`spots`, the plan's `commondirs`). Each there now is removed (removeHostile:
 * as it is first, then, still there, with its folder's owner bits given back through a handle that never follows a link, and
 * removed again), nothing is brought in, and the task's worktree is kept. One that can't be
 * removed stays, and every later run there is refused. The thread gets a fixed reason, and only this machine's stderr gets the
 * paths, with how to delete one muster couldn't.
 */
export async function heldCommondir(run: Run, me: Holder, task: number, token: string, spots: readonly string[], seen: Map<string, string | undefined>): Promise<boolean> {
  for (const each of removeHostile([...spots, ...seen.keys()])) seen.set(each.path, each.left)
  if (!seen.size) return false
  const removed = [...seen.values()].every((left) => left === undefined)
  const held = await run.team.taskBlock({ id: task, token, kind: COMMONDIR_CREATED, reason: commondirReason(true, removed) }).then(() => true, () => false)
  if (held) dropClaim(me, task)
  else await run.team.reply({ to: task, text: commondirReason(false, removed) }).catch(() => {})
  run.io.err(`${held ? 'blocked' : 'warning'}  #${task}  ${commondirReason(held, removed)}\n         ${commondirLines(seen)}`)
  return true
}

/** Why a task is held as `commondir_unsafe`: one was in its folders before its agent started. A fixed phrase that names no folder. */
const UNSAFE_REASON =
  "its worktree or repository on the runner's machine has a commondir file in a git folder, where git never makes one: it would point git at the config and hooks of a folder someone chose. muster ran no agent, no git and no check there: delete that file (mu run's stderr on that machine names it), then unblock it"

/**
 * Why, when it was a git folder muster couldn't look in, or a `commondir` it couldn't read, before its agent started or `after` it:
 * nothing to delete, as it may be git's own. A fixed phrase that names no folder.
 */
const unseenReason = (after: boolean, code: string) =>
  `its worktree or repository on the runner's machine has a git folder muster can't look in, or a commondir file there it can't read, so it can't tell whether that file is git's own or one that would point git at the config and hooks of a folder someone chose. muster ran ${after ? 'no git and no check there after its agent' : 'no agent, no git and no check there'}: ${code === 'EACCES' ? "give it its owner's bits back (mu run's stderr on that machine says how)" : "find out why muster can't read there (mu run's stderr on that machine says where)"}, then unblock it`

/** How this machine's stderr says to let muster look where it couldn't (see `howToLook`), for why (`code`): no command that deletes. */
const lookLine = (path: string, code: string) => {
  const then = 'unblock the task and run mu run again, so muster can judge the file'
  if (code !== 'EACCES') return `muster can't read there (${code}): find out why, then ${then}.`
  const how = howToLook(path)
  return 'command' in how ? `${how.give}, then ${then}: ${how.command}` : `${how.why}. Then ${then}.`
}

/**
 * Holds a task, with kind `commondir_unsafe`, when muster's git refused a hostile `commondir` (`path`) in its folders after the claim
 * and before its agent started: in its task worktree, which an earlier run left so, or in the repository, which another run's agent
 * may be writing. Nothing is removed, as no agent of this run made it, and no agent starts. Only this machine's stderr gets the path,
 * with how to delete it, or, `unjudged` (a git folder muster couldn't look in, or a `commondir` it couldn't read, and why), only how to
 * let it look. An unjudged one met `after` the agent is held so too, never removed: it may be git's own.
 */
export async function heldUnsafe(run: Run, me: Holder, task: number, token: string, path: string, unjudged: string | undefined, after = false): Promise<number> {
  const reason = unjudged !== undefined ? unseenReason(after, unjudged) : UNSAFE_REASON
  await run.team.taskBlock({ id: task, token, kind: COMMONDIR_UNSAFE, reason }).catch(() => {})
  dropClaim(me, task)
  run.io.err(`blocked  #${task}  ${reason}\n         ${path}\n         ${unjudged !== undefined ? lookLine(path, unjudged) : deleteLine(path, 'delete it')}`)
  return 1
}

/**
 * Why a task is held when its run's agent changed the modes of a git folder it could write, so muster couldn't look for a `commondir`
 * there (see `heldUnjudged` in runClaimed): muster `opened` it and found none git wouldn't make, or still can't look. A fixed phrase
 * that names no folder.
 */
const modesReason = (held: boolean, opened: boolean) => {
  const said = `run's agent changed the modes of a git folder it could write, so muster couldn't look for a commondir file there. ${opened ? "muster gave the folder its owner's bits back and found none git wouldn't make" : 'muster still can\'t look there'}, and ran no git and no check there after the agent`
  const check = "run no git there until you have checked that folder by hand (mu run's stderr on the runner's machine names it)"
  const then = opened ? (held ? ': look at what the agent did, then unblock it' : '.') : held ? `: ${check}, then unblock it` : `: ${check}.`
  return (held ? `its ${said}${then}` : `This task's ${said}${then}`).slice(0, 900)
}

/**
 * Holds a task for `modesReason`, with kind `commondir_unsafe`, as heldCommondir does: one whose hold didn't land is failed once the
 * run is over, as the caller counts it planted. Only this machine's stderr names `folder`, with no command: a chmod alone would
 * re-arm a file nobody checked.
 */
export async function heldModes(run: Run, me: Holder, task: number, token: string, folder: string, opened: boolean): Promise<true> {
  const held = await run.team.taskBlock({ id: task, token, kind: COMMONDIR_UNSAFE, reason: modesReason(true, opened) }).then(() => true, () => false)
  if (held) dropClaim(me, task)
  else await run.team.reply({ to: task, text: modesReason(false, opened) }).catch(() => {})
  const line = opened ? "muster gave it its owner's bits back, and found no commondir git wouldn't make" : "muster can't look at it: run no git there until you have checked it by hand"
  run.io.err(`${held ? 'blocked' : 'warning'}  #${task}  ${modesReason(held, opened)}\n         ${folder}: ${line}`)
  return true
}

/** Holds a task whose worktree is taken, as refusedCheck does: the thread gets the fixed reason, this machine what git said. */
export async function heldTree(run: Run, me: Holder, task: number, token: string, reason: string, detail: string) {
  await run.team.taskBlock({ id: task, token, kind: 'worktree_taken', reason }).catch(() => {})
  dropClaim(me, task)
  run.io.err(`blocked  #${task}  ${reason}\n         ${redact(detail)}`)
}

/**
 * A change that didn't reach its branch, said where people read: a reply and a `push` label on the task, and
 * every task that waits on it held with the same kind, so a review never goes on from a change that isn't on
 * the branch. The task itself stays as its agent left it. Holding a task takes its owner: one the board's
 * owner doesn't own is left as it is, with the reply on the task to say why.
 */
export async function heldUnpushed(run: Run, task: number, failure: Failure): Promise<void> {
  await run.team.label({ id: task, set: { push: failure.reason } }).catch(() => {})
  await run.team.reply({ to: task, text: `The change wasn't pushed (${failure.reason}): ${failure.message}${failure.hint ? ` ${failure.hint}` : ''}` }).catch(() => {})
  const channel = (await run.team.readThread({ id: task }).catch(() => null))?.message.channel
  if (!channel) return
  const { tasks } = await run.team.taskList({ channel, state: 'open', limit: 1000 }).catch(() => ({ tasks: [] as { id: number; state: string; needs: number[] }[] }))
  for (const next of tasks) {
    if (!next.needs.includes(task) || (next.state !== 'ready' && next.state !== 'waiting')) continue
    // As the board's owner, with no profile: `--as` names the agents' profile, and holding a task is its owner's to do.
    await run.team.as(null).taskBlock({ id: next.id, kind: failure.reason, reason: `#${task}'s change isn't on its branch: read #${task}` }).catch(() => {})
  }
}

/**
 * What a board's folder holds that muster runs or trusts outside a confined agent's sandbox, and the agent may then write: muster's
 * config folder (`board.ts`, the module `mu serve` and `mu daemon` run, `workflows.json`, `keys/`), the home folder, and what `also`
 * names (`hostPaths`). As given, so the caller can say which. None, undefined; an empty name is no name, as `chooseModule` reads
 * an empty `MUSTER_MODULE`.
 *
 * A path is held when it lies in the folder as given, when any link met on the way to it lies in the folder, when it steps into a
 * folder inside the folder (and leaves by a `..`), or when where it ends does, the folder taken as given and as it really is (on
 * Windows, in any case). A link in the board's folder is the agent's to point somewhere else, and so is any other entry there,
 * which it can make a link: muster, or you, would follow it there. A path that can't be judged (`walk`'s `loop` and `gap`) is held
 * too. The path is walked as given, as the OS and git follow it, and tidied, as muster names some paths to them (`--worktree`, the
 * module's import).
 */
export function hostHeld(boardDir: string, also: readonly (string | undefined)[]): string | undefined {
  return [configDir(), homedir(), ...also.filter((path): path is string => Boolean(path))].find((path) => judge(boardDir, path) !== undefined)
}

/**
 * Whether a sandboxed agent's PATH leaves out `entry` (`agentPath`): one of `folders`, the folders the agent works in or may write,
 * holds it as `judge` finds the board's folder holds a path. That is as given, at every link on the way and every folder stepped
 * into (a `..` after one that the agent could make a link), in the case the disk keeps, and where it ends. One that can't be judged
 * is left out too.
 */
export const inAgentFolder = (entry: string, folders: string[]) => folders.some((folder) => judge(folder, entry) !== undefined)

/**
 * The git folders of the worktree `path` is in, read from its files, without running git: the folder its `.git` file names
 * (`gitdir:`), the common git folder that one names (`commondir`), where the config `git worktree add` reads lives, and
 * that folder's repository. In a main checkout, its `.git` folder and the checkout. With them, the `.git` and `commondir` files
 * themselves: a link to either in the board's folder is the agent's to point at a git folder of its own. And in each git folder,
 * the files git reads to add a worktree, `config`, `config.worktree` and `info/attributes`: a link to one in the board's folder is
 * the agent's to fill with a filter git then runs. A file such config includes (`include.path`, `includeIf`) isn't followed. A
 * bare repository is its own git folder. None outside a repository.
 */
function gitFolders(path: string): string[] {
  // Found as git finds it, from where `git -C` would start: the folder as it really is, and up. At each, a `.git` first, then
  // the folder itself, when it is a git folder (a bare repository, or a `.git` folder named directly).
  for (let at = realish(resolvePath(path)); ; at = dirname(at)) {
    const dot = join(at, '.git')
    const own = existsSync(dot)
    if (own || isGitFolder(at)) {
      // Each folder as git reads it, from the folder of the file that names it, and untidied: git follows a `..` in it as the OS
      // does, and so does `walk`.
      let gitdir = own ? dot : at
      try {
        const named = own ? /^gitdir: (.+)$/m.exec(readFileSync(dot, 'utf8'))?.[1]?.trim() : undefined
        if (named) gitdir = isAbsolute(named) ? named : `${at}${sep}${named}`
      } catch {
        // A folder: the main checkout's own git folder.
      }
      const pointer = `${gitdir}${sep}commondir`
      let common = gitdir
      try {
        const named = readFileSync(pointer, 'utf8').trim()
        common = isAbsolute(named) ? named : `${gitdir}${sep}${named}`
      } catch {
        // None: the git folder is its own common one.
      }
      const real = realish(common)
      const read = [...new Set([gitdir, common])].flatMap((folder) => ['config', 'config.worktree', `info${sep}attributes`].map((name) => `${folder}${sep}${name}`))
      return [...new Set([...(basename(real) === '.git' ? [dirname(real)] : []), common, gitdir, ...(own ? [dot] : []), pointer, ...read])]
    }
    if (dirname(at) === at) return []
  }
}

/** Whether `path` is a git folder, as git tells one: a `HEAD` file, and `objects` and `refs` folders. */
function isGitFolder(path: string): boolean {
  try {
    return statSync(join(path, 'HEAD')).isFile() && statSync(join(path, 'objects')).isDirectory() && statSync(join(path, 'refs')).isDirectory()
  } catch {
    return false
  }
}

/**
 * What a run names that muster runs or trusts outside a confined agent, for `hostHeld`:
 * - the module `MUSTER_MODULE` names, and the one `MUSTER_HOST_MODULE` names: the module of the `mu daemon` or `mu serve` that
 *   started this run, as a workflow worker or from a watcher's command;
 * - with `--task-worktree`, the `--cwd` given (git runs there to find the repository, so it is checked before git is) and, once
 *   `planned` has it, the repository;
 * - the repository `--worktree` names, and its git folders (`git worktree add` reads its config, and a filter it names runs);
 * - each absolute `PATH` folder, where muster's git, the check and the next run's agent are found. A relative or empty entry names
 *   no one folder: an agent's run refused it before (`refuseRelativePath`), and a command after `--` isn't checked for it.
 */
export function hostPaths(run: Run, parsed: Parsed, planned?: TreePlan | null): (string | undefined)[] {
  const cwd = resolvePath(str(parsed.flags, 'cwd') ?? process.cwd())
  const worktree = str(parsed.flags, 'worktree')
  const path = pathEntries(run)
  return [
    run.io.env.MUSTER_MODULE,
    run.io.env.MUSTER_HOST_MODULE,
    ...(on(parsed.flags, 'task-worktree') ? [cwd] : []),
    planned?.repo,
    ...(worktree === undefined ? [] : [worktree, ...gitFolders(worktree)]),
    ...path,
  ]
}

/** The absolute entries of the run's `PATH`, each a folder `hostHeld` can judge. */
// Read as muster's own program lookup reads it (program.ts), so a folder it finds git or an agent in is one checked here.
export const pathEntries = (run: Run) => pathFolders(pathOf(run.io.env)).filter((entry) => isAbsolute(entry))

/**
 * Refuses, before anything is claimed, a confined run on a board whose folder holds what `hostHeld` looks for. A path that is one
 * of `entries`, the run's `PATH`, is named as one, so the person knows where to look.
 */
export function refuseHostFolder(boardDir: string, also: readonly (string | undefined)[], entries: readonly string[] = []): void {
  const held = hostHeld(boardDir, also)
  if (held === undefined) return
  const why = judge(boardDir, held)
  const entry = entries.includes(held)
  const message =
    why === 'held'
      ? `The board's folder ${boardDir} holds ${entry ? `a PATH entry, ${held}` : held}, which a confined agent may then write, and muster runs or trusts it outside the agent's sandbox.`
      : `${entry ? `A PATH entry, ${held},` : held} can't be judged against the board's folder ${boardDir}: ${unjudged(why!)}.`
  throw new Failure('board_folder_unsafe', message, { hint: why === 'held' ? 'Keep the board in a folder of its own: --dir <dir> or MUSTER_DIR.' : UNJUDGED_HINT, exit: 2 })
}

/** Why `walk` couldn't judge a path, for a refusal's message. */
export const unjudged = (why: 'loop' | 'gap') => (why === 'gap' ? "it has a `..` after a part that isn't there, which a confined agent could make a link to anywhere" : `its links loop, or pass ${MAX_LINKS}`)

const UNJUDGED_HINT = 'Name that path another way, or run with --bypass-permissions, which runs the agent unconfined.'

/**
 * Refuses, before anything is claimed, a confined agent's run whose working folder is muster's config folder, holds it, or lies
 * inside it. The agent may write its working folder, and with it what muster keeps there and trusts outside the agent: `keys/`,
 * `proofs/` (each board in a file's proof record), `board.ts` (the module `mu serve` and `mu daemon` run) and `workflows.json`. Judged as `hostHeld` judges the board's
 * folder, both ways: the config folder against the working folder, and the working folder against the config folder. `name` says
 * which folder `folder` is, and `fix` how to move it. The hint says what put the config folder there: `MUSTER_CONFIG` or
 * `XDG_CONFIG_HOME` when either does, or else, for the home folder, that it holds the config folder by default.
 */
export function refuseConfigIn(folder: string, how: { name: string; fix: string }, env: NodeJS.ProcessEnv = process.env): void {
  const config = configDir(env)
  const holds = judge(folder, config)
  const inside = judge(config, folder)
  if (holds === 'held' || inside === 'held') {
    const relation = holds === 'held' ? (inside === 'held' ? 'is' : 'holds') : 'lies inside'
    const home = holds === 'held' && folded(realish(resolvePath(folder))) === folded(realish(homedir()))
    const why =
      env.MUSTER_CONFIG !== undefined
        ? 'MUSTER_CONFIG names that config folder.'
        : env.XDG_CONFIG_HOME !== undefined
          ? 'XDG_CONFIG_HOME names the folder that holds that config folder.'
          : home
            ? "A working folder of your home folder holds muster's config folder by default."
            : undefined
    throw new Failure('cwd_holds_config', `${how.name} ${folder} ${relation} muster's config folder ${config}, which a confined agent may then write, and muster runs or trusts what it holds outside the agent's sandbox.`, {
      hint: `${why ? `${why} ` : ''}${how.fix}, or run with --bypass-permissions, which runs the agent unconfined.`,
      exit: 2,
    })
  }
  // Can't be judged: the folder whose walk failed is named first.
  if (inside !== undefined) throw new Failure('cwd_holds_config', `${how.name} ${folder} can't be judged against muster's config folder ${config}: ${unjudged(inside)}.`, { hint: UNJUDGED_HINT, exit: 2 })
  if (holds !== undefined) throw new Failure('cwd_holds_config', `The config folder ${config} can't be judged against ${how.name.toLowerCase()} ${folder}: ${unjudged(holds)}.`, { hint: UNJUDGED_HINT, exit: 2 })
}

/** What `refuseConfigIn` calls the working folder, and how to move it. */
export const WORKING_FOLDER = { name: 'The working folder', fix: "Run from the project's own folder, --cwd <project>" }

/**
 * The working folder `refuseConfigIn` judges for a run, started in `from`: a confined agent's on this machine, unless it works in
 * a task's clone (`--task-worktree`). Undefined for any other run: a cloud runner's, a bypassed one, or a command after `--`.
 */
export function confinedCwd(parsed: Parsed, from: string): string | undefined {
  if ((str(parsed.flags, 'runner') ?? 'local') !== 'local' || on(parsed.flags, 'bypass-permissions')) return undefined
  if (str(parsed.flags, 'agent') === undefined || on(parsed.flags, 'task-worktree')) return undefined
  return resolvePath(from, str(parsed.flags, 'cwd') ?? '.')
}

/** Why `refuseConfigIn` refuses a confined agent's run that works in `folder`, judged with `env`'s config folder. */
export function refusesIn(folder: string, env: NodeJS.ProcessEnv = process.env): Failure | undefined {
  try {
    refuseConfigIn(folder, WORKING_FOLDER, env)
  } catch (error) {
    if (error instanceof Failure) return error
    throw error
  }
  return undefined
}

/** Whether `path`, a run's `PATH`, has a relative or empty entry: what `refuseRelativePath` refuses, and a switched run is held for. */
export const relativeIn = (path: string | undefined) => path !== undefined && !path.split(delimiter).every((entry) => isAbsolute(entry))

/**
 * Refuses, before anything is claimed, a confined agent's run whose `PATH` has a relative entry, or an empty one (a leading,
 * trailing or doubled `:`), which is the folder a program runs in. Such an entry names a folder found from wherever a program runs,
 * the agent's working folder among them, which it may write: muster's git, the check and the next run's agent would be found
 * there, outside the sandbox. It names no one folder `hostHeld` could look at, on any board. Claude is confined too: its safe mode
 * may still write the working folder, as the person's own settings allow. A command after `--` isn't: it runs as you already.
 */
export function refuseRelativePath(path: string | undefined): void {
  if (!relativeIn(path)) return
  throw new Failure('path_relative', "PATH has a relative or empty entry, which names a folder found from wherever a program runs: a confined agent may write such a folder, and muster would run what it put there outside the agent's sandbox.", {
    hint: 'Take relative and empty entries out of PATH, or run with --bypass-permissions, which runs the agent unconfined.',
    exit: 2,
  })
}

/**
 * A token for an agent's run, made by the board from yours. With a `task` whose live claim you hold, as `profile`,
 * it is that run's token: the board records the run (`run: { task, epoch }`) with it and stamps it on everything
 * the token writes, and sync holds those writes once the task's thread held untrusted text (`holdUntrustedSync`).
 * With no task, or a claim that isn't yours as that profile, it is an ordinary token: what it writes isn't marked.
 */
export async function runToken(team: Board, request: Omit<MintRequest, 'run' | 'profile'> & { task: number | null; profile: string }): Promise<{ token: string; record: TokenRecord }> {
  const { task, ...mint } = request
  const claim = task === null ? null : ((await team.task(task))?.claim ?? null)
  const me = claim === null ? null : await team.whoami()
  const mine = claim !== null && me !== null && claim.by.principal === me.principal && claim.by.profile === profileName(request.profile)
  return team.backend.tokens.create({ ...mint, ...(mine ? { run: { task: task!, epoch: claim.epoch } } : {}) })
}

/**
 * Whether this `mu run` is inside a cloud runner's sandbox, whose token is then one made for the run. Only `MUSTER_RUNNER`, which
 * the `mu run` that starts a sandbox sets, says so: `IS_SANDBOX=1` is set by devcontainers too, and isn't enough here.
 */
const inCloudRunner = (run: Run) => Boolean(run.io.env.MUSTER_RUNNER)

/**
 * Whether a local run on a served board makes its agent a run's token from yours, and why not when it can't, for the warning:
 * the run has no profile to make one for, or yours is held to channels (a join's, `mu token exchange`'s), which makes no tokens.
 * Inside a cloud runner, a token held to channels is the runner's, made for this run already: it is passed on with no warning.
 */
export async function runTokenPlan(run: Run, me: Holder): Promise<{ minting: boolean; why?: string }> {
  const held = (await run.team.backend.self(me.profile)).can
  if (held && inCloudRunner(run)) return { minting: false }
  if (me.profile === null) return { minting: false, why: 'it runs with no profile' }
  if (held) return { minting: false, why: 'your token is held to channels, so it makes no tokens' }
  return { minting: true }
}

/**
 * How long a local run's token lives. With `--timeout`, each of the agent's starts is bounded: the first, one more for a session
 * it couldn't resume, and one per further attempt its check allows, each with the check's own time and ten minutes to spare. With
 * none, the run renews its claim for as long as the agent works, so the token lives a day, the most the board makes. Either way
 * the run revokes it when it ends, and the board caps it at your own token's expiry.
 */
export function runTokenTtl(timeout: string | undefined, check: { attempts: number; timeout: number } | null): number {
  if (timeout === undefined) return REMOTE_TTL_MAX
  const starts = (check?.attempts ?? 1) + 1
  return Math.min(REMOTE_TTL_MAX, Math.max(60, starts * (duration(timeout, 'timeout') + (check?.timeout ?? 0) + 10 * 60)))
}

/**
 * Why a run is refused rather than give its agent your token: its thread has outside text, or it is sandboxed, so the agent may
 * be steered, and what it wrote with your token wouldn't be held. Exit 2 before the claim, 1 once it was given back.
 */
export const tokenNeeded = (why: string, because: string, exit: 1 | 2 = 1) =>
  new Failure('agent_token_needed', `This run's agent would get your own token, and sync wouldn't hold what it writes: ${why}, and ${because}.`, { hint: 'Run it with a token that can make tokens and --as <name>.', exit })

/** What a run whose agent got your token says of it, once, on stderr and in its --json. */
export const unmarkedLine = (why: string) => `this run's writes aren't marked as the run's, so sync won't hold them: ${why}. For that, run with a token that can make tokens and --as <name>`

/**
 * The board's refusals that say your token may not make a run's token: the run then passes yours on, as before. Not
 * `invalid_token`, which says this request was wrong: a bug in it refuses the run rather than hand the agent your token.
 */
const MINT_NOT_ALLOWED = new Set(['forbidden', 'invalid_profile'])

/**
 * Refuses, before the claim, a local run on a served board that makes its agent a token of its own, when `--env`,
 * `MUSTER_AGENT_ENV` or the command after `--` would hand the agent your token all the same.
 */
export function refuseOwnToken(run: Run, parsed: Parsed, agent: Agent): void {
  const yours = run.io.env.MUSTER_TOKEN
  if (!yours) return
  // As runLocal builds it, with MUSTER_TOKEN already the run's: only another name, or --env MUSTER_TOKEN, could still hold yours,
  // whole or as part of a value. So could the command after `--`.
  const given = agentEnv(agent, { env: { MUSTER_TOKEN: '', ...pairs(list(parsed.flags, 'env'), 'env') }, envAllow: (run.io.env.MUSTER_AGENT_ENV ?? '').split(',').filter((name) => /^[A-Z][A-Z0-9_]*$/.test(name)) })
  const named = Object.keys(given).find((name) => given[name]!.includes(yours))
  if (named) throw misuse('agent_token_yours', `The agent would be given your own board token in ${named}: mu run gives it a token made for its run instead.`, `Take it out of ${named}, in --env or MUSTER_AGENT_ENV.`)
  if (parsed.rest.some((arg) => arg.includes(yours))) throw misuse('agent_token_yours', 'The command after -- holds your own board token: mu run gives the agent a token made for its run instead.', 'Take your token out of the command.')
}

/**
 * The token a local run's agent gets on a served board in place of yours: made by the board from yours, held to the run's profile
 * and its task's channel, marked as the run's at its claim's epoch, for a sandbox's routes alone when the agent is sandboxed. It lives
 * as `runTokenTtl` says; the run revokes it when it ends. When the board says yours may not make one, it says why, and the run passes yours on as before. Any
 * other failure, and a token made without the mark, refuses the run.
 */
export async function agentRunToken(run: Run, me: Holder, request: { task: number; epoch: number; channel: string; sandboxed: boolean; ttl: number }): Promise<{ token: string; id: string } | { why: string }> {
  let made: { token: string; record: TokenRecord }
  try {
    // Asked for as this run, at the epoch of the claim it holds: the board refuses it (`run_not_held`) rather than make it unmarked.
    made = await run.team.backend.tokens.create({ profile: me.profile!, can: { [request.channel]: ['read', 'post', 'react', 'label'] }, ttl: request.ttl, run: { task: request.task, epoch: request.epoch }, ...(request.sandboxed ? { sandbox: true } : {}) })
  } catch (error) {
    if (error instanceof Failure && MINT_NOT_ALLOWED.has(error.reason)) return { why: `the board won't let your token make one (${redact(error.message)})` }
    throw new Failure('agent_token_missing', `The board didn't make a token for this run's agent: ${redact(error instanceof Error ? error.message : String(error))}`, { hint: 'Your own token is never passed on in its place. Run again once the board answers.' })
  }
  keepSecret(made.token)
  // A board that made it without the run's mark, as one older than this `mu` would, gets it back: what the agent wrote wouldn't be held.
  if (made.record.run?.task !== request.task || made.record.run.epoch !== request.epoch) {
    const kept = await run.team.backend.tokens.revoke({ id: made.record.id }).then(() => undefined, (error: unknown) => error)
    // No agent was given it. One the board didn't take back is said by its ID, as at the end of a run, so you can revoke it yourself.
    if (kept !== undefined) run.io.err(`warning  #${request.task}  the token made without the run's mark is still live until it expires (${redact(kept instanceof Error ? kept.message : String(kept))}): mu token revoke ${made.record.id}`)
    throw new Failure('agent_token_missing', `The board made this run's token without the run's mark, so sync wouldn't hold what the agent writes: no agent was given it, and it ${kept === undefined ? 'was revoked' : "couldn't be revoked"}.`, { hint: 'The board may be older than this mu: upgrade it.' })
  }
  return { token: made.token, id: made.record.id }
}
