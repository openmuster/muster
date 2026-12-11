// `mu doctor`: what on this machine stops muster working, and what to run about it. It reads and never
// changes anything: a board it would have to open to check is checked by its file first, since opening one
// makes it its owner's alone. A secret is said by the name of its variable, never by its value.
import { existsSync, readdirSync, statSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import * as guard from '../daemon/guard.ts'
import { managerFor, services } from '../daemon/service.ts'
import { leftover } from '../config/retired.ts'
import { Failure } from '../failure.ts'
import { ROOT, type Board } from '../handle.ts'
import { hopsText, WAKE_REFUSED } from '../model.ts'
import { AGENTS } from '../runner/agents.ts'
import { bare } from '../runner/cloud.ts'
import { findProgram, refusedProgram } from '../runner/program.ts'
import { sandboxSupport } from '../runner/sandbox.ts'
import { MIN_SECRET } from '../serve/inbound.ts'
import { loadOidc, oidcPath } from '../serve/oidc.ts'
import { trustProxies } from '../serve/limits.ts'
import { isLoopback } from '../serve/server.ts'
import { keyName } from '../serve/token.ts'
import { str, type Flags, type Spec } from './args.ts'
import { outageText } from './format.ts'
import { configDir } from './claims.ts'
import { chooseModule, loadBoard, plan, type ModulePath } from './module.ts'

export const DOCTOR_SPEC = { value: ['module'], bool: ['no-module'] } as const satisfies Spec

/** The Node versions muster runs on: package.json's `engines`, which a test keeps this equal to. */
export const NODE_RANGE = '^22.22.3 || >=24.15'

/** What one check found. `fix` is what to run, and only a check that isn't ok has one. */
export type Result = { name: string; ok: boolean; detail: string; fix?: string }

/** The board module, once looked for: none, one this mu can't load itself, one that failed, or its board. */
type Found = { module: null } | { module: ModulePath; elsewhere: true } | { module: ModulePath | null; error: Failure } | { module: ModulePath; team: Board }

export type Context = {
  /** The board the command line names, not yet opened; or why it can't be, such as a URL with no token. */
  team: Board | Failure
  flags: Flags
  env: NodeJS.ProcessEnv
  /** The daemon's service for a board: its name and its restart guard, as `mu daemon` works them out. */
  service: (module: Board | null) => { name: string; path: string }
  /** Why a confined agent's `mu run` started in `folder` is refused before its claim, as the run judges it with `env`'s config folder. */
  refuses: (folder: string, env?: NodeJS.ProcessEnv) => Failure | undefined
  /** Whether a watcher's words, started in `folder`, are a `mu run` the run refuses there, as the run judges it; or can't be judged. */
  judgeWatcher: (words: readonly string[] | null, folder: string, env: NodeJS.ProcessEnv) => { judged: false } | { judged: true; refused?: Failure }
}

type Shared = Context & { open: () => Board; who: () => Promise<Awaited<ReturnType<Board['whoami']>>>; found: () => Promise<Found> }

/** A check: adding one is adding an entry to `CHECKS`. */
type Check = (context: Shared) => Result | Promise<Result>

const ok = (name: string, detail: string): Result => ({ name, ok: true, detail })
const problem = (name: string, detail: string, fix: string): Result => ({ name, ok: false, detail, fix })
const message = (error: unknown) => (error instanceof Error ? error.message : String(error))
const fixOf = (error: unknown, otherwise: string) => (error instanceof Failure ? (error.hint ?? error.next[0] ?? otherwise) : otherwise)

/** Whether a version is in a range written as `^a.b.c || >=a.b`: the forms `engines` uses. */
function within(version: string, range: string): boolean {
  const parts = (text: string) => text.split('.').map((part) => Number(part) || 0)
  const [major = 0, minor = 0, patch = 0] = parts(version)
  const atLeast = (want: number[]) => {
    const have = [major, minor, patch]
    for (let at = 0; at < 3; at++) if (have[at] !== (want[at] ?? 0)) return have[at]! > (want[at] ?? 0)
    return true
  }
  return range.split('||').some((each) => {
    const term = each.trim()
    if (term.startsWith('^')) return major === parts(term.slice(1))[0] && atLeast(parts(term.slice(1)))
    if (term.startsWith('>=')) return atLeast(parts(term.slice(2)))
    return false
  })
}

/** The paths at and under `path` that anyone but their owner may read, write or enter, with their modes. */
function open(path: string): { path: string; mode: string; dir: boolean }[] {
  let stat
  try {
    stat = statSync(path)
  } catch {
    return []
  }
  const here = stat.mode & 0o077 ? [{ path, mode: (stat.mode & 0o777).toString(8), dir: stat.isDirectory() }] : []
  if (!stat.isDirectory()) return here
  return [...here, ...readdirSync(path).flatMap((name) => open(join(path, name)))]
}

const modesChecked = process.platform !== 'win32'

/** What a list of loose paths reads as, one sentence: the first few, and how many more. */
function looseText(found: { path: string; mode: string }[]): string {
  const shown = found.slice(0, 3).map((each) => `${each.path} is ${each.mode}, open to others`)
  return found.length > 3 ? `${shown.join('; ')}; and ${found.length - 3} more` : shown.join('; ')
}

/** A folder of secrets: everything in it its owner's alone. */
function secretFolder(name: string, folder: string, none: string, some: (count: number) => string): Result {
  if (!existsSync(folder)) return ok(name, none)
  if (!modesChecked) return ok(name, `${folder}: file modes aren't checked on Windows`)
  const loose = open(folder)
  if (loose.length) return problem(name, looseText(loose), `chmod -R go-rwx ${folder}`)
  const count = (function files(path: string): number {
    return readdirSync(path, { withFileTypes: true }).reduce((sum, entry) => sum + (entry.isDirectory() ? files(join(path, entry.name)) : 1), 0)
  })(folder)
  return ok(name, count ? `${some(count)} in ${folder}, owner only` : none)
}

function onPath(bin: string, env: NodeJS.ProcessEnv): string | null {
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (!dir) continue
    const path = join(dir, bin)
    try {
      if (statSync(path).isFile() && statSync(path).mode & 0o111) return path
    } catch {
      // Not here.
    }
  }
  return null
}

