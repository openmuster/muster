import { createHash, randomBytes } from 'node:crypto'
import type { Agent, PermissionMode } from './agents.ts'
import { Failure } from '../failure.ts'
import { secureUrl } from '../backend/http.ts'
import { gitRules, githubRepo } from './github.ts'
import { PLACEHOLDER, boardPolicy } from './policy.ts'

/** What a cloud runner needs to start an agent on a task somewhere that isn't this machine. */
export type CloudRequest = {
  task: number
  agent: Agent
  prompt: string
  /** The board, at a URL the sandbox can reach, and a token held to this agent's profile and channels. */
  board: { url: string; token: string }
  /** The repository to work in, as a clone URL. Its credential is the platform's to add, not ours to pass. */
  repo?: string
  /** A sandboxed run is a local one: a cloud sandbox is its own. */
  permissionMode?: Exclude<PermissionMode, 'sandboxed'>
  /** The key for the agent's model provider. It is added to requests to that provider's host on the way out, and never enters the sandbox. */
  model?: { key: string }
  /** More for the sandbox's environment: settings, never secrets. */
  env?: Record<string, string>
  /** Commands that prepare the sandbox before the agent starts, such as installing the agent's CLI. */
  setup?: string[][]
  /** Install the repository's dependencies from its lockfile, with no install scripts, before the agent starts. */
  install?: boolean
  /** A GitHub token for the repository: added to its git routes while it is cloned, before anything of it runs, and never after. */
  github?: { token: string }
  /**
   * The branch to check out instead of the default one, and the commit it was at when this side looked: a task
   * worked before carries on from where its last round left it. A checkout that isn't at `sha` is refused.
   */
  ref?: { branch: string; sha: string }
  timeoutMs?: number
  /** Stay with the run until its agent exits and keep the sandbox to be read after (`--push`): a runner that returns at once otherwise does so. */
  attach?: boolean
}

export type CloudRun = {
  id: string
  /** Closes the run's way out and removes what is left of it. */
  stop(): Promise<void>
  /**
   * Resolves when what runs in the sandbox exits, with its exit code. It can reject on a dropped
   * connection while the run goes on, so it may be asked again. Absent where the platform can't tell.
   */
  wait?(): Promise<{ exitCode: number | null }>
  /** How the repository's dependencies were installed, when asked: `pnpm`, `npm`, `yarn` or `bun`, `none` without a lockfile, or `failed (exit n)`. */
  installed?: string
  /** Where the repository's checkout started: its commit and branch. */
  checkout?: { sha: string; branch: string }
  /** Runs one command in the sandbox, in the checkout when there is one, and waits for it. */
  exec?(command: { cmd: string; args: string[]; env?: Record<string, string> }): Promise<{ exitCode: number | null; stdout: string }>
  /** A file in the sandbox, read no further than `max` bytes: null when there is none, or it is bigger. */
  readFile?(path: string, max: number): Promise<Buffer | null>
  /** Closes the sandbox's way out: no host is reached from it after. What a runner does besides, to end what was left running, is its own. */
  close?(): Promise<void>
}

/** Starts agents in sandboxes. `local` isn't one of these: it has no network between the agent and the board. */
export type CloudRunner = { name: string; start(request: CloudRequest): Promise<CloudRun> }

/** Vercel's own network policy, as `@vercel/sandbox` 4 takes it: a path is a matcher object, and a rule can answer a request itself. */
export type VercelRule = { match?: { path?: { regex: string }; method?: string[] }; transform: { headers: Record<string, string> }[] } | { response: { statusCode: number } }
export type VercelPolicy = { allow: Record<string, VercelRule[]> }

/** A Vercel access token with the team and project it is for. The SDK takes these only as arguments, never from the environment. */
export type VercelCredentials = { token: string; teamId: string; projectId: string }

