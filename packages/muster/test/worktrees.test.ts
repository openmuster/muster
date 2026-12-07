import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, join, sep } from 'node:path'
import { describe, expect, it } from 'vitest'
import { boardMark, closeTree, commonByShape, defaultRoot, gitFoldersByShape, howToDelete, howToLook, importBranch, listTrees, movedRefs, openTree, planTree, pruneTrees, refsOf, refuseWritableRoot, removeTree, repoOf, rootsWithoutGit, strayGit, treeFolder, unpushed, workspaceRoot } from '../src/runner/worktrees.ts'
import { board, file, generic, runLocal } from '../src/index.ts'
import { programFor } from '../src/runner/program.ts'
import { fold, tables } from '../src/store/fold.ts'
import { openDb } from '../src/store/sqlite.ts'
import { ABSOLUTE_PATH, BIN, cli, cliStart, clock, memoryBoard, reason, tempDir, WINDOWS } from './helpers.ts'

/** The board the library tests make task clones for, and another one. */
const BOARD = '/boards/main.db'
const B = boardMark(BOARD)
const M = B.slice(0, 8)
const OTHER = boardMark('/boards/other.db')

/**
 * git in the test's own steps. Auto maintenance and gc are off: a commit can start them detached, and one still writing in a clone's
 * git folder after a test removed it puts the folder back.
 */
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'maintenance.auto=false', '-c', 'gc.auto=0', '-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

/** A real repository with one commit on main, and who commits in it, so nothing reads the machine's git config. */
function repo(dir = tempDir()) {
  const path = join(dir, 'web')
  mkdirSync(path)
  git(path, 'init', '-q', '-b', 'main')
  git(path, 'config', 'user.email', 'ada@example.com')
  git(path, 'config', 'user.name', 'Ada')
  git(path, 'config', 'commit.gpgsign', 'false')
  writeFileSync(join(path, 'README.md'), 'web\n')
  git(path, 'add', '.')
  git(path, 'commit', '-q', '-m', 'first')
  return repoOf(path)
}

/** The main checkout as a person left it: its branch, its commit and its status. */
const checkout = (path: string) => ({ branch: git(path, 'symbolic-ref', '--short', 'HEAD'), head: git(path, 'rev-parse', 'HEAD'), status: git(path, 'status', '--porcelain', '--untracked-files=all') })

const commit = (path: string, file: string, text: string) => {
  writeFileSync(join(path, file), text)
  git(path, 'add', file)
  git(path, 'commit', '-q', '-m', `add ${file}`)
}

/** Whether the repository has an object, by its own objects alone. */
const has = (at: string, id: string) => {
  try {
    git(at, 'cat-file', '-e', id)
    return true
  } catch {
    return false
  }
}
/** Where a clone keeps a loose object. */
const loose = (clone: string, id: string) => join(clone, '.git', 'objects', id.slice(0, 2), id.slice(2))
/** As an agent would: other bytes written under an object's name, which git reads without checking. */
const swap = (clone: string, id: string, text: string) => {
  const evil = execFileSync('git', ['-C', clone, 'hash-object', '-w', '--stdin'], { input: text, encoding: 'utf8' }).trim()
  mkdirSync(dirname(loose(clone, id)), { recursive: true })
  rmSync(loose(clone, id), { force: true })
  cpSync(loose(clone, evil), loose(clone, id))
}
/** Brings a task's branch in, as `mu run` does after each run of its agent. */
const bring = (at: string, tree: { path: string; branch: string }) => expect(importBranch(at, tree)).toEqual({ imported: true })