/** A board's file and what sits beside it: what must be its owner's alone before it is opened. */
const boardFiles = (path: string) => [path, `${path}-wal`, `${path}-shm`, path.replace(/\.db$/, '.files')]

const node: Check = () => {
  const version = process.versions.node
  const sqlite = (() => {
    try {
      return Boolean(process.getBuiltinModule?.('node:sqlite'))
    } catch {
      return false
    }
  })()
  if (!within(version, NODE_RANGE)) return problem('node', `v${version}, and muster runs on Node ${NODE_RANGE}`, 'install Node 24.15 or later, then run mu doctor with it')
  if (!sqlite) return problem('node', `v${version} has no node:sqlite, which every board is kept in`, 'install Node 24.15 or later, built with SQLite')
  return ok('node', `v${version}, node:sqlite available`)
}

const board: Check = async (context) => {
  const url = str(context.flags, 'url') ?? context.env.MUSTER_URL
  if (url) {
    if (context.team instanceof Failure) {
      if (!context.env.MUSTER_TOKEN) return problem('board', `${bare(url)}: MUSTER_TOKEN is not set, and a served board takes a token`, 'export MUSTER_TOKEN=<token>, from mu token create on the machine that serves the board')
      return problem('board', `${bare(url)} doesn't open: ${context.team.reason}`, fixOf(context.team, 'check MUSTER_URL and MUSTER_TOKEN'))
    }
    try {
      await context.team.head()
      return ok('board', `${bare(url)}, served, and it answers this token`)
    } catch (error) {
      return problem('board', `${bare(url)}: ${message(error)}`, fixOf(error, 'check MUSTER_URL and MUSTER_TOKEN'))
    }
  }
  let path: string
  try {
    path = (await context.who()).where
  } catch (error) {
    return problem('board', message(error), fixOf(error, 'mu help lists the flags that name a board'))
  }
  if (!existsSync(path)) return ok('board', `no board yet at ${path}: the first command that writes makes it`)
  if (modesChecked) {
    // Opening a board would make its file its owner's alone, so it is looked at before it is opened.
    const loose = boardFiles(path).flatMap(open)
    if (loose.length) {
      const files = loose.filter((each) => !each.dir).map((each) => each.path)
      const dirs = loose.filter((each) => each.dir).map((each) => each.path)
      const fix = [...(files.length ? [`chmod 600 ${files.join(' ')}`] : []), ...(dirs.length ? [`chmod -R go-rwx ${dirs.join(' ')}`] : [])].join(' && ')
      return problem('board', looseText(loose), fix)
    }
  }
  try {
    await context.open().head()
  } catch (error) {
    return problem('board', `${path} doesn't open: ${message(error)}`, fixOf(error, `mu backup <file> from a copy that opens, or move ${path} aside`))
  }
  return ok('board', `${path}, owner only`)
}

const keys: Check = () => secretFolder('keys', join(configDir(), 'keys'), 'no signing key yet: mu serve or mu token create makes one', (count) => `${count} signing ${count === 1 ? 'key' : 'keys'}`)

const claims: Check = () => secretFolder('claims', join(configDir(), 'claims'), 'no claim held', (count) => `${count} ${count === 1 ? 'claim' : 'claims'} kept`)