/** A command as the SDK hands it back: finished, with its output to read, or detached, to wait on. */
type Finished = {
  exitCode?: number | null
  stdout?(): Promise<string>
  logs?(): AsyncIterable<{ stream: string; data: string }> & { close?(): void }
  wait?(): Promise<{ exitCode: number | null }>
}

/** The most of a command's output this side reads: what runs in a sandbox decides how much it prints. */
const OUTPUT_MAX = 64 * 1024

/** A finished command's stdout, read no further than `OUTPUT_MAX`. */
async function stdoutOf(done: Finished | void): Promise<string> {
  if (!done) return ''
  if (typeof done.logs === 'function') {
    const lines = done.logs()
    let out = ''
    try {
      for await (const line of lines) {
        if (line.stream !== 'stdout') continue
        out += line.data
        if (out.length >= OUTPUT_MAX) break
      }
    } finally {
      lines.close?.()
    }
    return out.slice(0, OUTPUT_MAX)
  }
  return typeof done.stdout === 'function' ? String(await done.stdout()).slice(0, OUTPUT_MAX) : ''
}

/** A commit's full ID and a branch's name, as git would never read them as an option. */
export const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/
/** A branch a pull request can be opened against: a detached checkout's `HEAD` is not one. */
export const BRANCH = /^(?!-)(?!HEAD$)(?!.*\.\.)[A-Za-z0-9._/-]{1,200}$/

/** A sandbox as the SDK hands it back. */
export type VercelMade = {
  sandboxId?: string
  name?: string
  /** A finished command has its `exitCode`; a detached one can be waited on. Older stand-ins return nothing. */
  runCommand(command: { cmd: string; args: string[]; env?: Record<string, string>; detached?: boolean; cwd?: string }): Promise<Finished | void>
  /** A file in the sandbox, as a stream, or null when there is none. */
  readFile?(file: { path: string }): Promise<NodeJS.ReadableStream | null>
  /** Replaces a running sandbox's policy. Used to close the hosts that only its setup needed. */
  update?(options: { networkPolicy: VercelPolicy | 'deny-all' }): Promise<unknown>
  stop(): Promise<unknown>
  /** Removes the sandbox and what it kept. */
  delete?(): Promise<unknown>
}

type Made = VercelMade

/** What a new sandbox is made with. */
type CreateOptions = { networkPolicy: VercelPolicy; image?: string; persistent?: boolean; env: Record<string, string>; timeout?: number; name?: string; source?: { type: 'git'; url: string; revision?: string } } & Partial<VercelCredentials>

/** The part of `@vercel/sandbox` this runner uses, so it can be handed the real class or a stand-in. */
export type VercelSandbox = {
  create(options: CreateOptions): Promise<Made>
  /** A new sandbox from a stopped, kept one: what was saved in it is there. */
  fork?(options: Omit<CreateOptions, 'source' | 'image' | 'name'> & { sourceSandbox: string }): Promise<Made>
  /** A sandbox by its name. */
  get?(options: { name: string } & Partial<VercelCredentials>): Promise<{ status?: string; delete?(): Promise<unknown> }>
}

/**
 * What a sandbox sets for the programs in it that the agent must still see: where the certificate for
 * its intercepted connections is, and that it is a sandbox. `mu run` gives an agent a small, clean
 * environment, so these are named for it to pass on.
 */
export const SANDBOX_ENV = ['NODE_EXTRA_CA_CERTS', 'NODE_USE_SYSTEM_CA', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'GIT_SSL_CAINFO', 'CURL_CA_BUNDLE', 'REQUESTS_CA_BUNDLE', 'IS_SANDBOX']

/** Vercel's image with Node, git and the coding agents' CLIs already in it. */
export const VERCEL_IMAGE = 'vercel/sandbox/universal'

/** A command's word as an error may show it: a URL without the credential or query it may carry. */
export const bare = (word: string) => {
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(word)) return word
  try {
    const url = new URL(word)
    return `${url.protocol}//${url.host}${url.pathname}`
  } catch {
    return '<url>'
  }
}