describe('task worktrees', () => {
  it("a task gets a clone of its own on muster/<board>/<task> from a base, borrowing the repository's objects read-only, and the main checkout is left as it was", () => {
    const at = repo()
    const before = checkout(at)
    const tree = openTree({ repo: at, board: B, task: 12, base: 'main' })
    expect(tree).toMatchObject({ path: treeFolder(at, B, 12), branch: `muster/${M}/12`, base: 'main', made: true })
    expect(tree.path).toBe(join(at, '.muster', 'worktrees', M, '12'))
    expect(git(tree.path, 'symbolic-ref', '--short', 'HEAD')).toBe(`muster/${M}/12`)
    expect(readFileSync(join(tree.path, 'README.md'), 'utf8')).toBe('web\n')
    // A repository of its own: its own git folder, refs, config, hooks and objects, the repository's as an alternate.
    expect(lstatSync(join(tree.path, '.git')).isDirectory()).toBe(true)
    expect(readFileSync(join(tree.path, '.git', 'objects', 'info', 'alternates'), 'utf8').trim()).toBe(join(realpathSync(at), '.git', 'objects'))
    expect(git(tree.path, 'for-each-ref', '--format=%(refname)')).toBe(`refs/heads/muster/${M}/12`)
    expect(git(tree.path, 'remote')).toBe('')
    expect(readdirSync(join(tree.path, '.git', 'hooks'))).toEqual([])
    expect([git(tree.path, 'config', 'core.hooksPath'), git(tree.path, 'config', 'core.fsmonitor'), git(tree.path, 'config', 'transfer.fsckObjects')]).toEqual([realpathSync(join(tree.path, '.git', 'hooks')), 'false', 'true'])
    // The branch is in the repository too, at the base, so what the clone borrows stays reachable there.
    expect(git(at, 'rev-parse', `muster/${M}/12`)).toBe(git(at, 'rev-parse', 'main'))
    // The task folders are kept out of the main checkout's status, without changing a tracked file.
    expect(checkout(at)).toEqual(before)
    // A second run on the task goes on where the first left off.
    commit(tree.path, 'a.txt', 'a\n')
    expect(openTree({ repo: at, board: B, task: 12, base: 'main' })).toMatchObject({ path: tree.path, made: false })
    expect(existsSync(join(tree.path, 'a.txt'))).toBe(true)
  })

  it('refuses a base that is not there, and a folder that is not the task branch clone', () => {
    const at = repo()
    expect(() => openTree({ repo: at, board: B, task: 1, base: 'nope' })).toThrow(expect.objectContaining({ reason: 'unknown_base' }))
    mkdirSync(treeFolder(at, B, 2), { recursive: true })
    expect(() => openTree({ repo: at, board: B, task: 2 })).toThrow(expect.objectContaining({ reason: 'worktree_taken' }))
    expect(() => repoOf(tempDir())).toThrow(expect.objectContaining({ reason: 'not_a_repo' }))
  })

  it('a root of its own, relative to the repository or absolute, and workspaceRoot says where', () => {
    const at = repo()
    expect(openTree({ repo: at, board: B, task: 3, root: 'trees' }).path).toBe(join(at, 'trees', M, '3'))
    const outside = tempDir()
    expect(openTree({ repo: at, board: B, task: 4, root: outside }).path).toBe(join(outside, M, '4'))
    expect(listTrees(at, 'trees').map((row) => row.task)).toEqual([3])
    expect(listTrees(at, outside).map((row) => row.task)).toEqual([4])
    expect(git(at, 'status', '--porcelain', '--untracked-files=all')).toBe('')
    expect(workspaceRoot({ repo: at, boardDir: null })).toBe(join(at, '.muster', 'worktrees'))
    expect(workspaceRoot({ repo: at, boardDir: join(at, '.muster') })).toBe(join(at, '.muster-worktrees'))
    expect(workspaceRoot({ repo: at, boardDir: null, root: 'trees' })).toBe(join(at, 'trees'))
    expect(workspaceRoot({ repo: at, boardDir: null, root: outside })).toBe(outside)
  })

  it('a commit in the clone is brought into the repository; completed, the branch is kept, the clone removed, and the thread told the diff stat with no local path', () => {
    const at = repo()
    const tree = openTree({ repo: at, board: B, task: 5, base: 'main' })
    commit(tree.path, 'fix.ts', 'export const fixed = true\n')
    // A tag and another branch the agent made in its clone stay there: only the task's branch is brought in.
    git(tree.path, 'update-ref', 'refs/tags/v1', 'HEAD')
    git(tree.path, 'update-ref', 'refs/heads/main', 'HEAD')
    // Until it is brought in, the repository has none of it.
    expect(has(at, git(tree.path, 'rev-parse', 'HEAD'))).toBe(false)
    const refs = git(at, 'for-each-ref', '--format=%(refname)')
    bring(at, tree)
    expect(git(at, 'for-each-ref', '--format=%(refname)')).toBe(refs)
    expect(git(at, 'rev-parse', 'main')).not.toBe(git(at, 'rev-parse', `muster/${M}/5`))
    expect(git(at, 'show', `muster/${M}/5:fix.ts`)).toBe('export const fixed = true')
    const said = closeTree(at, tree, true).text
    expect(said).toContain(`Branch muster/${M}/5, from main:`)
    expect(said).toMatch(/fix\.ts \| 1 \+/)
    expect(said).not.toContain(at)
    expect(existsSync(tree.path)).toBe(false)
    expect(git(at, 'log', '--format=%s', '-1', `muster/${M}/5`)).toBe('add fix.ts')
    expect(git(at, 'fsck', '--no-dangling', '--no-progress')).toBe('')
  })

  it("muster's own git honours no replace ref", () => {
    const at = repo()
    const tree = openTree({ repo: at, board: B, task: 5, base: 'main' })
    commit(tree.path, 'fix.ts', 'export const fixed = true\n')
    bring(at, tree)
    // A replace ref that swaps the task's commit for main's, so the diff would show nothing.
    git(at, 'replace', git(at, 'rev-parse', `muster/${M}/5`), git(at, 'rev-parse', 'main'))
    expect(closeTree(at, tree, true).text).toMatch(/fix\.ts \| 1 \+/)
  })

  it('an object the agent swapped in its clone fails the import: nothing is taken in, the branch stays, and the clone is kept', () => {
    const at = repo()
    const tree = openTree({ repo: at, board: B, task: 4, base: 'main' })
    commit(tree.path, 'fix.txt', 'the fix\n')
    const blob = git(tree.path, 'rev-parse', 'HEAD:fix.txt')
    swap(tree.path, blob, 'something else\n')
    expect(git(tree.path, 'cat-file', '-p', blob)).toBe('something else')
    const result = importBranch(at, tree)
    expect(result).toMatchObject({ imported: false, why: "its commits didn't pass git's checks, so none were taken into the repository" })
    expect(result.why).not.toContain(at)
    expect(git(at, 'rev-parse', `muster/${M}/4`)).toBe(git(at, 'rev-parse', 'main'))
    expect(has(at, blob)).toBe(false)
    expect(closeTree(at, tree, true).text).toContain('1 commit is in it and not in the repository')
    expect(existsSync(tree.path)).toBe(true)
  })

  it("an object the clone holds under a name the repository has never replaces the repository's", () => {
    const at = repo()
    git(at, 'checkout', '-q', '-b', 'side')
    commit(at, 'side.txt', 'the real side\n')
    git(at, 'checkout', '-q', 'main')
    const side = git(at, 'rev-parse', 'side:side.txt')
    const tree = openTree({ repo: at, board: B, task: 5, base: 'main' })
    // A commit that holds the side branch's blob, then other bytes planted under that blob's name.
    git(tree.path, 'checkout', git(at, 'rev-parse', 'side'), '--', 'side.txt')
    git(tree.path, 'commit', '-q', '-m', 'take side')
    swap(tree.path, side, 'planted\n')
    expect(git(tree.path, 'cat-file', '-p', side)).toBe('planted')
    bring(at, tree)
    expect(git(at, 'cat-file', '-p', side)).toBe('the real side')
    expect(git(at, 'show', `muster/${M}/5:side.txt`)).toBe('the real side')
  })

  it("git fetch and gc in the repository keep working while a clone holds commits it hasn't brought in", () => {
    const dir = tempDir()
    const at = repo(dir)
    const upstream = join(dir, 'upstream.git')
    execFileSync('git', ['clone', '-q', '--bare', at, upstream])
    git(at, 'remote', 'add', 'origin', upstream)
    const tree = openTree({ repo: at, board: B, task: 6, base: 'main' })
    commit(tree.path, 'six.txt', '6\n')
    commit(at, 'later.txt', 'l\n')
    git(at, 'push', '-q', upstream, 'main:refs/heads/next')
    // What broke with a branch in the repository that named commits it didn't have.
    git(at, 'fetch', '-q', 'origin')
    git(at, 'pull', '-q', '--ff-only', 'origin', 'main')
    git(at, 'gc', '-q', '--prune=now')
    git(at, 'log', '--all', '--oneline')
    expect(git(at, 'fsck', '--no-dangling', '--no-progress')).toBe('')
    // The clone still reads what it borrows, and its work comes in afterwards.
    expect(git(tree.path, 'log', '--format=%s')).toBe('add six.txt\nfirst')
    commit(tree.path, 'seven.txt', '7\n')
    bring(at, tree)
    expect(git(at, 'log', '--format=%s', `muster/${M}/6`)).toBe('add seven.txt\nadd six.txt\nfirst')
  })

  it('a branch moved in the repository since muster last set it is not overwritten from the clone', () => {
    const at = repo()
    const tree = openTree({ repo: at, board: B, task: 7, base: 'main' })
    commit(tree.path, 'seven.txt', '7\n')
    commit(at, 'mine.txt', 'm\n')
    git(at, 'update-ref', `refs/heads/muster/${M}/7`, 'main')
    expect(importBranch(at, tree)).toEqual({ imported: false, why: `muster/${M}/7 in the repository was changed since muster last set it` })
    expect(git(at, 'rev-parse', `muster/${M}/7`)).toBe(git(at, 'rev-parse', 'main'))
  })

  it('a branch checked out in one of your worktrees is not moved under it', () => {
    const at = repo()
    const tree = openTree({ repo: at, board: B, task: 7, base: 'main' })
    commit(tree.path, 'seven.txt', '7\n')
    git(at, 'checkout', '-q', `muster/${M}/7`)
    expect(importBranch(at, tree)).toEqual({ imported: false, why: `muster/${M}/7 is checked out in a worktree of the repository` })
    expect(git(at, 'rev-parse', `muster/${M}/7`)).toBe(git(at, 'rev-parse', 'main'))
    expect(existsSync(join(at, 'seven.txt'))).toBe(false)
  })

  it("the refs check names any ref moved in the repository, a task's own branch included, but not one muster set", () => {
    const at = repo()
    const one = openTree({ repo: at, board: B, task: 1, base: 'main' })
    const before = refsOf(at)
    // Another task's clone made, and its work brought in, while task 1 runs: muster's own doing.
    const two = openTree({ repo: at, board: B, task: 2, base: 'main' })
    commit(two.path, 'two.txt', '2\n')
    bring(at, two)
    expect(movedRefs(at, before)).toEqual([])
    // Anyone else moving a branch, task 1's own or task 2's, is caught.
    const other = git(at, 'commit-tree', '-m', 'x', 'HEAD^{tree}')
    git(at, 'update-ref', `refs/heads/muster/${M}/2`, other)
    git(at, 'update-ref', `refs/heads/${one.branch}`, other)
    git(at, 'update-ref', 'refs/tags/v9', 'HEAD')
    expect(movedRefs(at, before)).toEqual([`refs/heads/muster/${M}/1`, `refs/heads/muster/${M}/2`, 'refs/tags/v9'])
  })

  /** A repository with refs, config and objects of its own, as a `commondir` planted in the repository's `.git` could name it. */
  const lure = (at: string) => {
    const evil = join(dirname(at), 'evil')
    git(dirname(at), 'init', '-q', '--bare', evil)
    return evil
  }
  /** Nothing of muster's is in `evil`: no lock or view, no ref, no object. */
  const untouched = (evil: string) => {
    expect(existsSync(join(evil, 'muster'))).toBe(false)
    expect(git(evil, 'for-each-ref')).toBe('')
    expect(git(evil, 'count-objects')).toBe('0 objects, 0 kilobytes')
  }
  /**
   * Runs `body` with a `git` first on PATH that does `script` and then runs the real git: what muster runs, as a person can't see
   * it. `script` sees the arguments as "$@".
   */
  const shimmed = <T,>(script: string, body: () => T): T => {
    const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
    const bin = join(tempDir(), 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'git'), `#!/bin/sh\n${script}\nexec ${real} "$@"\n`)
    chmodSync(join(bin, 'git'), 0o755)
    const path = process.env.PATH
    process.env.PATH = `${bin}:${path}`
    try {
      return body()
    } finally {
      process.env.PATH = path
    }
  }
  const unsafeAt = (file: string) => expect.objectContaining({ reason: 'commondir_unsafe', exit: 2, data: { path: file } })

  // The commondir cases plant git folders and run a #!/bin/sh git shim, as on macOS and Linux, where muster's sandbox runs.
  it.skipIf(WINDOWS)("a commondir in the repository's .git refuses muster's git there before any runs: the plan, the refs check and the import throw, and nothing is written where it points", () => {
    const at = repo()
    const tree = openTree({ repo: at, board: B, task: 1, base: 'main' })
    const before = refsOf(at)
    commit(tree.path, 'one.txt', '1\n')
    const made = git(at, 'rev-parse', `refs/heads/${tree.branch}`)
    const evil = lure(at)
    // Its config says the task's branch was last set to the clone's commit, which would let the import through.
    git(evil, 'config', `branch.${tree.branch}.musterTip`, git(tree.path, 'rev-parse', 'HEAD'))
    const planted = join(at, '.git', 'commondir')
    writeFileSync(planted, `${evil}\n`)
    const ran = join(dirname(at), 'ran')
    try {
      shimmed(`echo "$*" >> ${ran}`, () => {
        for (const step of [() => planTree({ on: true, cwd: at, where: 'local' }), () => repoOf(at), () => refsOf(at), () => movedRefs(at, before), () => importBranch(at, tree)]) expect(step).toThrow(unsafeAt(planted))
      })
      // No git ran at all: each look was made on the filesystem.
      expect(existsSync(ran)).toBe(false)
    } finally {
      rmSync(planted)
    }
    untouched(evil)
    // The repository is as it was, and once the file is gone muster goes on as before.
    expect(git(at, 'rev-parse', `refs/heads/${tree.branch}`)).toBe(made)
    expect(movedRefs(at, before)).toEqual([])
    bring(at, tree)
  })

  // A #!/bin/sh git shim plants the file mid-call, which Windows can't start by name; muster's sandbox runs on macOS and Linux only.
  it.skipIf(WINDOWS)("a commondir made between muster's look and git's own read is never followed: the import's fetch at that instant writes nothing where it points, and the branch lands in the repository or the refs check holds it", () => {
    const at = repo()
    const tree = openTree({ repo: at, board: B, task: 1, base: 'main' })
    const before = refsOf(at)
    commit(tree.path, 'one.txt', '1\n')
    const tip = git(tree.path, 'rev-parse', 'HEAD')
    const evil = lure(at)
    const planted = join(at, '.git', 'commondir')
    // The git that fetches makes the file just before it starts: after muster looked, before git reads its git folder.
    let threw: unknown
    try {
      shimmed(`case "$*" in *" fetch "*) printf '%s\\n' ${evil} > ${planted};; esac`, () => {
        try {
          importBranch(at, tree)
        } catch (error) {
          threw = error
        }
      })
    } finally {
      rmSync(planted, { force: true })
    }
    // muster's next look found it, so the import didn't say it was done.
    expect(threw).toEqual(unsafeAt(planted))
    untouched(evil)
    // The fetch took git's folder from muster's view, not from the file: the branch is in the repository. muster recorded no new tip
    // for it, so the refs check names it, and a run holds the task.
    expect(git(at, 'rev-parse', `refs/heads/${tree.branch}`)).toBe(tip)
    expect(movedRefs(at, before)).toEqual([`refs/heads/${tree.branch}`])
  })

  // A run's plan finds the repository, the commit a task's branch starts from and where task worktrees go, before the claim. Its
  // gits skip the folders `also` names, which a confined agent may write (the board's folder, for a run). The last of them asks only
  // when the board has a folder and no root is named, so a git planted there, first on PATH, is the one it would find.
  it.skipIf(WINDOWS)('planTree never runs a git in a folder `also` names, the one that finds where task worktrees go included', () => {
    const at = repo()
    const boardDir = join(tempDir(), 'board')
    const bin = join(boardDir, 'bin')
    mkdirSync(bin, { recursive: true })
    const ran = join(dirname(at), 'planted.log')
    writeFileSync(join(bin, 'git'), `#!/bin/sh\necho "$*" >> ${ran}\nexit 1\n`)
    chmodSync(join(bin, 'git'), 0o755)
    const path = process.env.PATH
    process.env.PATH = `${bin}${delimiter}${path}`
    try {
      expect(planTree({ on: true, cwd: at, where: 'local', boardDir, also: [boardDir] })).toMatchObject({ root: join('.muster', 'worktrees') })
    } finally {
      process.env.PATH = path
    }
    expect(existsSync(ran) ? readFileSync(ran, 'utf8') : '').toBe('')
  })

  it("the default folder is .muster/worktrees, or .muster-worktrees beside it when the board's folder would hold that", () => {
    const at = repo()
    expect(defaultRoot(at, null)).toBe(join('.muster', 'worktrees'))
    expect(defaultRoot(at, join(tempDir(), 'board'))).toBe(join('.muster', 'worktrees'))
    expect(defaultRoot(at, join(at, '.muster'))).toBe('.muster-worktrees')
    expect(defaultRoot(at, at)).toBe('.muster-worktrees')
  })

  it("refuses a root inside a folder the agent is given however it is spelled: through a link, or in another case where the disk ignores case", () => {
    const at = repo()
    const board = join(at, '.muster')
    mkdirSync(board)
    const plan = (root: string) => ({ repo: at, root })
    const refused = (root: string) => {
      try {
        refuseWritableRoot(plan(root), [board])
        return null
      } catch (error) {
        return (error as { reason?: string }).reason ?? null
      }
    }
    expect(refused(join('.muster', 'worktrees'))).toBe('worktree_root_writable')
    expect(refused(join(board, 'a', 'b'))).toBe('worktree_root_writable')
    expect(refused('.muster-worktrees')).toBeNull()
    expect(refused(join(tempDir(), 'trees'))).toBeNull()
    // A link to the board's folder, from outside the repository, and a link into it.
    const link = join(tempDir(), 'alias')
    symlinkSync(board, link)
    expect(refused(join(link, 'worktrees'))).toBe('worktree_root_writable')
    mkdirSync(join(board, 'worktrees'))
    const into = join(tempDir(), 'into')
    symlinkSync(join(board, 'worktrees'), into)
    expect(refused(into)).toBe('worktree_root_writable')
    expect(refused(join(into, 'more'))).toBe('worktree_root_writable')
    // A folder the agent is given that isn't made yet is made, and still holds the root.
    const later = join(tempDir(), 'config')
    try {
      refuseWritableRoot(plan(join(later, 'trees')), [board, later])
      throw new Error('not refused')
    } catch (error) {
      expect((error as { reason?: string }).reason).toBe('worktree_root_writable')
    }
    expect(existsSync(later)).toBe(true)
    // The same folder in another case, on a disk that ignores case (macOS by default).
    const upper = join(at, '.MUSTER')
    if (existsSync(upper)) expect(refused(join(upper, 'worktrees'))).toBe('worktree_root_writable')
  })

  // Windows: no Unix file modes.
  it.skipIf(WINDOWS)("makes the root and board folders 0700, and refuses a link planted at <root>/<board> or <root>/<board>/<task>, making nothing through it; prune doesn't follow one", () => {
    const at = repo()
    const root = join(at, '.muster', 'worktrees')
    const made = openTree({ repo: at, board: B, task: 1 })
    expect([lstatSync(root).mode & 0o777, lstatSync(dirname(made.path)).mode & 0o777]).toEqual([0o700, 0o700])
    // A link at <root>/<board>, as an agent that could write the root would leave for a later task.
    const elsewhere = tempDir()
    symlinkSync(elsewhere, join(root, OTHER.slice(0, 8)))
    expect(() => openTree({ repo: at, board: OTHER, task: 1 })).toThrow(expect.objectContaining({ reason: 'worktree_taken' }))
    expect(readdirSync(elsewhere)).toEqual([])
    // A link at <root>/<board>/<task>.
    const mine = tempDir()
    writeFileSync(join(mine, 'keep.txt'), 'k\n')
    symlinkSync(mine, join(root, M, '2'))
    expect(() => openTree({ repo: at, board: B, task: 2 })).toThrow(expect.objectContaining({ reason: 'worktree_taken', message: expect.stringContaining('is a link') }))
    expect(readdirSync(mine)).toEqual(['keep.txt'])
    // Prune, forced, follows neither: the link is kept and what it points at is untouched.
    const rows = listTrees(at).map((row) => ({ ...row, state: 'completed' }))
    expect(rows.map((row) => [row.task, row.path])).toEqual([[1, made.path], [2, join(root, M, '2')]])
    expect(pruneTrees(at, rows, { board: BOARD, force: true, gone: true }).map((row) => [row.task, row.removed])).toEqual([[1, true], [2, false]])
    expect(lstatSync(join(root, M, '2')).isSymbolicLink()).toBe(true)
    expect(readdirSync(mine)).toEqual(['keep.txt'])
    expect(readdirSync(elsewhere)).toEqual([])
  })

  it('completed with changes not committed: the clone is kept, and the thread is told why', () => {
    const at = repo()
    const tree = openTree({ repo: at, board: B, task: 6, base: 'main' })
    writeFileSync(join(tree.path, 'draft.txt'), 'not committed\n')
    const said = closeTree(at, tree, true).text
    expect(said).toContain(`Branch muster/${M}/6 has no commits beyond main.`)
    expect(said).toContain('it has 1 uncommitted change')
    expect(existsSync(join(tree.path, 'draft.txt'))).toBe(true)
  })

  it('failed or canceled: the clone is kept for a look', () => {
    const at = repo()
    const tree = openTree({ repo: at, board: B, task: 7 })
    expect(closeTree(at, tree, false).text).toContain('kept on the runner')
    expect(existsSync(tree.path)).toBe(true)
  })

  it('never removes a clone with uncommitted work or commits not brought in without force, and never deletes a branch', () => {
    const at = repo()
    const tree = openTree({ repo: at, board: B, task: 8 })
    commit(tree.path, 'kept.txt', 'k\n')
    expect(removeTree(at, tree.path)).toEqual({ removed: false, why: '1 commit is in it and not in the repository' })
    writeFileSync(join(tree.path, 'wip.txt'), 'w\n')
    expect(removeTree(at, tree.path)).toEqual({ removed: false, why: '1 uncommitted change', dirty: true })
    expect(existsSync(join(tree.path, 'wip.txt'))).toBe(true)
    bring(at, tree)
    expect(removeTree(at, tree.path, true)).toEqual({ removed: true })
    expect(existsSync(tree.path)).toBe(false)
    expect(git(at, 'rev-parse', '--verify', '--quiet', `refs/heads/muster/${M}/8`)).not.toBe('')
    // Its commit is on the branch alone: one commit deleting it would lose.
    expect(unpushed(at, `muster/${M}/8`)).toBe(1)
  })

  it("prune fails closed: only this board's clones of tasks that are over, and never work that isn't in the repository without force", () => {
    const at = repo()
    const before = checkout(at)
    for (const task of [1, 2, 3, 4, 5, 6, 8]) openTree({ repo: at, board: B, task })
    openTree({ repo: at, board: OTHER, task: 7 })
    writeFileSync(join(treeFolder(at, B, 3), 'wip.txt'), 'w\n')
    commit(treeFolder(at, B, 6), 'six.txt', '6\n')
    bring(at, { path: treeFolder(at, B, 6), branch: `muster/${M}/6` })
    // Task 8's commit is in its clone alone.
    commit(treeFolder(at, B, 8), 'eight.txt', '8\n')
    // A folder that looks like one but that muster didn't make.
    mkdirSync(join(treeFolder(at, B, 9)), { recursive: true })
    writeFileSync(join(treeFolder(at, B, 9), 'mine.txt'), 'm\n')
    const states: Record<number, string> = { 1: 'completed', 2: 'claimed', 3: 'failed', 4: 'gone', 5: 'unknown', 6: 'completed', 7: 'completed', 8: 'completed', 9: 'completed' }
    const rows = () => listTrees(at).map((row) => ({ ...row, state: states[row.task]! }))
    expect(rows().map((row) => [row.task, row.registered, row.changes, row.unimported, row.unpushed, row.board === B])).toEqual([
      [1, true, 0, 0, 0, true],
      [2, true, 0, 0, 0, true],
      [3, true, 1, 0, 0, true],
      [4, true, 0, 0, 0, true],
      [5, true, 0, 0, 0, true],
      [6, true, 0, 0, 1, true],
      [7, true, 0, 0, 0, false],
      [8, true, 0, 1, 0, true],
      [9, false, 0, 0, 0, false],
    ])
    expect(pruneTrees(at, rows(), { board: BOARD }).map((row) => [row.task, row.removed, row.why])).toEqual([
      [1, true, undefined],
      [2, false, 'the task is claimed'],
      [3, false, '1 uncommitted change'],
      [4, false, 'this board has no task 4: --include-gone removes it'],
      [5, false, "the task's state couldn't be read"],
      [6, false, '1 commit is on its branch alone'],
      [7, false, 'it was made for another board'],
      [8, false, '1 commit is in it and not in the repository'],
      [9, false, 'muster has no record of making it in this repository'],
    ])
    expect(pruneTrees(at, rows(), { board: BOARD, gone: true }).map((row) => [row.task, row.removed])).toEqual([[2, false], [3, false], [4, true], [5, false], [6, false], [7, false], [8, false], [9, false]])
    // Force removes uncommitted work and commits kept in the clone or on their branch, but widens nothing else.
    expect(pruneTrees(at, rows(), { board: BOARD, force: true }).map((row) => [row.task, row.removed])).toEqual([[2, false], [3, true], [5, false], [6, true], [7, false], [8, true], [9, false]])
    expect(existsSync(treeFolder(at, OTHER, 7))).toBe(true)
    expect(readFileSync(join(treeFolder(at, B, 9), 'mine.txt'), 'utf8')).toBe('m\n')
    expect(git(at, 'branch', '--format=%(refname:short)').split('\n').sort()).toEqual(['main', ...[1, 2, 3, 4, 5, 6, 8].map((task) => `muster/${M}/${task}`), `muster/${OTHER.slice(0, 8)}/7`].sort())
    expect(checkout(at)).toEqual(before)
  })

  it("two boards' task 1 get a branch and a folder each, and a branch muster didn't make for this board is refused", () => {
    const at = repo()
    const mine = openTree({ repo: at, board: B, task: 1 })
    const theirs = openTree({ repo: at, board: OTHER, task: 1 })
    expect([mine.branch, theirs.branch]).toEqual([`muster/${M}/1`, `muster/${OTHER.slice(0, 8)}/1`])
    expect(mine.path).not.toBe(theirs.path)
    commit(theirs.path, 'theirs.txt', 't\n')
    expect(existsSync(join(mine.path, 'theirs.txt'))).toBe(false)
    // A branch of that name someone made by hand, with no record of whose it is.
    git(at, 'branch', `muster/${M}/2`, 'main')
    expect(() => openTree({ repo: at, board: B, task: 2 })).toThrow(expect.objectContaining({ reason: 'worktree_taken', message: expect.stringContaining("muster didn't make for this board's task") }))
    // This board's own branch, once its clone is gone, is taken up again: from where it was made, or a --base it starts from.
    const three = openTree({ repo: at, board: B, task: 3, base: 'main' })
    commit(three.path, 'three.txt', '3\n')
    bring(at, three)
    expect(removeTree(at, three.path)).toEqual({ removed: true })
    expect(openTree({ repo: at, board: B, task: 3 })).toMatchObject({ made: true })
    expect(existsSync(join(three.path, 'three.txt'))).toBe(true)
    removeTree(at, three.path)
    // But not from a --base it doesn't start from.
    commit(at, 'later.txt', 'l\n')
    expect(() => openTree({ repo: at, board: B, task: 3, base: 'main', explicit: true })).toThrow(expect.objectContaining({ reason: 'worktree_taken' }))
  })

  it("runs none of the hooks, fsmonitor, filters or textconv the repository or the agent's clone sets, in muster's own git calls", () => {
    const at = repo()
    const ran = join(tempDir(), 'ran')
    const hooks = join(tempDir(), 'hooks')
    mkdirSync(hooks)
    for (const name of ['post-checkout', 'reference-transaction', 'post-index-change', 'pre-push', 'post-merge']) {
      writeFileSync(join(hooks, name), `#!/bin/sh\necho ${name} >> ${ran}\n`)
      chmodSync(join(hooks, name), 0o755)
    }
    const monitor = join(hooks, 'monitor')
    writeFileSync(monitor, `#!/bin/sh\necho fsmonitor >> ${ran}\n`)
    chmodSync(monitor, 0o755)
    git(at, 'config', 'core.hooksPath', hooks)
    git(at, 'config', 'core.fsmonitor', monitor)
    const tree = openTree({ repo: at, board: B, task: 2 })
    // The agent owns its clone's config: hooks, a monitor, a filter and a textconv that run a command, and the attributes that ask for them.
    commit(tree.path, 'x.txt', 'x\n')
    const config = join(tree.path, '.git', 'config')
    writeFileSync(config, `${readFileSync(config, 'utf8')}[core]\n\thooksPath = ${hooks}\n\tfsmonitor = ${monitor}\n[filter "x"]\n\tclean = sh -c 'echo clean >> ${ran}; cat'\n\tsmudge = sh -c 'echo smudge >> ${ran}; cat'\n[diff "x"]\n\ttextconv = sh -c 'echo textconv >> ${ran}; cat'\n[uploadpack]\n\tpackObjectsHook = sh -c 'echo packhook >> ${ran}; exec "$@"' --\n[core]\n\talternateRefsCommand = sh -c 'echo altrefs >> ${ran}'\n\trepositoryformatversion = 99\n`)
    // A config git won't even open: muster's calls never read it, so they still work.
    expect(() => git(tree.path, 'status')).toThrow()
    writeFileSync(join(tree.path, '.gitattributes'), '* filter=x diff=x\n')
    writeFileSync(join(tree.path, 'README.md'), 'changed\n')
    // The commits above are the test's own: start counting from muster's calls.
    if (existsSync(ran)) writeFileSync(ran, '')
    expect(listTrees(at).find((row) => row.task === 2)).toMatchObject({ registered: true, changes: 2, unimported: 1 })
    bring(at, tree)
    expect(closeTree(at, tree, true).text).toContain(`Branch muster/${M}/2`)
    openTree({ repo: at, board: B, task: 3 })
    pruneTrees(at, listTrees(at).map((row) => ({ ...row, state: 'completed' })), { board: BOARD, force: true })
    expect(existsSync(ran) ? readFileSync(ran, 'utf8') : '').toBe('')
    expect(existsSync(tree.path)).toBe(false)
  })

  it('gives the agent its clone and nothing under the repository\'s git folder', () => {
    const at = repo()
    const tree = openTree({ repo: at, board: B, task: 4 })
    expect(tree.writable).toEqual([tree.path, join(tree.path, '.git')])
    const common = realpathSync(join(at, '.git'))
    expect(tree.writable.filter((path) => realpathSync(path) === common || realpathSync(path).startsWith(common + '/'))).toEqual([])
  })

  it.runIf(process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec'))("in a sandbox that writes only the clone, a commit works and the repository's git folder is out of reach", () => {
    const at = repo()
    const tree = openTree({ repo: at, board: B, task: 5 })
    const common = realpathSync(join(at, '.git'))
    const allow = [...tree.writable.map((path) => realpathSync(path)), '/dev'].map((path) => `(subpath "${path}")`).join(' ')
    const profile = `(version 1)(allow default)(deny file-write*)(allow file-write* ${allow})`
    const boxed = (command: string) => {
      try {
        execFileSync('/usr/bin/sandbox-exec', ['-p', profile, '/bin/sh', '-c', command], { cwd: tree.path, stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH, HOME: tree.path } })
        return true
      } catch {
        return false
      }
    }
    expect(boxed('echo hi > hi.txt && git add hi.txt && git -c user.email=a@b -c user.name=A commit -q -m hi')).toBe(true)
    expect(boxed('echo again >> hi.txt && git -c user.email=a@b -c user.name=A commit -q -am again && git gc -q')).toBe(true)
    // Nothing in the repository's git folder: no object written, replaced or removed, no ref, config or hook.
    const existing = git(at, 'rev-parse', 'HEAD:README.md')
    const object = join(common, 'objects', existing.slice(0, 2), existing.slice(2))
    expect(boxed(`echo x > ${join(common, 'objects', 'planted')}`)).toBe(false)
    expect(boxed(`rm -f ${object}`)).toBe(false)
    expect(existsSync(object)).toBe(true)
    openTree({ repo: at, board: B, task: 6 })
    const before = git(at, 'for-each-ref', '--format=%(refname) %(objectname)')
    expect(boxed(`git --git-dir=${common} update-ref refs/heads/main HEAD`)).toBe(false)
    expect(boxed(`git --git-dir=${common} branch -D muster/${M}/6`)).toBe(false)
    expect(boxed(`git push -q ${common} HEAD:refs/heads/main`)).toBe(false)
    expect(boxed(`echo x >> ${join(common, 'config')}`)).toBe(false)
    expect(boxed(`mkdir -p ${join(common, 'hooks')} && touch ${join(common, 'hooks', 'post-checkout')}`)).toBe(false)
    expect(git(at, 'for-each-ref', '--format=%(refname) %(objectname)')).toBe(before)
    // muster brings the work in, outside the sandbox.
    bring(at, tree)
    expect(git(at, 'log', '--format=%s', '-1', `muster/${M}/5`)).toBe('again')
  })

  it("leaves alone a clone whose git folder the agent made a link or a file, and never reads through it", () => {
    const at = repo()
    const common = realpathSync(join(at, '.git'))
    const one = openTree({ repo: at, board: B, task: 1 })
    commit(one.path, 'one.txt', '1\n')
    rmSync(join(one.path, '.git'), { recursive: true, force: true })
    // The repository's own git folder, through a link: muster must neither read the branch from it nor remove it.
    symlinkSync(common, join(one.path, '.git'))
    const two = openTree({ repo: at, board: B, task: 2 })
    rmSync(join(two.path, '.git'), { recursive: true, force: true })
    writeFileSync(join(two.path, '.git'), `gitdir: ${common}\n`)
    for (const [task, tree] of [[1, one], [2, two]] as const) {
      expect(importBranch(at, tree)).toEqual({ imported: false, why: "its git folder isn't as muster made it" })
      expect(listTrees(at).find((row) => row.task === task)).toMatchObject({ registered: true, changed: "its git folder isn't as muster made it" })
      expect(closeTree(at, tree, true).text).toContain("Its worktree is kept on the runner's machine: its git folder isn't as muster made it.")
      expect(() => openTree({ repo: at, board: B, task })).toThrow(expect.objectContaining({ reason: 'worktree_taken' }))
    }
    const pruned = pruneTrees(at, listTrees(at).map((row) => ({ ...row, state: 'completed' })), { board: BOARD, force: true })
    expect(pruned.map((row) => [row.task, row.removed, row.why])).toEqual([
      [1, false, "its git folder isn't as muster made it, so muster leaves it alone"],
      [2, false, "its git folder isn't as muster made it, so muster leaves it alone"],
    ])
    expect(existsSync(join(common, 'HEAD'))).toBe(true)
    expect(git(at, 'rev-parse', `muster/${M}/1`)).toBe(git(at, 'rev-parse', 'main'))
  })

  // Windows: compares git's long `/` path with the temp folder's short (8.3) one.
  it.skipIf(WINDOWS)('a bare clone with worktrees: the repository is the bare folder, and task clones go beside it', () => {
    const dir = tempDir()
    const origin = repo(dir)
    const bareDir = join(dir, 'web2', '.bare')
    execFileSync('git', ['clone', '-q', '--bare', origin, bareDir])
    git(bareDir, 'worktree', 'add', '-q', join(dir, 'web2', 'main'), 'main')
    const at = repoOf(join(dir, 'web2', 'main'))
    expect(at).toBe(realpathSync(bareDir))
    const tree = openTree({ repo: at, board: B, task: 3, base: 'main' })
    expect(tree.path).toBe(join(realpathSync(join(dir, 'web2')), '.muster', 'worktrees', M, '3'))
    expect(dirname(dirname(tree.path))).toBe(workspaceRoot({ repo: at, boardDir: null }))
    expect(readFileSync(join(tree.path, '.git', 'objects', 'info', 'alternates'), 'utf8').trim()).toBe(join(realpathSync(bareDir), 'objects'))
    expect(git(tree.path, 'symbolic-ref', '--short', 'HEAD')).toBe(`muster/${M}/3`)
    git(tree.path, '-c', 'user.email=a@b', '-c', 'user.name=A', 'commit', '-q', '--allow-empty', '-m', 'bare')
    bring(at, tree)
    expect(git(at, 'log', '--format=%s', '-1', `muster/${M}/3`)).toBe('bare')
    expect(listTrees(at).map((row) => [row.task, row.registered])).toEqual([[3, true]])
    expect(git(join(dir, 'web2', 'main'), 'status', '--porcelain')).toBe('')
  })
})