const profile: Check = async (context) => {
  const named = str(context.flags, 'as') !== undefined ? '--as' : context.env.MUSTER_PROFILE ? 'MUSTER_PROFILE' : null
  try {
    const me = await context.who()
    return ok('profile', me.profile ? `${me.profile}, from ${named ?? 'the token'}, as ${me.principal}` : `none: you write as ${me.principal}`)
  } catch {
    // The board check says why it can't be asked.
    const as = str(context.flags, 'as') ?? context.env.MUSTER_PROFILE
    return ok('profile', as ? `${as}, from ${named}` : 'none')
  }
}

const serve: Check = async (context) => {
  if (str(context.flags, 'url') ?? context.env.MUSTER_URL) return ok('serve', 'the board is served by the machine at MUSTER_URL: its settings are there')
  const env = context.env
  const where = (await context.who().catch(() => null))?.where
  const folder = join(configDir(), 'keys')
  const names = where && existsSync(folder) ? readdirSync(folder).filter((name) => name.startsWith(`${keyName(where)}.`)) : []
  const key = names.includes(`${where ? keyName(where) : ''}.key`)
  const retired = names.filter((name) => name.endsWith('.retired')).length
  const oidc = existsSync(oidcPath())
  const allowed = (env.MUSTER_ALLOW_HOSTS ?? '').split(',').map((name) => name.trim()).filter(Boolean)
  const host = env.MUSTER_HOST
  const port = env.MUSTER_PORT
  const proxies = (env.MUSTER_TRUST_PROXIES ?? '').split(',').map((name) => name.trim()).filter(Boolean)
  if (!host && !port && !allowed.length && !proxies.length && env.MUSTER_ALLOW_JOINS !== '1' && !key && !oidc) return ok('serve', 'not served from this machine: mu serve serves it')
  if (port !== undefined && !/^[0-9]+$/.test(port)) return problem('serve', `MUSTER_PORT is ${JSON.stringify(port.slice(0, 20))}, not a port`, 'set MUSTER_PORT to a number, such as 4100')
  if (host && !isLoopback(host) && !allowed.length) return problem('serve', `MUSTER_HOST is ${host}, beyond this machine, and MUSTER_ALLOW_HOSTS names no host: mu serve refuses to start`, 'set MUSTER_ALLOW_HOSTS to the name the board is reached by')
  try {
    trustProxies(proxies)
  } catch (error) {
    return problem('serve', `MUSTER_TRUST_PROXIES: ${message(error)} mu serve refuses to start`, fixOf(error, 'set MUSTER_TRUST_PROXIES to the addresses your proxies connect from'))
  }
  let trusts = 0
  if (oidc) {
    try {
      trusts = loadOidc().length
    } catch (error) {
      return problem('serve', message(error), fixOf(error, `fix ${oidcPath()}`))
    }
  }
  const parts = [
    `listens on ${host ?? '127.0.0.1'}:${port ?? 4100}${allowed.length ? ` for ${allowed.join(', ')}` : ''}`,
    `joins ${env.MUSTER_ALLOW_JOINS === '1' ? 'open' : 'closed'}`,
    ...(proxies.length ? [`trusts X-Forwarded-For from ${proxies.join(', ')}`] : []),
    key ? 'signing key kept' : 'no signing key yet',
    ...(retired ? [`${retired} retired ${retired === 1 ? 'key' : 'keys'}`] : []),
    ...(oidc ? [`${trusts} OIDC ${trusts === 1 ? 'workload' : 'workloads'}`] : []),
  ]
  return ok('serve', parts.join(', '))
}

const agents: Check = (context) => {
  const found = Object.keys(AGENTS).map((bin) => ({ bin, path: onPath(bin, context.env) }))
  if (found.every((each) => each.path === null)) return ok('agents', `none of ${found.map((each) => each.bin).join(', ')} is on PATH: mu run --agent needs one, mu run -- <cmd> none`)
  return ok('agents', found.map((each) => (each.path ? `${each.bin} at ${each.path}` : `${each.bin} not on PATH`)).join(', '))
}

/**
 * What `sandboxSupport` finds on a platform, as a check. Never a problem: the sandbox is optional, and scripts read doctor's exit code.
 * A machine that can't sandbox says what is missing and what to install, and a platform with no sandbox at all says so.
 */
export function sandboxResult(platform: NodeJS.Platform, find: (bin: string) => string | undefined): Result {
  if (platform !== 'darwin' && platform !== 'linux') return ok('sandbox', `no sandbox for ${platform}: mu run --sandbox runs on macOS, Linux or WSL`)
  const found = sandboxSupport({ platform, find })
  return ok('sandbox', found.ok ? found.detail : `${found.detail}, so mu run --sandbox can't run here. ${found.fix}`)
}

