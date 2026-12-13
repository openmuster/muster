import { execFileSync, spawnSync } from 'node:child_process'
import { appendFileSync, chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import { delimiter, dirname, join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import { boardHost, claude, claudeSettings, codex, generic, runLocal, sandboxPlan, sandboxSupport, secretIn, type Agent, type SandboxPlan } from '../src/index.ts'
import { reason, tempDir, WINDOWS } from './helpers.ts'
import { agentPath, clonesOf, hostGit, liesIn, objectsOf, originsOf, refuseEmptyPath, removeHostile, watchHostile, worktreesOf } from '../src/runner/sandbox.ts'
import { openTree } from '../src/runner/worktrees.ts'

/** This machine's git, as a sandbox's planning finds it: the lookups below are given it. */
const GIT = (hostGit([]) as { git: string }).git

const base = { cwd: '/home/ada/dev/app', home: '/home/ada', path: '/usr/bin', config: '/home/ada/.config/muster', writable: ['/home/ada/board'], cache: '/tmp/c' }
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { stdio: 'pipe' })
const argsOf = (args: string[], flag: string) => args[args.indexOf(flag) + 1]

// muster's sandbox runs on macOS and Linux only: its plan, settings and watch are made from POSIX paths and modes.
describe.skipIf(WINDOWS)('claudeSettings', () => {
  it('permits only the standalone completion for this claim inside the sandbox', () => {
    const plan = sandboxPlan(base)
    const settings = claudeSettings({ ...plan, completionTask: 42 }) as any
    expect(settings.permissions.allow).toEqual(['Bash(mu tasks complete 42)'])
    expect(settings.sandbox.allowUnsandboxedCommands).toBe(false)
    expect((claudeSettings(plan) as any).permissions.allow).toBeUndefined()
    expect((claudeSettings({ ...plan, completionTask: -1 }) as any).permissions.allow).toBeUndefined()
  })

  it('writes every absolute path as //path and closes home', () => {
    const plan = sandboxPlan({ ...base, hiddenEnv: ['ANTHROPIC_API_KEY'], hosts: ['api.anthropic.com'] })
    const { sandbox } = claudeSettings(plan) as any
    expect(sandbox.filesystem.denyRead[0]).toBe('//home/ada')
    expect(sandbox.filesystem.allowRead).toContain('//home/ada/dev/app')
    expect(sandbox).toMatchObject({ enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false })
    for (const list of Object.values(sandbox.filesystem) as string[][]) for (const path of list) expect(path).toMatch(/^\/\//)
    expect(sandbox.credentials.envVars).toEqual([{ name: 'ANTHROPIC_API_KEY', mode: 'deny' }])
    expect(sandbox.network.allowedDomains).toEqual(['api.anthropic.com'])
    // What protects a secret and a locked path is in the settings, not only in the plan.
    expect(sandbox.filesystem.denyRead).toEqual(expect.arrayContaining(plan.secrets.map((path) => `/${path}`)))
    expect(sandbox.filesystem.denyWrite).toEqual(expect.arrayContaining([...plan.locked, ...plan.secrets].map((path) => `/${path}`)))
    expect(sandbox.filesystem.denyWrite.length).toBeGreaterThan(plan.secrets.length)
    const { permissions } = claudeSettings(plan) as any
    expect(permissions.deny).toEqual(expect.arrayContaining(['Read(//home/ada/.ssh)', 'Read(//home/ada/.ssh/**)', 'Read(//home/ada/.netrc)', 'Read(//home/ada/.netrc/**)']))
  })

  it("closes home's real folder too, when home is a link", () => {
    const dir = realpathSync(tempDir())
    mkdirSync(join(dir, 'real'))
    symlinkSync(join(dir, 'real'), join(dir, 'home'))
    const { sandbox } = claudeSettings(sandboxPlan({ ...base, home: join(dir, 'home'), cwd: join(dir, 'app') })) as any
    expect(sandbox.filesystem.denyRead.slice(0, 2)).toEqual([`/${join(dir, 'home')}`, `/${join(dir, 'real')}`])
  })

  it('with outside text, the instruction files are locked too; the Claude Code folder and MCP file always are', () => {
    const always = ['/home/ada/dev/app/.claude', '/home/ada/dev/app/.mcp.json']
    const outside = ['/home/ada/dev/app/CLAUDE.md', '/home/ada/dev/app/AGENTS.md']
    expect(sandboxPlan(base).locked).toEqual(expect.arrayContaining(always))
    expect(sandboxPlan(base).locked).not.toEqual(expect.arrayContaining(outside))
    const plan = sandboxPlan({ ...base, outside: true })
    expect(plan.locked).toEqual(expect.arrayContaining([...always, ...outside]))
    const { permissions } = claudeSettings(plan) as any
    for (const path of [...always, ...outside]) expect(permissions.deny).toEqual(expect.arrayContaining([`Edit(/${path})`, `Edit(/${path}/**)`]))
  })

  it('paths with spaces and quotes survive as one argument', () => {
    const sandbox = sandboxPlan({ ...base, cwd: "/tmp/a b/it's" })
    const { args } = claude.command({ permissionMode: 'sandboxed', sandbox })
    expect(JSON.parse(argsOf(args, '--settings')!)).toEqual(claudeSettings(sandbox))
    expect(argsOf(args, '--settings')).toContain("/tmp/a b/it's")
  })
})

describe('boardHost', () => {
  it("boardHost reads a served board's host and nothing for a file", () => {
    expect(boardHost('http://127.0.0.1:4100/api/board')).toEqual(['127.0.0.1'])
    expect(boardHost('https://board.example.com/api/board')).toEqual(['board.example.com'])
    expect(boardHost(undefined)).toEqual([])
    // An IPv6 address is bare in a host list, and an address that isn't a URL is the board's own error to give.
    expect(boardHost('http://[::1]:9/x')).toEqual(['::1'])
    expect(boardHost('http://muster_board:9/x')).toEqual(['muster_board'])
    expect(boardHost('not a url')).toEqual([])
  })
})

// muster's sandbox runs on macOS and Linux only: its plan, settings and watch are made from POSIX paths and modes.
describe.skipIf(WINDOWS)('sandboxPlan', () => {
  it("a worktree writes only what a commit needs of the common git folder, and its hooks and config are locked", () => {
    const dir = realpathSync(tempDir())
    const repo = join(dir, 'repo')
    mkdirSync(repo)
    git(repo, 'init', '-q')
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'x')
    const wt = join(dir, 'wt')
    git(repo, 'worktree', 'add', '-q', '-b', 'b', wt)
    const plan = sandboxPlan({ ...base, home: join(dir, 'home'), cwd: wt })
    expect(plan.locked).toEqual(expect.arrayContaining([join(repo, '.git/hooks'), join(repo, '.git/config')]))
    expect(plan.writable).not.toContain(join(repo, '.git/hooks'))
    // Only what a commit writes: another worktree's pointers and config live in the rest of the common folder.
    expect(plan.writable).not.toContain(join(repo, '.git'))
    expect(plan.writable).not.toContain(realpathSync(join(repo, '.git')))
    for (const name of ['objects', 'refs', 'reftable', 'logs']) expect(plan.writable).toContain(join(repo, '.git', name))
    expect(plan.writable).toContain(realpathSync(join(repo, '.git/worktrees/wt')))
    for (const name of ['hooks', 'config', 'config.worktree', 'info', 'modules']) expect(plan.locked).toContain(join(repo, '.git', name))
    const mine = realpathSync(join(repo, '.git/worktrees/wt'))
    for (const name of ['hooks', 'config', 'config.worktree', 'commondir', 'gitdir']) expect(plan.locked).toContain(join(mine, name))
    // The pointer file names the git folder: rewritten, the next unsandboxed git would run another folder's config.
    expect(plan.locked).toContain(join(wt, '.git'))
    expect(plan.readable).toContain(join(repo, '.git'))
    // A plain repository's own folder is inside cwd already.
    const own = sandboxPlan({ ...base, home: join(dir, 'home'), cwd: repo })
    expect(own.writable).not.toContain(join(repo, '.git'))
    expect(own.locked).toContain(join(repo, '.git/hooks'))
    expect(own.locked).not.toContain(join(repo, '.git'))
    expect(own.locked).toContain(join(repo, '.git/worktrees'))
  })

  it("the repository's other worktrees in a folder the agent writes are locked; never the main checkout, its own folder, or one that holds it", () => {
    const dir = realpathSync(tempDir())
    const board = join(dir, 'board')
    // The main checkout inside the granted folder, the run's worktree outside it, and another task's worktree inside it.
    const repo = join(board, 'repo')
    mkdirSync(repo, { recursive: true })
    git(repo, 'init', '-q')
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'x')
    const [mine, theirs] = [join(dir, 'trees', '1'), join(board, 'trees', '2')]
    git(repo, 'worktree', 'add', '-q', '-b', 'one', mine)
    git(repo, 'worktree', 'add', '-q', '-b', 'two', theirs)
    const plan = sandboxPlan({ ...base, home: join(dir, 'home'), cwd: mine, writable: [board] })
    expect(plan.locked).toContain(theirs)
    // Locked, the main checkout's .git would be too, and no commit could be made from a worktree of it.
    for (const path of [repo, mine]) expect(plan.locked).not.toContain(path)
    // Working in a folder inside a worktree: that worktree holds it.
    mkdirSync(join(theirs, 'sub'))
    expect(sandboxPlan({ ...base, home: join(dir, 'home'), cwd: join(theirs, 'sub'), writable: [board] }).locked).not.toContain(theirs)
  })

  it('a folder task worktrees go in is locked whole where the agent writes, unless the run works inside it', () => {
    const dir = realpathSync(tempDir())
    const repo = join(dir, 'repo')
    mkdirSync(repo)
    git(repo, 'init', '-q')
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'x')
    const [inRepo, inBoard, apart] = [join(repo, '.muster/worktrees'), join(dir, 'board/trees'), join(dir, 'trees')]
    const writable = [join(dir, 'board')]
    // None is there yet: locked, no worktree can be made in one, nor a link planted where muster would make one.
    const plan = sandboxPlan({ ...base, home: join(dir, 'home'), cwd: repo, writable, treeRoots: [inRepo, inBoard, apart] })
    expect(plan.locked).toEqual(expect.arrayContaining([inRepo, inBoard]))
    expect(plan.locked).not.toContain(apart)
    // Run in a task worktree in one, that folder isn't locked: the others are.
    const mine = join(inRepo, 'm', '1')
    git(repo, 'worktree', 'add', '-q', '-b', 'one', mine)
    const inside = sandboxPlan({ ...base, home: join(dir, 'home'), cwd: mine, writable, treeRoots: [inRepo, inBoard] })
    expect(inside.locked).not.toContain(inRepo)
    expect(inside.locked).toContain(inBoard)
  })

  it("a commondir that isn't there is locked on macOS and left open on Linux, and noted on both for muster to look for while the run lasts; a linked worktree's is locked on both", () => {
    const dir = realpathSync(tempDir())
    const home = join(dir, 'home')
    const repo = join(dir, 'repo')
    mkdirSync(repo)
    git(repo, 'init', '-q', '-b', 'main')
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'x')
    const plain = join(repo, '.git', 'commondir')
    // On Linux a closed path that isn't there becomes a file git inside the sandbox can't read, and every git there dies on it.
    expect(sandboxPlan({ ...base, home, cwd: repo, platform: 'linux' })).toMatchObject({ commondirs: [plain], locked: expect.not.arrayContaining([plain]) })
    expect(sandboxPlan({ ...base, home, cwd: repo, platform: 'darwin' })).toMatchObject({ commondirs: [plain], locked: expect.arrayContaining([plain]) })
    expect(existsSync(plain)).toBe(false)
    // A task's clone is a plain repository of its own.
    const tree = openTree({ repo, board: 'cd'.repeat(8), task: 1 })
    const clone = join(tree.path, '.git', 'commondir')
    expect(sandboxPlan({ ...base, home, cwd: tree.path, platform: 'linux' })).toMatchObject({ commondirs: [clone], locked: expect.not.arrayContaining([clone]) })
    expect(sandboxPlan({ ...base, home, cwd: tree.path, platform: 'darwin' })).toMatchObject({ commondirs: [clone], locked: expect.arrayContaining([clone]) })
    // A linked worktree's git folder has one, which names the common folder: locked wherever it runs. Only the common folder's is
    // looked for.
    const wt = join(dir, 'wt')
    git(repo, 'worktree', 'add', '-q', '-b', 'b', wt)
    const linked = join(realpathSync(join(repo, '.git', 'worktrees', 'wt')), 'commondir')
    for (const platform of ['darwin', 'linux'] as const) expect(sandboxPlan({ ...base, home, cwd: wt, platform }), platform).toMatchObject({ commondirs: [plain], locked: expect.arrayContaining([linked]) })
  })

  it('refuses, before any git runs, a working folder whose git folder has a commondir git never makes, and so do the lookups a run makes before its claim', () => {
    const dir = realpathSync(tempDir())
    const home = join(dir, 'home')
    const repo = join(dir, 'repo')
    mkdirSync(repo)
    git(repo, 'init', '-q', '-b', 'main')
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'x')
    const evil = join(dir, 'evil')
    git(dir, 'init', '-q', '--bare', evil)
    const unsafeAt = (file: string) => expect.objectContaining({ reason: 'commondir_unsafe', exit: 2, data: { path: file } })
    const wt = join(dir, 'wt')
    git(repo, 'worktree', 'add', '-q', '-b', 'b', wt)
    const planted = join(repo, '.git', 'commondir')
    writeFileSync(planted, `${evil}\n`)
    try {
      for (const platform of ['darwin', 'linux'] as const) {
        expect(() => sandboxPlan({ ...base, home, cwd: repo, platform })).toThrow(unsafeAt(planted))
        // From a linked worktree too: its common folder never has one.
        expect(() => sandboxPlan({ ...base, home, cwd: wt, platform })).toThrow(unsafeAt(planted))
      }
      // Each lookup throws, never reads as nothing found: that would leave folders out of the locks.
      for (const lookup of [() => worktreesOf(repo, GIT), () => clonesOf(repo, GIT), () => objectsOf(repo), () => originsOf(join(repo, 'sub'), repo, [], GIT)]) expect(lookup).toThrow(unsafeAt(planted))
    } finally {
      rmSync(planted)
    }
    // A linked worktree's own, naming another folder.
    const own = join(repo, '.git', 'worktrees', 'wt', 'commondir')
    writeFileSync(own, `${evil}\n`)
    expect(() => sandboxPlan({ ...base, home, cwd: wt })).toThrow(unsafeAt(own))
  })

  it("muster's own folder in the repository's git folder is locked, before muster makes it: its lock, and the view it brings a task's branch in through", () => {
    const dir = realpathSync(tempDir())
    const repo = join(dir, 'repo')
    mkdirSync(repo)
    git(repo, 'init', '-q')
    expect(existsSync(join(repo, '.git', 'muster'))).toBe(false)
    expect(sandboxPlan({ ...base, home: join(dir, 'home'), cwd: repo }).locked).toContain(join(repo, '.git', 'muster'))
  })

  describe("a task clone's repository, found only to add locks", () => {
    const BOARD = 'ab'.repeat(8)
    /** A repository with one commit, as its folder really is. */
    const repoIn = (dir: string, name: string) => {
      const repo = join(dir, name)
      mkdirSync(repo)
      git(repo, 'init', '-q', '-b', 'main')
      git(repo, 'commit', '-q', '--allow-empty', '-m', 'x')
      return repo
    }
    const alternatesOf = (clone: string) => join(clone, '.git', 'objects', 'info', 'alternates')

    it('is found from the folder that holds the clone, under a default root, with its alternates stripped or rewritten', () => {
      const dir = realpathSync(tempDir())
      const repo = repoIn(dir, 'repo')
      const tree = openTree({ repo, board: BOARD, task: 1 })
      expect(originsOf(tree.path, tree.path, [], GIT)).toEqual([join(repo, '.git')])
      rmSync(alternatesOf(tree.path))
      expect(originsOf(tree.path, tree.path, [], GIT)).toEqual([join(repo, '.git')])
      // Rewritten to name another repository's objects, one with a clone of its own and no record of this one: not taken.
      const other = repoIn(dir, 'other')
      openTree({ repo: other, board: BOARD, task: 2 })
      writeFileSync(alternatesOf(tree.path), `${join(other, '.git', 'objects')}\n`)
      expect(originsOf(tree.path, tree.path, [], GIT)).toEqual([join(repo, '.git')])
      // A repository that is no task's clone has none.
      expect(originsOf(repo, repo, [], GIT)).toEqual([])
    })

    it('is never one the clone could have made: a repository nested in it, its own git folder, or one in a folder the run writes, each recording it', () => {
      const dir = realpathSync(tempDir())
      const repo = repoIn(dir, 'repo')
      const board = join(dir, 'board')
      const tree = openTree({ repo, board: BOARD, task: 1 })
      const forged = (git: string) => {
        execFileSync('git', ['-C', git, 'config', `branch.muster/${BOARD.slice(0, 8)}/9.musterClone`, tree.path], { stdio: 'pipe' })
        writeFileSync(alternatesOf(tree.path), `${join(git, 'objects')}\n`)
        return originsOf(tree.path, tree.path, [board], GIT)
      }
      mkdirSync(board)
      // Each records the clone and is named by its alternates: only the repository that holds it is taken.
      expect(forged(join(repoIn(tree.path, 'nested'), '.git'))).toEqual([join(repo, '.git')])
      expect(forged(join(tree.path, '.git'))).toEqual([join(repo, '.git')])
      expect(forged(join(repoIn(board, 'planted'), '.git'))).toEqual([join(repo, '.git')])
    })

    it('is found for a bare repository with worktrees, with or without a .git file naming it', () => {
      const dir = realpathSync(tempDir())
      const source = repoIn(dir, 'source')
      const [x, bare] = [join(dir, 'x'), join(dir, 'x', '.bare')]
      git(dir, 'clone', '-q', '--bare', source, bare)
      git(bare, 'worktree', 'add', '-q', join(x, 'main'), 'main')
      const tree = openTree({ repo: bare, board: BOARD, task: 1 })
      expect(tree.path.startsWith(join(x, '.muster', 'worktrees') + '/')).toBe(true)
      // No .git in x: the folder that holds the clone is in no repository, and the alternates name it.
      expect(originsOf(tree.path, tree.path, [], GIT)).toEqual([bare])
      // With x/.git naming it, the folder that holds the clone finds it, alternates or not.
      writeFileSync(join(x, '.git'), 'gitdir: ./.bare\n')
      rmSync(alternatesOf(tree.path))
      expect(originsOf(tree.path, tree.path, [], GIT)).toEqual([bare])
    })

    it("is locked where the run writes: a confined agent can't change which objects its clone borrows, on either system", () => {
      const dir = realpathSync(tempDir())
      const repo = repoIn(dir, 'repo')
      const tree = openTree({ repo, board: BOARD, task: 1 })
      for (const platform of ['darwin', 'linux'] as const) expect(sandboxPlan({ ...base, home: join(dir, 'home'), cwd: tree.path, platform }).locked, platform).toContain(alternatesOf(tree.path))
      // A repository that borrows nothing yet: none can be added on macOS. On Linux the sandbox would put a file there git can't read,
      // and warn on every command, so it is left open: one the agent adds gains it nothing.
      const none = join(repo, '.git', 'objects', 'info', 'alternates')
      expect(existsSync(none)).toBe(false)
      expect(sandboxPlan({ ...base, home: join(dir, 'home'), cwd: repo, platform: 'darwin' }).locked).toContain(none)
      expect(sandboxPlan({ ...base, home: join(dir, 'home'), cwd: repo, platform: 'linux' }).locked).not.toContain(none)
      expect(existsSync(none)).toBe(false)
    })
  })

  it("git's own variables can't point it at another repository, and a repository it can't read is locked whole", () => {
    const dir = realpathSync(tempDir())
    const [a, b] = [join(dir, 'a'), join(dir, 'b')]
    for (const repo of [a, b]) {
      mkdirSync(repo)
      git(repo, 'init', '-q')
    }
    process.env.GIT_DIR = join(b, '.git')
    try {
      expect(sandboxPlan({ ...base, home: join(dir, 'home'), cwd: a }).locked).toContain(join(a, '.git/hooks'))
    } finally {
      delete process.env.GIT_DIR
    }
    // A .git that git can't make sense of: closed, not skipped.
    const broken = join(dir, 'broken')
    mkdirSync(join(broken, '.git'), { recursive: true })
    expect(sandboxPlan({ ...base, home: join(dir, 'home'), cwd: broken }).locked).toContain(join(broken, '.git'))
    })

  it('a .git the agent could make is locked: where cwd is no repository, or a folder inside one', () => {
    const dir = realpathSync(tempDir())
    mkdirSync(join(dir, 'none'))
    expect(sandboxPlan({ ...base, home: join(dir, 'home'), cwd: join(dir, 'none') }).locked).toContain(join(dir, 'none/.git'))
    const repo = join(dir, 'repo')
    mkdirSync(join(repo, 'sub'), { recursive: true })
    git(repo, 'init', '-q')
    expect(sandboxPlan({ ...base, home: join(dir, 'home'), cwd: join(repo, 'sub') }).locked).toContain(join(repo, 'sub/.git'))
    // The run's own is written, with its locks.
    const own = sandboxPlan({ ...base, home: join(dir, 'home'), cwd: repo })
    expect(own.locked).not.toContain(join(repo, '.git'))
  })

  it('a git folder outside cwd that is no worktree\'s is written whole, with its locks: a subfolder, a submodule, a separate git dir', () => {
    const dir = realpathSync(tempDir())
    const home = join(dir, 'home')
    const repo = join(dir, 'repo')
    mkdirSync(join(repo, 'sub'), { recursive: true })
    git(repo, 'init', '-q')
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'x')
    const lib = join(dir, 'lib')
    mkdirSync(lib)
    git(lib, 'init', '-q')
    git(lib, 'commit', '-q', '--allow-empty', '-m', 'x')
    execFileSync('git', ['-C', repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'mod'], { stdio: 'pipe', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@e', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@e' } })
    const detached = join(dir, 'detached')
    mkdirSync(detached)
    git(detached, 'init', '-q', '--separate-git-dir', join(dir, 'gitdir'))
    const layouts: [string, string, string][] = [
      ['subfolder', join(repo, 'sub'), join(repo, '.git')],
      ['submodule', join(repo, 'mod'), join(repo, '.git/modules/mod')],
      ['separate git dir', detached, join(dir, 'gitdir')],
    ]
    for (const [name, cwd, folder] of layouts) {
      const plan = sandboxPlan({ ...base, home, cwd })
      expect(plan.writable, name).toContain(realpathSync(folder))
      expect(plan.locked, name).toEqual(expect.arrayContaining([join(realpathSync(folder), 'hooks'), join(realpathSync(folder), 'config')]))
    }
  })

  it('the hooks folder git really runs is locked: core.hooksPath in the working folder, through a link, or anywhere else', () => {
    const dir = realpathSync(tempDir())
    const home = join(dir, 'home')
    const repo = join(dir, 'repo')
    mkdirSync(join(repo, '.husky/_'), { recursive: true })
    mkdirSync(join(repo, 'sub'))
    git(repo, 'init', '-q')
    // husky before v9: git runs `.husky/<hook>`.
    git(repo, 'config', 'core.hooksPath', '.husky')
    const husky = sandboxPlan({ ...base, home, cwd: repo })
    expect(husky.locked).toContain(join(repo, '.husky'))
    // git's own hooks folder stays locked, and the git folder itself stays the agent's to commit into.
    expect(husky.locked).toContain(join(repo, '.git/hooks'))
    expect(husky.locked).not.toContain(join(repo, '.git'))
    // husky v9: git runs `.husky/_/<hook>`, which runs `.husky/<hook>`, so the folder at the working folder's top that holds them is locked.
    git(repo, 'config', 'core.hooksPath', '.husky/_')
    expect(sandboxPlan({ ...base, home, cwd: repo }).locked).toEqual(expect.arrayContaining([join(repo, '.husky/_'), join(repo, '.husky')]))
    // git answers relative to the folder it runs in as that folder really is: from a subfolder, and from a link to one.
    expect(sandboxPlan({ ...base, home, cwd: join(repo, 'sub') }).locked).toContain(join(repo, '.husky/_'))
    symlinkSync(join(repo, 'sub'), join(dir, 'linked'))
    expect(sandboxPlan({ ...base, home, cwd: join(dir, 'linked') }).locked).toContain(join(repo, '.husky/_'))
    // A hooks folder that is a link is locked as it is named and as it really is.
    mkdirSync(join(repo, 'tools/hooks'), { recursive: true })
    symlinkSync(join(repo, 'tools/hooks'), join(repo, '.githooks'))
    git(repo, 'config', 'core.hooksPath', '.githooks')
    expect(sandboxPlan({ ...base, home, cwd: repo }).locked).toEqual(expect.arrayContaining([join(repo, '.githooks'), join(repo, 'tools/hooks')]))
    // An absolute path, outside the working folder: locked, and nothing at the working folder's top is.
    const shared = join(dir, 'shared-hooks')
    mkdirSync(shared)
    git(repo, 'config', 'core.hooksPath', shared)
    const absolute = sandboxPlan({ ...base, home, cwd: repo })
    expect(absolute.locked).toContain(shared)
    expect(absolute.locked).not.toContain(join(repo, '.husky'))
  })

  it('a hooks path spelled through a link to the working folder still locks the top folder that holds it', () => {
    const dir = realpathSync(tempDir())
    const repo = join(dir, 'repo')
    mkdirSync(join(repo, '.husky/_'), { recursive: true })
    git(repo, 'init', '-q')
    symlinkSync(repo, join(dir, 'alias'))
    git(repo, 'config', 'core.hooksPath', join(dir, 'alias/.husky/_'))
    expect(sandboxPlan({ ...base, home: join(dir, 'home'), cwd: repo }).locked).toEqual(expect.arrayContaining([join(repo, '.husky/_'), join(repo, '.husky')]))
  })

  it('a config file git includes from inside the working folder is locked, and so is one a conditional include names', () => {
    const dir = realpathSync(tempDir())
    const repo = join(dir, 'repo')
    mkdirSync(join(repo, 'conf'), { recursive: true })
    git(repo, 'init', '-q')
    writeFileSync(join(repo, 'conf/git.inc'), '[core]\n\tautocrlf = false\n')
    git(repo, 'config', 'include.path', '../conf/git.inc')
    // Not read on this branch, so git lists nothing from it: the name is taken from the include itself.
    git(repo, 'config', 'includeIf.onbranch:feature.path', '../conf/feature.inc')
    const shared = join(dir, 'shared.inc')
    writeFileSync(shared, '')
    git(repo, 'config', '--add', 'include.path', shared)
    const { locked } = sandboxPlan({ ...base, home: join(dir, 'home'), cwd: repo })
    expect(locked).toEqual(expect.arrayContaining([join(repo, 'conf/git.inc'), join(repo, 'conf/feature.inc')]))
    // One outside the working folder is the person's, which the agent can't write anyway.
    expect(locked).not.toContain(shared)
  })

  it('a config file git includes from a folder the run writes is locked too: the board\'s folder or the cache', () => {
    const dir = realpathSync(tempDir())
    const repo = join(dir, 'repo')
    const board = join(dir, 'board')
    const cache = join(dir, 'cache')
    for (const folder of [repo, board, cache]) mkdirSync(folder, { recursive: true })
    git(repo, 'init', '-q')
    for (const file of [join(board, 'git.inc'), join(cache, 'git.inc')]) {
      writeFileSync(file, '')
      git(repo, 'config', '--add', 'include.path', file)
    }
    const { locked } = sandboxPlan({ ...base, home: join(dir, 'home'), cwd: repo, writable: [board], cache })
    expect(locked).toEqual(expect.arrayContaining([join(board, 'git.inc'), join(cache, 'git.inc')]))
  })

  it('an include named in a file git does not read now is followed: what it names in turn is locked, and a loop ends', () => {
    const dir = realpathSync(tempDir())
    const repo = join(dir, 'repo')
    mkdirSync(join(repo, 'conf'), { recursive: true })
    git(repo, 'init', '-q', '-b', 'main')
    // On main, git reads neither: the agent can make the condition hold by switching branch.
    git(repo, 'config', 'includeIf.onbranch:feature.path', '../conf/a.inc')
    writeFileSync(join(repo, 'conf/a.inc'), '[include]\n\tpath = b.inc\n')
    writeFileSync(join(repo, 'conf/b.inc'), '[include]\n\tpath = a.inc\n\tpath = c.inc\n')
    const { locked } = sandboxPlan({ ...base, home: join(dir, 'home'), cwd: repo })
    expect(locked).toEqual(expect.arrayContaining([join(repo, 'conf/a.inc'), join(repo, 'conf/b.inc'), join(repo, 'conf/c.inc')]))
  })

  it('an include is locked where git reads it, as git expands the name: ~user/ and %(prefix)/ too', () => {
    const dir = realpathSync(tempDir())
    const repo = join(dir, 'repo')
    const board = join(dir, 'board')
    for (const folder of [repo, board]) mkdirSync(folder, { recursive: true })
    git(repo, 'init', '-q')
    // ~user/ is that user's home as the system knows it, and %(prefix)/ where git is installed: each reaches the board from there.
    const user = `~${userInfo().username}/${relative(userInfo().homedir, join(board, 'user.inc'))}`
    const prefix = execFileSync('git', ['-c', 'muster.probe=%(prefix)/', 'config', '--type=path', '--get', 'muster.probe']).toString().trim()
    git(repo, 'config', '--add', 'include.path', user)
    git(repo, 'config', '--add', 'includeIf.onbranch:feature.path', `%(prefix)/${relative(prefix, join(board, 'prefix.inc'))}`)
    const { locked } = sandboxPlan({ ...base, home: join(dir, 'home'), cwd: repo, writable: [board] })
    expect(locked).toEqual(expect.arrayContaining([join(board, 'user.inc'), join(board, 'prefix.inc')]))
  })

  it('an include marked :(optional) is locked as git reads it, as written, and as a git that drops the mark would: file there or not', () => {
    const dir = realpathSync(tempDir())
    const repo = join(dir, 'repo')
    const board = join(dir, 'board')
    for (const folder of [repo, board]) mkdirSync(folder, { recursive: true })
    git(repo, 'init', '-q')
    git(repo, 'config', 'include.path', ':(optional)../conf/x.inc')
    // Unmarked, ~user/ reaches the board's folder from that user's home.
    const user = `~${userInfo().username}`
    git(repo, 'config', '--add', 'includeIf.onbranch:feature.path', `:(optional)${user}/${relative(userInfo().homedir, join(board, 'user.inc'))}`)
    const locked = () => sandboxPlan({ ...base, home: join(dir, 'home'), cwd: repo, writable: [board] }).locked
    const forms = [
      // As git 2.55 reads it: written, in the naming file's folder. Its first folder there too, which the agent could make a link.
      join(repo, '.git/:(optional)../conf/x.inc'),
      join(repo, '.git/:(optional)..'),
      join(repo, `.git/:(optional)${user}`),
      // Unmarked, as git expands it.
      join(repo, 'conf/x.inc'),
      join(board, 'user.inc'),
    ]
    expect(locked()).toEqual(expect.arrayContaining(forms))
    // With the files there, as the agent would make them.
    for (const file of [join(repo, '.git/:(optional)../conf/x.inc'), join(repo, 'conf/x.inc'), join(board, 'user.inc')]) {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, '')
    }
    expect(locked()).toEqual(expect.arrayContaining(forms))
  })

  it("an include git can't expand stops the plan: what git would read there can't be known", () => {
    const dir = realpathSync(tempDir())
    const repo = join(dir, 'repo')
    mkdirSync(repo, { recursive: true })
    git(repo, 'init', '-q')
    // Under a condition that doesn't hold, so git itself reads the repository's config without complaint.
    git(repo, 'config', 'includeIf.onbranch:feature.path', '~no-such-user-muster/x.inc')
    expect(() => sandboxPlan({ ...base, home: join(dir, 'home'), cwd: repo })).toThrow(expect.objectContaining({ reason: 'sandbox_unavailable', message: expect.stringContaining(join(repo, '.git/config')) }))
  })

  it("a config git can't list stops the plan: an include it reads now and can't expand, includes deeper than 10, a bad line", () => {
    const dir = realpathSync(tempDir())
    /** The refusal a plan for a new repository meets once `setup` has run, as its reason and message. */
    const refusal = (name: string, setup: (repo: string) => void) => {
      const repo = join(dir, name)
      mkdirSync(join(repo, 'conf'), { recursive: true })
      git(repo, 'init', '-q')
      setup(repo)
      try {
        sandboxPlan({ ...base, home: join(dir, 'home'), cwd: repo })
        return 'planned'
      } catch (error) {
        return `${(error as { reason?: string }).reason}: ${(error as Error).message}`
      }
    }
    const refusals = [
      // Written by hand: git would refuse to read the config back to set it.
      refusal('unexpandable', (repo) => appendFileSync(join(repo, '.git/config'), '[include]\n\tpath = ~no-such-user-muster/x.inc\n')),
      refusal('deep', (repo) => {
        for (let i = 0; i < 12; i++) writeFileSync(join(repo, `conf/i${i}.inc`), `[include]\n\tpath = i${i + 1}.inc\n`)
        git(repo, 'config', 'include.path', '../conf/i0.inc')
      }),
      refusal('bad line', (repo) => {
        writeFileSync(join(repo, 'conf/git.inc'), '[core]\n\tbad line\n')
        git(repo, 'config', 'include.path', '../conf/git.inc')
      }),
    ]
    expect(refusals).toEqual([
      expect.stringMatching(/^sandbox_unavailable: .*could not expand include path '~no-such-user-muster\/x\.inc'/),
      expect.stringMatching(/^sandbox_unavailable: .*exceeded maximum include depth/),
      expect.stringMatching(/^sandbox_unavailable: .*bad config line 2/),
    ])
  })

  it('each config file is read from the working folder, not the folder mu was started in', () => {
    const dir = realpathSync(tempDir())
    const broken = join(dir, 'broken')
    mkdirSync(broken)
    git(broken, 'init', '-q')
    writeFileSync(join(broken, '.git/config'), '[core]\n\tbad line\n')
    const repo = join(dir, 'repo')
    mkdirSync(join(repo, 'conf'), { recursive: true })
    git(repo, 'init', '-q')
    git(repo, 'config', 'include.path', '../conf/git.inc')
    const plan = () => sandboxPlan({ ...base, home: join(dir, 'home'), cwd: repo })
    const before = plan().locked
    expect(before).toContain(join(repo, 'conf/git.inc'))
    // Started inside a repository git can't read: the plan for a working folder it can is the same.
    const was = process.cwd()
    process.chdir(broken)
    try {
      expect(plan().locked).toEqual(before)
    } finally {
      process.chdir(was)
    }
  })

  it('the config folder is never writable, only its claims; keys are a secret', () => {
    const plan = sandboxPlan({ ...base, writable: ['/home/ada/board', '/home/ada/.config/muster/claims'] })
    expect(plan.writable).toContain('/home/ada/.config/muster/claims')
    expect(plan.writable).not.toContain('/home/ada/.config/muster')
    expect(plan.secrets).toContain('/home/ada/.config/muster/keys')
    expect(plan.secrets).toContain('/home/ada/.ssh')
  })

  it('a symlinked dotfile is listed by its own path and by where it points', () => {
    const home = realpathSync(tempDir())
    mkdirSync(join(home, 'dotfiles'))
    writeFileSync(join(home, 'dotfiles/gitconfig'), '')
    mkdirSync(join(home, 'dotfiles/ssh'))
    symlinkSync(join(home, 'dotfiles/gitconfig'), join(home, '.gitconfig'))
    symlinkSync(join(home, 'dotfiles/ssh'), join(home, '.ssh'))
    const plan = sandboxPlan({ ...base, home, cwd: join(home, 'app') })
    expect(plan.readable).toEqual(expect.arrayContaining([join(home, '.gitconfig'), join(home, 'dotfiles/gitconfig')]))
    expect(plan.secrets).toEqual(expect.arrayContaining([join(home, '.ssh'), join(home, 'dotfiles/ssh')]))
    expect(new Set(plan.secrets).size).toBe(plan.secrets.length)
  })

  it("git's global files are readable, its credential stores never are", () => {
    const plan = sandboxPlan(base)
    expect(plan.readable).toContain('/home/ada/.config/git/ignore')
    expect(plan.readable).toContain('/home/ada/.gitconfig')
    expect(plan.readable).not.toContain('/home/ada/.config/git')
    expect(plan.secrets).toEqual(expect.arrayContaining(['/home/ada/.git-credentials', '/home/ada/.config/git/credentials']))
  })

  it("git's configured excludes file is readable, with ~ expanded", () => {
    const home = realpathSync(tempDir())
    writeFileSync(join(home, '.gitconfig'), '[core]\n\texcludesFile = ~/ignore-global\n')
    const plan = sandboxPlan({ ...base, home, cwd: join(home, 'app') })
    expect(plan.readable).toContain(join(home, 'ignore-global'))
  })

  it('a version manager\'s bin opens its install folder; any other bin opens only itself; home and secrets stay closed', () => {
    const path = ['/home/ada/.local/share/mise/installs/node/24/bin', '/home/ada/.local/bin', '/home/ada/.cargo/bin', '/home/ada/.fly/bin', '/home/ada/.nvm/versions/node/v22/bin', '/usr/bin'].join(':')
    const { readable } = sandboxPlan({ ...base, path })
    expect(readable).toContain('/home/ada/.local/share/mise/installs/node/24')
    expect(readable).toContain('/home/ada/.nvm/versions/node/v22')
    for (const own of ['/home/ada/.local/bin', '/home/ada/.cargo/bin', '/home/ada/.fly/bin']) expect(readable).toContain(own)
    for (const parent of ['/home/ada/.local', '/home/ada/.cargo', '/home/ada/.fly', '/home/ada']) expect(readable).not.toContain(parent)
    expect(readable).not.toContain('/usr/bin')
  })

  it("a PATH entry that links into a version manager's tree opens the install folder it really is, from inside home or out", () => {
    const dir = realpathSync(tempDir())
    const home = join(dir, 'home')
    // fnm: PATH holds a link per shell to the installation; npm and a global `mu` are `bin/x -> ../lib/...`.
    const install = join(home, '.local/share/fnm/node-versions/v22.22.3/installation')
    mkdirSync(join(install, 'bin'), { recursive: true })
    mkdirSync(join(install, 'lib'))
    mkdirSync(join(home, '.local/state/fnm_multishells'), { recursive: true })
    symlinkSync(install, join(home, '.local/state/fnm_multishells/1_2'))
    // On Linux fnm keeps those links in the runtime folder, outside home.
    mkdirSync(join(dir, 'run/fnm_multishells'), { recursive: true })
    symlinkSync(install, join(dir, 'run/fnm_multishells/3_4'))
    for (const entry of [join(home, '.local/state/fnm_multishells/1_2/bin'), join(dir, 'run/fnm_multishells/3_4/bin')]) {
      const { readable } = sandboxPlan({ ...base, home, cwd: join(home, 'app'), path: `${entry}:/usr/bin` })
      expect(readable, entry).toContain(install)
      // The link too: macOS follows only a link the sandbox lets it read. It names the install folder, and nothing more.
      expect(readable, entry).toContain(dirname(entry))
      for (const parent of [join(home, '.local/state/fnm_multishells'), join(home, '.local/state'), home]) expect(readable, entry).not.toContain(parent)
    }
    // A bin that is itself a link into a tree opens the install folder, never the folder the link sits in.
    mkdirSync(join(home, 'tools'))
    symlinkSync(join(install, 'bin'), join(home, 'tools/bin'))
    const linkedBin = sandboxPlan({ ...base, home, cwd: join(home, 'app'), path: join(home, 'tools/bin') }).readable
    expect(linkedBin).toContain(install)
    expect(linkedBin).not.toContain(join(home, 'tools'))
  })

  it('a PATH entry the agent can write opens nothing it links to: in the working folder, under home or not, or in a folder the run writes', () => {
    const dir = realpathSync(tempDir())
    const home = join(dir, 'home')
    const documents = join(home, 'Documents')
    mkdirSync(documents, { recursive: true })
    // A working folder outside home, with a link planted where the person's PATH looks (mise's `_.path`, direnv's `PATH_add`).
    const srv = join(dir, 'srv/repo')
    mkdirSync(srv, { recursive: true })
    symlinkSync(documents, join(srv, 'bin'))
    const away = sandboxPlan({ ...base, home, cwd: srv, path: `${join(srv, 'bin')}:/usr/bin` })
    expect(away.readable).not.toContain(documents)
    expect(away.readable).toContain(srv)
    // A working folder under home: node_modules/.bin.
    const repo = join(home, 'dev/repo')
    mkdirSync(join(repo, 'node_modules'), { recursive: true })
    symlinkSync(documents, join(repo, 'node_modules/.bin'))
    expect(sandboxPlan({ ...base, home, cwd: repo, path: join(repo, 'node_modules/.bin') }).readable).not.toContain(documents)
    // A folder the run writes, such as the board's.
    const board = join(home, 'board')
    mkdirSync(board)
    symlinkSync(documents, join(board, 'bin'))
    expect(sandboxPlan({ ...base, home, cwd: repo, writable: [board], path: join(board, 'bin') }).readable).not.toContain(documents)
  })

  it("an install folder the PATH rule opens keeps its global npmrc closed: npm config set --global keeps a registry token there", () => {
    const path = ['/home/ada/.local/share/mise/installs/node/24/bin', '/home/ada/.volta/bin', '/home/ada/.local/bin'].join(':')
    const plan = sandboxPlan({ ...base, path })
    expect(plan.readable).toContain('/home/ada/.local/share/mise/installs/node/24')
    expect(plan.secrets).toEqual(expect.arrayContaining(['/home/ada/.local/share/mise/installs/node/24/etc/npmrc', '/home/ada/.volta/etc/npmrc']))
    expect(plan.secrets).not.toContain('/home/ada/.local/etc/npmrc')
    const { sandbox, permissions } = claudeSettings(plan) as any
    expect(sandbox.filesystem.denyRead).toContain('//home/ada/.local/share/mise/installs/node/24/etc/npmrc')
    expect(permissions.deny).toEqual(expect.arrayContaining(['Read(//home/ada/.local/share/mise/installs/node/24/etc/npmrc)']))
  })

  it("volta's own installs keep their global npmrc closed too: each node, npm and yarn it keeps", () => {
    const home = join(realpathSync(tempDir()), 'home')
    const volta = join(home, '.volta')
    const prefixes = ['node/20.11.0', 'node/22.3.0', 'npm/10.8.1', 'yarn/4.1.0'].map((version) => join(volta, 'tools/image', version))
    for (const folder of [join(volta, 'bin'), ...prefixes]) mkdirSync(folder, { recursive: true })
    const plan = sandboxPlan({ ...base, home, path: join(volta, 'bin') })
    expect(plan.readable).toContain(volta)
    expect(plan.secrets).toEqual(expect.arrayContaining([join(volta, 'etc/npmrc'), ...prefixes.map((prefix) => join(prefix, 'etc/npmrc'))]))
    const { sandbox } = claudeSettings(plan) as any
    expect(sandbox.filesystem.denyRead).toContain(`/${join(prefixes[1]!, 'etc/npmrc')}`)
  })

  it("volta's bin opens volta's folder, where its shims find the tools; other shims stay closed", () => {
    const path = ['/home/ada/.volta/bin', '/home/ada/.asdf/shims', '/usr/bin'].join(':')
    const { readable } = sandboxPlan({ ...base, path })
    expect(readable).toContain('/home/ada/.volta')
    expect(readable).toContain('/home/ada/.asdf/shims')
    for (const parent of ['/home/ada/.asdf', '/home/ada']) expect(readable).not.toContain(parent)
  })

  it("mu's own package folder is readable, so the agent runs the same mu", () => {
    expect(sandboxPlan(base).readable).toContain(realpathSync(join(import.meta.dirname, '..')))
  })

  it('a path that is not written normally cannot get past the secrets', () => {
    for (const home of ['/home/ada/', '/home/ada/.', '//home/ada']) {
      const plan = sandboxPlan({ ...base, home, cwd: '/home/ada/dev/app', path: '/home/ada/./x/../.ssh/bin:/home//ada/.cargo/bin:/home/ada/.local/share/mise/installs/node/24/bin' })
      expect(plan.home).toBe('/home/ada')
      expect(plan.readable).not.toContain('/home/ada')
      expect(plan.readable).not.toContain('/home/ada/.ssh')
      expect(plan.readable).not.toContain('/home/ada/.cargo')
      expect(plan.readable).toContain('/home/ada/.local/share/mise/installs/node/24')
    }
    const odd = sandboxPlan({ ...base, cwd: '/home/ada/dev/../.ssh', writable: ['/home/ada/./.aws', '/home/ada/board'] })
    expect(odd.readable).not.toContain('/home/ada/.ssh')
    expect(odd.writable).not.toContain('/home/ada/.aws')
    expect(odd.writable).toContain('/home/ada/board')
  })

  it('a relative PATH entry opens nothing: it would mean wherever muster was started', () => {
    // Home is where the test runs, so a relative entry would resolve inside it.
    const home = dirname(process.cwd())
    expect(sandboxPlan({ ...base, home, path: '.:..:bin:~/bin:/usr/bin' }).readable).toEqual(sandboxPlan({ ...base, home, path: '/usr/bin' }).readable)
  })

  it('a path that does not exist yet is listed as where its folder really is', () => {
    const dir = realpathSync(tempDir())
    mkdirSync(join(dir, 'real'))
    symlinkSync(join(dir, 'real'), join(dir, 'link'))
    const plan = sandboxPlan({ ...base, writable: [join(dir, 'link/not/yet')] })
    expect(plan.writable).toEqual(expect.arrayContaining([join(dir, 'link/not/yet'), join(dir, 'real/not/yet')]))
  })

  it('an entry with a form in a secret is dropped in every form', () => {
    const home = realpathSync(tempDir())
    mkdirSync(join(home, 'dotfiles/ssh'), { recursive: true })
    symlinkSync(join(home, 'dotfiles/ssh'), join(home, '.ssh'))
    symlinkSync(join(home, 'dotfiles/ssh'), join(home, 'df'))
    const plan = sandboxPlan({ ...base, home, cwd: join(home, 'app'), path: `${join(home, 'df')}/bin` })
    expect(plan.readable.filter((path) => path.includes('dotfiles/ssh') || path.includes('/df'))).toEqual([])
  })

  it('a secret is never writable', () => {
    const plan = sandboxPlan({ ...base, writable: ['/home/ada/.ssh/keys', '/home/ada', '/home/ada/board'] })
    expect(plan.writable).toContain('/home/ada/board')
    expect(plan.writable).not.toContain('/home/ada/.ssh/keys')
    expect(plan.writable).not.toContain('/home/ada')
  })

  it('an entry that contains a secret is dropped from readable', () => {
    const { readable } = sandboxPlan({ ...base, cwd: '/home/ada/.ssh-old', writable: ['/home/ada/.ssh/keys', '/home/ada/board'] })
    expect(readable).not.toContain('/home/ada/.ssh/keys')
    expect(readable).toContain('/home/ada/.ssh-old')
    expect(sandboxPlan({ ...base, cwd: '/home/ada' }).readable).not.toContain('/home/ada')
  })

  it("the run's cache is writable and the environment points package managers at it", () => {
    const plan = sandboxPlan(base)
    expect(plan.writable).toContain('/tmp/c')
    expect(plan.env).toEqual({ MUSTER_SANDBOXED: '1', NODE_USE_ENV_PROXY: '1', NODE_OPTIONS: '--disable-warning=UNDICI-EHPA', npm_config_cache: '/tmp/c/npm', XDG_CACHE_HOME: '/tmp/c' })
  })

  it("claudeMd is the text of the folder's CLAUDE.md, when that is a plain file of a sensible size", () => {
    const cwd = tempDir()
    expect(sandboxPlan({ ...base, cwd }).claudeMd).toBeUndefined()
    writeFileSync(join(cwd, 'CLAUDE.md'), 'be kind')
    expect(sandboxPlan({ ...base, cwd }).claudeMd).toBe('be kind')
    writeFileSync(join(cwd, 'CLAUDE.md'), 'x'.repeat(100 * 1024 + 1))
    expect(sandboxPlan({ ...base, cwd }).claudeMd).toBeUndefined()
    // A link could carry a secret into the prompt, read from outside the sandbox.
    const linked = tempDir()
    writeFileSync(join(linked, 'secret'), 'hunter2')
    symlinkSync(join(linked, 'secret'), join(linked, 'CLAUDE.md'))
    expect(sandboxPlan({ ...base, cwd: linked }).claudeMd).toBeUndefined()
    // A hard link is a plain file too, with a second name for what may be a secret.
    const hard = tempDir()
    writeFileSync(join(hard, 'secret'), 'hunter2')
    linkSync(join(hard, 'secret'), join(hard, 'CLAUDE.md'))
    expect(sandboxPlan({ ...base, cwd: hard }).claudeMd).toBeUndefined()
  })

  it.skipIf(process.platform === 'win32')('a FIFO named CLAUDE.md gives no text, and does not wait for a writer', () => {
    const cwd = tempDir()
    expect(spawnSync('mkfifo', [join(cwd, 'CLAUDE.md')]).status).toBe(0)
    const started = Date.now()
    expect(sandboxPlan({ ...base, cwd }).claudeMd).toBeUndefined()
    expect(Date.now() - started).toBeLessThan(5000)
  })
})