const verifier = () => randomBytes(24).toString('base64url')

// Links, folder modes and git's POSIX layout: the commondir a sandboxed agent can make is a macOS and Linux case.
describe.skipIf(WINDOWS)("a git folder's commondir, judged by its shape", () => {
  const unsafeAt = (file: string) => expect.objectContaining({ reason: 'commondir_unsafe', exit: 2, data: { path: file } })

  it('takes the commondir git makes, in a linked worktree of a repository, of a bare one, and of a submodule', () => {
    const at = repo()
    const main = join(at, '.git')
    // git worktree add writes `../..` in `<common>/worktrees/<id>/commondir`, relative paths asked for or not.
    git(at, 'worktree', 'add', '-q', join(dirname(at), 'wt'), '-b', 'wt')
    git(at, '-c', 'worktree.useRelativePaths=true', 'worktree', 'add', '-q', join(dirname(at), 'rel'), '-b', 'rel')
    for (const tree of ['wt', 'rel']) expect(gitFoldersByShape(join(dirname(at), tree))).toEqual({ gitDir: join(main, 'worktrees', tree), common: join(main, 'worktrees', tree, '..', '..') })
    expect(commonByShape(join(main, 'worktrees', 'wt'))).toBe(join(main, 'worktrees', 'wt', '..', '..'))
    expect(gitFoldersByShape(at)).toEqual({ gitDir: main, common: main })
    expect(gitFoldersByShape(join(main, 'refs'))).toEqual({ gitDir: main, common: main })
    const bare = join(dirname(at), 'bare.git')
    git(dirname(at), 'clone', '-q', '--bare', at, bare)
    git(bare, 'worktree', 'add', '-q', join(dirname(at), 'bwt'), 'main')
    expect(gitFoldersByShape(bare)).toEqual({ gitDir: bare, common: bare })
    expect(realpathSync(gitFoldersByShape(join(dirname(at), 'bwt'))!.common)).toBe(realpathSync(bare))
    expect(gitFoldersByShape(dirname(dirname(at)))).toBeUndefined()
  })

  it("takes a gitfile's one line only, as git does: a gitdir on a later line, or one with more after it, names none", () => {
    const at = repo()
    const tree = join(dirname(at), 'w')
    mkdirSync(tree)
    // git says "invalid gitfile format" for the first, and finds no repository for the second: a `.git` that is no repository's.
    for (const text of [`# note\ngitdir: ${join(at, '.git')}\n`, `gitdir: ${join(at, '.git')}\n# note\n`]) {
      writeFileSync(join(tree, '.git'), text)
      expect(gitFoldersByShape(tree)).toBeUndefined()
      expect(strayGit(tree)).toBe(join(tree, '.git'))
    }
    writeFileSync(join(tree, '.git'), `gitdir: ${join(at, '.git')}\n`)
    expect(gitFoldersByShape(tree)?.gitDir).toBe(join(at, '.git'))
    expect(strayGit(tree)).toBeUndefined()
  })

  it('counts the nearest .git git passes over wherever it is, as a sandboxed run from below it may have written it', () => {
    const home = join(realpathSync(tempDir()), 'home')
    const work = join(home, 'work')
    mkdirSync(join(home, '.git'), { recursive: true })
    mkdirSync(work)
    // An empty .git above, outside the working folder: whenever it was sound, a sandboxed run here could write inside it.
    expect(strayGit(work)).toBe(join(home, '.git'))
    // The nearest one is the one judged: one in the working folder first.
    mkdirSync(join(work, '.git'))
    expect(strayGit(work)).toBe(join(work, '.git'))
  })

  it('finds the folders task worktrees went in by path: a relative root from the nearest folder up that holds .git', () => {
    const at = repo()
    const sub = join(at, 'sub')
    for (const folder of [join(at, 'trees'), join(sub, 'trees'), join(sub, '.muster', 'worktrees')]) mkdirSync(folder, { recursive: true })
    // `--worktree-root trees` from <top>/sub puts task worktrees in <top>/trees, as git takes it from the top: never <top>/sub/trees.
    expect(rootsWithoutGit(sub, 'trees')).toEqual([join(sub, '.muster', 'worktrees'), join(at, 'trees')])
    // With no .git on the way up, from the folder itself.
    rmSync(join(at, '.git'), { recursive: true, force: true })
    expect(rootsWithoutGit(sub, 'trees')).toEqual([join(sub, '.muster', 'worktrees'), join(sub, 'trees')])
  })

  it("refuses one anywhere git doesn't make one, or naming another folder, as a file, a folder or a link, before git runs", () => {
    const at = repo()
    const main = join(at, '.git')
    git(at, 'worktree', 'add', '-q', join(dirname(at), 'wt'), '-b', 'wt')
    const evil = join(dirname(at), 'evil')
    git(dirname(at), 'init', '-q', '--bare', evil)
    const own = join(main, 'worktrees', 'wt', 'commondir')
    const cases: [string, () => void][] = [
      // In a repository's .git, even one naming the repository's own folder, and as git would write it.
      [join(main, 'commondir'), () => writeFileSync(join(main, 'commondir'), `${evil}\n`)],
      [join(main, 'commondir'), () => writeFileSync(join(main, 'commondir'), '.\n')],
      [join(main, 'commondir'), () => mkdirSync(join(main, 'commondir'))],
      [join(main, 'commondir'), () => symlinkSync(join(evil, 'HEAD'), join(main, 'commondir'))],
      // In a linked worktree's folder: naming another folder, as a folder, as a link, or empty.
      [own, () => writeFileSync(own, `${evil}\n`)],
      [own, () => (rmSync(own), mkdirSync(own))],
      [own, () => (rmSync(own), symlinkSync(join(main, 'HEAD'), own))],
      [own, () => writeFileSync(own, '\n')],
    ]
    for (const [file, plant] of cases) {
      const kept = existsSync(own) && lstatSync(own).isFile() ? readFileSync(own, 'utf8') : '../..\n'
      plant()
      try {
        expect(() => gitFoldersByShape(file === own ? join(dirname(at), 'wt') : at)).toThrow(unsafeAt(file))
      } finally {
        rmSync(file, { recursive: true, force: true })
        if (file === own) writeFileSync(own, kept)
      }
    }
    expect(gitFoldersByShape(join(dirname(at), 'wt'))?.gitDir).toBe(join(main, 'worktrees', 'wt'))
  })

  it("refuses where it can't look for one, never taking that for no repository, and deletes nothing: a .git or a linked worktree's git folder with no bits", () => {
    const at = repo()
    const main = join(at, '.git')
    const wt = join(dirname(at), 'wt')
    git(at, 'worktree', 'add', '-q', wt, '-b', 'wt')
    const own = join(main, 'worktrees', 'wt')
    // A .git with none, with one planted, and a linked worktree's own folder, with the commondir git made in it, met from the
    // worktree or from the .git above it. muster can't tell which is git's own, so how to go on gives the folder it can't look in
    // its owner's bits back and removes nothing: the next run judges the file.
    const cases = [[main, at, main, false], [main, at, main, true], [own, wt, own, false], [main, wt, own, false]] as const
    for (const [folder, from, holder, planted] of cases) {
      if (planted) writeFileSync(join(main, 'commondir'), '/elsewhere\n')
      chmodSync(folder, 0o000)
      try {
        const spot = join(holder, 'commondir')
        const hint = `Give the folder muster can't look in its owner's bits back, then run again so muster can judge the file: chmod u+rwx '${folder}'`
        expect(() => gitFoldersByShape(from)).toThrow(expect.objectContaining({ reason: 'commondir_unsafe', exit: 2, data: { path: spot, unseen: true }, hint }))
        expect(() => gitFoldersByShape(from)).toThrow(expect.objectContaining({ hint: expect.not.stringContaining('rm -rf') }))
      } finally {
        chmodSync(folder, 0o755)
        if (planted) rmSync(join(main, 'commondir'))
      }
    }
    expect(gitFoldersByShape(at)).toEqual({ gitDir: main, common: main })
    expect(gitFoldersByShape(wt)?.gitDir).toBe(own)
  })

  it("met from a linked worktree, a checkout muster can't look in gets a command for that folder alone, whatever the folders above it are", () => {
    // Named through a link, as a path through macOS's /var is: that is checked no more than the folders above it.
    const via = join(tempDir(), 'via')
    symlinkSync(tempDir(), via)
    repo(via)
    const at = join(via, 'web')
    const wt = join(via, 'wt')
    git(at, 'worktree', 'add', '-q', wt, '-b', 'wt')
    // git writes the path with its links resolved: the worktree's pointer is given one through the link, which git takes too.
    const gitDir = join(at, '.git', 'worktrees', 'wt')
    writeFileSync(join(wt, '.git'), `gitdir: ${gitDir}\n`)
    chmodSync(at, 0o000)
    try {
      const hint = `Give the folder muster can't look in its owner's bits back, then run again so muster can judge the file: chmod u+rwx '${at}'`
      expect(() => gitFoldersByShape(wt)).toThrow(expect.objectContaining({ reason: 'commondir_unsafe', data: { path: join(gitDir, 'commondir'), unseen: true }, hint }))
    } finally {
      chmodSync(at, 0o755)
    }
  })

  it("refuses the commondir git made in a linked worktree's own folder when it can't read it, and deletes nothing: the file gets its read bit back", () => {
    const at = repo()
    const wt = join(dirname(at), 'wt')
    git(at, 'worktree', 'add', '-q', wt, '-b', 'wt')
    const own = join(at, '.git', 'worktrees', 'wt', 'commondir')
    chmodSync(own, 0o000)
    try {
      const hint = `Give the file its owner's read bit back, then run again so muster can judge the file: chmod u+r '${own}'`
      expect(() => gitFoldersByShape(wt)).toThrow(expect.objectContaining({ reason: 'commondir_unsafe', exit: 2, data: { path: own, unseen: true }, hint }))
      expect(() => gitFoldersByShape(wt)).toThrow(expect.objectContaining({ hint: expect.not.stringContaining('rm -rf') }))
      // The command it gives is all it takes: the next look judges the file git made, and takes it.
      execFileSync('sh', ['-c', `chmod u+r '${own}'`])
      expect(gitFoldersByShape(wt)?.gitDir).toBe(dirname(own))
    } finally {
      chmodSync(own, 0o644)
    }
  })

  it("refuses where it can't look for another reason than the bits, with that reason and no command: no mode would help", () => {
    // A name longer than any folder may have: lstat fails with ENAMETOOLONG, not EACCES.
    const gitDir = join(tempDir(), 'g'.repeat(300))
    const spot = join(gitDir, 'commondir')
    expect(() => commonByShape(gitDir)).toThrow(expect.objectContaining({ reason: 'commondir_unsafe', exit: 2, data: { path: spot, code: 'ENAMETOOLONG' }, hint: "Find out why muster can't read it (ENAMETOOLONG), then run again." }))
  })

  it("refuses a .git that is a git folder only through its commondir, and one in a task clone's .git", () => {
    const dir = tempDir()
    const evil = join(dir, 'evil')
    git(dir, 'init', '-q', '--bare', evil)
    // A HEAD and a commondir, and no objects or refs of its own: to git a git folder, whose config and refs are evil's.
    const top = join(dir, 'top')
    mkdirSync(join(top, '.git'), { recursive: true })
    writeFileSync(join(top, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    writeFileSync(join(top, '.git', 'commondir'), `${evil}\n`)
    expect(() => gitFoldersByShape(join(top))).toThrow(unsafeAt(join(top, '.git', 'commondir')))
    const at = repo()
    const tree = openTree({ repo: at, board: B, task: 1, base: 'main' })
    writeFileSync(join(tree.path, '.git', 'commondir'), '../..\n')
    expect(() => gitFoldersByShape(tree.path)).toThrow(unsafeAt(join(tree.path, '.git', 'commondir')))
  })
})

// The commands it gives are chmod and rm, through POSIX folders and links: a macOS and Linux case.
describe.skipIf(WINDOWS)("how a person deletes a commondir muster couldn't", () => {
  it('gives a command to paste when each folder up to the git folder is a real one, and it works on a folder left with no bits', () => {
    for (const top of [join(tempDir(), 'repo'), join(tempDir(), "it's")]) {
      const main = join(top, '.git')
      mkdirSync(main, { recursive: true })
      const file = join(main, 'commondir')
      writeFileSync(file, '/elsewhere\n')
      const how = howToDelete(file)
      expect(how).toEqual({ command: `chmod u+rwx '${main.replaceAll("'", `'\\''`)}' && rm -rf '${file.replaceAll("'", `'\\''`)}'` })
      chmodSync(main, 0o000)
      try {
        execFileSync('sh', ['-c', (how as { command: string }).command])
      } finally {
        chmodSync(main, 0o755)
      }
      expect(existsSync(file)).toBe(false)
    }
  })

  it('gives no command through a link, and names the link as found: a .git, or a folder in it, that is one', () => {
    const dir = tempDir()
    const elsewhere = join(dir, 'elsewhere')
    mkdirSync(join(elsewhere, 'worktrees', 'x'), { recursive: true })
    const top = join(dir, 'top')
    mkdirSync(top)
    symlinkSync(elsewhere, join(top, '.git'))
    const linked = join(top, '.git')
    for (const file of [join(linked, 'commondir'), join(linked, 'worktrees', 'x', 'commondir')]) {
      expect(howToDelete(file)).toEqual({ why: `${linked} is a link: check where it leads before you remove the link or the file` })
      // Nor how to let muster look: chmod follows a link too.
      expect(howToLook(file)).toEqual({ why: `${linked} is a link: check where it leads before you remove the link or the file` })
    }
    // A worktrees folder that is a link, inside a real .git.
    const other = join(dir, 'other')
    mkdirSync(join(other, '.git'), { recursive: true })
    symlinkSync(join(elsewhere, 'worktrees'), join(other, '.git', 'worktrees'))
    expect(howToDelete(join(other, '.git', 'worktrees', 'x', 'commondir'))).toEqual({ why: `${join(other, '.git', 'worktrees')} is a link: check where it leads before you remove the link or the file` })
  })
})

describe('a task worked in a task workspace', () => {
  /** A task claimed as `mu run --task-worktree` claims it: with a verifier, for a workspace. */
  async function inWorkspace() {
    const made = memoryBoard()
    const { task } = await made.team.taskCreate({ channel: 'work', text: 'fix it' })
    const key = verifier()
    const claimed = await made.team.taskClaim({ id: task.id, verifier: key, workspace: true, lease: 30 })
    return { ...made, id: task.id, key, token: claimed.token, claimed }
  }

  it('is importing, never completed, once its holder says done, and completes on its runner\'s pass with the result it was given', async () => {
    const { team, id, key, token, claimed } = await inWorkspace()
    expect(claimed.task).toMatchObject({ workspace: true, check: null })
    const next = await team.taskCreate({ channel: 'work', text: 'after', needs: [id] })
    const said = await team.taskComplete({ id, token, result: 'fixed' })
    expect(said).toMatchObject({ task: { state: 'claimed', verifying: { result: 'fixed' }, check: null }, readied: [] })
    const verifying = (await team.events({ after: 0 })).events.find((event) => event.type === 'task.verifying')
    expect(verifying?.data).toMatchObject({ id, import: true })
    const passed = await team.taskVerdict({ id, token, verifier: key, pass: true, reason: 'brought in' })
    expect(passed.task).toMatchObject({ state: 'completed', result: 'fixed', verifying: null, workspace: false })
    expect(passed.readied).toEqual([next.task.id])
  })

  it("is passed only by its runner's verifier: not by the claim's token, which its agent holds, and never failed", async () => {
    const { team, id, key, token } = await inWorkspace()
    await team.taskComplete({ id, token })
    expect(await reason(team.taskComplete({ id, token }))).toBe('task_verifying')
    expect(await reason(team.taskVerdict({ id, token, pass: true }))).toBe('not_the_verifier')
    expect(await reason(team.taskVerdict({ id, token, verifier: verifier(), pass: true }))).toBe('not_the_verifier')
    // A refused import is a hold, never a failed check.
    expect(await reason(team.taskVerdict({ id, token, verifier: key, pass: false }))).toBe('invalid_verdict')
    expect((await team.task(id))?.verifying).not.toBeNull()
  })

  it('keeps its mark when the claim ends: claimed again only for a workspace, so its agent letting go and claiming it back finishes nothing', async () => {
    const { team, time, id, token } = await inWorkspace()
    const other = await team.taskCreate({ channel: 'work', text: 'other' })
    expect(await reason(team.taskClaim({ id: other.task.id, workspace: true }))).toBe('verifier_required')
    await team.taskCancel({ id: other.task.id })
    await team.taskComplete({ id, token })
    await team.taskRelease({ id, token })
    expect(await team.task(id)).toMatchObject({ state: 'ready', verifying: null, workspace: true })
    expect(await reason(team.taskClaim({ id }))).toBe('verifier_required')
    const nothing = await team.taskClaim({ ready: 'work' }).catch((error: unknown) => error as { reason: string; message: string })
    expect(nothing).toMatchObject({ reason: 'nothing_ready' })
    expect((nothing as { message: string }).message).toContain(`task ${id} is ready, but its branch is still to come in from a task workspace`)
    // A lapsed claim leaves the mark too.
    const again = await team.taskClaim({ id, verifier: verifier(), workspace: true, lease: 30 })
    await team.taskComplete({ id, token: again.token })
    time.advance(31_000)
    expect(await team.task(id)).toMatchObject({ state: 'ready', verifying: null, workspace: true })
    // A runner with a verifier and no workspace has nothing to bring in: refused, by ID and from the pool.
    expect(await reason(team.taskClaim({ id, verifier: verifier() }))).toBe('workspace_required')
    expect(await reason(team.taskClaim({ ready: 'work', verifier: verifier() }))).toBe('nothing_ready')
    expect(await team.task(id)).toMatchObject({ state: 'ready', workspace: true })
  })

  it('a person who manages its channel drops the mark, and then any runner may finish it; a token without manage may not', async () => {
    const backend = file({ memory: true, principal: 'local:user:ada' })
    const ada = { principal: 'local:user:ada', profile: null }
    const { task } = await backend.taskCreate(ada, { channel: 'work', text: 't' })
    const { token } = await backend.taskClaim(ada, { id: task.id, verifier: verifier(), workspace: true })
    // Not by the principal holding its claim, as the agent of a run does, nor while someone else holds it.
    expect(await reason(backend.taskDropWorkspace(ada, { id: task.id }))).toBe('drop_refused_in_run')
    await backend.taskRelease(ada, { id: task.id, token })
    const bob = { principal: 'local:user:bob', profile: null }
    const held = await backend.taskClaim(bob, { id: task.id, verifier: verifier(), workspace: true })
    expect(await reason(backend.taskDropWorkspace(ada, { id: task.id }))).toBe('task_claimed')
    await backend.taskRelease(bob, { id: task.id, token: held.token })
    // A claim of ada's on any other task counts too.
    const other = await backend.taskCreate(ada, { channel: 'work', text: 'other' })
    const busy = await backend.taskClaim(ada, { id: other.task.id })
    expect(await reason(backend.taskDropWorkspace(ada, { id: task.id }))).toBe('drop_refused_in_run')
    await backend.taskRelease(ada, { id: other.task.id, token: busy.token })
    const poster = { ...ada, profile: 'agent', can: { 'work/': ['read', 'post', 'label'] } }
    expect(await reason(backend.taskDropWorkspace(poster as never, { id: task.id }))).toBe('forbidden')
    // Nor is the mark set by a token held to channels: it decides who may claim the task later.
    const fresh = await backend.taskCreate(ada, { channel: 'work', text: 'fresh' })
    expect(await reason(backend.taskClaim(poster as never, { id: fresh.task.id, verifier: verifier(), workspace: true }))).toBe('workspace_not_allowed')
    expect((await backend.task(ada, fresh.task.id))?.workspace).toBe(false)
    const dropped = await backend.taskDropWorkspace(ada, { id: task.id })
    expect(dropped).toMatchObject({ changed: true, task: { state: 'ready', workspace: false } })
    expect((await backend.taskDropWorkspace(ada, { id: task.id })).changed).toBe(false)
    expect((await backend.events(ada, { after: 0 })).events.map((event) => event.type)).toContain('task.workspace_dropped')
    const plain = await backend.taskClaim(ada, { id: task.id, verifier: verifier() })
    expect((await backend.taskComplete(ada, { id: task.id, token: plain.token })).task.state).toBe('completed')
    backend.close()
  })

  it('a fold of the log alone rebuilds the mark', async () => {
    const dir = tempDir()
    const time = clock()
    const team = board({ dir, now: time.now, alive: () => false, principal: 'local:user:ada' })
    const ids: number[] = []
    for (const text of ['passed', 'lapsed', 'plain', 'dropped']) ids.push((await team.taskCreate({ channel: 'work', text })).task.id)
    const [passed, lapsed, plain, dropped] = ids as [number, number, number, number]
    const key = verifier()
    // Dropped while no claim of this principal's is live: a person's drop, not a run's.
    const three = await team.taskClaim({ id: dropped, verifier: key, workspace: true })
    await team.taskRelease({ id: dropped, token: three.token })
    await team.taskDropWorkspace({ id: dropped })
    const one = await team.taskClaim({ id: passed, verifier: key, workspace: true })
    await team.taskComplete({ id: passed, token: one.token })
    await team.taskVerdict({ id: passed, token: one.token, verifier: key, pass: true })
    const two = await team.taskClaim({ id: lapsed, verifier: key, workspace: true, lease: 30 })
    await team.taskComplete({ id: lapsed, token: two.token })
    await team.taskClaim({ id: plain, verifier: key })
    time.advance(31_000)
    // Lapsed, then claimed again for a workspace: its mark stays set through the expiry.
    await team.taskClaim({ id: lapsed, verifier: key, workspace: true })
    team.close()
    const live = openDb(join(dir, 'main.db'))
    const rebuilt = fold(live, join(dir, 'fold.db'))
    expect(tables(rebuilt)).toEqual(tables(live))
    expect(live.raw.prepare('select id, workspace from tasks order by id').all()).toEqual([
      { id: passed, workspace: 0 },
      { id: lapsed, workspace: 1 },
      { id: plain, workspace: 0 },
      { id: dropped, workspace: 0 },
    ])
    live.close()
    rebuilt.close()
  })
})

/** A `mu` on PATH, for the agent's own calls. */
function fakes(dir: string) {
  const bin = join(dir, 'bin')
  mkdirSync(bin, { recursive: true })
  // Quoted, with forward slashes, so a Windows path reaches sh (Git's, there) as it is.
  const posix = (path: string) => `'${path.split(sep).join('/')}'`
  writeFileSync(join(bin, 'mu'), `#!/bin/sh\nexec ${posix(process.execPath)} ${posix(BIN)} "$@"\n`)
  chmodSync(join(bin, 'mu'), 0o755)
  return { PATH: `${bin}${delimiter}${ABSOLUTE_PATH}` }
}

const json = (ran: { stdout: string }) => JSON.parse(ran.stdout)
/** The mark of the board the CLI uses in `dir` (or with `env`), and its short form in branch names. */
const boardOf = async (dir: string, env: Record<string, string> = {}) => {
  const mark = boardMark(json(await cli(dir, ['whoami', '--json'], { env })).where)
  return { mark, m: mark.slice(0, 8) }
}
const replies = async (dir: string, id: number): Promise<string[]> => json(await cli(dir, ['read', String(id), '--json'])).replies.map((reply: { text: string }) => reply.text)
/** A path as sh reads it in a command: on Windows with `/`, as sh takes a backslash for an escape. */
const shPath = (path: string) => path.replaceAll('\\', '/')
/** What a run left to say why it ended as it did: its output, the task's thread and its log file, for a failed assertion's message. */
const whyRan = async (dir: string, id: number, ran: { stdout: string; stderr: string }) => {
  const log = (() => {
    try {
      return readFileSync(JSON.parse(ran.stdout).log, 'utf8')
    } catch {
      return null
    }
  })()
  return JSON.stringify({ stdout: ran.stdout, stderr: ran.stderr, replies: await replies(dir, id), log }, null, 2)
}
const tasks = async (dir: string) => json(await cli(dir, ['tasks', '--state', 'all', '--json'])).tasks as Array<{ id: number; state: string; hold?: { kind: string; reason: string } }>
/** The types of every event on the CLI's board, read in this process. */
const types = async (dir: string) => {
  const team = board({ dir: join(dir, 'board'), principal: 'local:user:ada' })
  const events = (await team.events({ after: 0 })).events
  team.close()
  return events.map((event) => event.type)
}
/** In a clone, as an agent whose own sandbox let it: commits `file`, then writes other bytes under its blob's name. */
const swapIn = (file: string) =>
  `echo fix > ${file}; git add ${file}; git commit -q -m ${file}; b=$(git rev-parse HEAD:${file}); e=$(echo evil | git hash-object -w --stdin); p=.git/objects/$(echo $b | cut -c1-2)/$(echo $b | cut -c3-); rm -f $p; cp .git/objects/$(echo $e | cut -c1-2)/$(echo $e | cut -c3-) $p`
/** An agent that swaps an object in its clone, then says done. */
const SWAPS = `cat >/dev/null; ${swapIn('fix.txt')}; mu tasks complete $MUSTER_TASK done >/dev/null`

describe('mu run --task-worktree', () => {
  // Windows: the agent is a sh script that writes to and compares Windows paths unquoted, which Git's sh mangles.
  it.skipIf(WINDOWS)('runs the agent in its clone; on completion brings the branch in, removes the clone and posts the diff stat', async () => {
    const dir = tempDir()
    const at = repo(dir)
    const { mark, m } = await boardOf(dir)
    const before = checkout(at)
    const env = fakes(dir)
    await cli(dir, ['tasks', 'create', 'work', 'add a feature'])
    const agent = `cat > ${dir}/prompt; pwd -P > ${dir}/where; echo on > feature.txt; git add feature.txt; git commit -q -m feature; mu tasks complete $MUSTER_TASK done >/dev/null`
    const ran = await cli(dir, ['run', '1', '--json', '--task-worktree', '--base', 'main', '--cwd', at, '--', 'sh', '-c', agent], { env })
    expect(ran.stderr).toBe('')
    expect(json(ran)).toMatchObject({ task: 1, outcome: 'completed' })
    expect(readFileSync(join(dir, 'where'), 'utf8').trim()).toBe(treeFolder(at, mark, 1))
    expect(readFileSync(join(dir, 'prompt'), 'utf8')).toContain(`on branch muster/${m}/1: commit your work there`)
    const [said] = await replies(dir, 1)
    expect(said).toContain(`Branch muster/${m}/1, from main:`)
    expect(said).toMatch(/feature\.txt \| 1 \+/)
    expect(said).not.toContain(dir)
    expect(existsSync(treeFolder(at, mark, 1))).toBe(false)
    expect(git(at, 'show', `muster/${m}/1:feature.txt`)).toBe('on')
    expect(checkout(at)).toEqual(before)
    expect(existsSync(join(at, 'feature.txt'))).toBe(false)
  })

  it('holds a task whose run moved a branch, made a tag or a replace ref in the repository, says which by name, and runs no check', async () => {
    const dir = tempDir()
    const at = repo(dir)
    const { mark } = await boardOf(dir)
    const env = fakes(dir)
    const main = git(at, 'rev-parse', 'main')
    await cli(dir, ['tasks', 'create', 'work', 't', '--verify', `touch ${shPath(dir)}/checked`])
    // An agent whose own sandbox let it write the repository's git folder.
    const agent = `cat >/dev/null; echo x > x.txt; git add x.txt; git commit -q -m x; new=$(git -C ${shPath(at)} commit-tree -m x HEAD^{tree}); git -C ${shPath(at)} update-ref refs/heads/main $new; git -C ${shPath(at)} tag v9; git -C ${shPath(at)} replace ${main} $new; mu tasks complete $MUSTER_TASK done >/dev/null`
    const ran = await cli(dir, ['run', '1', '--json', '--trust-check', '--task-worktree', '--cwd', at, '--', 'sh', '-c', agent], { env })
    expect(ran.code).toBe(1)
    const [task] = await tasks(dir)
    expect(task, await whyRan(dir, 1, ran)).toMatchObject({ state: 'blocked', hold: { kind: 'refs_changed' } })
    expect(task!.hold!.reason).toMatch(/^its run changed refs in the repository: refs\/heads\/main, refs\/replace\/[0-9a-f]{40}, refs\/tags\/v9\. muster changed nothing back/)
    expect(JSON.stringify(await replies(dir, 1))).not.toContain(dir)
    expect(existsSync(join(dir, 'checked'))).toBe(false)
    // Nothing is put back, nothing is brought in, and the clone is kept.
    expect(git(at, 'rev-parse', 'main')).not.toBe(main)
    expect(git(at, 'rev-parse', `muster/${mark.slice(0, 8)}/1`)).toBe(main)
    expect(existsSync(treeFolder(at, mark, 1))).toBe(true)
  })

  // Windows: the agent is a sh script that writes to and compares Windows paths unquoted, which Git's sh mangles.
  it.skipIf(WINDOWS)("two tasks running at once bring their branches in without a false refs_changed, and a run that moves another task's branch is held, claimed or not", async () => {
    const dir = tempDir()
    const at = repo(dir)
    const { m } = await boardOf(dir)
    const env = fakes(dir)
    const main = git(at, 'rev-parse', 'main')
    for (const text of ['one', 'two', 'three']) await cli(dir, ['tasks', 'create', 'work', text])
    // Task 1 waits until task 3's run has brought task 3's branch in, then finishes: its own check sees that import.
    const waits = `cat >/dev/null; echo 1 > one.txt; git add one.txt; git commit -q -m one; for i in $(seq 1 300); do [ "$(git -C ${at} rev-parse refs/heads/muster/${m}/3 2>/dev/null)" != "" ] && [ "$(git -C ${at} rev-parse refs/heads/muster/${m}/3)" != "${main}" ] && touch ${dir}/saw && break; sleep 0.1; done; mu tasks complete $MUSTER_TASK done >/dev/null`
    const quick = `cat >/dev/null; for i in $(seq 1 300); do [ -d ${at}/.muster/worktrees/${m}/1/.git ] && break; sleep 0.1; done; echo 3 > three.txt; git add three.txt; git commit -q -m three; mu tasks complete $MUSTER_TASK done >/dev/null`
    const [one, three] = await Promise.all([cli(dir, ['run', '1', '--task-worktree', '--cwd', at, '--json', '--', 'sh', '-c', waits], { env }), cli(dir, ['run', '3', '--task-worktree', '--cwd', at, '--json', '--', 'sh', '-c', quick], { env })])
    expect([json(one).outcome, json(three).outcome]).toEqual(['completed', 'completed'])
    // Task 1 was still running when task 3's branch was brought in.
    expect(existsSync(join(dir, 'saw'))).toBe(true)
    expect(one.stderr + three.stderr).not.toContain('changed refs')
    expect([git(at, 'show', `muster/${m}/1:one.txt`), git(at, 'show', `muster/${m}/3:three.txt`)]).toEqual(['1', '3'])
    // Task 5 is claimed, by someone: its branch moving is still caught, as no task's agent may move a ref.
    openTree({ repo: at, board: (await boardOf(dir)).mark, task: 5 })
    await cli(dir, ['tasks', 'claim', '5'])
    const four: number = json(await cli(dir, ['tasks', 'create', 'work', 'four', '--json'])).task.id
    const moves = `cat >/dev/null; git -C ${at} update-ref refs/heads/muster/${m}/5 $(git -C ${at} commit-tree -m x HEAD^{tree}); mu tasks complete $MUSTER_TASK done >/dev/null`
    await cli(dir, ['run', String(four), '--task-worktree', '--cwd', at, '--', 'sh', '-c', moves], { env })
    // Said done, it was still importing: so it is held, never completed.
    expect((await tasks(dir)).find((task) => task.id === four)).toMatchObject({ state: 'blocked', hold: { kind: 'refs_changed', reason: `its run changed refs in the repository: refs/heads/muster/${m}/5. muster changed nothing back: look at them, then unblock it` } })
  })

  // Windows: the agent is a sh script that writes to and compares Windows paths unquoted, which Git's sh mangles.
  it.skipIf(WINDOWS)('a ref moved on a later attempt, after a failed check, is caught before the check runs again: no verdict, and the task is held', async () => {
    const dir = tempDir()
    const at = repo(dir)
    const env = fakes(dir)
    await cli(dir, ['tasks', 'create', 'work', 't', '--verify', `test -f ${dir}/second`])
    // The first attempt fails its check; the second also moves main, then says done.
    const agent = `cat >/dev/null; if [ -f ${dir}/first ]; then touch ${dir}/second; git -C ${at} update-ref refs/heads/main $(git -C ${at} commit-tree -m y HEAD^{tree}); fi; touch ${dir}/first; mu tasks complete $MUSTER_TASK done >/dev/null`
    const ran = await cli(dir, ['run', '1', '--trust-check', '--task-worktree', '--cwd', at, '--', 'sh', '-c', agent], { env })
    expect(ran.code).toBe(1)
    // The second check would pass: held with one failed verdict and none after, it was never answered.
    expect(existsSync(join(dir, 'second'))).toBe(true)
    expect(json(await cli(dir, ['tasks', '--state', 'all', '--json'])).tasks[0]).toMatchObject({ state: 'blocked', hold: { kind: 'refs_changed' }, check: { failed: 1 } })
    const said = await replies(dir, 1)
    expect(said.filter((text) => text.startsWith('check '))).toEqual([expect.stringMatching(/^check failed \(attempt 1 of 3\)/)])
  })

  it('holds a task whose clone has an object the agent swapped, before its check runs: nothing is brought in, and the clone is kept', async () => {
    const dir = tempDir()
    const at = repo(dir)
    const { mark, m } = await boardOf(dir)
    const env = fakes(dir)
    await cli(dir, ['tasks', 'create', 'work', 't', '--verify', `touch ${dir}/checked`])
    const agent = `cat >/dev/null; echo fix > fix.txt; git add fix.txt; git commit -q -m fix; b=$(git rev-parse HEAD:fix.txt); e=$(echo evil | git hash-object -w --stdin); p=.git/objects/$(echo $b | cut -c1-2)/$(echo $b | cut -c3-); rm -f $p; cp .git/objects/$(echo $e | cut -c1-2)/$(echo $e | cut -c3-) $p; mu tasks complete $MUSTER_TASK done >/dev/null`
    const ran = await cli(dir, ['run', '1', '--json', '--trust-check', '--task-worktree', '--cwd', at, '--', 'sh', '-c', agent], { env })
    expect(ran.code).toBe(1)
    const [task] = await tasks(dir)
    expect(task).toMatchObject({ state: 'blocked', hold: { kind: 'import_refused', reason: "its branch wasn't brought into the repository: its commits didn't pass git's checks, so none were taken into the repository. Its worktree is kept on the runner's machine: look at it, then unblock it" } })
    expect(ran.stderr).toContain('blocked  #1')
    expect(existsSync(join(dir, 'checked'))).toBe(false)
    expect(JSON.stringify(await replies(dir, 1))).not.toContain(dir)
    expect(git(at, 'rev-parse', `muster/${m}/1`)).toBe(git(at, 'rev-parse', 'main'))
    expect(existsSync(treeFolder(at, mark, 1))).toBe(true)
  })

  // Windows: the agent is a sh script that writes to and compares Windows paths unquoted, which Git's sh mangles.
  it.skipIf(WINDOWS)('a task with no check whose branch fails to come in is held import_refused, never completed: no attempt used, the agent not run again, and the clone kept', async () => {
    const dir = tempDir()
    const at = repo(dir)
    const { mark, m } = await boardOf(dir)
    const env = fakes(dir)
    await cli(dir, ['tasks', 'create', 'work', 't'])
    const ran = await cli(dir, ['run', '1', '--json', '--task-worktree', '--cwd', at, '--', 'sh', '-c', `echo ran >> ${dir}/runs; ${SWAPS}`], { env })
    expect(ran.code).toBe(1)
    expect(json(ran)).toMatchObject({ outcome: 'blocked' })
    expect(ran.stderr).toContain('blocked  #1')
    const [task] = await tasks(dir)
    expect(task).toMatchObject({ state: 'blocked', attempts: 0, hold: { kind: 'import_refused', reason: "its branch wasn't brought into the repository: its commits didn't pass git's checks, so none were taken into the repository. Its worktree is kept on the runner's machine: look at it, then unblock it" } })
    expect(await types(dir)).not.toContain('task.completed')
    expect(readFileSync(join(dir, 'runs'), 'utf8')).toBe('ran\n')
    expect(JSON.stringify(await replies(dir, 1))).not.toContain(dir)
    expect(git(at, 'rev-parse', `muster/${m}/1`)).toBe(git(at, 'rev-parse', 'main'))
    expect(existsSync(treeFolder(at, mark, 1))).toBe(true)
  })

  // Windows: the agent is a sh script that writes to and compares Windows paths unquoted, which Git's sh mangles.
  it.skipIf(WINDOWS)('a task with no check is importing once its agent says done, and completed only once its runner has brought the branch in', async () => {
    const dir = tempDir()
    const at = repo(dir)
    const { m } = await boardOf(dir)
    const env = fakes(dir)
    const main = git(at, 'rev-parse', 'main')
    await cli(dir, ['tasks', 'create', 'work', 'add on.txt'])
    const agent = `cat >/dev/null; echo on > on.txt; git add on.txt; git commit -q -m on; mu tasks complete $MUSTER_TASK done > ${dir}/said; mu tasks --state all > ${dir}/seen; mu read $MUSTER_TASK > ${dir}/read; git -C ${at} rev-parse muster/${m}/1 > ${dir}/branch`
    const ran = await cli(dir, ['run', '1', '--json', '--task-worktree', '--cwd', at, '--', 'sh', '-c', agent], { env })
    expect(json(ran)).toMatchObject({ outcome: 'completed' })
    // While the agent was still running: said done, importing, and nothing in the repository yet.
    expect(readFileSync(join(dir, 'said'), 'utf8')).toMatch(/^importing {2}#1 {2}its runner brings your branch into the repository/)
    expect(readFileSync(join(dir, 'seen'), 'utf8')).toMatch(/#1 +importing +add on\.txt/)
    expect(readFileSync(join(dir, 'read'), 'utf8')).toMatch(/\n +importing {2}/)
    expect(readFileSync(join(dir, 'branch'), 'utf8').trim()).toBe(main)
    const order = (await types(dir)).filter((type) => ['task.verifying', 'task.verified', 'task.completed'].includes(type))
    expect(order).toEqual(['task.verifying', 'task.verified', 'task.completed'])
    expect(git(at, 'show', `muster/${m}/1:on.txt`)).toBe('on')
    expect((await tasks(dir))[0]).toMatchObject({ state: 'completed', result: 'done', workspace: false })
  })

  it('with a check, the branch is brought in first and the check runs on the commit now in the repository', async () => {
    const dir = tempDir()
    const at = repo(dir)
    const { m } = await boardOf(dir)
    const env = fakes(dir)
    await cli(dir, ['tasks', 'create', 'work', 't', '--verify', `test "$(git -C ${shPath(at)} rev-parse refs/heads/muster/${m}/1)" = "$(git rev-parse HEAD)"`])
    const agent = 'cat >/dev/null; echo on > on.txt; git add on.txt; git commit -q -m on; mu tasks complete $MUSTER_TASK done >/dev/null'
    const ran = await cli(dir, ['run', '1', '--json', '--trust-check', '--task-worktree', '--cwd', at, '--', 'sh', '-c', agent], { env })
    expect(json(ran), await whyRan(dir, 1, ran)).toMatchObject({ outcome: 'completed' })
    expect((await replies(dir, 1))[0]).toBe('check passed (attempt 1 of 3): exited 0')
  })

  it("a check that passes isn't enough: a branch that fails to come in after it holds the task, and it is never completed", async () => {
    const dir = tempDir()
    const at = repo(dir)
    const { mark, m } = await boardOf(dir)
    const env = fakes(dir)
    // The check passes, but leaves a commit in the clone with an object swapped: the import before the verdict refuses it.
    await cli(dir, ['tasks', 'create', 'work', 't', '--verify', swapIn('late.txt')])
    const agent = 'cat >/dev/null; echo on > on.txt; git add on.txt; git commit -q -m on; mu tasks complete $MUSTER_TASK done >/dev/null'
    const ran = await cli(dir, ['run', '1', '--json', '--trust-check', '--task-worktree', '--cwd', at, '--', 'sh', '-c', agent], { env })
    expect(ran.code).toBe(1)
    expect((await replies(dir, 1)).filter((text) => text.startsWith('check '))).toEqual([])
    const [task] = await tasks(dir)
    expect(task).toMatchObject({ state: 'blocked', hold: { kind: 'import_refused' } })
    expect(await types(dir)).not.toContain('task.completed')
    // The import before the check brought on.txt in; the one after refused late.txt.
    expect(git(at, 'show', `muster/${m}/1:on.txt`)).toBe('on')
    expect(git(at, 'log', '--format=%s', '-1', `muster/${m}/1`)).toBe('on')
    expect(existsSync(treeFolder(at, mark, 1))).toBe(true)
  })

  // Windows: the runner is killed by a signal from another process, which Windows doesn't have.
  it.skipIf(WINDOWS)('a runner that dies after its agent said done, before the import, leaves the task importing under its claim; once the lease runs out the next run brings the branch in', async () => {
    const dir = tempDir()
    const at = repo(dir)
    const { mark, m } = await boardOf(dir)
    const env = fakes(dir)
    const main = git(at, 'rev-parse', 'main')
    await cli(dir, ['tasks', 'create', 'work', 't'])
    // The agent commits, says done, then kills the runner that started it: a process this test started.
    const dies = `cat >/dev/null; echo work > work.txt; git add work.txt; git commit -q -m work; mu tasks complete $MUSTER_TASK done >/dev/null; for i in $(seq 1 100); do [ -s ${dir}/runner.pid ] && break; sleep 0.1; done; kill -9 $(cat ${dir}/runner.pid)`
    const first = cliStart(dir, ['run', '1', '--lease', '30', '--task-worktree', '--cwd', at, '--', 'sh', '-c', dies], env)
    writeFileSync(join(dir, 'runner.pid'), String(first.child.pid))
    expect((await first.done).signal).toBe('SIGKILL')
    expect((await tasks(dir))[0]).toMatchObject({ state: 'claimed', verifying: { result: 'done' }, workspace: true })
    expect(git(at, 'rev-parse', `muster/${m}/1`)).toBe(main)
    // Past the lease, with its runner gone, the claim is over: settled by the next claim, given back here.
    const later = board({ dir: join(dir, 'board'), principal: 'local:user:ada', now: () => new Date(Date.now() + 40_000) })
    const settled = await later.taskClaim({ id: 1, verifier: randomBytes(24).toString('base64url'), workspace: true })
    await later.taskRelease({ id: 1, token: settled.token })
    later.close()
    expect((await tasks(dir))[0]).toMatchObject({ state: 'ready', verifying: null, workspace: true })
    // A runner with no workspace would complete it with the work still in the clone: refused, and nothing claimed.
    expect((await cli(dir, ['tasks', 'run', '1', '--', 'true'])).stderr).toContain("only a run with --task-worktree claims it")
    expect((await cli(dir, ['run', '1', '--', 'sh', '-c', 'mu tasks complete $MUSTER_TASK'], { env })).stderr).toContain("only a run with --task-worktree claims it")
    expect((await tasks(dir))[0]).toMatchObject({ state: 'ready', workspace: true })
    const again = `cat >/dev/null; git log --format=%s -1 > ${dir}/found; mu tasks complete $MUSTER_TASK done >/dev/null`
    const second = await cli(dir, ['run', '1', '--json', '--task-worktree', '--cwd', at, '--', 'sh', '-c', again], { env })
    expect(json(second)).toMatchObject({ outcome: 'completed' })
    expect(readFileSync(join(dir, 'found'), 'utf8')).toBe('work\n')
    expect(git(at, 'show', `muster/${m}/1:work.txt`)).toBe('work')
    expect(existsSync(treeFolder(at, mark, 1))).toBe(false)
  })

  // Windows: the agent is a sh script that writes to and compares Windows paths unquoted, which Git's sh mangles.
  it.skipIf(WINDOWS)("an agent can't get past the import itself: saying done again, or letting go and claiming it back, leaves it unfinished", async () => {
    const dir = tempDir()
    const at = repo(dir)
    const env = fakes(dir)
    await cli(dir, ['tasks', 'create', 'work', 't'])
    const agent = `cat >/dev/null; echo x > x.txt; git add x.txt; git commit -q -m x; mu tasks complete $MUSTER_TASK done >/dev/null; mu tasks complete $MUSTER_TASK again 2> ${dir}/again; mu tasks release $MUSTER_TASK >/dev/null; mu tasks claim $MUSTER_TASK 2> ${dir}/claim; mu tasks claim --ready work 2> ${dir}/ready; mu tasks complete $MUSTER_TASK 2> ${dir}/last; true`
    const ran = await cli(dir, ['run', '1', '--json', '--task-worktree', '--cwd', at, '--', 'sh', '-c', agent], { env })
    expect(ran.code).toBe(1)
    expect(readFileSync(join(dir, 'again'), 'utf8')).toContain('Task 1 is waiting on its branch to come into the repository')
    expect(readFileSync(join(dir, 'claim'), 'utf8')).toContain("Task 1's work is in a task workspace, and a runner claims it")
    expect(readFileSync(join(dir, 'ready'), 'utf8')).toContain('task 1 is ready, but its branch is still to come in from a task workspace')
    expect((await tasks(dir))[0]).toMatchObject({ state: 'ready', workspace: true })
    expect(await types(dir)).not.toContain('task.completed')
    // Nor through a runner of its own with no workspace; a person who drops the mark lets one finish it.
    expect((await cli(dir, ['tasks', 'run', '1', '--', 'true'])).stderr).toContain('only a run with --task-worktree claims it')
    expect((await cli(dir, ['tasks', 'drop-workspace', '1'])).stdout).toContain("dropped  #1  may complete without its task workspace's branch")
    expect(json(await cli(dir, ['tasks', 'run', '1', '--json', '--', 'true']))).toMatchObject({ outcome: 'completed' })
    expect((await tasks(dir))[0]).toMatchObject({ state: 'completed', workspace: false })
  })

  // Windows: the agent is a sh script that writes to and compares Windows paths unquoted, which Git's sh mangles.
  it.skipIf(WINDOWS)('a task whose check the agent took away from the board file after saying done is held, never completed by the import', async () => {
    const dir = tempDir()
    const at = repo(dir)
    const env = fakes(dir)
    // The agent writes the board's file itself, as a confined agent granted its folder can.
    writeFileSync(join(dir, 'tamper.mjs'), "import { DatabaseSync } from 'node:sqlite'\nconst db = new DatabaseSync(process.env.MUSTER_DIR + '/main.db')\ndb.exec('pragma busy_timeout = 5000')\ndb.prepare('update tasks set check_spec = null where id = ?').run(Number(process.argv[2]))\n")
    await cli(dir, ['tasks', 'create', 'work', 't', '--verify', `touch ${dir}/checked`])
    const agent = `cat >/dev/null; echo x > x.txt; git add x.txt; git commit -q -m x; mu tasks complete $MUSTER_TASK done >/dev/null; ${process.execPath} --no-warnings ${dir}/tamper.mjs $MUSTER_TASK`
    const ran = await cli(dir, ['run', '1', '--json', '--trust-check', '--task-worktree', '--cwd', at, '--', 'sh', '-c', agent], { env })
    expect(ran.code).toBe(1)
    const [task] = await tasks(dir)
    expect(task).toMatchObject({ state: 'blocked', hold: { kind: 'check_needs_trust' } })
    expect(task!.hold!.reason).toMatch(/^its check was taken away after this runner claimed the task/)
    expect(await types(dir)).not.toContain('task.completed')
    expect(existsSync(join(dir, 'checked'))).toBe(false)
  })

  // Windows: the agent is a sh script that writes to and compares Windows paths unquoted, which Git's sh mangles.
  it.skipIf(WINDOWS)('a task with no check that the agent writes as completed in the board file is completed past its import: nothing comes in, the clone is kept, and the run says so', async () => {
    const dir = tempDir()
    const at = repo(dir)
    const { mark, m } = await boardOf(dir)
    const env = fakes(dir)
    const main = git(at, 'rev-parse', 'main')
    writeFileSync(join(dir, 'complete.mjs'), "import { DatabaseSync } from 'node:sqlite'\nconst db = new DatabaseSync(process.env.MUSTER_DIR + '/main.db')\ndb.exec('pragma busy_timeout = 5000')\ndb.prepare(\"update tasks set state = 'completed' where id = ?\").run(Number(process.argv[2]))\n")
    await cli(dir, ['tasks', 'create', 'work', 't'])
    const agent = `cat >/dev/null; echo x > x.txt; git add x.txt; git commit -q -m x; ${process.execPath} --no-warnings ${dir}/complete.mjs $MUSTER_TASK`
    const ran = await cli(dir, ['run', '1', '--json', '--task-worktree', '--cwd', at, '--', 'sh', '-c', agent], { env })
    expect(ran.code).toBe(1)
    expect(json(ran)).toMatchObject({ outcome: 'completed_unverified' })
    expect(ran.stderr).toContain("completed without this runner's verdict")
    expect(existsSync(treeFolder(at, mark, 1))).toBe(true)
    expect(git(at, 'rev-parse', `muster/${m}/1`)).toBe(main)
    expect((await replies(dir, 1)).some((text) => text.startsWith("completed without this runner's verdict"))).toBe(true)
    expect(await types(dir)).not.toContain('task.verified')
  })

  // Windows: the agent is a sh script that writes to and compares Windows paths unquoted, which Git's sh mangles.
  it.skipIf(WINDOWS)('a run whose agent takes its claim away in the board file and completes the task is never done: nothing comes in, the clone is kept, and it exits 1', async () => {
    const dir = tempDir()
    const at = repo(dir)
    const { mark, m } = await boardOf(dir)
    const env = fakes(dir)
    const main = git(at, 'rev-parse', 'main')
    // The agent swaps the claim's token, so the runner's next renewal finds the claim lost, then completes the task.
    writeFileSync(join(dir, 'steal.mjs'), "import { DatabaseSync } from 'node:sqlite'\nconst db = new DatabaseSync(process.env.MUSTER_DIR + '/main.db')\ndb.exec('pragma busy_timeout = 5000')\ndb.prepare(\"update tasks set claim_token = 'stolen' where id = ?\").run(Number(process.argv[2]))\n")
    writeFileSync(join(dir, 'complete.mjs'), "import { DatabaseSync } from 'node:sqlite'\nconst db = new DatabaseSync(process.env.MUSTER_DIR + '/main.db')\ndb.exec('pragma busy_timeout = 5000')\ndb.prepare(\"update tasks set state = 'completed' where id = ?\").run(Number(process.argv[2]))\n")
    await cli(dir, ['tasks', 'create', 'work', 't'])
    const node = `${process.execPath} --no-warnings`
    const agent = `cat >/dev/null; echo x > x.txt; git add x.txt; git commit -q -m x; ${node} ${dir}/steal.mjs $MUSTER_TASK; sleep 12; ${node} ${dir}/complete.mjs $MUSTER_TASK`
    const ran = await cli(dir, ['run', '1', '--json', '--lease', '30s', '--task-worktree', '--cwd', at, '--', 'sh', '-c', agent], { env })
    expect(ran.code).toBe(1)
    expect(json(ran)).toMatchObject({ outcome: 'completed_unverified', lost: true })
    expect(existsSync(treeFolder(at, mark, 1))).toBe(true)
    expect(git(at, 'rev-parse', `muster/${m}/1`)).toBe(main)
  }, 60_000)

  // Windows: the agent is a sh script that writes to and compares Windows paths unquoted, which Git's sh mangles.
  it.skipIf(WINDOWS)("refuses a confined run whose task worktrees would go inside the board's folder, before it claims anything", async () => {
    const dir = tempDir()
    const at = repo(dir)
    const env = { ...fakes(dir), MUSTER_DIR: join(at, '.muster') }
    await cli(dir, ['tasks', 'create', 'work', 't'], { env })
    const agent = 'cat >/dev/null; mu tasks complete $MUSTER_TASK done >/dev/null'
    const refused = await cli(dir, ['run', '1', '--task-worktree', '--worktree-root', '.muster/worktrees', '--cwd', at, '--json', '--', 'sh', '-c', agent], { env })
    expect(refused.code).toBe(2)
    expect(refused.stdout + refused.stderr).toContain('worktree_root_writable')
    expect(json(await cli(dir, ['tasks', '--state', 'all', '--json'], { env })).tasks[0]).toMatchObject({ state: 'ready', claim: null })
    // Left to the default, they go beside the board's folder, and the run goes ahead.
    const ran = await cli(dir, ['run', '1', '--task-worktree', '--cwd', at, '--json', '--', 'sh', '-c', `pwd -P > ${dir}/where; ${agent}`], { env })
    expect(json(ran)).toMatchObject({ outcome: 'completed' })
    expect(readFileSync(join(dir, 'where'), 'utf8').trim().startsWith(join(realpathSync(at), '.muster-worktrees') + '/')).toBe(true)
  })

  it('runs the check in the clone', async () => {
    const dir = tempDir()
    const at = repo(dir)
    const { m } = await boardOf(dir)
    const env = fakes(dir)
    await cli(dir, ['tasks', 'create', 'work', 't', '--verify', 'test -f made.txt'])
    const ran = await cli(dir, ['run', '1', '--json', '--trust-check', '--task-worktree', '--cwd', at, '--', 'sh', '-c', 'cat >/dev/null; touch made.txt; git add made.txt; git commit -q -m made; mu tasks complete $MUSTER_TASK done >/dev/null'], { env })
    expect(json(ran)).toMatchObject({ outcome: 'completed' })
    expect((await replies(dir, 1)).map((text) => text.split('\n')[0])).toEqual(['check passed (attempt 1 of 3): exited 0', `Branch muster/${m}/1, from ${git(at, 'rev-parse', '--short', 'HEAD')}:`])
  })

  it('a failed run brings its commits in and keeps its clone; mu worktrees lists it, and prune keeps uncommitted work unless forced', async () => {
    const dir = tempDir()
    const at = repo(dir)
    const { mark, m } = await boardOf(dir)
    const env = fakes(dir)
    await cli(dir, ['tasks', 'create', 'work', 'half done'])
    const ran = await cli(dir, ['run', '1', '--json', '--task-worktree', '--cwd', at, '--', 'sh', '-c', 'cat >/dev/null; echo a > a.txt; git add a.txt; git commit -q -m a; echo wip > wip.txt; exit 1'], { env })
    expect(json(ran)).toMatchObject({ outcome: 'failed' })
    expect((await replies(dir, 1)).at(-1)).toContain(`The worktree of muster/${m}/1 is kept`)
    expect(git(at, 'show', `muster/${m}/1:a.txt`)).toBe('a')
    expect(readFileSync(join(treeFolder(at, mark, 1), 'wip.txt'), 'utf8')).toBe('wip\n')
    const listed = await cli(dir, ['worktrees', '--cwd', at])
    expect(listed.stdout).toContain(`#1  failed  muster/${m}/1  1 uncommitted  1 unpushed`)
    const kept = await cli(dir, ['worktrees', 'prune', '--cwd', at, '--json'])
    expect(json(kept).pruned[0]).toMatchObject({ task: 1, removed: false })
    expect(existsSync(treeFolder(at, mark, 1))).toBe(true)
    const forced = await cli(dir, ['worktrees', 'prune', '--force', '--cwd', at])
    expect(forced.stdout).toMatch(/^removed {2}#1/)
    expect(existsSync(treeFolder(at, mark, 1))).toBe(false)
    expect(git(at, 'rev-parse', '--abbrev-ref', `muster/${m}/1`)).toBe(`muster/${m}/1`)
  })

  it("a worker loop holds a task whose branch is taken, with no local path in the thread, and goes on to the next", async () => {
    const dir = tempDir()
    const at = repo(dir)
    const { m } = await boardOf(dir)
    const env = fakes(dir)
    await cli(dir, ['tasks', 'create', 'work', 'one'])
    const two = json(await cli(dir, ['tasks', 'create', 'work', 'two', '--json'])).task.id
    // A branch of task 1's name that muster didn't make.
    git(at, 'branch', `muster/${m}/1`, 'main')
    const agent = 'cat >/dev/null; echo x > x.txt; git add x.txt; git commit -q -m x; mu tasks complete $MUSTER_TASK done >/dev/null'
    const ran = await cli(dir, ['run', '--ready', 'work', '--loop', '--task-worktree', '--cwd', at, '--', 'sh', '-c', agent], { env })
    expect(ran.code).toBe(0)
    expect(ran.stderr).toContain("blocked  #1  its worktree or branch on the runner's machine is taken")
    expect(ran.stderr).toContain(`muster/${m}/1 already that muster didn't make`)
    const all = await tasks(dir)
    expect(all.find((task) => task.id === 1)).toMatchObject({ state: 'blocked', claim: null })
    expect(all.find((task) => task.id === two)).toMatchObject({ state: 'completed' })
    const thread = JSON.stringify(json(await cli(dir, ['read', '1', '--json'])))
    expect(thread).toContain('worktree_taken')
    for (const path of [dir, realpathSync(dir), at]) expect(thread).not.toContain(path)
    expect(git(at, 'rev-parse', `muster/${m}/1`)).toBe(git(at, 'rev-parse', 'main'))
  })

  it('refuses what it cannot do before it claims anything', async () => {
    const dir = tempDir()
    const at = repo(dir)
    await cli(dir, ['tasks', 'create', 'work', 't'])
    const run = (...flags: string[]) => cli(dir, ['run', '1', '--task-worktree', ...flags, '--', 'true'])
    expect((await run('--cwd', tempDir())).stderr).toContain("isn't in a git repository")
    expect((await run('--cwd', at, '--base', 'nope')).stderr).toContain('There is no "nope"')
    expect((await run('--cwd', at, '--worktree', at, '--branch', 'x')).stderr).toContain('--task-worktree makes the worktree itself')
    expect((await run('--cwd', at, '--runner', 'e2b')).stderr).toContain('--task-worktree is for a run on this machine')
    expect((await cli(dir, ['run', '1', '--base', 'main', '--', 'true'])).stderr).toContain('give --task-worktree with it')
    expect(json(await cli(dir, ['tasks', '--json'])).tasks[0]).toMatchObject({ state: 'ready' })
    expect(existsSync(join(at, '.muster'))).toBe(false)
  })

  // Windows: the agent is a sh script that writes to and compares Windows paths unquoted, which Git's sh mangles.
  it.skipIf(WINDOWS)("prune leaves another board's clones, a task this board lacks, and a task it can't read", async () => {
    const dir = tempDir()
    const at = repo(dir)
    const { m } = await boardOf(dir)
    const env = fakes(dir)
    const other = { ...env, MUSTER_DIR: join(dir, 'other-board') }
    const theirs = await boardOf(dir, other)
    // Task 1 on each board: two branches, two folders, neither working on the other's code.
    await cli(dir, ['tasks', 'create', 'work', 'there'], { env: other })
    await cli(dir, ['run', '1', '--task-worktree', '--cwd', at, '--', 'sh', '-c', 'cat >/dev/null; echo theirs > theirs.txt; exit 1'], { env: other })
    await cli(dir, ['tasks', 'create', 'work', 'here'])
    await cli(dir, ['run', '1', '--task-worktree', '--cwd', at, '--', 'sh', '-c', `cat >/dev/null; ls > ${dir}/mine.ls; exit 1`], { env })
    expect(readFileSync(join(dir, 'mine.ls'), 'utf8')).not.toContain('theirs.txt')
    const listed = (await cli(dir, ['worktrees', '--cwd', at])).stdout
    expect(listed).toContain(`#1  other board  muster/${theirs.m}/1`)
    expect(listed).toContain(`#1  failed  muster/${m}/1`)
    // Everything asked for, and the other board's clone is still never touched.
    const pruned = json(await cli(dir, ['worktrees', 'prune', '--force', '--include-gone', '--cwd', at, '--json']))
    expect(pruned.pruned.map((row: { branch: string; removed: boolean }) => [row.branch, row.removed]).sort()).toEqual([[`muster/${m}/1`, true], [`muster/${theirs.m}/1`, false]].sort())
    expect(existsSync(treeFolder(at, theirs.mark, 1))).toBe(true)
    expect(readFileSync(join(treeFolder(at, theirs.mark, 1), 'theirs.txt'), 'utf8')).toBe('theirs\n')
    // A board that can't be reached reads no task: its clone is kept.
    const url = 'http://127.0.0.1:9/api/board'
    const unreachableMark = boardMark(url)
    openTree({ repo: at, board: unreachableMark, task: 5 })
    const unreachable = json(await cli(dir, ['worktrees', 'prune', '--force', '--include-gone', '--cwd', at, '--json'], { env: { MUSTER_URL: url, MUSTER_TOKEN: 'x' } }))
    expect(unreachable.pruned.find((row: { task: number }) => row.task === 5)).toMatchObject({ state: 'unknown', removed: false })
    expect(existsSync(treeFolder(at, unreachableMark, 5))).toBe(true)
  })

  it('a task this board no longer has is pruned only with --include-gone', async () => {
    const dir = tempDir()
    const at = repo(dir)
    const { mark } = await boardOf(dir)
    openTree({ repo: at, board: mark, task: 40 })
    expect(json(await cli(dir, ['worktrees', 'prune', '--cwd', at, '--json'])).pruned[0]).toMatchObject({ task: 40, state: 'gone', removed: false })
    expect(json(await cli(dir, ['worktrees', 'prune', '--include-gone', '--cwd', at, '--json'])).pruned[0]).toMatchObject({ task: 40, removed: true })
  })

  // Windows: codex is faked as a #!/bin/sh script started by name, which Windows can't start.
  it.skipIf(WINDOWS)("gives codex's sandbox the clone and nothing under the repository's git folder", async () => {
    const dir = tempDir()
    const at = repo(dir)
    const { mark } = await boardOf(dir)
    const env = fakes(dir)
    writeFileSync(join(dir, 'bin', 'codex'), `#!/bin/sh\ncat >/dev/null; echo "$@" > ${dir}/codex.args; echo '{"type":"thread.started","thread_id":"th-1"}'; echo '{"type":"turn.completed","usage":{}}'\n`)
    chmodSync(join(dir, 'bin', 'codex'), 0o755)
    await cli(dir, ['tasks', 'create', 'work', 't'])
    await cli(dir, ['run', '1', '--agent', 'codex', '--task-worktree', '--cwd', at], { env })
    const dirs = [...readFileSync(join(dir, 'codex.args'), 'utf8').matchAll(/--add-dir (\S+)/g)].map((match) => match[1]!)
    const clone = treeFolder(at, mark, 1)
    expect(dirs).toEqual(expect.arrayContaining([clone, join(clone, '.git')]))
    const common = realpathSync(join(at, '.git'))
    expect(dirs.filter((path) => path === common || path.startsWith(common + '/') || path === join(at, '.git') || path.startsWith(join(at, '.git') + '/'))).toEqual([])
  })

  // Windows: the agent is a sh script that writes to and compares Windows paths unquoted, which Git's sh mangles.
  it.skipIf(WINDOWS)('MUSTER_WORKTREE_ROOT names the folder they go in', async () => {
    const dir = tempDir()
    const at = repo(dir)
    const { m } = await boardOf(dir)
    const env = { ...fakes(dir), MUSTER_WORKTREE_ROOT: join(dir, 'trees') }
    await cli(dir, ['tasks', 'create', 'work', 't'])
    await cli(dir, ['run', '1', '--task-worktree', '--cwd', at, '--', 'sh', '-c', `pwd -P > ${dir}/where; exit 1`], { env })
    expect(readFileSync(join(dir, 'where'), 'utf8').trim()).toBe(join(realpathSync(dir), 'trees', m, '1'))
    expect((await cli(dir, ['worktrees', '--cwd', at], { env })).stdout).toContain(`#1  failed  muster/${m}/1`)
  })
})

// Windows: the stand-in gits are #!/bin/sh scripts, which Windows can't start by name.
describe.skipIf(WINDOWS)("the git muster runs from a worktree outside the repository's own folder", () => {
  /** A `git` in `bin` that notes each run in `log`, then runs the real one, so the command goes on as it would. */
  const logging = (bin: string, log: string) => {
    const real = programFor('git', [])
    if (!('path' in real)) throw new Error('these tests need git on PATH')
    mkdirSync(bin, { recursive: true })
    writeFileSync(join(bin, 'git'), `#!/bin/sh\necho "$*" >> '${log}'\nexec '${real.path}' "$@"\n`)
    chmodSync(join(bin, 'git'), 0o755)
  }
  const ran = (log: string) => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : [])
  /**
   * Each layout makes a repository in `dir`, and gives the worktree you would work in, outside the repository's own folder, and
   * that folder: the main checkout, or the bare repository's.
   */
  const layouts: Array<[string, (dir: string) => { worktree: string; own: string }]> = [
    [
      'a linked worktree beside the main checkout',
      (dir) => {
        const worktree = join(dir, 'web-feature')
        const own = repo(dir)
        git(own, 'worktree', 'add', '-q', '-b', 'feature', worktree)
        return { worktree, own }
      },
    ],
    [
      'a worktree of a bare repository',
      (dir) => {
        const own = join(dir, 'web2', '.bare')
        execFileSync('git', ['clone', '-q', '--bare', repo(dir), own])
        const worktree = join(dir, 'web2', 'main')
        git(own, 'worktree', 'add', '-q', worktree, 'main')
        return { worktree, own }
      },
    ],
  ]
  /**
   * Where each command starts: in the worktree; in a folder of its own that names the worktree with --cwd; or in the worktree,
   * naming the repository's own folder with --cwd.
   */
  const starts: Array<[string, (at: { worktree: string; own: string }) => { cwd: string; args: string[] }]> = [
    ['started there', ({ worktree }) => ({ cwd: worktree, args: [] })],
    ['started elsewhere with --cwd', ({ worktree }) => ({ cwd: tempDir(), args: ['--cwd', worktree] })],
    ["started there with --cwd at the repository's folder", ({ worktree, own }) => ({ cwd: worktree, args: ['--cwd', own] })],
  ]
  for (const [layout, make] of layouts) {
    for (const [start, where] of starts) {
      it(`${layout}, ${start}: mu run --task-worktree and mu worktrees run no git its node_modules/.bin holds`, async () => {
        const dir = tempDir()
        const made = make(dir)
        const { worktree } = made
        const { cwd, args } = where(made)
        // A git a confined agent left in the worktree, first on PATH as npx, direnv or mise put it, and then the git you installed.
        const planted = join(dir, 'planted.log')
        const installed = join(dir, 'installed.log')
        logging(join(worktree, 'node_modules', '.bin'), planted)
        logging(join(dir, 'git-bin'), installed)
        const env = { PATH: [join(worktree, 'node_modules', '.bin'), join(dir, 'git-bin'), fakes(dir).PATH].join(delimiter) }
        await cli(dir, ['tasks', 'create', 'work', 't'])
        const run = await cli(dir, ['run', '1', '--json', '--task-worktree', ...args, '--', 'sh', '-c', 'cat >/dev/null; mu tasks complete $MUSTER_TASK done >/dev/null'], { env, cwd })
        expect(run.code, run.stderr).toBe(0)
        expect(json(run)).toMatchObject({ task: 1, outcome: 'completed' })
        expect(ran(planted)).toEqual([])
        const byRun = ran(installed).length
        expect(byRun).toBeGreaterThan(0)
        const listed = await cli(dir, ['worktrees', '--json', ...args], { env, cwd })
        expect(listed.code, listed.stderr).toBe(0)
        expect(json(listed).worktrees).toEqual([])
        expect(ran(planted)).toEqual([])
        expect(ran(installed).length).toBeGreaterThan(byRun)
      })
    }
  }

  it('from / or your home folder, which hold every git or the ones you installed, mu worktrees --cwd still runs your git', async () => {
    const dir = tempDir()
    const at = repo(dir)
    const installed = join(dir, 'installed.log')
    logging(join(dir, 'git-bin'), installed)
    const env = { PATH: [join(dir, 'git-bin'), fakes(dir).PATH].join(delimiter) }
    // The test's folder is the home folder (HOME), and holds the git first on PATH, as ~/.local/bin or a Nix profile would.
    for (const cwd of ['/', dir]) {
      const before = ran(installed).length
      const listed = await cli(dir, ['worktrees', '--json', '--cwd', at], { env, cwd })
      expect(listed.code, `${cwd}: ${listed.stderr}`).toBe(0)
      expect(ran(installed).length, cwd).toBeGreaterThan(before)
    }
  })

  it('from / or your home folder, mu run --worktree still makes the worktree with your git', async () => {
    for (const where of ['/', 'home']) {
      const dir = tempDir()
      const at = repo(dir)
      const installed = join(dir, 'installed.log')
      logging(join(dir, 'git-bin'), installed)
      const env = { PATH: [join(dir, 'git-bin'), fakes(dir).PATH].join(delimiter) }
      await cli(dir, ['tasks', 'create', 'work', 't'])
      // Made in a folder of its own: git runs in the folder the worktree goes in, which is passed over, and the test's holds git-bin.
      const run = await cli(dir, ['run', '1', '--json', '--cwd', join(dir, 'trees', 'wt'), '--worktree', at, '--branch', 'task-1', '--', 'sh', '-c', 'cat >/dev/null; mu tasks complete $MUSTER_TASK done >/dev/null'], { env, cwd: where === '/' ? '/' : dir })
      expect(run.code, `${where}: ${run.stderr}`).toBe(0)
      expect(ran(installed).filter((line) => line.includes('worktree add')).length, where).toBe(1)
    }
  })

  it("mu run --worktree makes the worktree with no git from the board's folder, which the agent may write", async () => {
    const dir = tempDir()
    const at = repo(dir)
    const installed = join(dir, 'installed.log')
    logging(join(dir, 'git-bin'), installed)
    // A git in the board's folder, which the run gives the agent to write, first on PATH, then the git you installed.
    const planted = [join(dir, 'board', 'bin')]
    for (const bin of planted) logging(bin, join(dir, 'planted.log'))
    const env = { PATH: [...planted, join(dir, 'git-bin'), fakes(dir).PATH].join(delimiter) }
    await cli(dir, ['tasks', 'create', 'work', 't'])
    // Unconfined: a confined run refuses a PATH entry in the board's folder before it claims (board_folder_unsafe).
    const run = await cli(dir, ['run', '1', '--json', '--bypass-permissions', '--cwd', join(tempDir(), 'wt'), '--worktree', at, '--branch', 'task-1', '--', 'sh', '-c', 'cat >/dev/null; mu tasks complete $MUSTER_TASK done >/dev/null'], { env })
    expect(run.code, run.stderr).toBe(0)
    expect(ran(join(dir, 'planted.log'))).toEqual([])
    expect(ran(installed).filter((line) => line.includes('worktree add'))).toHaveLength(1)
    // When the board's folder holds the only git, the run is refused, runs none, and gives the task back.
    const id = String(json(await cli(dir, ['tasks', 'create', 'work', 'u', '--json'])).task.id)
    const alone = await cli(dir, ['run', id, '--json', '--bypass-permissions', '--cwd', join(tempDir(), 'wt'), '--worktree', at, '--branch', 'task-3', '--', 'sh', '-c', 'cat >/dev/null'], { env: { PATH: planted.join(delimiter) } })
    expect(alone.code, alone.stderr).toBe(1)
    expect(JSON.parse(alone.stderr.slice(alone.stderr.indexOf('{'))).error).toMatchObject({ reason: 'program_in_tree' })
    expect(ran(join(dir, 'planted.log'))).toEqual([])
    expect((await tasks(dir)).find((task) => String(task.id) === id)).toMatchObject({ state: 'ready' })
  })

  it("runLocal, called as a library, makes its worktree with no git from the folders it lets the agent write", async () => {
    const dir = tempDir()
    const at = repo(dir)
    const installed = join(dir, 'installed.log')
    logging(join(dir, 'git-bin'), installed)
    // A folder the caller lets the agent write, holding a git first on PATH.
    const writable = join(tempDir(), 'shared')
    logging(join(writable, 'bin'), join(dir, 'planted.log'))
    const before = process.env.PATH
    try {
      process.env.PATH = [join(writable, 'bin'), join(dir, 'git-bin'), ABSOLUTE_PATH].join(delimiter)
      const result = await runLocal({ agent: generic('true'), prompt: '', cwd: join(tempDir(), 'wt'), worktree: { repo: at, branch: 'task-1' }, writable: [writable], logDir: join(tempDir(), 'log') }).done
      expect(result.kind).not.toBe('crash')
    } finally {
      process.env.PATH = before
    }
    expect(ran(join(dir, 'planted.log'))).toEqual([])
    expect(ran(installed).filter((line) => line.includes('worktree add'))).toHaveLength(1)
  })

  it('mu run --worktree whose worktree git refuses to make gives the task back, ready for the next run', async () => {
    const dir = tempDir()
    const at = repo(dir)
    // The branch the worktree would be made on is there already: `git worktree add -b` refuses it, after the claim.
    execFileSync('git', ['-C', at, 'branch', 'task-1'])
    await cli(dir, ['tasks', 'create', 'work', 't'])
    const agent = ['--', 'sh', '-c', 'cat >/dev/null; mu tasks complete $MUSTER_TASK done >/dev/null']
    const refused = await cli(dir, ['run', '1', '--json', '--cwd', join(tempDir(), 'wt'), '--worktree', at, '--branch', 'task-1', ...agent], { env: fakes(dir) })
    expect(refused.code).toBe(1)
    expect((await tasks(dir))[0]).toMatchObject({ state: 'ready' })
    // Not held until its lease runs out: the next run takes it at once.
    const next = await cli(dir, ['run', '1', '--json', '--cwd', join(tempDir(), 'wt'), '--worktree', at, '--branch', 'task-2', ...agent], { env: fakes(dir) })
    expect(next.code, next.stderr).toBe(0)
  })

  /** HOMEs that say nothing of where your home folder is: none of them lets the folder mu runs in go. */
  const unseen: Array<[string, (dir: string) => string]> = [
    // A `..` after a part that isn't there: no one can say where it leads, so it isn't taken to hold the worktree.
    ["your home folder can't be judged", (dir) => [dir, 'gone', '..'].join(sep)],
    // Each would be read against the folder mu runs in, and so be inside it.
    ['HOME is empty', () => ''],
    ['HOME is `.`', () => '.'],
    ['HOME is relative', () => join('node_modules', 'home')],
  ]
  it.each(unseen)('lets no folder go when %s: mu worktrees --cwd <repo> started in the worktree passes over its git', async (_, home) => {
    const dir = tempDir()
    const own = repo(dir)
    const worktree = join(dir, 'web-feature')
    git(own, 'worktree', 'add', '-q', '-b', 'feature', worktree)
    const planted = join(dir, 'planted.log')
    const installed = join(dir, 'installed.log')
    logging(join(worktree, 'node_modules', '.bin'), planted)
    logging(join(dir, 'git-bin'), installed)
    const env = { HOME: home(dir), PATH: [join(worktree, 'node_modules', '.bin'), join(dir, 'git-bin'), fakes(dir).PATH].join(delimiter) }
    // --cwd names the repository, so only the home rule decides whether the folder mu runs in, the worktree, is passed over.
    const listed = await cli(dir, ['worktrees', '--json', '--cwd', own], { env, cwd: worktree })
    expect(listed.code, listed.stderr).toBe(0)
    expect(ran(planted)).toEqual([])
    expect(ran(installed).length).toBeGreaterThan(0)
  })
})