// bwrap is found as a run finds it, never in the folder doctor runs in, which an agent may work in: the probe runs what is found.
const sandbox: Check = (context) =>
  sandboxResult(process.platform, (bin) => {
    const found = findProgram(bin, [process.cwd()], context.env)
    return found && 'found' in found ? found.found : undefined
  })

const daemon: Check = async (context) => {
  const found = await context.found()
  const service = context.service('team' in found ? found.team : null)
  const { parked } = guard.readGuard(service.path)
  if (parked) return problem('daemon', `stopped since ${parked.at}: ${parked.why}`, 'mu daemon reset')
  const retired = leftover()
  if (retired.length) return problem('daemon', `${retired.map((file) => file.path).join(', ')} ${retired.length === 1 ? 'is' : 'are'} no longer read: mu daemon run and mu serve refuse to start`, 'mu daemon status says what to move into a board module')
  // launchd on macOS, a systemd user unit on Linux: whichever mu daemon install would write.
  const manager = managerFor(context.env)
  if (!manager) return ok('daemon', `not installed: mu daemon run runs it here; mu daemon install knows launchd and systemd, not ${process.platform}`)
  let installed = false
  try {
    installed = typeof process.getuid === 'function' && services[manager].loaded(service.name)
  } catch (error) {
    // One muster won't run is said, with why; no service manager to ask is "not installed".
    if (refusedProgram(error)) return problem('daemon', error.message, error.hint ?? 'Run mu doctor from another folder.')
  }
  return ok('daemon', installed ? `${services[manager].label(service.name)} ${manager === 'systemd' ? 'enabled' : 'loaded'}` : 'not installed: mu daemon run runs it here, mu daemon install at login')
}

/**
 * Where the installed daemon starts its watchers' commands, judged as a confined `mu run` judges its working folder, with the config
 * folder the daemon's own service gives it. A watcher whose `command([...])` is such a run, with no `--cwd` elsewhere, is refused
 * there before its claim on every wake, and only the daemon's log says so: a problem. What a function or a shell runs can't be
 * read, so it is said, and is no problem. A daemon that isn't installed starts them wherever `mu daemon run` runs: not judged.
 */
const watchers: Check = async (context) => {
  const found = await context.found()
  if ('error' in found) return ok('watchers', 'not checked: the board module did not load, and the sync check says why')
  if (found.module === null) return ok('watchers', 'no board module: no watchers')
  if ('elsewhere' in found) return ok('watchers', `${found.module.path} runs with its project's own muster: run that install's mu doctor`)
  if (!found.team.watchers.length) return ok('watchers', `${found.module.path} declares no watchers`)
  const manager = managerFor(context.env)
  const name = context.service(found.team).name
  let loaded = false
  try {
    loaded = manager !== null && typeof process.getuid === 'function' && services[manager].loaded(name)
  } catch {
    // No service manager to ask.
  }
  // As the daemon check says: a service file that isn't loaded starts nothing.
  const starts = loaded ? services[manager!].startsIn(name, context.env.HOME ?? homedir(), context.env.XDG_CONFIG_HOME) : undefined
  if (starts === undefined) return ok('watchers', 'the daemon is not installed: mu daemon run starts them in the folder it runs in')
  // Judged with the daemon's config folder: where its service's MUSTER_CONFIG or XDG_CONFIG_HOME put it, or else the default,
  // whatever this shell's say.
  const env = { ...context.env }
  delete env.MUSTER_CONFIG
  delete env.XDG_CONFIG_HOME
  Object.assign(env, starts.env)
  const judged = found.team.watchers.map((watcher) => ({ name: watcher.name, ...context.judgeWatcher(watcher.runs, starts.folder, env) }))
  const refused = judged.filter((each) => each.judged && each.refused)
  const first = refused[0] && 'refused' in refused[0] ? refused[0].refused : undefined
  if (first) {
    return problem(
      'watchers',
      `the daemon starts them in ${starts.folder}, and ${refused.map((each) => each.name).join(', ')} start${refused.length === 1 ? 's' : ''} a confined mu run there, which is refused (${first.reason}): ${first.message}`,
      "give that mu run --cwd <project>, or run mu daemon install again from the project's own folder, which the daemon then starts its watchers in",
    )
  }
  const unread = judged.filter((each) => !each.judged).map((each) => each.name)
  const bare = context.refuses(starts.folder, env)
  if (unread.length && bare) return ok('watchers', `the daemon starts them in ${starts.folder}, where a confined mu run without --cwd is refused (${bare.reason}); what ${unread.join(', ')} run${unread.length === 1 ? 's' : ''} can't be read here`)
  return ok('watchers', `the daemon starts them in ${starts.folder}, and no mu run they start is refused there`)
}