/** What a finished base holds: one whose making was cut short has no such file. */
const BASE_READY = '/vercel/.muster-base-ready'
const BUILDING = new Set(['pending', 'running', 'snapshotting', 'stopping'])

/**
 * Where the bases this machine made are written down: a name for each kind of base, by key. A base is
 * forked only when it is in here, so a sandbox someone else made under a name like it is never trusted.
 */
export type BaseRecord = { get(key: string): string | undefined; set(key: string, name: string): void; entries(): [string, string][]; forget(name: string): void }

/** A record kept in memory, for code that makes its runner itself: each process makes its own base. */
export const memoryBases = (): BaseRecord => {
  const kept = new Map<string, string>()
  return { get: (key) => kept.get(key), set: (key, name) => void kept.set(key, name), entries: () => [...kept], forget: (name) => void [...kept].forEach(([key, value]) => value === name && kept.delete(key)) }
}

/**
 * The kept sandbox runs are forked from: the image with `setup` run in it, and nothing else, no
 * credential, repository or environment. Made once per version of muster by this machine, under a name
 * nobody can guess and written down here, and forked only when it is the one written down and it stopped
 * cleanly. Making one removes the older ones this machine made, and nothing else. Null when there is none
 * to fork, and the run is set up the long way.
 */
async function baseSandbox(options: { Sandbox: VercelSandbox; setupHosts?: string[]; image?: string; credentials?: VercelCredentials; bases: BaseRecord }, setup: string[][]): Promise<string | null> {
  const S = options.Sandbox
  const image = options.image ?? VERCEL_IMAGE
  const hash = createHash('sha256').update(image).update(JSON.stringify(setup)).digest('hex').slice(0, 12)
  const project = `${options.credentials?.teamId ?? 'oidc'}/${options.credentials?.projectId ?? 'oidc'}/`
  const key = `${project}${hash}`
  const statusOf = async (name: string) => (S.get ? ((await S.get({ ...options.credentials, name }).catch(() => null))?.status ?? null) : null)
  const known = options.bases.get(key)
  if (known) {
    for (let waited = 0; waited < 8 * 60_000; waited += 5000) {
      const now = await statusOf(known)
      // Only one that stopped cleanly holds what it should: anything else is made again.
      if (now === 'stopped') return known
      if (now === null || !BUILDING.has(now)) break
      await new Promise((resolve) => setTimeout(resolve, 5000))
    }
    options.bases.forget(known)
  }
  const name = `muster-base-${hash}-${randomBytes(6).toString('hex')}`
  let made: Made
  try {
    made = await S.create({ ...options.credentials, name, image, persistent: true, timeout: 15 * 60_000, env: {}, networkPolicy: { allow: Object.fromEntries((options.setupHosts ?? []).map((host) => [host, []])) } })
  } catch {
    return null
  }
  try {
    for (const [cmd, ...args] of setup) {
      const done = await made.runCommand({ cmd: cmd!, args })
      if (done && typeof done.exitCode === 'number' && done.exitCode !== 0) throw new Error('setup failed')
    }
    await made.runCommand({ cmd: 'touch', args: [BASE_READY] })
    // Stopping a kept sandbox saves it: that is what forks start from.
    await made.stop()
  } catch {
    await (made.delete?.() ?? made.stop()).catch(() => {})
    return null
  }
  // The older bases this machine made in this project go: never one it didn't make, nor another project's.
  const older = options.bases.entries().filter(([other]) => other.startsWith(project) && other !== key)
  options.bases.set(key, name)
  for (const [, other] of older) {
    options.bases.forget(other)
    await S.get?.({ ...options.credentials, name: other }).then((kept) => kept.delete?.()).catch(() => {})
  }
  return name
}

/** Where Vercel clones `source`: beside the sandbox's home, under the repository's own name. */
export const repoDir = (url: string) => `/vercel/${new URL(url).pathname.split('/').filter(Boolean).pop()!.replace(/\.git$/, '')}`

