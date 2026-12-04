import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { claude, claudeSettings, codex, runLocal, sandboxPlan, sandboxSupport, type Agent, type SandboxPlan } from '../src/index.ts'
import { tempDir } from './helpers.ts'

const base = { cwd: '/home/ada/dev/app', home: '/home/ada', path: '/usr/bin', config: '/home/ada/.config/muster', writable: ['/home/ada/board'], cache: '/tmp/c' }
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { stdio: 'pipe' })
const argsOf = (args: string[], flag: string) => args[args.indexOf(flag) + 1]

describe('claudeSettings', () => {
  it('writes every absolute path as //path and closes home', () => {
    const plan = sandboxPlan({ ...base, hiddenEnv: ['ANTHROPIC_API_KEY'], hosts: ['api.anthropic.com'] })
    const { sandbox } = claudeSettings(plan) as any
    expect(sandbox.filesystem.denyRead[0]).toBe('//home/ada')
    expect(sandbox.filesystem.allowRead).toContain('//home/ada/dev/app')
    expect(sandbox).toMatchObject({ enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false })
    for (const list of Object.values(sandbox.filesystem) as string[][]) for (const path of list) expect(path).toMatch(/^\/\//)
    expect(sandbox.credentials.envVars).toEqual([{ name: 'ANTHROPIC_API_KEY', mode: 'deny' }])
    expect(sandbox.network.allowedDomains).toEqual(['api.anthropic.com'])
  })

  it('with outside text, the instruction files are locked too', () => {
    const plan = sandboxPlan({ ...base, outside: true })
    const locked = ['/home/ada/dev/app/CLAUDE.md', '/home/ada/dev/app/AGENTS.md', '/home/ada/dev/app/.claude', '/home/ada/dev/app/.mcp.json']
    expect(plan.locked).toEqual(expect.arrayContaining(locked))
    const { permissions } = claudeSettings(plan) as any
    for (const path of locked) expect(permissions.deny).toEqual(expect.arrayContaining([`Edit(/${path})`, `Edit(/${path}/**)`]))
    expect(sandboxPlan(base).locked).not.toContain('/home/ada/dev/app/CLAUDE.md')
  })

  it('paths with spaces and quotes survive as one argument', () => {
    const sandbox = sandboxPlan({ ...base, cwd: "/tmp/a b/it's" })
    const { args } = claude.command({ permissionMode: 'sandboxed', sandbox })
    expect(JSON.parse(argsOf(args, '--settings')!)).toEqual(claudeSettings(sandbox))
    expect(argsOf(args, '--settings')).toContain("/tmp/a b/it's")
  })
})

describe('sandboxPlan', () => {
  it("a worktree's common git folder is writable and its hooks and config are not", () => {
    const dir = realpathSync(tempDir())
    const repo = join(dir, 'repo')
    mkdirSync(repo)
    git(repo, 'init', '-q')
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'x')
    const wt = join(dir, 'wt')
    git(repo, 'worktree', 'add', '-q', '-b', 'b', wt)
    const plan = sandboxPlan({ ...base, home: join(dir, 'home'), cwd: wt })
    expect(plan.writable).toContain(realpathSync(join(repo, '.git')))
    expect(plan.locked).toEqual(expect.arrayContaining([join(repo, '.git/hooks'), join(repo, '.git/config')]))
    expect(plan.writable).not.toContain(join(repo, '.git/hooks'))
    expect(plan.readable).toContain(join(repo, '.git'))
    // A plain repository's own folder is inside cwd already.
    const own = sandboxPlan({ ...base, home: join(dir, 'home'), cwd: repo })
    expect(own.writable).not.toContain(join(repo, '.git'))
    expect(own.locked).toContain(join(repo, '.git/hooks'))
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

  it('toolchains on PATH under home are readable, home and secrets are not', () => {
    const path = ['/home/ada/.local/share/mise/installs/node/24/bin', '/home/ada/.local/bin', '/home/ada/.cargo/bin', '/usr/bin'].join(':')
    const { readable } = sandboxPlan({ ...base, path })
    expect(readable).toContain('/home/ada/.local/share/mise/installs/node/24')
    expect(readable).toContain('/home/ada/.local/bin')
    expect(readable).not.toContain('/home/ada/.local')
    expect(readable).toContain('/home/ada/.cargo/bin')
    expect(readable).not.toContain('/home/ada/.cargo')
    expect(readable).not.toContain('/home/ada')
    expect(readable).not.toContain('/usr/bin')
  })

  it('an entry that contains a secret is dropped from readable', () => {
    const { readable } = sandboxPlan({ ...base, cwd: '/home/ada/.ssh-old', writable: ['/home/ada/.ssh/keys', '/home/ada/board'] })
    expect(readable).not.toContain('/home/ada/.ssh/keys')
    expect(readable).toContain('/home/ada/.ssh-old')
    expect(sandboxPlan({ ...base, cwd: '/home/ada' }).readable).not.toContain('/home/ada')
  })

  it("the run's cache is writable and the environment points package managers at it, with signing off", () => {
    const plan = sandboxPlan({ ...base, env: { GIT_CONFIG_COUNT: '1' } })
    expect(plan.writable).toContain('/tmp/c')
    expect(plan.env).toMatchObject({
      MUSTER_SANDBOXED: '1',
      NODE_USE_ENV_PROXY: '1',
      npm_config_cache: '/tmp/c/npm',
      XDG_CACHE_HOME: '/tmp/c',
      GIT_CONFIG_COUNT: '3',
      GIT_CONFIG_KEY_1: 'commit.gpgsign',
      GIT_CONFIG_VALUE_1: 'false',
      GIT_CONFIG_KEY_2: 'tag.gpgsign',
      GIT_CONFIG_VALUE_2: 'false',
    })
    expect(sandboxPlan(base).env).toMatchObject({ GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'commit.gpgsign', GIT_CONFIG_KEY_1: 'tag.gpgsign' })
  })

  it("claudeMd is the folder's CLAUDE.md when there is one", () => {
    const cwd = tempDir()
    expect(sandboxPlan({ ...base, cwd }).claudeMd).toBeUndefined()
    writeFileSync(join(cwd, 'CLAUDE.md'), 'x')
    expect(sandboxPlan({ ...base, cwd }).claudeMd).toBe(join(cwd, 'CLAUDE.md'))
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
  it('has no sandbox elsewhere', () => {
    const r = sandboxSupport({ platform: 'win32' })
    expect(r).toMatchObject({ ok: false, detail: 'no sandbox for win32' })
  })
})

describe('agents sandboxed', () => {
  it('claude runs restricted with the lean tools, its settings and acceptEdits, never the skip flag', () => {
    const sandbox = sandboxPlan(base)
    const { args } = claude.command({ permissionMode: 'sandboxed', sandbox, resume: 'abc', model: 'm' })
    expect(args).toContain('--restricted')
    expect(args).toContain('--strict-mcp-config')
    expect(argsOf(args, '--tools')).toBe('Bash,Read,Edit,Write,Grep,Glob')
    expect(argsOf(args, '--permission-mode')).toBe('acceptEdits')
    expect(args).not.toContain('--setting-sources')
    expect(args).not.toContain('--dangerously-skip-permissions')
    expect(args.join(' ')).not.toContain('WebFetch')
    expect(args).not.toContain('--append-system-prompt-file')
    expect(args.slice(args.indexOf('--resume'), args.indexOf('--resume') + 4)).toEqual(['--resume', 'abc', '--model', 'm'])
    // Even a request for the full setup stays lean: that is refused upstream.
    expect(claude.command({ permissionMode: 'sandboxed', sandbox, full: true }).args).toContain('--tools')
    const withMd: SandboxPlan = { ...sandbox, claudeMd: '/x/CLAUDE.md' }
    expect(claude.command({ permissionMode: 'sandboxed', sandbox: withMd }).args.slice(-2)).toEqual(['--append-system-prompt-file', '/x/CLAUDE.md'])
  })
  it('codex sandboxed is codex safe', () => {
    const sandbox = sandboxPlan(base)
    expect(codex.command({ permissionMode: 'sandboxed', sandbox, writable: ['/b'] })).toEqual(codex.command({ permissionMode: 'safe', writable: ['/b'] }))
  })
})

describe('runLocal', () => {
  it("gives a sandboxed agent the plan's environment", async () => {
    const dir = tempDir()
    const agent: Agent = { ...claude, command: () => ({ bin: 'sh', args: ['-c', 'env'] }) }
    const run = await runLocal({ agent, prompt: '', cwd: dir, logDir: join(dir, 'log'), permissionMode: 'sandboxed', sandbox: sandboxPlan({ ...base, cache: join(dir, 'cache') }) }).done
    const out = readFileSync(run.stdoutPath, 'utf8')
    expect(out).toContain('MUSTER_SANDBOXED=1')
    expect(out).toContain(`npm_config_cache=${join(dir, 'cache', 'npm')}`)
  })
})