/** How far back the hops check looks, in events and in time: a loop stopped long ago is not one to fix now. */
const HOPS_LOOK = 5000
const HOPS_SINCE = 24 * 60 * 60 * 1000

/**
 * Wake-ups the hop limit refused in the last day: the `wake.refused` events the board writes when an event too
 * many hops from a person wakes no watcher, hook or workflow. Without this, a chain that stops reads as one that broke.
 */
const hops: Check = async (context) => {
  if (context.team instanceof Failure) return ok('hops', 'not checked: the board check says why it does not open')
  if (!(str(context.flags, 'url') ?? context.env.MUSTER_URL)) {
    const where = (await context.who().catch(() => null))?.where
    // A board not made yet refused nothing, and opening it would make it. One open to others is left shut, as the board check leaves it.
    if (!where || !existsSync(where)) return ok('hops', 'no board yet: nothing refused')
    if (modesChecked && boardFiles(where).flatMap(open).length) return ok('hops', 'not checked: the board check says why the board was not opened')
  }
  const team = context.open()
  const root = (team as unknown as Record<symbol, (() => Board) | undefined>)[ROOT]?.() ?? team
  let head: number
  try {
    head = await root.head()
  } catch {
    // Said once, by the board check.
    return ok('hops', 'not checked: the board check says why the board does not answer')
  }
  const read = (after: number) => root.events({ after, filter: { types: [WAKE_REFUSED] }, limit: 1000, through: head })
  // A board compacted past that stretch reads what it holds.
  let page = await read(Math.max(0, head - HOPS_LOOK)).catch((error: unknown) => {
    if ((error as { reason?: string }).reason === 'cursor_compacted') return read(0)
    throw error
  })
  const found = [...page.events]
  while (page.events.length && page.cursor < head) {
    page = await read(page.cursor)
    found.push(...page.events)
  }
  const since = Date.now() - HOPS_SINCE
  const recent = found.filter((event) => Date.parse(event.at) >= since)
  if (!recent.length) return ok('hops', 'no wake-up refused at the hop limit in the last day')
  const wakers = new Map<string, number>()
  for (const event of recent) {
    const waker = (['watcher', 'hook', 'workflow'] as const).find((kind) => typeof event.data[kind] === 'string')
    const name = waker ? `${waker} ${String(event.data[waker])}` : 'a waker'
    wakers.set(name, (wakers.get(name) ?? 0) + 1)
  }
  const latest = recent.at(-1)!
  const count = `${recent.length} ${recent.length === 1 ? 'wake-up' : 'wake-ups'}`
  const who = [...wakers].map(([name, times]) => (times === 1 ? name : `${name} ${times} times`)).join(', ')
  return problem(
    'hops',
    `${count} refused at the hop limit in the last day (${who}), the latest for event ${String(latest.data.seq)}, ${hopsText(Number(latest.data.hops))} from a person, past a limit of ${String(latest.data.limit)}: a loop was stopped`,
    `mu wait --type wake.refused --after ${latest.seq - 1} shows it. If that chain should go on, give the watcher or hook its own hopLimit, or raise the board's, in the board module: mu docs watchers, under "Loops stop at the hop limit"`,
  )
}

const sync: Check = async (context) => {
  const found = await context.found()
  if ('error' in found) return problem('sync', message(found.error), fixOf(found.error, 'mu daemon status says more'))
  if (found.module === null) return ok('sync', 'no board module: nothing syncs')
  if ('elsewhere' in found) return ok('sync', `${found.module.path} runs with its project's own muster: run that install's mu doctor`)
  const reads = [...found.team.sync.flatMap((each) => each.env.map((name) => ({ name, what: `sync ${each.key}` }))), ...found.team.hooks.map((hook) => ({ name: hook.secret, what: `hook ${hook.name}` }))]
  const missing = reads.filter((each) => !context.env[each.name])
  if (missing.length) {
    const names = [...new Set(missing.map((each) => each.name))]
    return problem(
      'sync',
      `${found.module.path} reads ${missing.map((each) => `${each.name} (${each.what})`).join(', ')}, not set here`,
      `export ${names.map((name) => `${name}=<value>`).join(' ')}, and for the daemon: mu daemon install ${names.map((name) => `--env ${name}`).join(' ')}`,
    )
  }
  // A platform the sync found down, as the board keeps it. A board not made yet has none, and isn't made here.
  const down = found.team.sync.length && existsSync(found.team.backend.where) ? await (found.team.backend.syncOutages?.() ?? []) : []
  if (down.length) {
    return problem('sync', down.map((outage) => `${outage.key} ${outageText(outage).replace(/^down/, 'answered as down')}`).join('; '), 'nothing to run: sync asks again by itself, and gives up on what waits after a day down. Check the platform is up')
  }
  const declared = [...found.team.sync.map((each) => `${each.key} (${each.type})`), ...found.team.hooks.map((hook) => `hook ${hook.name}`)]
  return ok('sync', declared.length ? `${found.module.path}: ${declared.join(', ')}, every secret set` : `${found.module.path} declares no sync or hooks`)
}