/** What cloning a repository from GitHub reaches, at the sandbox's creation. */
export const CLONE_HOSTS = ['github.com', 'codeload.github.com']

/**
 * Installs a repository's dependencies the way its lockfile says, with the package manager it pins
 * (a plain version) or the one in the image. No install script runs, the repository's dependencies'
 * included: those are anyone's code, and setup reaches every host. Its last line says which it used.
 */
export const INSTALL = `set -e
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0 CI=1
pinned() { node -p "const m = (require('./package.json').packageManager || '').split('+')[0]; /^$1@\\d+\\.\\d+\\.\\d+$/.test(m) ? m : ''" 2>/dev/null || true; }
if [ -f pnpm-lock.yaml ]; then
  # The image's pnpm fetches the version package.json pins and keeps it, while the registry is still open,
  # so the same \`pnpm\` works for the agent after setup closes it. Without a pnpm, the pinned one through npx.
  if command -v pnpm >/dev/null; then pnpm --version >/dev/null; pm=pnpm; else v=$(pinned pnpm); pm="npx -y \${v:-pnpm}"; fi
  $pm install --frozen-lockfile --ignore-scripts --config.strict-dep-builds=false; echo installed pnpm
elif [ -f yarn.lock ]; then
  if [ -f .yarnrc.yml ]; then YARN_ENABLE_SCRIPTS=false corepack yarn install --immutable; else npx -y yarn@1 install --frozen-lockfile --ignore-scripts; fi; echo installed yarn
elif [ -f package-lock.json ] || [ -f npm-shrinkwrap.json ]; then npm ci --ignore-scripts --no-audit --no-fund; echo installed npm
elif [ -f bun.lock ] || [ -f bun.lockb ]; then bun install --frozen-lockfile --ignore-scripts; echo installed bun
else echo installed none; fi`

/** What an install can say it did, and nothing else. */
const INSTALLED = /^(pnpm|npm|yarn|bun|none|failed \((exit \d{1,3}|no exit code|timeout)\))$/