// muster's sandbox runs on macOS and Linux only: its plan, settings and watch are made from POSIX paths and modes.
describe.skipIf(WINDOWS)('watchHostile', () => {
  /** Waits for `ok` to hold, for at most `ms`: a loaded machine can be slow to deliver a watch event. */
  const until = async (ok: () => boolean, ms = 20_000) => {
    for (const started = Date.now(); !ok() && Date.now() - started < ms; ) await new Promise((resolve) => setTimeout(resolve, 10))
  }

  it('says the moment one is made, each time it looks and finds it, and removes nothing: that waits for the agent to exit', async () => {
    const git = join(tempDir(), '.git')
    mkdirSync(git)
    const path = join(git, 'commondir')
    const seen: string[][] = []
    // Looked at once a minute, so only the folder's watch can see it in time.
    const stop = watchHostile([path], (found) => seen.push(found), 60_000)
    try {
      expect(seen).toEqual([])
      // macOS can drop what is written before its watch is live, so it is written again until the watch says it: still well inside the minute.
      for (const started = Date.now(); !seen.length && Date.now() - started < 20_000; ) {
        writeFileSync(path, '/elsewhere\n')
        await until(() => seen.length >= 1, 500)
      }
      expect(seen[0]).toEqual([path])
      expect(existsSync(path)).toBe(true)
    } finally {
      stop()
    }
    // Stopped, it says nothing more.
    const said = seen.length
    rmSync(path)
    writeFileSync(path, '/elsewhere\n')
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(seen).toHaveLength(said)
  }, 30_000)

  it('says one already there when it starts, a link included', () => {
    const dir = tempDir()
    mkdirSync(join(dir, '.git'))
    const path = join(dir, '.git', 'commondir')
    symlinkSync(join(dir, 'gone'), path)
    const seen: string[][] = []
    watchHostile([path], (found) => seen.push(found), 60_000)()
    expect(seen).toEqual([[path]])
  })

  it('looks every so often besides, for a folder it could not watch, or one put in its place', async () => {
    const dir = tempDir()
    const later = join(dir, 'later')
    const path = join(later, 'commondir')
    const seen: string[][] = []
    // The folder isn't there to watch when it starts: only the look every 20ms can see the file.
    const stop = watchHostile([path], (found) => seen.push(found), 20)
    try {
      mkdirSync(later)
      writeFileSync(path, '/elsewhere\n')
      await until(() => seen.length >= 1)
      expect(seen[0]).toEqual([path])
    } finally {
      stop()
    }
  }, 30_000)

  it('watches nothing when there is nothing to watch', () => {
    const seen: string[][] = []
    watchHostile([], (found) => seen.push(found))()
    expect(seen).toEqual([])
  })
})

