import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { boardMark, closeTree, defaultRoot, listTrees, openTree, pruneTrees, refuseWritableRoot, removeTree, repoOf, treeFolder, unpushed } from '../src/runner/worktrees.ts'
import { BIN, cli, tempDir } from './helpers.ts'

/** The board the library tests make worktrees for, and another one. */
const BOARD = '/boards/main.db'
const B = boardMark(BOARD)
const M = B.slice(0, 8)
const OTHER = boardMark('/boards/other.db')

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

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

describe('task worktrees', () => {
  it('a task gets a worktree on muster/<board>/<task> from a base, and the main checkout is left as it was', () => {
    const at = repo()
    const before = checkout(at)
    const tree = openTree({ repo: at, board: B, task: 12, base: 'main' })
    expect(tree).toMatchObject({ path: treeFolder(at, B, 12), branch: `muster/${M}/12`, base: 'main', made: true })
    expect(tree.path).toBe(join(at, '.muster', 'worktrees', M, '12'))
    expect(git(tree.path, 'symbolic-ref', '--short', 'HEAD')).toBe(`muster/${M}/12`)
    expect(readFileSync(join(tree.path, 'README.md'), 'utf8')).toBe('web\n')
    // The worktrees' folder is kept out of the main checkout's status, without changing a tracked file.
    expect(checkout(at)).toEqual(before)
    // A second run on the task goes on where the first left off.
    commit(tree.path, 'a.txt', 'a\n')
    expect(openTree({ repo: at, board: B, task: 12, base: 'main' })).toMatchObject({ path: tree.path, made: false })
    expect(existsSync(join(tree.path, 'a.txt'))).toBe(true)
  })

  it('refuses a base that is not there, and a folder that is not the task branch worktree', () => {
    const at = repo()
    expect(() => openTree({ repo: at, board: B, task: 1, base: 'nope' })).toThrow(expect.objectContaining({ reason: 'unknown_base' }))
    mkdirSync(treeFolder(at, B, 2), { recursive: true })
    expect(() => openTree({ repo: at, board: B, task: 2 })).toThrow(expect.objectContaining({ reason: 'worktree_taken' }))
    expect(() => repoOf(tempDir())).toThrow(expect.objectContaining({ reason: 'not_a_repo' }))
  })

  it('a root of its own, relative to the repository or absolute', () => {
    const at = repo()
    expect(openTree({ repo: at, board: B, task: 3, root: 'trees' }).path).toBe(join(at, 'trees', M, '3'))
    const outside = tempDir()
    expect(openTree({ repo: at, board: B, task: 4, root: outside }).path).toBe(join(outside, M, '4'))
    expect(listTrees(at, 'trees').map((row) => row.task)).toEqual([3])
    expect(listTrees(at, outside).map((row) => row.task)).toEqual([4])
    expect(git(at, 'status', '--porcelain', '--untracked-files=all')).toBe('')
  })

  it('completed: keeps the branch, removes the worktree, and says the branch and its diff stat, with no local path', () => {
    const at = repo()
    const tree = openTree({ repo: at, board: B, task: 5, base: 'main' })
    commit(tree.path, 'fix.ts', 'export const fixed = true\n')
    const said = closeTree(at, tree, true).text
    expect(said).toContain(`Branch muster/${M}/5, from main:`)
    expect(said).toMatch(/fix\.ts \| 1 \+/)
    expect(said).not.toContain(at)
    expect(existsSync(tree.path)).toBe(false)
    expect(git(at, 'log', '--format=%s', '-1', `muster/${M}/5`)).toBe('add fix.ts')
  })

  it("muster's own git honours no replace ref an agent wrote", () => {
    const at = repo()
    const tree = openTree({ repo: at, board: B, task: 5, base: 'main' })
    commit(tree.path, 'fix.ts', 'export const fixed = true\n')
    // A replace ref that swaps the task's commit for main's, so the diff would show nothing.
    git(at, 'replace', git(at, 'rev-parse', `muster/${M}/5`), git(at, 'rev-parse', 'main'))
    expect(closeTree(at, tree, true).text).toMatch(/fix\.ts \| 1 \+/)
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

  it('completed with changes not committed: the worktree is kept, and the thread is told why', () => {
    const at = repo()
    const tree = openTree({ repo: at, board: B, task: 6, base: 'main' })
    writeFileSync(join(tree.path, 'draft.txt'), 'not committed\n')
    const said = closeTree(at, tree, true).text
    expect(said).toContain(`Branch muster/${M}/6 has no commits beyond main.`)
    expect(said).toContain('it has 1 uncommitted change')
    expect(existsSync(join(tree.path, 'draft.txt'))).toBe(true)
  })

  it('failed or canceled: the worktree is kept for a look', () => {
    const at = repo()
    const tree = openTree({ repo: at, board: B, task: 7 })
    expect(closeTree(at, tree, false).text).toContain('kept on the runner')
    expect(existsSync(tree.path)).toBe(true)
  })

  it('never removes a worktree with uncommitted work without force, and never deletes a branch', () => {
    const at = repo()
    const tree = openTree({ repo: at, board: B, task: 8 })
    commit(tree.path, 'kept.txt', 'k\n')
    writeFileSync(join(tree.path, 'wip.txt'), 'w\n')
    expect(removeTree(at, tree.path)).toEqual({ removed: false, why: '1 uncommitted change', dirty: true })
    expect(existsSync(join(tree.path, 'wip.txt'))).toBe(true)
    expect(removeTree(at, tree.path, true)).toEqual({ removed: true })
    expect(existsSync(tree.path)).toBe(false)
    expect(git(at, 'rev-parse', '--verify', '--quiet', `refs/heads/muster/${M}/8`)).not.toBe('')
    // Its commit is on the branch alone: one commit deleting it would lose.
    expect(unpushed(at, `muster/${M}/8`)).toBe(1)
  })

  it("prune fails closed: only this board's worktrees of tasks that are over, and never uncommitted work without force", () => {
    const at = repo()
    const before = checkout(at)
    for (const task of [1, 2, 3, 4, 5, 6]) openTree({ repo: at, board: B, task })
    openTree({ repo: at, board: OTHER, task: 7 })
    writeFileSync(join(treeFolder(at, B, 3), 'wip.txt'), 'w\n')
    commit(treeFolder(at, B, 6), 'six.txt', '6\n')
    // A folder that looks like one but isn't a worktree of this repository.
    mkdirSync(join(treeFolder(at, B, 9)), { recursive: true })
    writeFileSync(join(treeFolder(at, B, 9), 'mine.txt'), 'm\n')
    const states: Record<number, string> = { 1: 'completed', 2: 'claimed', 3: 'failed', 4: 'gone', 5: 'unknown', 6: 'completed', 7: 'completed', 9: 'completed' }
    const rows = () => listTrees(at).map((row) => ({ ...row, state: states[row.task]! }))
    expect(rows().map((row) => [row.task, row.registered, row.changes, row.unpushed, row.board === B])).toEqual([
      [1, true, 0, 0, true],
      [2, true, 0, 0, true],
      [3, true, 1, 0, true],
      [4, true, 0, 0, true],
      [5, true, 0, 0, true],
      [6, true, 0, 1, true],
      [7, true, 0, 0, false],
      [9, false, 0, 0, false],
    ])
    expect(pruneTrees(at, rows(), { board: BOARD }).map((row) => [row.task, row.removed, row.why])).toEqual([
      [1, true, undefined],
      [2, false, 'the task is claimed'],
      [3, false, '1 uncommitted change'],
      [4, false, 'this board has no task 4: --include-gone removes it'],
      [5, false, "the task's state couldn't be read"],
      [6, false, '1 commit is on its branch alone'],
      [7, false, 'it was made for another board'],
      [9, false, "git doesn't know it as a worktree of this repository"],
    ])
    expect(pruneTrees(at, rows(), { board: BOARD, gone: true }).map((row) => [row.task, row.removed])).toEqual([[2, false], [3, false], [4, true], [5, false], [6, false], [7, false], [9, false]])
    // Force removes uncommitted work and commits kept on their branch, but widens nothing else.
    expect(pruneTrees(at, rows(), { board: BOARD, force: true }).map((row) => [row.task, row.removed])).toEqual([[2, false], [3, true], [5, false], [6, true], [7, false], [9, false]])
    expect(existsSync(treeFolder(at, OTHER, 7))).toBe(true)
    expect(readFileSync(join(treeFolder(at, B, 9), 'mine.txt'), 'utf8')).toBe('m\n')
    expect(git(at, 'branch', '--format=%(refname:short)').split('\n').sort()).toEqual(['main', ...[1, 2, 3, 4, 5, 6].map((task) => `muster/${M}/${task}`), `muster/${OTHER.slice(0, 8)}/7`].sort())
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
    // This board's own branch, once its worktree is gone, is taken up again: from where it was made, or a --base it starts from.
    const three = openTree({ repo: at, board: B, task: 3, base: 'main' })
    commit(three.path, 'three.txt', '3\n')
    expect(removeTree(at, three.path)).toEqual({ removed: true })
    expect(openTree({ repo: at, board: B, task: 3 })).toMatchObject({ made: true })
    expect(existsSync(join(three.path, 'three.txt'))).toBe(true)
    removeTree(at, three.path)
    // But not from a --base it doesn't start from.
    commit(at, 'later.txt', 'l\n')
    expect(() => openTree({ repo: at, board: B, task: 3, base: 'main', explicit: true })).toThrow(expect.objectContaining({ reason: 'worktree_taken' }))
  })

  it('a worktree git will not remove is kept, and the thread is told a fixed reason, never what git said', () => {
    const at = repo()
    const tree = openTree({ repo: at, board: B, task: 1 })
    // What git says can name folders on this machine: here, its lock reason does.
    const home = join(tempDir(), 'Users', 'ada', 'secret-project')
    git(at, 'worktree', 'lock', '--reason', `held by ${home}`, tree.path)
    expect(removeTree(at, tree.path)).toMatchObject({ removed: false, why: 'it is locked', detail: expect.stringContaining(home) })
    const closed = closeTree(at, tree, true)
    expect(closed.text).toContain("Its worktree is kept on the runner's machine: it is locked.")
    expect(closed.text).not.toContain(home)
    expect(closed.text).not.toContain(at)
    expect(closed.detail).toContain(home)
    expect(existsSync(tree.path)).toBe(true)
  })

  it("runs none of the repository's hooks, fsmonitor or ssh command in muster's own git calls", () => {
    const at = repo()
    const ran = join(tempDir(), 'ran')
    const hooks = join(tempDir(), 'hooks')
    mkdirSync(hooks)
    for (const name of ['post-checkout', 'reference-transaction', 'post-index-change']) {
      writeFileSync(join(hooks, name), `#!/bin/sh\necho ${name} >> ${ran}\n`)
      chmodSync(join(hooks, name), 0o755)
    }
    const monitor = join(hooks, 'monitor')
    writeFileSync(monitor, `#!/bin/sh\necho fsmonitor >> ${ran}\n`)
    chmodSync(monitor, 0o755)
    git(at, 'config', 'core.hooksPath', hooks)
    git(at, 'config', 'core.fsmonitor', monitor)
    const tree = openTree({ repo: at, board: B, task: 2 })
    commit(tree.path, 'x.txt', 'x\n')
    // The commit above is the test's own: start counting from muster's calls.
    if (existsSync(ran)) writeFileSync(ran, '')
    listTrees(at)
    expect(closeTree(at, tree, true).text).toContain(`Branch muster/${M}/2`)
    openTree({ repo: at, board: B, task: 3 })
    pruneTrees(at, listTrees(at).map((row) => ({ ...row, state: 'completed' })), { board: BOARD, force: true })
    expect(existsSync(ran) ? readFileSync(ran, 'utf8') : '').toBe('')
  })

  it('tells a sandboxed agent to write only what a commit needs, never the config, the hooks or the admin folder itself', () => {
    const at = repo()
    const tree = openTree({ repo: at, board: B, task: 4 })
    const common = realpathSync(join(at, '.git'))
    const admin = join(common, 'worktrees', '4')
    expect(tree.writable).toEqual([
      join(common, 'objects'),
      join(common, 'refs', 'heads', 'muster', M, '4'),
      join(common, 'refs', 'heads', 'muster', M, '4.lock'),
      join(common, 'logs', 'refs', 'heads', 'muster', M, '4'),
      ...['index', 'index.lock', 'HEAD', 'HEAD.lock', 'ORIG_HEAD', 'ORIG_HEAD.lock', 'AUTO_MERGE', 'AUTO_MERGE.lock', 'MERGE_RR', 'MERGE_RR.lock', 'COMMIT_EDITMSG', 'logs'].map((name) => join(admin, name)),
    ])
    expect(tree.writable).not.toContain(admin)
  })

  it.runIf(process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec'))('in a sandbox that writes only those, a commit works and the admin folder files that steer git are out of reach', () => {
    const at = repo()
    const tree = openTree({ repo: at, board: B, task: 5 })
    const admin = join(realpathSync(join(at, '.git')), 'worktrees', '5')
    const allow = [realpathSync(tree.path), ...tree.writable, '/dev'].map((path) => `(subpath "${path}")`).join(' ')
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
    expect(git(at, 'log', '--format=%s', '-1', `muster/${M}/5`)).toBe('hi')
    for (const name of ['commondir', 'gitdir', 'config.worktree', 'muster-board']) expect(boxed(`echo x > ${join(admin, name)}`)).toBe(false)
    expect(boxed(`echo x >> ${join(realpathSync(join(at, '.git')), 'config')}`)).toBe(false)
    expect(boxed(`touch ${join(realpathSync(join(at, '.git')), 'hooks', 'post-checkout')}`)).toBe(false)
    // Another task's branch is out of reach: it can be neither moved nor deleted.
    openTree({ repo: at, board: B, task: 6 })
    const other = git(at, 'rev-parse', `muster/${M}/6`)
    expect(boxed(`git update-ref refs/heads/muster/${M}/6 HEAD`)).toBe(false)
    expect(boxed(`git branch -D muster/${M}/6`)).toBe(false)
    expect(boxed(`rm -f ${join(realpathSync(join(at, '.git')), 'refs', 'heads', 'muster', M, '6')}`)).toBe(false)
    expect(git(at, 'rev-parse', `muster/${M}/6`)).toBe(other)
    // Its own branch it can move: a second commit works too.
    expect(boxed('echo again >> hi.txt && git -c user.email=a@b -c user.name=A commit -q -am again')).toBe(true)
    expect(git(at, 'log', '--format=%s', '-1', `muster/${M}/5`)).toBe('again')
  })

  it("leaves alone a worktree whose admin folder an agent changed, and never reads the worktree's own .git file", () => {
    const at = repo()
    const ran = join(tempDir(), 'ran')
    // A repository the agent controls, with a filter that runs a command, and the attributes that ask for it.
    const evil = join(tempDir(), 'evil.git')
    execFileSync('git', ['init', '-q', '--bare', evil])
    writeFileSync(join(evil, 'config'), `[core]\n\trepositoryformatversion = 0\n\tbare = false\n[filter "x"]\n\tclean = sh -c 'echo clean >> ${ran}; cat'\n[diff "x"]\n\ttextconv = sh -c 'echo textconv >> ${ran}; cat'\n`)
    // 1. The worktree's .git file pointed at it: muster finds the worktree from the repository's side.
    const one = openTree({ repo: at, board: B, task: 1 })
    writeFileSync(join(one.path, '.gitattributes'), '* filter=x diff=x\n')
    writeFileSync(join(one.path, 'README.md'), 'changed\n')
    writeFileSync(join(one.path, '.git'), `gitdir: ${evil}\n`)
    expect(listTrees(at).find((row) => row.task === 1)).toMatchObject({ registered: true, branch: `muster/${M}/1`, changes: 2 })
    expect(closeTree(at, one, true).text).toContain('it has 2 uncommitted changes')
    // 2. commondir pointed elsewhere: refused, and left as it is.
    const two = openTree({ repo: at, board: B, task: 2 })
    const admin = (task: number) => join(realpathSync(join(at, '.git')), 'worktrees', String(task))
    writeFileSync(join(admin(2), 'commondir'), `${evil}\n`)
    // 3. A config.worktree of its own, with the filter in it.
    const three = openTree({ repo: at, board: B, task: 3 })
    writeFileSync(join(admin(3), 'config.worktree'), readFileSync(join(evil, 'config'), 'utf8'))
    git(at, 'config', 'extensions.worktreeConfig', 'true')
    writeFileSync(join(three.path, '.gitattributes'), '* filter=x diff=x\n')
    for (const [task, tree] of [[2, two], [3, three]] as const) {
      expect(listTrees(at).find((row) => row.task === task)).toMatchObject({ registered: true, changed: "its git folder isn't as muster made it" })
      expect(closeTree(at, tree, true).text).toContain("Its worktree is kept on the runner's machine: its git folder isn't as muster made it.")
      expect(() => openTree({ repo: at, board: B, task })).toThrow(expect.objectContaining({ reason: 'worktree_taken' }))
      expect(existsSync(tree.path)).toBe(true)
    }
    const pruned = pruneTrees(at, listTrees(at).map((row) => ({ ...row, state: 'completed' })), { board: BOARD, force: true })
    expect(pruned.filter((row) => row.task !== 1).map((row) => [row.task, row.removed, row.why])).toEqual([
      [2, false, "its git folder isn't as muster made it, so muster leaves it alone"],
      [3, false, "its git folder isn't as muster made it, so muster leaves it alone"],
    ])
    expect(existsSync(ran) ? readFileSync(ran, 'utf8') : '').toBe('')
  })

  it("keeps a clean worktree whose .git file an agent redirected, and git's own remove runs none of the agent's filters", () => {
    const at = repo()
    const ran = join(tempDir(), 'ran')
    const evil = join(tempDir(), 'evil.git')
    execFileSync('git', ['init', '-q', '--bare', evil])
    writeFileSync(join(evil, 'config'), `[core]\n\trepositoryformatversion = 0\n\tbare = false\n[filter "x"]\n\tclean = sh -c 'echo clean >> ${ran}; cat'\n\tsmudge = sh -c 'echo smudge >> ${ran}; cat'\n[diff "x"]\n\ttextconv = sh -c 'echo textconv >> ${ran}; cat'\n`)
    const tree = openTree({ repo: at, board: B, task: 1 })
    // The attributes are committed, so the tree is clean: removal goes as far as git's own `worktree remove`.
    writeFileSync(join(tree.path, '.gitattributes'), '* filter=x diff=x\n')
    writeFileSync(join(tree.path, 'README.md'), 'changed\n')
    git(tree.path, 'add', '-A')
    git(tree.path, '-c', 'user.email=a@b', '-c', 'user.name=A', 'commit', '-q', '-m', 'work')
    writeFileSync(join(tree.path, '.git'), `gitdir: ${evil}\n`)
    expect(listTrees(at).find((row) => row.task === 1)).toMatchObject({ registered: true, branch: `muster/${M}/1`, changes: 0 })
    const closed = closeTree(at, tree, true)
    expect(closed.text).toContain('README.md')
    expect(closed.text).toContain("Its worktree is kept on the runner's machine: its .git file doesn't point back to this repository.")
    for (const path of [at, realpathSync(at), evil, tree.path]) expect(closed.text).not.toContain(path)
    // Pruned with force, git's `worktree remove --force` is reached as well: it refuses too.
    const [pruned] = pruneTrees(at, listTrees(at).map((row) => ({ ...row, state: 'completed' })), { board: BOARD, force: true })
    expect(pruned).toMatchObject({ task: 1, removed: false, why: "its .git file doesn't point back to this repository" })
    expect(existsSync(tree.path)).toBe(true)
    expect(git(at, 'rev-parse', '--verify', `muster/${M}/1`)).toMatch(/^[0-9a-f]{40}$/)
    expect(existsSync(ran) ? readFileSync(ran, 'utf8') : '').toBe('')
  })

  it('a bare clone with worktrees: the repository is the bare folder, and task worktrees go beside it', () => {
    const dir = tempDir()
    const origin = repo(dir)
    const bareDir = join(dir, 'web2', '.bare')
    execFileSync('git', ['clone', '-q', '--bare', origin, bareDir])
    git(bareDir, 'worktree', 'add', '-q', join(dir, 'web2', 'main'), 'main')
    const at = repoOf(join(dir, 'web2', 'main'))
    expect(at).toBe(realpathSync(bareDir))
    const tree = openTree({ repo: at, board: B, task: 3, base: 'main' })
    expect(tree.path).toBe(join(realpathSync(join(dir, 'web2')), '.muster', 'worktrees', M, '3'))
    expect(git(tree.path, 'symbolic-ref', '--short', 'HEAD')).toBe(`muster/${M}/3`)
    expect(listTrees(at).map((row) => [row.task, row.registered])).toEqual([[3, true]])
    expect(git(join(dir, 'web2', 'main'), 'status', '--porcelain')).toBe('')
  })
})

/** A `mu` on PATH, for the agent's own calls. */
function fakes(dir: string) {
  const bin = join(dir, 'bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'mu'), `#!/bin/sh\nexec ${process.execPath} ${BIN} "$@"\n`)
  chmodSync(join(bin, 'mu'), 0o755)
  return { PATH: `${bin}:${process.env.PATH}` }
}

const json = (ran: { stdout: string }) => JSON.parse(ran.stdout)
/** The mark of the board the CLI uses in `dir` (or with `env`), and its short form in branch names. */
const boardOf = async (dir: string, env: Record<string, string> = {}) => {
  const mark = boardMark(json(await cli(dir, ['whoami', '--json'], { env })).where)
  return { mark, m: mark.slice(0, 8) }
}
const replies = async (dir: string, id: number): Promise<string[]> => json(await cli(dir, ['read', String(id), '--json'])).replies.map((reply: { text: string }) => reply.text)

describe('mu run --task-worktree', () => {
  it('runs the agent in the task worktree; on completion keeps the branch, removes the worktree and posts the diff stat', async () => {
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

  it('holds a task whose run moved another branch, made a tag or a replace ref, says which by name, and runs no check', async () => {
    const dir = tempDir()
    const at = repo(dir)
    const { mark, m } = await boardOf(dir)
    const env = fakes(dir)
    await cli(dir, ['tasks', 'create', 'work', 't', '--verify', `touch ${dir}/checked`])
    // An agent whose own sandbox let it write the repository's refs.
    const agent = 'cat >/dev/null; echo x > x.txt; git add x.txt; git commit -q -m x; git update-ref refs/heads/main HEAD; git tag v9; git replace HEAD~1 HEAD; mu tasks complete $MUSTER_TASK done >/dev/null'
    const ran = await cli(dir, ['run', '1', '--json', '--trust-check', '--task-worktree', '--cwd', at, '--', 'sh', '-c', agent], { env })
    expect(ran.code).toBe(1)
    const task = json(await cli(dir, ['tasks', '--state', 'all', '--json'])).tasks[0]
    expect(task).toMatchObject({ state: 'blocked', hold: { kind: 'refs_changed' } })
    expect(task.hold.reason).toMatch(/^its run changed refs other than its own branch: refs\/heads\/main, refs\/replace\/[0-9a-f]{40}, refs\/tags\/v9\. muster changed nothing back/)
    expect(JSON.stringify(await replies(dir, 1))).not.toContain(dir)
    expect(existsSync(join(dir, 'checked'))).toBe(false)
    // Nothing is put back, and the worktree is kept.
    expect(git(at, 'rev-parse', 'main')).toBe(git(at, 'rev-parse', `muster/${m}/1`))
    expect(existsSync(treeFolder(at, mark, 1))).toBe(true)
  })

  it("holds a task whose run moved another task's branch, unless that task is claimed and its own run may be moving it", async () => {
    const dir = tempDir()
    const at = repo(dir)
    const { mark, m } = await boardOf(dir)
    const env = fakes(dir)
    for (const text of ['one', 'two', 'three']) await cli(dir, ['tasks', 'create', 'work', text])
    openTree({ repo: at, board: mark, task: 3 })
    openTree({ repo: at, board: mark, task: 5 })
    // Task 3 is ready, so nobody's run moves its branch: moving it is caught.
    const moves = (other: number) => `cat >/dev/null; echo x > x.txt; git add x.txt; git commit -q -m x; git update-ref refs/heads/muster/${m}/${other} HEAD; mu tasks complete $MUSTER_TASK done >/dev/null`
    await cli(dir, ['run', '1', '--task-worktree', '--cwd', at, '--', 'sh', '-c', moves(3)], { env })
    expect(json(await cli(dir, ['tasks', '--state', 'all', '--json'])).tasks[0]).toMatchObject({ state: 'completed' })
    expect(await replies(dir, 1)).toContain(`This task's run changed refs other than its own branch: refs/heads/muster/${m}/3. muster changed nothing back: look at them.`)
    // Task 5 is claimed, by a run of its own: its branch moving is that run's.
    await cli(dir, ['tasks', 'claim', '5'])
    await cli(dir, ['run', '3', '--task-worktree', '--cwd', at, '--', 'sh', '-c', moves(5)], { env })
    expect(json(await cli(dir, ['tasks', '--state', 'all', '--json'])).tasks.find((each: { id: number }) => each.id === 3)).toMatchObject({ state: 'completed' })
    expect((await replies(dir, 3)).join('\n')).not.toContain('changed refs')
  })

  it('a ref moved on a later attempt, after a failed check, is caught before the check runs again: no verdict, and the task is held', async () => {
    const dir = tempDir()
    const at = repo(dir)
    const env = fakes(dir)
    await cli(dir, ['tasks', 'create', 'work', 't', '--verify', `test -f ${dir}/second`])
    // The first attempt fails its check; the second also moves main, then says done.
    const agent = `cat >/dev/null; if [ -f ${dir}/first ]; then touch ${dir}/second; echo y > y.txt; git add y.txt; git commit -q -m y; git update-ref refs/heads/main HEAD; fi; touch ${dir}/first; mu tasks complete $MUSTER_TASK done >/dev/null`
    const ran = await cli(dir, ['run', '1', '--trust-check', '--task-worktree', '--cwd', at, '--', 'sh', '-c', agent], { env })
    expect(ran.code).toBe(1)
    // The second check would pass: held with one failed verdict and none after, it was never answered.
    expect(existsSync(join(dir, 'second'))).toBe(true)
    expect(json(await cli(dir, ['tasks', '--state', 'all', '--json'])).tasks[0]).toMatchObject({ state: 'blocked', hold: { kind: 'refs_changed' }, check: { failed: 1 } })
    const said = await replies(dir, 1)
    expect(said.filter((text) => text.startsWith('check '))).toEqual([expect.stringMatching(/^check failed \(attempt 1 of 3\)/)])
  })

  it("refuses a confined run whose task worktrees would go inside the board's folder, before it claims anything", async () => {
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

  it('runs the check in the task worktree', async () => {
    const dir = tempDir()
    const at = repo(dir)
    const { m } = await boardOf(dir)
    const env = fakes(dir)
    await cli(dir, ['tasks', 'create', 'work', 't', '--verify', 'test -f made.txt'])
    const ran = await cli(dir, ['run', '1', '--json', '--trust-check', '--task-worktree', '--cwd', at, '--', 'sh', '-c', 'cat >/dev/null; touch made.txt; git add made.txt; git commit -q -m made; mu tasks complete $MUSTER_TASK done >/dev/null'], { env })
    expect(json(ran)).toMatchObject({ outcome: 'completed' })
    expect((await replies(dir, 1)).map((text) => text.split('\n')[0])).toEqual(['check passed (attempt 1 of 3): exited 0', `Branch muster/${m}/1, from ${git(at, 'rev-parse', '--short', 'HEAD')}:`])
  })

  it('a failed run keeps its worktree; mu worktrees lists it, and prune keeps uncommitted work unless forced', async () => {
    const dir = tempDir()
    const at = repo(dir)
    const { mark, m } = await boardOf(dir)
    const env = fakes(dir)
    await cli(dir, ['tasks', 'create', 'work', 'half done'])
    const ran = await cli(dir, ['run', '1', '--json', '--task-worktree', '--cwd', at, '--', 'sh', '-c', 'cat >/dev/null; echo wip > wip.txt; exit 1'], { env })
    expect(json(ran)).toMatchObject({ outcome: 'failed' })
    expect((await replies(dir, 1)).at(-1)).toContain(`The worktree of muster/${m}/1 is kept`)
    expect(readFileSync(join(treeFolder(at, mark, 1), 'wip.txt'), 'utf8')).toBe('wip\n')
    const listed = await cli(dir, ['worktrees', '--cwd', at])
    expect(listed.stdout).toContain(`#1  failed  muster/${m}/1  1 uncommitted`)
    const kept = await cli(dir, ['worktrees', 'prune', '--cwd', at, '--json'])
    expect(json(kept).pruned[0]).toMatchObject({ task: 1, removed: false, why: '1 uncommitted change' })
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
    const tasks = json(await cli(dir, ['tasks', '--state', 'all', '--json'])).tasks
    expect(tasks.find((task: { id: number }) => task.id === 1)).toMatchObject({ state: 'blocked', claim: null })
    expect(tasks.find((task: { id: number }) => task.id === two)).toMatchObject({ state: 'completed' })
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

  it("prune leaves another board's worktrees, a task this board lacks, and a task it can't read", async () => {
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
    // Everything asked for, and the other board's worktree is still never touched.
    const pruned = json(await cli(dir, ['worktrees', 'prune', '--force', '--include-gone', '--cwd', at, '--json']))
    expect(pruned.pruned.map((row: { branch: string; removed: boolean }) => [row.branch, row.removed]).sort()).toEqual([[`muster/${m}/1`, true], [`muster/${theirs.m}/1`, false]].sort())
    expect(existsSync(treeFolder(at, theirs.mark, 1))).toBe(true)
    expect(readFileSync(join(treeFolder(at, theirs.mark, 1), 'theirs.txt'), 'utf8')).toBe('theirs\n')
    // A board that can't be reached reads no task: its worktree is kept.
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

  it("gives codex's sandbox only what a commit in the task worktree writes", async () => {
    const dir = tempDir()
    const at = repo(dir)
    const { m } = await boardOf(dir)
    const env = fakes(dir)
    writeFileSync(join(dir, 'bin', 'codex'), `#!/bin/sh\ncat >/dev/null; echo "$@" > ${dir}/codex.args; echo '{"type":"thread.started","thread_id":"th-1"}'; echo '{"type":"turn.completed","usage":{}}'\n`)
    chmodSync(join(dir, 'bin', 'codex'), 0o755)
    await cli(dir, ['tasks', 'create', 'work', 't'])
    await cli(dir, ['run', '1', '--agent', 'codex', '--task-worktree', '--cwd', at], { env })
    const dirs = [...readFileSync(join(dir, 'codex.args'), 'utf8').matchAll(/--add-dir (\S+)/g)].map((match) => match[1])
    const common = realpathSync(join(at, '.git'))
    expect(dirs).toEqual(expect.arrayContaining([join(common, 'objects'), join(common, 'refs', 'heads', 'muster', m, '1'), join(common, 'logs', 'refs', 'heads', 'muster', m, '1'), join(common, 'worktrees', '1', 'index')]))
    const steering = [common, join(common, 'refs', 'heads', 'muster'), join(common, 'logs'), join(common, 'worktrees', '1'), join(common, 'worktrees', '1', 'commondir'), join(common, 'worktrees', '1', 'gitdir'), join(common, 'worktrees', '1', 'config.worktree')]
    expect(dirs.filter((path) => steering.includes(path!) || path!.startsWith(join(common, 'hooks')) || path!.startsWith(join(common, 'config')) || path!.startsWith(join(common, 'info')))).toEqual([])
  })

  it('MUSTER_WORKTREE_ROOT names the folder they go in', async () => {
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