const inbound: Check = async (context) => {
  const found = await context.found()
  if ('error' in found) return ok('inbound', 'not checked: the board module did not load, and the sync check says why')
  if (found.module === null) return ok('inbound', 'no board module: no inbound webhook')
  if ('elsewhere' in found) return ok('inbound', `${found.module.path} runs with its project's own muster: run that install's mu doctor`)
  const hooks = found.team.inbound
  if (!hooks.length) return ok('inbound', `${found.module.path} declares no inbound webhook`)
  const named = (some: typeof hooks) => some.map((hook) => `${hook.secret} (inbound ${hook.name})`).join(', ')
  // Its length is all that is read of a value.
  const unset = hooks.filter((hook) => !context.env[hook.secret])
  const short = hooks.filter((hook) => context.env[hook.secret] && Buffer.byteLength(context.env[hook.secret]!) < MIN_SECRET)
  if (unset.length || short.length) {
    const said = [...(unset.length ? [`${named(unset)}, not set here`] : []), ...(short.length ? [`${named(short)}, shorter than ${MIN_SECRET} characters`] : [])]
    const names = [...new Set([...unset, ...short].map((hook) => hook.secret))]
    return problem(
      'inbound',
      `${found.module.path} checks deliveries with ${said.join('; ')}: mu serve refuses to start`,
      `export ${names.map((name) => `${name}=<value>`).join(' ')} where mu serve runs, ${MIN_SECRET} characters or more: openssl rand -hex 32 makes one`,
    )
  }
  return ok('inbound', `${found.module.path}: ${hooks.map((hook) => `${hook.name} (${hook.channel})`).join(', ')}, every secret set`)
}

/**
 * The module's event sources: an exec source whose program isn't found or whose `env` names aren't set here, which
 * the daemon would start and find failing, and any source the board says is failing now. Only names are read.
 */