// muster's sandbox runs on macOS and Linux only: its plan, settings and watch are made from POSIX paths and modes.
describe.skipIf(WINDOWS)('removeHostile', () => {
  it('removes each as it is, a link as a link and a folder whole, and says what it removed', () => {
    const dir = tempDir()
    const git = join(dir, '.git')
    mkdirSync(git)
    writeFileSync(join(dir, 'kept'), 'mine\n')
    const path = join(git, 'commondir')
    symlinkSync(join(dir, 'kept'), path)
    expect(removeHostile([path, join(dir, 'none')])).toEqual([{ path }])
    expect(existsSync(path)).toBe(false)
    expect(readFileSync(join(dir, 'kept'), 'utf8')).toBe('mine\n')
    // A folder, with a folder in it the agent closed.
    mkdirSync(join(path, 'deep'), { recursive: true })
    writeFileSync(join(path, 'deep', 'f'), 'x')
    chmodSync(join(path, 'deep'), 0o500)
    chmodSync(path, 0o500)
    expect(removeHostile([path])).toEqual([{ path }])
    expect(existsSync(path)).toBe(false)
  })

  it("removes one as it is first, then gives the git folder its owner's bits back through a handle that never follows a link, and drops what the agent added", () => {
    const git = join(tempDir(), '.git')
    mkdirSync(git)
    const path = join(git, 'commondir')
    // [the mode the agent left, the mode muster leaves]. Write and search alone remove it with no mode changed. Then a reading handle,
    // and, with no read bit, one that needs none: only the group's and others' read and search bits are kept.
    const cases = [[0o777, 0o777], [0o300, 0o300], [0o555, 0o755], [0o500, 0o700], [0o600, 0o700], [0o1577, 0o755], [0o100, 0o700]] as const
    for (const [left, after] of cases) {
      chmodSync(git, 0o755)
      writeFileSync(path, '/elsewhere\n')
      chmodSync(git, left)
      try {
        expect([left, removeHostile([path])]).toEqual([left, [{ path }]])
        expect([left, statSync(git).mode & 0o7777]).toEqual([left, after])
      } finally {
        chmodSync(git, 0o755)
      }
      expect(existsSync(path)).toBe(false)
    }
    // No bits at all. On Linux, the handle needs none, and it is removed. On macOS it needs the search bit, so the file is left, and
    // no git can reach it either.
    writeFileSync(path, '/elsewhere\n')
    chmodSync(git, 0o000)
    try {
      if (process.platform === 'linux') {
        expect(removeHostile([path])).toEqual([{ path }])
        expect(statSync(git).mode & 0o7777).toBe(0o700)
      } else {
        expect(removeHostile([path])).toEqual([{ path, left: `${git} has no search bit, and muster couldn't give its owner's bits back: no git can reach the file until it has one` }])
        expect(statSync(git).mode & 0o100).toBe(0)
      }
    } finally {
      chmodSync(git, 0o755)
    }
    expect(existsSync(path)).toBe(process.platform !== 'linux')
  })

  it.runIf(process.platform === 'darwin')('says git can still reach one it couldn\'t remove from a folder that keeps its search bit (here the file is flagged immutable)', () => {
    const git = join(tempDir(), '.git')
    mkdirSync(git)
    const path = join(git, 'commondir')
    writeFileSync(path, '/elsewhere\n')
    execFileSync('chflags', ['uchg', path])
    try {
      const [removed] = removeHostile([path])
      expect(removed).toEqual({ path, left: expect.stringMatching(/: git can still reach it$/) })
      // As a word: Node 22's own message here says "unlink".
      expect(removed!.left).not.toMatch(/\blink\b/)
    } finally {
      execFileSync('chflags', ['nouchg', path])
    }
  })

  it('never follows a link where a folder was expected, and gives folders back no deeper than 16, leaving what is deeper and saying so', () => {
    const dir = tempDir()
    const git = join(dir, '.git')
    const path = join(git, 'commondir')
    mkdirSync(path, { recursive: true })
    // A link in it to a closed folder elsewhere: removed as a link, and its target's mode untouched.
    const elsewhere = join(dir, 'elsewhere')
    mkdirSync(elsewhere)
    writeFileSync(join(elsewhere, 'kept'), 'mine\n')
    chmodSync(elsewhere, 0o500)
    symlinkSync(elsewhere, join(path, 'sub'))
    try {
      expect(removeHostile([path])).toEqual([{ path }])
      expect(statSync(elsewhere).mode & 0o777).toBe(0o500)
      expect(readFileSync(join(elsewhere, 'kept'), 'utf8')).toBe('mine\n')
    } finally {
      chmodSync(elsewhere, 0o755)
    }
    // 20 closed folders deep: those to depth 16 are opened, the rest left, and the run is told rather than failed.
    let deepest = path
    for (let i = 0; i < 20; i++) deepest = join(deepest, 'd')
    mkdirSync(deepest, { recursive: true })
    writeFileSync(join(deepest, 'f'), 'x')
    const levels: string[] = []
    for (let at = deepest; at !== git; at = dirname(at)) levels.push(at)
    for (const at of levels) chmodSync(at, 0o500)
    try {
      expect(removeHostile([path])).toEqual([{ path, left: expect.any(String) }])
      expect(lstatSync(path).isDirectory()).toBe(true)
    } finally {
      if (existsSync(path)) execFileSync('chmod', ['-R', 'u+rwx', path])
    }
  })

  it("removes one in a main git folder whatever its folder is named: one made with --separate-git-dir at a worktrees/<id> path", () => {
    const dir = tempDir()
    const gitDir = join(dir, 'x', 'worktrees', 'y')
    mkdirSync(dirname(gitDir), { recursive: true })
    execFileSync('git', ['init', '-q', '--separate-git-dir', gitDir, join(dir, 'work')], { stdio: 'pipe' })
    const path = join(gitDir, 'commondir')
    writeFileSync(path, '/elsewhere\n')
    expect(removeHostile([path])).toEqual([{ path }])
    expect(existsSync(path)).toBe(false)
  })

  it('never removes one through a link put in place of its folder: the folder the link names keeps the file and its mode, and why is said', () => {
    const dir = tempDir()
    for (const mode of [0o755, 0o555, 0o000]) {
      const real = join(dir, `real-${mode.toString(8)}`)
      mkdirSync(real)
      const path = join(real, 'commondir')
      writeFileSync(path, '/elsewhere\n')
      chmodSync(real, mode)
      const git = join(dir, `git-${mode.toString(8)}`)
      symlinkSync(real, git)
      const via = join(git, 'commondir')
      try {
        expect(removeHostile([via])).toEqual([{ path: via, left: expect.stringContaining('is a link, not a folder') }])
        expect(statSync(real).mode & 0o777).toBe(mode)
        chmodSync(real, 0o755)
        expect(lstatSync(path).isFile()).toBe(true)
      } finally {
        chmodSync(real, 0o755)
      }
    }
  })
})

