import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, join, sep } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { generic, runLocal } from '../src/index.ts'
import { findProgram, programFor } from '../src/runner/program.ts'
import { boardMark, listTrees, openTree, removeTree, repoOf } from '../src/runner/worktrees.ts'
import { cli, tempDir, WINDOWS, workFolder } from './helpers.ts'

const NAME = 'fakeagent'
const FILE = WINDOWS ? `${NAME}.exe` : NAME
// Each program leaves `<itself>.ran` beside it, so the test sees which one ran. On Windows each is a copy of node.
const ARGS = ['-e', "require('fs').writeFileSync(process.execPath + '.ran', '')"]

/** A program called `name` (`fakeagent` unless named) in `dir`, that marks that it ran. */
function program(dir: string, name = NAME): string {
  mkdirSync(dir, { recursive: true })
  const path = join(dir, WINDOWS ? `${name}.exe` : name)
  if (WINDOWS) copyFileSync(process.execPath, path)
  else writeFileSync(path, '#!/bin/sh\ncat >/dev/null\ntouch "$0.ran"\n')
  chmodSync(path, 0o755)
  return path
}

const PATH = process.env.PATH
afterEach(() => {
  process.env.PATH = PATH
})

describe('a program muster starts by name, with its cwd in the agent\'s tree', () => {
  it('is never one the tree holds: a program left there, first on PATH, is passed over for the one outside', async () => {
    const tree = tempDir()
    const planted = program(tree)
    const real = program(join(tempDir(), 'bin'))
    // `.` and an empty entry name the working folder, as the tree's own path does.
    process.env.PATH = ['.', '', tree, join(real, '..'), PATH].join(delimiter)
    const ran = await runLocal({ agent: generic(NAME, ARGS), prompt: 'go', cwd: tree, logDir: join(tempDir(), 'logs') }).done
    expect(ran.notStarted).toBeUndefined()
    expect(existsSync(`${real}.ran`)).toBe(true)
    expect(existsSync(`${planted}.ran`)).toBe(false)
  })

  it('is refused, and never started, when the only one is inside the tree', async () => {
    const tree = tempDir()
    const planted = program(join(tree, 'node_modules', '.bin'))
    process.env.PATH = [join(tree, 'node_modules', '.bin'), PATH].join(delimiter)
    const ran = await runLocal({ agent: generic(NAME, ARGS), prompt: 'go', cwd: tree, logDir: join(tempDir(), 'logs') }).done
    expect(ran).toMatchObject({ kind: 'crash', notStarted: true, refused: { kind: 'program_in_tree', message: expect.stringContaining(planted) } })
    expect(readFileSync(ran.stderrPath, 'utf8')).toContain('inside the folder the agent works in')
    expect(existsSync(`${planted}.ran`)).toBe(false)
    // Nowhere at all: not started either, as before, and it says so.
    process.env.PATH = PATH
    expect((await runLocal({ agent: generic('no-such-agent-cli'), prompt: '', cwd: tree, logDir: join(tempDir(), 'logs') }).done).refused?.kind).toBe('program_not_found')
  })

  it('mu run says so, and gives the task back, when the only claude is in the agent\'s folder', async () => {
    const dir = tempDir()
    const work = workFolder(dir)
    const bin = join(work, 'node_modules', '.bin')
    mkdirSync(bin, { recursive: true })
    const planted = join(bin, WINDOWS ? 'claude.exe' : 'claude')
    writeFileSync(planted, `#!/bin/sh\ntouch '${dir}/planted-ran'\n`)
    chmodSync(planted, 0o755)
    await cli(dir, ['tasks', 'create', 'work', 'fix it'])
    // PATH holds that folder alone, so a claude installed on this machine is never found, let alone started.
    const ran = await cli(dir, ['run', '1', '--agent', 'claude', '--cwd', work, '--json'], { env: { PATH: bin } })
    expect(ran.code).toBe(1)
    expect(JSON.parse(ran.stdout)).toMatchObject({ task: 1, outcome: 'released', refused: 'program_in_tree' })
    expect(ran.stderr).toContain('claude not started (program_in_tree)')
    expect(JSON.parse((await cli(dir, ['tasks', '--state', 'all', '--json'])).stdout).tasks[0].state).toBe('ready')
    expect(existsSync(join(dir, 'planted-ran'))).toBe(false)
  })

  it('may be named outright by an absolute path outside the tree, as MUSTER_CLAUDE does', () => {
    const tree = tempDir()
    const planted = program(tree)
    const real = program(join(tempDir(), 'bin'))
    const setting = 'MUSTER_CLAUDE'
    expect(programFor('claude', [tree], { setting, from: { MUSTER_CLAUDE: real, PATH: tree } })).toEqual({ path: real })
    expect(programFor('claude', [tree], { setting, from: { MUSTER_CLAUDE: planted } })).toMatchObject({ refused: { kind: 'program_in_tree' } })
    expect(programFor('claude', [tree], { setting, from: { MUSTER_CLAUDE: FILE } })).toMatchObject({ refused: { kind: 'program_setting_invalid' } })
    expect(programFor('claude', [tree], { setting, from: { MUSTER_CLAUDE: join(tree, 'gone') } })).toMatchObject({ refused: { kind: 'program_not_found' } })
    // Unset, it is found on PATH like any other.
    expect(programFor(NAME, [tree], { setting, from: { PATH: [tree, join(real, '..')].join(delimiter) } })).toEqual({ path: real })
  })

  it('is found only outside the tree, however the tree is spelled', () => {
    const tree = tempDir()
    const real = program(join(tempDir(), 'bin'))
    expect(findProgram(NAME, [tree], { PATH: join(real, '..') })).toEqual({ found: real })
    expect(findProgram(NAME, [join(real, '..', '..')], { PATH: join(real, '..') })).toEqual({ inside: real })
    // The tree spelled in another case, where the disk ignores case, is still the tree.
    const planted = program(tree)
    const upper = tree.toUpperCase()
    if (existsSync(upper) && upper !== tree) expect(findProgram(NAME, [tree], { PATH: upper })).toEqual({ inside: join(upper, FILE) })
    expect(findProgram(NAME, [tree], { PATH: tree })).toEqual({ inside: planted })
    // A name with a folder in it is the caller's own path, answered as given.
    expect(findProgram(`./${NAME}`, [tree], { PATH: '' })).toEqual({ found: `./${NAME}` })
  })

  // Links, which Windows makes only with a privilege.
  it.skipIf(WINDOWS)('is never found through a folder the tree holds, though its link leads out of the tree, nor named through one', () => {
    const tree = tempDir()
    const real = program(join(tempDir(), 'bin'))
    const via = join(tree, 'bin')
    symlinkSync(join(real, '..'), via)
    expect(findProgram(NAME, [tree], { PATH: via })).toEqual({ inside: join(via, NAME) })
    // Named outright through it, as MUSTER_CLAUDE could be.
    expect(findProgram(join(via, NAME), [tree], { PATH: '' })).toEqual({ inside: join(via, NAME) })
    // The folder it leads to, on PATH as itself, is outside the tree.
    expect(findProgram(NAME, [tree], { PATH: [via, join(real, '..')].join(delimiter) })).toEqual({ found: real })
  })

  it.skipIf(WINDOWS)('is never found through a chain of links that passes through the tree, nor after a `..` that follows a folder in it', () => {
    const tree = tempDir()
    // The agent's own program, in a folder of its own outside the tree, as one in $TMPDIR.
    const theirs = program(join(tempDir(), 'x'))
    // Your own PATH entry, outside the tree, links to the project's scripts, which the agent made a link to its folder. Neither
    // the entry as given nor where it ends is in the tree: the link on the way is.
    const scripts = join(tree, 'scripts')
    symlinkSync(dirname(theirs), scripts)
    const yours = join(tempDir(), 'person-bin')
    symlinkSync(scripts, yours)
    expect(findProgram(NAME, [tree], { PATH: yours })).toEqual({ inside: join(yours, NAME) })
    expect(findProgram(join(yours, NAME), [tree], { PATH: '' })).toEqual({ inside: join(yours, NAME) })
    // Named outright with a `..` after a folder in the tree, as MUSTER_CLAUDE could be: the OS follows node_modules, which the agent
    // made a link, then each `..` from where it led. Tidied, the path lies beside the tree, outside it.
    const project = join(tempDir(), 'project')
    const away = tempDir()
    mkdirSync(project)
    mkdirSync(join(away, 'a', 'b'), { recursive: true })
    program(join(away, 'tools'))
    symlinkSync(join(away, 'a', 'b'), join(project, 'node_modules'))
    const named = [project, 'node_modules', '..', '..', 'tools', NAME].join(sep)
    expect(findProgram(named, [project], { PATH: '' })).toEqual({ inside: named })
    expect(programFor('claude', [project], { setting: 'MUSTER_CLAUDE', from: { MUSTER_CLAUDE: named } })).toMatchObject({ refused: { kind: 'program_in_tree' } })
    // A folder there that isn't a link yet counts too: the agent could make it one before the program starts.
    mkdirSync(join(project, 'src'))
    program(join(project, '..', 'tools'))
    const through = [project, 'src', '..', '..', 'tools', NAME].join(sep)
    expect(findProgram(through, [project], { PATH: '' })).toEqual({ inside: through })
  })

  it("judges a PATH folder's program as it is started, tidied: a `..` after a part that isn't there is no reason to pass it over", () => {
    const tree = tempDir()
    const outside = tempDir()
    const real = program(join(outside, 'bin'))
    // The entry steps into a folder that isn't there and back out. The program starts as `<outside>/bin/<name>`, as it did before.
    expect(findProgram(NAME, [tree], { PATH: [outside, 'missing', '..', 'bin'].join(sep) })).toEqual({ found: real })
    // Spelled the same way inside the tree, it is still passed over.
    program(join(tree, 'bin'))
    expect(findProgram(NAME, [tree], { PATH: [tree, 'missing', '..', 'bin'].join(sep) })).toEqual({ inside: join(tree, 'bin', FILE) })
  })

  // Windows only: a junction needs no privilege, so the links above are checked there as junctions, as the board-folder check is.
  it.runIf(WINDOWS)('on Windows, is never found through a junction the tree holds, though it leads out of the tree, nor through a chain of them', () => {
    const tree = tempDir()
    const real = program(join(tempDir(), 'bin'))
    const via = join(tree, 'bin')
    symlinkSync(dirname(real), via, 'junction')
    expect(findProgram(NAME, [tree], { PATH: via })).toEqual({ inside: join(via, FILE) })
    expect(findProgram(join(via, FILE), [tree], { PATH: '' })).toEqual({ inside: join(via, FILE) })
    // The folder it leads to, on PATH as itself, is outside the tree.
    expect(findProgram(NAME, [tree], { PATH: [via, dirname(real)].join(delimiter) })).toEqual({ found: real })
    // Your own entry outside the tree, a junction to the one in the tree: the junction on the way is in the tree.
    const yours = join(tempDir(), 'person-bin')
    symlinkSync(via, yours, 'junction')
    expect(findProgram(NAME, [tree], { PATH: yours })).toEqual({ inside: join(yours, FILE) })
  })

  it.runIf(WINDOWS)('on Windows, takes PATHEXT\'s .exe and .com in its order, never a .cmd, and reads Path in any case', () => {
    const dir = join(tempDir(), 'bin')
    mkdirSync(dir)
    writeFileSync(join(dir, 'claude.cmd'), '@echo off\r\n')
    expect(findProgram('claude', [], { Path: dir, PATHEXT: '.CMD;.EXE' })).toBeNull()
    writeFileSync(join(dir, 'claude.exe'), '')
    writeFileSync(join(dir, 'claude.com'), '')
    expect(findProgram('claude', [], { Path: dir, PATHEXT: '.CMD;.EXE;.COM' })).toEqual({ found: join(dir, 'claude.exe') })
    expect(findProgram('claude', [], { PATH: `"${dir}"`, PATHEXT: '.COM;.EXE' })).toEqual({ found: join(dir, 'claude.com') })
  })

  it("is never a git the repository or a task's clone holds, for the git muster runs on task worktrees", () => {
    const real = programFor('git', [])
    if (!('path' in real)) throw new Error('these tests need git on PATH')
    const git = (cwd: string, ...args: string[]) => execFileSync(real.path, ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    const repo = join(tempDir(), 'web')
    mkdirSync(repo)
    git(repo, 'init', '-q', '-b', 'main')
    git(repo, '-c', 'user.email=ada@example.com', '-c', 'user.name=Ada', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'first')
    const at = repoOf(repo)
    const tree = openTree({ repo: at, board: boardMark('/boards/main.db'), task: 1, base: 'main' })
    // A git the agent left in its clone and in the repository, each first on PATH.
    const planted = [program(tree.path, 'git'), program(repo, 'git')]
    process.env.PATH = [tree.path, repo, PATH].join(delimiter)
    expect(listTrees(at).map((row) => row.task)).toEqual([1])
    // The real git read the clone's status: the planted program is the uncommitted work that keeps the clone.
    expect(removeTree(at, tree.path)).toMatchObject({ removed: false, dirty: true })
    expect(planted.filter((path) => existsSync(`${path}.ran`))).toEqual([])
    // With no git on PATH but the repository's own, muster runs none, and says why.
    process.env.PATH = repo
    expect(() => repoOf(repo)).toThrow(expect.objectContaining({ reason: 'program_in_tree' }))
    expect(planted.filter((path) => existsSync(`${path}.ran`))).toEqual([])
  })
})