const isFolder = (path: string) => {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

const sources: Check = async (context) => {
  const found = await context.found()
  if ('error' in found) return ok('sources', 'not checked: the board module did not load, and the sync check says why')
  if (found.module === null) return ok('sources', 'no board module: no event sources')
  if ('elsewhere' in found) return ok('sources', `${found.module.path} runs with its project's own muster: run that install's mu doctor`)
  const declared = found.team.sources.filter((source) => source.enabled)
  if (!found.team.sources.length) return ok('sources', `${found.module.path} declares no event sources`)
  const wrong: string[] = []
  const fixes: string[] = []
  for (const source of declared) {
    const passed = (source.page?.env ?? source.rss?.env ?? source.calendar?.env ?? source.stream?.env ?? []).filter((name) => !context.env[name])
    if (passed.length) {
      wrong.push(`source ${source.name} passes ${passed.join(', ')}, not set here`)
      fixes.push(`export ${passed.map((name) => `${name}=<value>`).join(' ')} where the daemon runs`)
    }
    // A folder is on the machine that runs the source: another machine's doctor has nothing to look at.
    if (source.folder && (source.on === null || source.on === hostname()) && !isFolder(source.folder.dir)) {
      wrong.push(`source ${source.name} watches ${source.folder.dir}, which isn't a folder here`)
      fixes.push(`make ${source.folder.dir}, or point dir at a folder that is there`)
    }
    if (!source.exec) continue
    const program = source.exec.run[0]!
    const here = isAbsolute(program) ? (existsSync(program) ? program : null) : program.includes('/') || program.includes('\\') ? program : onPath(program, context.env)
    if (here === null) {
      wrong.push(`source ${source.name} runs ${program}, which isn't ${isAbsolute(program) ? 'there' : 'on PATH here'}`)
      fixes.push(`install ${program}, or give its full path in run`)
    }
    const unset = source.exec.env.filter((name) => !context.env[name])
    if (unset.length) {
      wrong.push(`source ${source.name} passes ${unset.join(', ')}, not set here`)
      fixes.push(`export ${unset.map((name) => `${name}=<value>`).join(' ')} where the daemon runs`)
    }
  }
  // What the board says is failing now, from whichever host found it: by its code, the words are in mu sources.
  for (const source of declared) {
    const health = existsSync(found.team.backend.where) ? await found.team.backend.sourceState?.health(source.name) : null
    if (health) {
      wrong.push(`source ${source.name} is failing since ${health.since} (${health.looks} in a row): ${health.error}`)
      fixes.push('mu sources shows why')
    }
  }
  if (wrong.length) return problem('sources', wrong.join('; '), [...new Set(fixes)].join('; '))
  const off = found.team.sources.length - declared.length
  return ok('sources', `${found.module.path}: ${declared.map((source) => `${source.name} (${source.kind} → ${source.channel})`).join(', ') || 'none enabled'}${off ? `, ${off} disabled` : ''}`)
}

const cloud: Check = (context) => {
  const env = context.env
  const set = (name: string) => Boolean(env[name])
  const wrong: string[] = []
  const fixes: string[] = []
  const ready: string[] = []
  if (set('E2B_API_KEY') || set('MUSTER_E2B_TEMPLATE')) {
    if (!set('E2B_API_KEY')) {
      wrong.push('MUSTER_E2B_TEMPLATE is set and E2B_API_KEY is not')
      fixes.push('set E2B_API_KEY')
    } else ready.push(set('MUSTER_E2B_TEMPLATE') ? 'e2b' : 'e2b (give --template)')
  }
  const vercel = ['VERCEL_TOKEN', 'VERCEL_TEAM_ID', 'VERCEL_PROJECT_ID'].filter(set)
  if (vercel.length && vercel.length < 3) {
    wrong.push(`${vercel.join(' and ')} ${vercel.length === 1 ? 'is' : 'are'} set, and the Vercel runner needs VERCEL_TOKEN, VERCEL_TEAM_ID and VERCEL_PROJECT_ID together`)
    fixes.push('set all three Vercel variables, or none')
  } else if (vercel.length || set('VERCEL_OIDC_TOKEN')) ready.push('vercel')
  const cf = ['MUSTER_CF_WORKER', 'MUSTER_CF_SECRET'].filter(set)
  if (cf.length === 1) {
    wrong.push(`${cf[0]} is set and ${cf[0] === 'MUSTER_CF_WORKER' ? 'MUSTER_CF_SECRET' : 'MUSTER_CF_WORKER'} is not`)
    fixes.push('set MUSTER_CF_WORKER and MUSTER_CF_SECRET together')
  } else if (cf.length === 2) ready.push('cloudflare')
  if (set('GITHUB_APP_ID') || set('GITHUB_APP_KEY_FILE') || set('GITHUB_APP_PRIVATE_KEY')) {
    const file = env.GITHUB_APP_KEY_FILE
    if (!/^[0-9]+$/.test(env.GITHUB_APP_ID ?? '')) {
      wrong.push("GITHUB_APP_ID isn't the App's numeric ID")
      fixes.push("set GITHUB_APP_ID to the App ID on the App's settings page")
    } else if (!file && !set('GITHUB_APP_PRIVATE_KEY')) {
      wrong.push('the GitHub App has no private key: GITHUB_APP_KEY_FILE is not set')
      fixes.push("set GITHUB_APP_KEY_FILE to the App's .pem")
    } else if (file && !existsSync(file)) {
      wrong.push(`GITHUB_APP_KEY_FILE names ${file}, which isn't there`)
      fixes.push("set GITHUB_APP_KEY_FILE to the App's .pem")
    } else if (file && modesChecked && open(file).length) {
      wrong.push(looseText(open(file)))
      fixes.push(`chmod 600 ${file}`)
    } else ready.push('github app')
  }
  if ((ready.some((name) => name !== 'github app') || wrong.length) && !set('MUSTER_URL') && !set('MUSTER_SANDBOX_URL')) {
    wrong.push('a cloud run reaches the board at MUSTER_URL or MUSTER_SANDBOX_URL, and neither is set')
    fixes.push('serve the board with mu serve behind an https name, and set MUSTER_SANDBOX_URL to it')
  }
  if (wrong.length) return problem('cloud', wrong.join('; '), fixes.join('; '))
  return ok('cloud', ready.length ? `set up: ${ready.join(', ')}` : 'no cloud runner set up: mu run runs agents on this machine')
}

/** Every check, in the order they are printed. */
/** How long a cursor may sit behind before it is said: `mu board compact`'s default age, past which it is what holds that back. */
const STALE_DAYS = 30

/**
 * A stored cursor whose first unread event is older than compaction's default age: whatever read it has most
 * likely gone, and until it is dropped `mu board compact` can't remove anything after it. Read only where the
 * board's file already is, so a board isn't made here.
 */
const cursors: Check = async (context) => {
  if (str(context.flags, 'url') ?? context.env.MUSTER_URL) return ok('cursors', 'the board is served by the machine at MUSTER_URL: run mu doctor there')
  let path: string
  try {
    path = (await context.who()).where
  } catch {
    return ok('cursors', 'no board named: nothing to read')
  }
  if (!existsSync(path)) return ok('cursors', 'no board yet')
  // Opening a board makes its file its owner's alone: one open to others is left as the board check found it.
  if (modesChecked && [path, `${path}-wal`, `${path}-shm`].flatMap(open).length) return ok('cursors', 'not read: the board check names a file open to others')
  let listed
  try {
    listed = (await context.open().backend.cursors()).cursors
  } catch (error) {
    // The board check says why the board doesn't open.
    return ok('cursors', `not read: ${message(error)}`)
  }
  // A watcher, outgoing webhook or sync the board module still declares has a reader: one that is behind is down,
  // or, for a sync, has had no message to send, and mu daemon status says which. Dropping its cursor would skip
  // what it hasn't done, so it isn't named here.
  const found = await context.found()
  const declared = new Set('team' in found && found.team.backend.where === path ? [...found.team.watchers.map((each) => `watch:${each.name}`), ...found.team.hooks.map((each) => `hook:${each.name}`), ...found.team.sync.map((each) => `sync:${each.key}`)] : [])
  const cutoff = Date.now() - STALE_DAYS * 86_400_000
  // Of the cursors that share a declared name, the one furthest on is the reader's; a twin under another owner,
  // left when the reader's profile changed, is not.
  const reader = (cursor: (typeof listed)[number]) => declared.has(cursor.name) && !listed.some((other) => other.name === cursor.name && other.seq > cursor.seq)
  const stale = listed.filter((cursor) => cursor.since !== null && Date.parse(cursor.since) < cutoff && !reader(cursor))
  if (stale.length === 0) return ok('cursors', listed.length === 0 ? 'no cursors' : `${listed.length} ${listed.length === 1 ? 'cursor' : 'cursors'}, none behind by more than ${STALE_DAYS} days that the board module doesn't declare`)
  const oldest = stale[0]!
  const whose = oldest.owner ? ` of ${oldest.owner}` : ''
  const days = Math.floor((Date.now() - Date.parse(oldest.since!)) / 86_400_000)
  return problem(
    'cursors',
    `cursor ${oldest.name}${whose} has not read past event ${oldest.seq}, behind since ${oldest.since!.slice(0, 10)} (${days} days): mu board compact can't remove anything after it${stale.length > 1 ? `; ${stale.length} cursors are that far behind` : ''}`,
    `if nothing reads it any more: mu board drop-cursor ${oldest.name}${oldest.owner ? ` --of ${oldest.owner}` : ''}`,
  )
}

export const CHECKS: Check[] = [node, board, keys, claims, profile, serve, agents, sandbox, daemon, watchers, hops, sync, inbound, sources, cloud, cursors]

/** Runs every check. A check that throws is a problem it found, said as one. */
export async function doctor(context: Context): Promise<{ checks: Result[] }> {
  let who: ReturnType<Shared['who']> | undefined
  let found: Promise<Found> | undefined
  const open = (): Board => {
    if (context.team instanceof Failure) throw context.team
    return context.team
  }
  const shared: Shared = {
    ...context,
    open,
    who: () => (who ??= (async () => open().whoami())()),
    found: () =>
      (found ??= (async (): Promise<Found> => {
        let module: ModulePath | null = null
        try {
          module = chooseModule(context.flags, context.env).module
          if (!module) return { module: null }
          if (existsSync(module.path) && plan(module.path, context.env).kind === 'reexec') return { module, elsewhere: true }
          return { module, team: await loadBoard(module) }
        } catch (error) {
          return { module, error: error instanceof Failure ? error : new Failure('module_failed', message(error)) }
        }
      })()),
  }
  const checks: Result[] = []
  try {
    for (const [at, check] of CHECKS.entries()) {
      try {
        checks.push(await check(shared))
      } catch (error) {
        checks.push(problem(check.name || `check ${at + 1}`, message(error), fixOf(error, 'mu help')))
      }
    }
  } finally {
    const loaded = found ? await found : null
    if (loaded && 'team' in loaded) loaded.team.close()
  }
  return { checks }
}

/** A line per check, then how many problems there are. */
export function doctorText(report: { checks: Result[] }): string {
  const lines = report.checks.map((check) => `${(check.ok ? 'ok' : 'problem').padEnd(9)}${check.name.padEnd(9)}${check.detail}${check.fix ? `  fix: ${check.fix}` : ''}`)
  const problems = report.checks.filter((check) => !check.ok).length
  return [...lines, '', problems ? `${problems} ${problems === 1 ? 'problem' : 'problems'}` : 'every check is ok'].join('\n')
}