export const shellQuote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`

/**
 * Runs an agent in a Vercel Sandbox. The board's credential and the model's key are in the sandbox's
 * network policy, added to requests on the way out, so the agent's environment holds placeholders
 * and nothing to steal.
 */
/** Ends a sandbox so nothing of it is left: its way out is closed first, then it is removed, or stopped where it can't be. */
async function end(sandbox: Made): Promise<void> {
  await sandbox.update?.({ networkPolicy: 'deny-all' }).catch(() => {})
  if (sandbox.delete) await sandbox.delete().catch(() => sandbox.stop())
  else await sandbox.stop()
}

/**
 * `setupHosts` are open while the setup commands run, which are ours, and closed before the agent
 * starts. `allowHosts` stay open to the agent, so each one is a way out of the sandbox: add few.
 */
export function vercel(options: { Sandbox: VercelSandbox; allowHosts?: Record<string, never[]>; setupHosts?: string[]; image?: string; credentials?: VercelCredentials; base?: boolean; bases?: BaseRecord }): CloudRunner {
  const bases = options.bases ?? memoryBases()
  return {
    name: 'vercel',
    async start(request) {
      const { networkPolicy, env } = boardPolicy(request.board)
      const allow: Record<string, VercelRule[]> = { ...options.allowHosts }
      for (const [host, rules] of Object.entries(networkPolicy.allow)) {
        allow[host] = [
          ...rules.map((rule) => ({ match: { path: { regex: rule.match.path }, method: rule.match.method }, transform: rule.transform })),
          // Allowing a host allows every request to it, so whatever the rules above didn't claim is answered here.
          { response: { statusCode: 403 } },
        ]
      }
      const model = request.model ? request.agent.model : undefined
      // The key goes only on the calls that ask the model. Everything else the key could do on that host is refused.
      if (model && request.model) {
        allow[model.host] = [...model.paths.map((regex) => ({ match: { path: { regex }, method: ['POST'] }, transform: [{ headers: { ...model.headers(request.model!.key), host: model.host } }] })), { response: { statusCode: 403 } }]
      }
      let setup = request.setup ?? []
      const dir = request.repo ? repoDir(request.repo) : undefined
      const install = Boolean(dir && request.install)
      // Setting up needs the network, and the credentials have no part in it: it runs under a policy with
      // none of them, and the agent's replaces it before the agent starts. Installing a repository's
      // dependencies needs whatever registries it names, so then every host is open, for the setup alone.
      const preparing = setup.length > 0 || Boolean(dir)
      const hosts = (names: string[]) => Object.fromEntries(names.map((host) => [host, [] as VercelRule[]]))
      // GitHub's token, when there is one, is in the policy only while Vercel clones the repository, before
      // anything of the repository's runs, and then only for that repository's git routes, to read.
      const github = dir && request.github ? githubRepo(request.repo!) : null
      const cloning: Record<string, VercelRule[]> | null = github ? { ...hosts(options.setupHosts ?? []), 'codeload.github.com': [], ...gitRules(github, request.github!.token) } : null
      const during: Record<string, VercelRule[]> = install ? { '*': [] } : hosts([...(options.setupHosts ?? []), ...(dir ? CLONE_HOSTS : [])])
      const first: Record<string, VercelRule[]> = cloning ?? (preparing ? during : allow)
      const sandboxEnv = { ...env, ...(model ? model.env(PLACEHOLDER) : {}), ...request.env, MUSTER_TASK: String(request.task) }
      // Nothing of a run is kept: a saved sandbox would hold the repository and a policy with the credentials in it.
      let sandbox: Made | undefined
      if (options.base && options.Sandbox.fork && setup.length > 0) {
        // Forked from a kept sandbox that holds what setup installs and nothing else, so setup runs once per
        // version of it. The repository is then cloned here, under the same policy Vercel's clone would have.
        const base = await baseSandbox({ ...options, bases }, setup).catch(() => null)
        if (base) {
          sandbox = await options.Sandbox.fork({ ...options.credentials, sourceSandbox: base, networkPolicy: { allow: first }, persistent: false, env: sandboxEnv, ...(request.timeoutMs ? { timeout: request.timeoutMs } : {}) })
          const ready = await sandbox.runCommand({ cmd: 'test', args: ['-f', BASE_READY] })
          if (ready && typeof ready.exitCode === 'number' && ready.exitCode !== 0) {
            // A base whose making was cut short: it goes, and this run is set up the long way.
            await end(sandbox)
            await options.Sandbox.get?.({ ...options.credentials, name: base }).then((kept) => kept.delete?.()).catch(() => {})
            bases.forget(base)
            sandbox = undefined
          } else {
            setup = []
            if (request.repo) {
              const cloned = await sandbox.runCommand({ cmd: 'git', args: ['clone', '--quiet', ...(request.ref ? ['--branch', request.ref.branch] : []), '--', request.repo, dir!] })
              if (cloned && typeof cloned.exitCode === 'number' && cloned.exitCode !== 0) {
                await end(sandbox)
                throw new Failure('runner_setup_failed', `Cloning ${bare(request.repo)} in the sandbox failed (exit ${cloned.exitCode}).`, { hint: 'A private repository needs a GitHub App installed on it.' })
              }
            }
          }
        }
      }
      sandbox ??= await options.Sandbox.create({
        // Without these the SDK signs in with VERCEL_OIDC_TOKEN. They go to Vercel's API, never into the sandbox.
        ...options.credentials,
        networkPolicy: { allow: first },
        image: options.image ?? VERCEL_IMAGE,
        persistent: false,
        env: sandboxEnv,
        ...(request.timeoutMs ? { timeout: request.timeoutMs } : {}),
        ...(request.repo ? { source: { type: 'git', url: request.repo, ...(request.ref ? { revision: request.ref.branch } : {}) } } : {}),
      })
      if (preparing && !sandbox.update) {
        await end(sandbox)
        throw new Failure('runner_too_old', "This @vercel/sandbox can't change a running sandbox's network policy, so the setup's hosts would stay open to the agent.", { hint: 'npm i @vercel/sandbox@latest' })
      }
      if (cloning) await sandbox.update!({ networkPolicy: { allow: during } })
      for (const [cmd, ...args] of setup) {
        const done = await sandbox.runCommand({ cmd: cmd!, args })
        // What it printed stays in the sandbox: an install's output can name private packages and registries.
        if (done && typeof done.exitCode === 'number' && done.exitCode !== 0) {
          await end(sandbox)
          throw new Failure('runner_setup_failed', `Setting up the sandbox failed: \`${[cmd!, ...args].map(bare).join(' ')}\` exited ${done.exitCode}.`, { hint: 'The sandbox was removed. MUSTER_INSTALL names another muster to install.' })
        }
      }
      // A failed install costs the agent its tests, not the run: it is said, and the agent starts.
      let installed: string | undefined
      if (install) {
        const done = await sandbox.runCommand({ cmd: 'sh', args: ['-c', INSTALL], cwd: dir })
        const said = (await stdoutOf(done)).trim().split('\n').pop() ?? ''
        installed = done && typeof done.exitCode === 'number' && done.exitCode !== 0 ? `failed (exit ${done.exitCode})` : /^installed \w+$/.test(said) ? said.slice('installed '.length) : 'none'
      }
      // What the setup needed is closed before anything the agent decides runs.
      // Where the checkout started, so what the agent changed can be told from what was there.
      let checkout: { sha: string; branch: string } | undefined
      if (dir) {
        const head = await sandbox.runCommand({ cmd: 'sh', args: ['-c', 'git rev-parse HEAD && git rev-parse --abbrev-ref HEAD'], cwd: dir })
        // Read after the repository's install ran, so it is checked as anything from the sandbox is.
        const [sha, branch] = (await stdoutOf(head)).trim().split('\n')
        if (request.ref) {
          // Checked out at a revision, git may say HEAD rather than the branch: the commit is what counts.
          if (sha !== request.ref.sha) {
            await end(sandbox)
            throw new Failure('runner_setup_failed', `The sandbox didn't start on ${request.ref.branch} at ${request.ref.sha.slice(0, 12)}, so the run was stopped before the agent started.`, { hint: 'The branch may have moved: run the task again. npm i @vercel/sandbox@latest if it keeps happening.' })
          }
          checkout = { sha, branch: request.ref.branch }
        } else if (sha && branch && SHA.test(sha) && BRANCH.test(branch)) checkout = { sha, branch }
      }
      if (preparing) await sandbox.update!({ networkPolicy: { allow } })
      const { bin, args } = request.agent.command({ permissionMode: request.permissionMode ?? 'safe' })
      // The prompt goes in on stdin through a shell, so no part of it is ever read as a flag. The agent starts in the repository.
      // Without one it starts in a folder of its own, made first: the image's home folder, where Vercel's own image starts a
      // command, holds mu's config folder, so a confined `mu run` there is refused (cwd_holds_config).
      const into = dir ? '' : 'mkdir -p "$HOME/work" && cd "$HOME/work" && '
      const agent = await sandbox.runCommand({ cmd: 'sh', args: ['-c', `${into}printf %s ${shellQuote(request.prompt)} | ${[bin, ...args].map(shellQuote).join(' ')}`], detached: true, ...(dir ? { cwd: dir } : {}) })
      const wait = agent && typeof agent.wait === 'function' ? agent.wait.bind(agent) : undefined
      const exec = async (command: { cmd: string; args: string[]; env?: Record<string, string> }) => {
        const done = await sandbox.runCommand({ ...command, ...(dir ? { cwd: dir } : {}) })
        return { exitCode: done && typeof done.exitCode === 'number' ? done.exitCode : null, stdout: await stdoutOf(done) }
      }
      // Read no further than `max` bytes, whatever the file says it is: null when there is none, or it is bigger.
      const readFile = async (path: string, max: number): Promise<Buffer | null> => {
        const stream = await sandbox.readFile!({ path })
        if (!stream) return null
        const chunks: Buffer[] = []
        let size = 0
        for await (const chunk of stream as AsyncIterable<Buffer | string>) {
          const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
          size += buffer.length
          if (size > max) {
            ;(stream as { destroy?(): void }).destroy?.()
            return null
          }
          chunks.push(buffer)
        }
        return Buffer.concat(chunks)
      }
      return {
        id: sandbox.name ?? sandbox.sandboxId ?? 'sandbox',
        stop: () => end(sandbox),
        exec,
        ...(sandbox.readFile ? { readFile } : {}),
        ...(sandbox.update ? { close: async () => void (await sandbox.update!({ networkPolicy: 'deny-all' })) } : {}),
        ...(checkout ? { checkout } : {}),
        ...(installed ? { installed } : {}),
        ...(wait ? { wait: async () => ({ exitCode: (await wait()).exitCode ?? null }) } : {}) }
    },
  }
}