// muster's sandbox runs on macOS and Linux only: its plan, settings and watch are made from POSIX paths and modes.
describe.skipIf(WINDOWS)('secretIn', () => {
  it('names the first secret a folder is, holds or sits inside, and none for a repository', () => {
    const home = realpathSync(tempDir())
    mkdirSync(join(home, '.config', 'gh'), { recursive: true })
    mkdirSync(join(home, 'repo'))
    expect(secretIn('/', home)).toBe(join(home, '.ssh'))
    expect(secretIn(home, home)).toBe(join(home, '.ssh'))
    expect(secretIn(join(home, '.config'), home)).toBe(join(home, '.config/gh'))
    expect(secretIn(join(home, '.ssh', 'x'), home)).toBe(join(home, '.ssh'))
    expect(secretIn(join(home, 'repo'), home)).toBeUndefined()
    expect(secretIn(join(home, 'repo'), home, join(home, 'repo', 'cfg'))).toBe(join(home, 'repo', 'cfg', 'keys'))
  })
})

describe('sandboxSupport', () => {
  const found = (bin: string) => `/usr/bin/${bin}`
  it('is ok on macOS with sandbox-exec, and on Linux with bwrap, socat and a passing probe', () => {
    expect(sandboxSupport({ platform: 'darwin' })).toMatchObject({ ok: existsSync('/usr/bin/sandbox-exec') })
    expect(sandboxSupport({ platform: 'linux', find: found, probe: () => true })).toMatchObject({ ok: true })
  })
  it('names what is missing on Linux', () => {
    const r = sandboxSupport({ platform: 'linux', find: (bin) => (bin === 'socat' ? undefined : found(bin)), probe: () => true })
    expect(r).toMatchObject({ ok: false })
    expect(r.ok === false && r.fix).toContain('socat')
    expect(r.ok === false && r.fix).toContain('sudo apt install bubblewrap socat')
  })
  it('points at AppArmor, never the sysctl, when the probe fails', () => {
    const r = sandboxSupport({ platform: 'linux', find: found, probe: () => false })
    expect(r.ok).toBe(false)
    expect(r.ok === false && r.fix).toContain('AppArmor')
    expect(r.ok === false && r.fix).not.toContain('sysctl')
  })
  // The stand-ins are found as programs on PATH, by their modes, which Windows doesn't keep.
  it.skipIf(WINDOWS)('on Linux never takes bwrap or socat from `within`, a folder the agent writes, and probes the bwrap it found by its path', () => {
    const dir = realpathSync(tempDir())
    const tree = join(dir, 'tree')
    const planted = join(tree, 'node_modules', '.bin')
    const tools = join(dir, 'tools')
    for (const folder of [planted, tools]) {
      mkdirSync(folder, { recursive: true })
      for (const name of ['bwrap', 'socat']) writeFileSync(join(folder, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    }
    const before = process.env.PATH
    process.env.PATH = [planted, tools].join(delimiter)
    try {
      const probed: string[] = []
      const probe = (bwrap: string) => probed.push(bwrap) > 0
      expect(sandboxSupport({ platform: 'linux', within: [tree], probe })).toEqual({ ok: true, detail: 'bwrap and socat' })
      expect(probed).toEqual([join(tools, 'bwrap')])
      // Found only there, one is missing.
      rmSync(join(tools, 'socat'))
      expect(sandboxSupport({ platform: 'linux', within: [tree], probe })).toMatchObject({ ok: false, detail: 'missing socat' })
      // Given the agent's PATH, found on it, and not on this process's.
      writeFileSync(join(tools, 'socat'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
      process.env.PATH = planted
      probed.length = 0
      expect(sandboxSupport({ platform: 'linux', within: [], path: tools, probe })).toEqual({ ok: true, detail: 'bwrap and socat' })
      expect(probed).toEqual([join(tools, 'bwrap')])
    } finally {
      process.env.PATH = before
    }
  })
  // Links, which Windows makes only with a privilege.
  it.skipIf(WINDOWS)("agentPath leaves out each PATH entry in a folder the agent may write, as given or through a link, and each that isn't absolute, and keeps the rest as given, in order", () => {
    const dir = realpathSync(tempDir())
    const work = join(dir, 'work')
    const bin = join(work, 'node_modules', '.bin')
    mkdirSync(bin, { recursive: true })
    const outside = join(dir, 'outside')
    mkdirSync(outside)
    // Outside, a link into the working folder; inside, a link out of it; inside, a folder not made yet.
    const into = join(dir, 'into')
    symlinkSync(bin, into)
    const out = join(work, 'out')
    symlinkSync(outside, out)
    const later = join(work, 'later', 'bin')
    const path = [bin, outside, into, 'relative', '', out, later, `${outside}/`].join(delimiter)
    // Relative and empty entries are left out too: `path_relative` refuses them first.
    expect(agentPath(path, [work, join(dir, 'board')], liesIn)).toEqual({ path: [outside, `${outside}/`].join(delimiter), left: [bin, into, 'relative', '', out, later] })
    expect(agentPath(path, [], liesIn)).toEqual({ path: [bin, outside, into, out, later, `${outside}/`].join(delimiter), left: ['relative', ''] })
    // None left, or none at all, is the system's own folders, never an empty PATH or none: an empty PATH is one empty entry.
    expect(agentPath(bin, [work], liesIn)).toEqual({ path: ['/usr/bin', '/bin'].join(delimiter), left: [bin] })
    expect(agentPath('', [work], liesIn)).toEqual({ path: ['/usr/bin', '/bin'].join(delimiter), left: [''] })
    expect(agentPath(undefined, [work], liesIn)).toEqual({ path: ['/usr/bin', '/bin'].join(delimiter), left: [] })
    // Those folders too only when the agent can't write them. Where /usr is merged, as on Ubuntu, /bin links into /usr: left out too.
    const real = realpathSync('/bin')
    expect(agentPath(bin, [work, '/usr'], liesIn)).toEqual({ path: real === '/usr' || real.startsWith('/usr/') ? '' : '/bin', left: [bin] })
  })
  it.skipIf(WINDOWS)('refuses a sandboxed agent an empty PATH, as when every folder on it, /usr/bin and /bin included, is one the agent may write', () => {
    const work = realpathSync(tempDir())
    const bin = join(work, 'node_modules', '.bin')
    // An empty PATH would search the folder a program runs in, the agent's own: never given, whichever folders leave it empty.
    const none = agentPath(bin, [work, '/usr', '/bin'], liesIn)
    expect(none).toEqual({ path: '', left: [bin] })
    let refused: unknown
    try {
      refuseEmptyPath(none)
    } catch (error) {
      refused = error
    }
    expect(refused).toMatchObject({ reason: 'sandbox_unavailable', exit: 2, hint: 'Give it a working folder, and a board, that hold neither /usr/bin nor /bin. Or run it without --sandbox.' })
    // The system's own folders, left on it, are enough.
    expect(() => refuseEmptyPath(agentPath(bin, [work], liesIn))).not.toThrow()
  })
  it('has no sandbox elsewhere', () => {
    const r = sandboxSupport({ platform: 'win32' })
    expect(r).toMatchObject({ ok: false, detail: 'no sandbox for win32' })
  })
})

// muster's sandbox runs on macOS and Linux only: its plan, settings and watch are made from POSIX paths and modes.
describe.skipIf(WINDOWS)('agents sandboxed', () => {
  it('claude runs restricted with the lean tools, its settings and acceptEdits, never the skip flag', () => {
    const sandbox = sandboxPlan(base)
    const { args } = claude.command({ permissionMode: 'sandboxed', sandbox, resume: 'abc', model: 'm' })
    expect(args).toEqual(['--print', '--output-format', 'stream-json', '--verbose', '--restricted', '--strict-mcp-config', '--disable-slash-commands', '--tools', 'Bash,Read,Edit,Write,Grep,Glob', '--resume', 'abc', '--model', 'm', '--settings', JSON.stringify(claudeSettings(sandbox)), '--permission-mode', 'acceptEdits'])
    expect(args).not.toContain('--setting-sources')
    expect(args).not.toContain('--dangerously-skip-permissions')
    expect(args.join(' ')).not.toContain('WebFetch')
    // Even a request for the full setup stays lean: that is refused upstream.
    expect(claude.command({ permissionMode: 'sandboxed', sandbox, full: true }).args).toContain('--tools')
    // The text, never a path: Claude Code would read the path from outside the sandbox.
    const withMd: SandboxPlan = { ...sandbox, claudeMd: '# rules' }
    const last = claude.command({ permissionMode: 'sandboxed', sandbox: withMd }).args
    expect(last.slice(-2)).toEqual(['--append-system-prompt', '# rules'])
    expect(last).not.toContain('--append-system-prompt-file')
  })
  it("claude names each shims folder under home on PATH, which its sandbox can't follow; codex, which reads home, names none", () => {
    const path = ['/home/ada/.asdf/shims', '/home/ada/.local/share/mise/shims', '/opt/tools/shims', '/home/ada/.volta/bin', '/usr/bin'].join(':')
    expect(claude.sandboxNotes?.({ hosts: [], path, home: '/home/ada' })).toEqual([
      "note     /home/ada/.asdf/shims holds shims the sandbox can't follow: tools from it may not run",
      "note     /home/ada/.local/share/mise/shims holds shims the sandbox can't follow: tools from it may not run",
    ])
    expect(claude.sandboxNotes?.({ hosts: [], path: '/usr/bin', home: '/home/ada' })).toEqual([])
    expect(codex.sandboxNotes?.({ hosts: [], path, home: '/home/ada' }).join('\n')).not.toContain('shims')
  })
  it('codex sandboxed is codex safe', () => {
    const sandbox = sandboxPlan(base)
    expect(codex.command({ permissionMode: 'sandboxed', sandbox, writable: ['/b'] })).toEqual(codex.command({ permissionMode: 'safe', writable: ['/b'] }))
  })
})

// muster's sandbox runs on macOS and Linux only: its plan, settings and watch are made from POSIX paths and modes.
describe.skipIf(WINDOWS)('runLocal', () => {
  const printEnv: Agent = { ...claude, command: () => ({ bin: 'sh', args: ['-c', 'env'] }) }
  const envOf = async (options: { env?: Record<string, string>; mode?: 'sandboxed' | 'safe' }) => {
    const dir = tempDir()
    // The agent's PATH, which sh is found on.
    const sandbox = sandboxPlan({ ...base, path: process.env.PATH ?? '', cache: join(dir, 'cache') })
    const run = await runLocal({ agent: printEnv, prompt: '', cwd: dir, logDir: join(dir, 'log'), permissionMode: options.mode ?? 'sandboxed', sandbox, ...(options.env ? { env: options.env } : {}) }).done
    return readFileSync(run.stdoutPath, 'utf8')
  }

  it("gives a sandboxed agent the plan's environment", async () => {
    const out = await envOf({})
    expect(out).toContain('MUSTER_SANDBOXED=1')
    expect(out).toMatch(/npm_config_cache=.*\/cache\/npm/)
  })

  it('gives a run that is not sandboxed nothing from the plan', async () => {
    const out = await envOf({ mode: 'safe' })
    expect(out).not.toContain('MUSTER_SANDBOXED')
    expect(out).not.toContain('GIT_CONFIG_KEY')
  })

  it.each([
    ['1', ['1', '2'], '3'],
    ['3', ['3', '4'], '5'],
    ['abc', ['0', '1'], '2'],
    [undefined, ['0', '1'], '2'],
  ])('turns signing off after the count in the environment (%s)', async (count, [first, second], total) => {
    const out = await envOf(count ? { env: { GIT_CONFIG_COUNT: count } } : {})
    expect(out).toContain(`GIT_CONFIG_KEY_${first}=commit.gpgsign\n`)
    expect(out).toContain(`GIT_CONFIG_VALUE_${first}=false\n`)
    expect(out).toContain(`GIT_CONFIG_KEY_${second}=tag.gpgsign\n`)
    expect(out).toContain(`GIT_CONFIG_VALUE_${second}=false\n`)
    expect(out).toContain(`GIT_CONFIG_COUNT=${total}\n`)
  })

  it("refuses a sandboxed run of an agent muster can't confine, or with no plan, before it writes anything", async () => {
    const dir = tempDir()
    const logDir = join(dir, 'log')
    const plan = sandboxPlan(base)
    expect(await reason(Promise.resolve().then(() => runLocal({ agent: generic('true'), prompt: '', cwd: dir, logDir, permissionMode: 'sandboxed', sandbox: plan })))).toBe('sandbox_unsupported')
    expect(await reason(Promise.resolve().then(() => runLocal({ agent: claude, prompt: '', cwd: dir, logDir, permissionMode: 'sandboxed' })))).toBe('sandbox_unsupported')
    expect(existsSync(logDir)).toBe(false)
  })
})
