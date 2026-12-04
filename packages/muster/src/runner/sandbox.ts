import { execFileSync, spawnSync } from 'node:child_process'
import { accessSync, constants, existsSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

export type SandboxSupport = { ok: true; detail: string } | { ok: false; detail: string; fix: string }

/** What bwrap is asked to do to find out whether this machine lets it: a read-only root and no network. */
export const SANDBOX_PROBE: readonly string[] = ['--ro-bind', '/', '/', '--unshare-net', 'true']

/** The oldest Claude Code whose sandbox settings behave as this file writes them. */
export const CLAUDE_FLOOR = '2.1.336'

/** What an agent must never read, relative to the home folder: credentials of the person, not of the project. */
export const SECRET_PATHS: readonly string[] = ['.ssh', '.aws', '.gnupg', '.netrc', '.npmrc', '.docker/config.json', '.config/gh', '.kube', '.claude/.credentials.json', '.git-credentials', '.config/git/credentials', '.cargo/credentials.toml']

const onPath = (bin: string): string | undefined => {
  for (const dir of (process.env.PATH ?? '').split(':')) {
    if (!dir) continue
    try {
      accessSync(join(dir, bin), constants.X_OK)
      return join(dir, bin)
    } catch {
      // Not in this folder.
    }
  }
  return undefined
}

/** Whether this machine can sandbox a run, and if not, what the person can do about it. */
export function sandboxSupport(options: { platform?: NodeJS.Platform; find?: (bin: string) => string | undefined; probe?: (bwrap: string) => boolean } = {}): SandboxSupport {
  const platform = options.platform ?? process.platform
  if (platform === 'darwin') {
    return existsSync('/usr/bin/sandbox-exec') ? { ok: true, detail: 'sandbox-exec' } : { ok: false, detail: 'no sandbox-exec', fix: 'Run on a Mac that has /usr/bin/sandbox-exec, or on Linux.' }
  }
  if (platform === 'linux') {
    const find = options.find ?? onPath
    const bwrap = find('bwrap')
    const missing = ['bwrap', 'socat'].filter((bin) => !find(bin))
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
  home: string
  cwd: string
  /** Folders the agent may write. */
  writable: string[]
  /** Paths inside home the agent may read. Everything else under home is closed. */
  readable: string[]
  /** Paths inside a writable folder that stay read-only: what would run outside the sandbox later. */
  locked: string[]
  /** Never read, never written. */
  secrets: string[]
  /** The hosts the agent may reach. */
  hosts: string[]
  /** Variables of the agent's environment it may not read. */
  hiddenEnv: string[]
  /** Added to the agent's environment. */
  env: Record<string, string>
  /** The folder's CLAUDE.md, handed over by path when it is outside the writable folders. */
  claudeMd?: string
}

/** A path as given and as it really is: dotfiles are often links into a dotfiles folder, and the sandbox checks both. */
const real = (path: string): string[] => {
  try {
    const target = realpathSync(path)
    return target === path ? [path] : [path, target]
  } catch {
    return [path]
  }
}
const both = (paths: string[]): string[] => [...new Set(paths.flatMap(real))]

/** Whether `path` is `of` or lies inside it, by path segment. */
const within = (path: string, of: string) => path === of || path.startsWith(of.endsWith('/') ? of : `${of}/`)

const gitOut = (args: string[], env?: NodeJS.ProcessEnv): string[] | undefined => {
  try {
    return execFileSync('git', args, { stdio: ['ignore', 'pipe', 'ignore'], ...(env ? { env } : {}) }).toString().split('\n').map((line) => line.trim()).filter(Boolean)
  } catch {
    return undefined
  }
}

/** Everything a sandboxed run is allowed and denied, worked out once from where it runs. */
export function sandboxPlan(options: { cwd: string; home: string; path: string; config: string; writable: string[]; cache: string; env?: Record<string, string | undefined>; hosts?: string[]; hiddenEnv?: string[]; outside?: boolean }): SandboxPlan {
  const { cwd, home, cache } = options
  const gitDirs = gitOut(['-C', cwd, 'rev-parse', '--absolute-git-dir', '--git-common-dir'])?.map((dir) => resolve(cwd, dir)) ?? []
  const commonDir = gitDirs[1]
  const folders = [...new Set(gitDirs)]
  const writable = [...options.writable, cache, ...(commonDir && !within(commonDir, cwd) ? [commonDir] : [])]
  const locked = folders.flatMap((repo) => [join(repo, 'hooks'), join(repo, 'config')])
  if (options.outside) locked.push(join(cwd, 'CLAUDE.md'), join(cwd, 'AGENTS.md'), join(cwd, '.claude'), join(cwd, '.mcp.json'))
  const secrets = both([...SECRET_PATHS.map((path) => join(home, path)), join(options.config, 'keys')])

  // Git's own global files: the folder they sit in also holds the credential store, so only the files are opened.
  const global = gitOut(['config', '--global', '--get', 'core.excludesFile'], { ...process.env, HOME: home })?.[0]
  const excludes = global ? [global.startsWith('~/') ? join(home, global.slice(2)) : global] : []
  const git = [join(home, '.gitconfig'), join(home, '.config/git/config'), join(home, '.config/git/ignore'), join(home, '.config/git/attributes'), ...excludes]

  // allowRead beats denyRead, so nothing that is or holds a secret, or sits inside one, may be listed below.
  // A toolchain on PATH needs its siblings (npm finds its lib beside bin), unless the parent is a place that holds more than tools.
  const tools = options.path
    .split(':')
    .filter((dir) => dir.startsWith(`${home}/`))
    .map((dir) => {
      const parent = dirname(dir)
      const broad = parent === home || parent === join(home, '.local') || secrets.some((secret) => within(secret, parent))
      return basename(dir) === 'bin' && !broad ? parent : dir
    })

  const readable = both([cwd, ...writable, ...folders, ...git, ...tools]).filter((path) => !secrets.some((secret) => within(secret, path) || within(path, secret)))
  const n = Number(options.env?.GIT_CONFIG_COUNT ?? 0)
  return {
    home,
    cwd,
    writable: both(writable),
    readable,
    locked: both(locked),
    secrets,
    hosts: options.hosts ?? [],
    hiddenEnv: options.hiddenEnv ?? [],
    env: {
      MUSTER_SANDBOXED: '1',
      NODE_USE_ENV_PROXY: '1',
      npm_config_cache: join(cache, 'npm'),
      XDG_CACHE_HOME: cache,
      // Signing wants a key or an agent the sandbox can't reach: a run's commits are signed, if at all, by whoever merges them.
      [`GIT_CONFIG_KEY_${n}`]: 'commit.gpgsign',
      [`GIT_CONFIG_VALUE_${n}`]: 'false',
      [`GIT_CONFIG_KEY_${n + 1}`]: 'tag.gpgsign',
      [`GIT_CONFIG_VALUE_${n + 1}`]: 'false',
      GIT_CONFIG_COUNT: String(n + 2),
    },
    ...(existsSync(join(cwd, 'CLAUDE.md')) ? { claudeMd: join(cwd, 'CLAUDE.md') } : {}),
  }
}

/** Claude Code's `--settings` for a plan. Its paths start with `//` when they are absolute: one slash means relative to the settings file. */
export function claudeSettings(plan: SandboxPlan): Record<string, unknown> {
  const abs = (path: string) => `/${path}`
  return {
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: true,
      filesystem: {
        allowWrite: plan.writable.map(abs),
        denyWrite: plan.locked.map(abs),
        denyRead: [plan.home, ...plan.secrets].map(abs),
        allowRead: plan.readable.map(abs),
      },
      network: { allowedDomains: plan.hosts },
      // Objects: a bare name fails Claude Code's validation and the run refuses to start.
      credentials: { envVars: plan.hiddenEnv.map((name) => ({ name, mode: 'deny' })) },
    },
    permissions: { deny: [...plan.secrets.map((path) => `Read(${abs(path)}/**)`), ...plan.locked.flatMap((path) => [`Edit(${abs(path)})`, `Edit(${abs(path)}/**)`])] },
  }
}