/**
 * Runs an agent in a Cloudflare container, through a Worker you deploy (templates/cloudflare-runner).
 * The Worker holds the board's token and adds it to the container's outbound requests; this client
 * only asks the Worker to start and stop runs.
 */
export function cloudflare(options: { worker: string; secret: string; fetch?: typeof fetch; pollMs?: number }): CloudRunner {
  const doFetch = options.fetch ?? fetch
  const base = options.worker.replace(/\/$/, '')
  // What a start carries is the board's token, the model's key and the repository's credential: none of it
  // crosses plain http, and none of it follows a redirect to an address nobody configured.
  const send = (path: string, init: { method: string; body?: unknown }) =>
    doFetch(`${base}${path}`, { method: init.method, redirect: 'error', headers: { authorization: `Bearer ${options.secret}`, ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}) }, ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}) })
  const call = async <T>(path: string, body: unknown): Promise<T> => {
    const response = await send(path, { method: 'POST', body })
    // Why it refused, as far as it says, cut short: it is the Worker's word, read by whoever started the run.
    if (!response.ok) throw Object.assign(new Error(`the runner Worker answered ${response.status}${response.status === 502 ? `: ${(await response.text().catch(() => '')).slice(0, 600)}` : ''}`), { status: response.status })
    return (await response.json()) as T
  }
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
  return {
    name: 'cloudflare',
    async start(request) {
      secureUrl(base, "The runner Worker's secret, and the credentials a run starts with,")
      const { networkPolicy, env } = boardPolicy(request.board)
      const { bin, args } = request.agent.command({ permissionMode: request.permissionMode ?? 'safe' })
      const made = await call<{ id: string; checkout?: { sha?: unknown; branch?: unknown }; installed?: unknown }>('/runs', {
        task: request.task,
        command: [bin, ...args],
        prompt: request.prompt,
        // In a container the agent runs as root, and Claude Code skips its prompts as root only when told it is sandboxed.
        env: { ...env, ...(request.model && request.agent.model ? request.agent.model.env(PLACEHOLDER) : {}), IS_SANDBOX: '1', ...request.env, MUSTER_TASK: String(request.task) },
        // The Worker enforces this itself: the board's host with these routes, and the token it adds.
        board: { host: new URL(request.board.url).host, rules: networkPolicy.allow[new URL(request.board.url).host], token: request.board.token },
        ...(request.repo ? { repo: request.repo } : {}),
        // The branch to clone instead of the default one. A Worker that doesn't know it clones the default: checked below.
        ...(request.repo && request.ref ? { ref: request.ref.branch } : {}),
        // Added by the Worker to the repository's clone routes while it clones, then that host is closed: never in the container.
        ...(request.repo && request.github ? { repoAuth: `Basic ${Buffer.from(`x-access-token:${request.github.token}`).toString('base64')}` } : {}),
        setup: request.setup ?? [],
        // The same install as Vercel's, sent so there is one: the Worker opens the package registries, to read, for it alone.
        ...(request.repo && request.install ? { install: INSTALL } : {}),
        // The Worker adds these to requests for the model's host, as it adds the board's token.
        ...(request.model && request.agent.model ? { model: { host: request.agent.model.host, paths: request.agent.model.paths, headers: request.agent.model.headers(request.model.key) } } : {}),
        ...(request.timeoutMs ? { timeoutMs: request.timeoutMs } : {}),
        ...(request.attach ? { attach: true } : {}),
      })
      const run = `/runs/${encodeURIComponent(made.id)}`
      const stop = async () => void (await call(`${run}/stop`, {}))
      // Said by the Worker, so only one of the answers the install gives is taken.
      const installed = typeof made.installed === 'string' && INSTALLED.test(made.installed) ? made.installed : undefined
      if (!request.attach) return { id: made.id, stop, ...(installed ? { installed } : {}) }
      // What the Worker says about the checkout came out of the container: it is checked as anything from there is.
      const sha = made.checkout?.sha
      const branch = made.checkout?.branch
      let checkout = typeof sha === 'string' && typeof branch === 'string' && SHA.test(sha) && BRANCH.test(branch) ? { sha, branch } : undefined
      if (request.ref) {
        // A Worker deployed before it knew `ref` cloned the default branch: its agent's work would replace the last round's.
        if (sha !== request.ref.sha) {
          await stop().catch(() => {})
          throw new Failure('runner_too_old', `The runner Worker didn't start on ${request.ref.branch} at ${request.ref.sha.slice(0, 12)}, so the run was stopped.`, { hint: 'Deploy the current templates/cloudflare-runner, then run the task again.' })
        }
        checkout = { sha, branch: request.ref.branch }
      }
      return {
        id: made.id,
        stop,
        ...(checkout ? { checkout } : {}),
        ...(installed ? { installed } : {}),
        // Asked until the agent has exited. A run that is gone, timed out or stopped, has no exit code to give.
        async wait() {
          // A dropped connection or a Worker error is asked again: losing the run to one failed question would lose the agent's work.
          for (let failed = 0; ; ) {
            const response = await send(run, { method: 'GET' }).catch(() => null)
            if (response?.status === 404) return { exitCode: null }
            if (response && !response.ok && response.status < 500) throw new Error(`the runner Worker answered ${response.status}`)
            const status = response?.ok ? ((await response.json().catch(() => null)) as { state?: string; exitCode?: unknown } | null) : null
            if (status?.state === 'exited') return { exitCode: typeof status.exitCode === 'number' ? status.exitCode : null }
            failed = status ? 0 : failed + 1
            await pause(Math.min((options.pollMs ?? 5000) * 2 ** failed, 60_000))
          }
        },
        // The Worker closed everything when the agent exited: asking again costs nothing.
        async close() {
          await call(`${run}/close`, {})
        },
        exec: (command) => call<{ exitCode: number | null; stdout: string }>(`${run}/exec`, command),
        // Read no further than `max` bytes, whatever the Worker sends: null when there is none, or it is bigger.
        async readFile(path, max) {
          const response = await send(`${run}/file?${new URLSearchParams({ path, max: String(max) })}`, { method: 'GET' })
          if (response.status === 404) return null
          if (!response.ok || !response.body) throw new Error(`the runner Worker answered ${response.status}`)
          const chunks: Buffer[] = []
          let size = 0
          for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
            size += chunk.length
            if (size > max) return null
            chunks.push(Buffer.from(chunk))
          }
          return Buffer.concat(chunks)
        },
      }
    },
  }
}
