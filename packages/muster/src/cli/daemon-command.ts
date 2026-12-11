// What `mu daemon` does: run the board module's watchers and workflows, check that a watcher wakes something, install or remove
// the service that keeps it running, and report on it (`status`), with the restart guard that stops a daemon that keeps
// crashing. The guard and service names (`serviceOf`, `guardOf`, `counted`) are used by dispatch in main.ts too. `mu serve`
// is in serve.ts, which `declaredIn` and `sayModuleFailed` are shared from.
import { createHash } from 'node:crypto'
import { VERSION } from '../version.ts'
import type { Filter } from '../core/reads.ts'
import { Failure, misuse } from '../failure.ts'
import { ROOT, type Board } from '../handle.ts'
import type { Host } from '../watch/host.ts'
import { duration, list, str, type Flags, type Parsed } from './args.ts'
import { outageText, span, who } from './format.ts'
import { FAILING_PAUSE, daemonWorkflows, runDaemon } from '../daemon/daemon.ts'
import { leftover } from '../config/retired.ts'
import { DAEMON_SPEC, defaultModule, endLaunch, invokedAs, launchGuard, self as thisCopy } from './module.ts'
import { boardPath } from '../backend/file.ts'
import { DROPPED, HOOKS_LEASE, armHooks, ping, why } from '../daemon/hooks.ts'
import { GAVE_UP, checkWrite } from '../daemon/check.ts'
import * as guard from '../daemon/guard.ts'
import * as launchd from '../daemon/launchd.ts'
import { managerFor, services } from '../daemon/service.ts'
import * as systemd from '../daemon/systemd.ts'
import { configDir } from './claims.ts'
import { basename } from 'node:path'
import { refusedProgram, systemProgram } from '../runner/program.ts'
import { WAKE_REFUSED } from '../model.ts'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { declaredIn } from './serve.ts'
import { UNREACHABLE, print, sleep, stopCode, type Command, type Io, type Run } from './context.ts'

/** A filter as one line: the keys `mu tail` takes, with their values. */
const tailText = (tail: Filter) => {
  const parts = Object.entries(tail).flatMap(([key, value]) => (value === undefined ? [] : [`${key}=${Array.isArray(value) ? value.join(',') : String(value)}`]))
  return parts.length ? parts.join(' ') : 'everything'
}

/**
 * Each watcher a module declares, as `mu daemon status` shows it: what it listens for, which host holds
 * its lease now, and how far its place (the cursor `watch:<name>`, kept as its profile) is behind the
 * board's head. A place that is null means it has never run.
 */
async function moduleWatchers(run: Run) {
  // The handle the host runs them on, whatever profile the module exported: the cursor is kept as it.
  const root = (run.team as unknown as Record<symbol, () => Board>)[ROOT]!()
  const head = await root.head()
  return Promise.all(
    run.team.watchers.map(async (watcher) => {
      const held = await root.backend.leases?.holder(`watch:${watcher.name}`)
      const me = watcher.as !== null ? root.as(watcher.as) : root
      const place = await me.cursorGet(`watch:${watcher.name}`)
      // What it hasn't got past: the events after its place that its filter matches, counted up to a page.
      const behind = place === null ? null : (await me.events({ after: place, filter: watcher.tail, limit: LAG_PAGE, through: head })).events.length
      return { name: watcher.name, tail: watcher.tail, as: watcher.as, holder: held?.holder ?? null, lag: behind }
    }),
  )
}

/** How far back `mu daemon status` looks for wake-ups refused at the hop limit, in events. */
const REFUSED_LOOK = 5000

/**
 * The wake-ups refused at the hop limit in the latest stretch of the log: how many, and the latest. A
 * loop that was stopped is something to look at, so status says so; `mu tail --type wake.refused` lists them.
 */
async function refusedWakes(run: Run): Promise<{ limit: number; count: number; latest: number | null; looked: number }> {
  const root = (run.team as unknown as Record<symbol, () => Board>)[ROOT]!()
  const head = await root.head()
  const read = (after: number) => root.events({ after, filter: { types: [WAKE_REFUSED] }, limit: 1000, through: head })
  // A board compacted past that stretch reads what it holds.
  const page = await read(Math.max(0, head - REFUSED_LOOK)).catch((error) => {
    if ((error as { reason?: string }).reason === 'cursor_compacted') return read(0)
    throw error
  })
  const latest = page.events.at(-1)
  // The limit the latest refusal was past, as it recorded it: a watcher or hook may have its own.
  const limit = typeof latest?.data.limit === 'number' ? latest.data.limit : run.team.hopLimit
  return { limit, count: page.events.length, latest: latest?.seq ?? null, looked: REFUSED_LOOK }
}

/**
 * Each outgoing webhook a module declares, as `mu daemon status` shows it: where it sends, what it
 * listens for, which host holds the `hooks` lease, and how far its cursor is behind the board's head.
 */
async function moduleHooks(run: Run) {
  if (run.team.hooks.length === 0) return []
  const root = (run.team as unknown as Record<symbol, () => Board>)[ROOT]!()
  const head = await root.head()
  const held = await root.backend.leases?.holder(HOOKS_LEASE)
  return Promise.all(
    run.team.hooks.map(async (hook) => {
      const place = await root.cursorGet(`hook:${hook.name}`)
      const behind = place === null ? null : (await root.events({ after: place, filter: hook.tail, limit: LAG_PAGE, through: head })).events.length
      return { name: hook.name, url: hook.url, tail: hook.tail, body: hook.body, holder: held?.holder ?? null, lag: behind }
    }),
  )
}

/** The most events `mu daemon status` counts behind a watcher's place: past it, it says so with a +. */
const LAG_PAGE = 500

/**
 * Writes something a watcher's filter matches and waits for a reply: proof that the daemon is running,
 * the filter matches, the gate lets it through, and the command it runs wakes something that answers.
 */
async function checkWatcher(run: Run, parsed: Parsed, mode: string, guardAt: string): Promise<number> {
  const wanted = parsed.positionals[1]
  if (wanted === undefined) throw misuse('missing_watcher', 'Say which watcher or outgoing webhook: mu daemon check <name>.')
  const module = run.module && !run.module.error ? run.module : null
  if (module) daemonWorkflows(declaredIn(run, module))
  const hook = module ? run.team.hooks.find((each) => each.name === wanted) : undefined
  if (hook) {
    // A hook answers nothing on the board, so its check is the delivery itself: signed like a real one, sent from here.
    const [armed] = armHooks([hook], run.io.env)
    const started = Date.now()
    // oxlint-disable-next-line no-restricted-globals -- SPEC §2's one exception: the owner's own service, not a board.
    const sent = await ping(armed!, { now: () => Date.now(), fetch })
    if (!sent.ok) {
      throw new Failure('hook_failed', `Outgoing webhook "${hook.name}" wasn't delivered: ${why(sent)}.`, {
        hint: sent.status === null ? `Nothing answered at ${new URL(hook.url).host}.` : 'The receiver answered, and refused it: check that it verifies with the same secret.',
        data: { hook: hook.name, status: sent.status },
      })
    }
    const delivered = { hook: hook.name, status: sent.status, ms: Date.now() - started }
    print(run, delivered, () => `delivered  ${hook.name}  HTTP ${sent.status}  in ${delivered.ms}ms`)
    return 0
  }
  const watcher = module ? run.team.watchers.find((each) => each.name === wanted) : undefined
  if (!watcher) {
    throw new Failure('unknown_watcher', module ? `${module.path} declares no watcher or outgoing webhook named "${wanted}".` : `No watcher or outgoing webhook is named "${wanted}": there is no board module to declare one.`, {
      exit: 2,
      hint: module ? 'Watchers and outgoing webhooks are declared in the board module: board({ watch, hooks }).' : 'Declare them in a board module, ~/.config/muster/board.ts or one named with --module.',
    })
  }
  const write = checkWrite(watcher, { ...(str(parsed.flags, 'in') !== undefined ? { in: str(parsed.flags, 'in')! } : {}), principal: (await run.team.backend.self(null)).principal })
  const timeout = duration(str(parsed.flags, 'timeout') ?? '5m', 'timeout') * 1000
  // Nothing runs a watcher unless a host holds its lease, `watch:<name>`. Say so now, not after the
  // timeout. Read, never taken: taking it to look would hand the role to this command for a moment.
  if (mode === 'file' && !(await run.team.backend.leases?.holder(`watch:${watcher.name}`))) {
    // A daemon the restart guard stopped is the reason, when there is one.
    const { parked } = guard.readGuard(guardAt)
    if (parked) throw new Failure('daemon_stopped', parked.why, { hint: `Stopped since ${parked.at}; it tries again at ${guard.retryAt(parked)}. Its log says what failed: ${join(configDir(), 'logs')}.`, next: ['mu daemon reset'] })
    throw new Failure('watcher_not_running', `Watcher "${watcher.name}" is declared in ${module!.path}, and nothing runs it: it is declared but not started.`, {
      hint: 'Run the module with mu daemon run or mu serve, or call team.start() in your own process.',
      next: ['mu daemon run', 'mu daemon install'],
    })
  }
  const author = write.as ? run.team.as(write.as) : run.team
  const after = await run.team.head()
  const sent =
    write.kind === 'post'
      ? await author.post({ channel: write.channel, text: write.text, labels: write.labels, noSync: true })
      : await author.reply({ to: write.to, text: write.text, noSync: true })
  const thread = write.kind === 'post' ? sent.id : write.to
  const started = run.now()
  const deadline = Date.now() + timeout
  let cursorAt = after
  let pause = 100
  for (;;) {
    const page = await run.team.events({ after: cursorAt, filter: { re: thread, types: ['message.posted'] }, limit: 50 })
    cursorAt = page.cursor
    for (const event of page.events) {
      if (event.message?.id === sent.id) continue
      if (GAVE_UP.test(event.message?.text ?? '')) {
        throw new Failure('wake_failed', `Watcher "${watcher.name}" ran its command, and the command kept failing.`, { hint: `Its log says why: ${join(configDir(), 'logs')}.`, data: { thread } })
      }
      // A hook's note that it gave up on the check's own message is the daemon talking, not what the watcher woke.
      if (DROPPED.test(event.message?.text ?? '')) continue
      const answered = { watcher: watcher.name, thread, by: event.by, seconds: Math.round((run.now() - started) / 1000) }
      print(run, answered, () => `answered  #${thread}  by ${who(event.by)}  in ${span(run.now() - started)}`)
      return 0
    }
    if (run.io.stop.aborted) return stopCode(run.io.stop)
    if (Date.now() >= deadline) {
      throw new Failure('timeout', `Nothing answered in #${thread} within ${span(timeout)}.`, {
        hint: 'The daemon is running: check the watcher\'s filter, its gate, and what its command starts.',
        data: { thread },
        next: [`mu read ${thread}`],
      })
    }
    await sleep(Math.min(pause, Math.max(0, deadline - Date.now())), run.io.stop)
    pause = Math.min(pause * 2, 1000)
  }
}

/** How often a stopped daemon reads its record again, to see whether it may start. */
const GUARD_POLL = 2000

/**
 * Counts a start of the daemon in its restart guard, runs it, and takes the start off again when it ended
 * cleanly; one that crashed stays counted. Stopped, it stays up doing nothing, so the service manager has
 * nothing to restart. It reads its record again now and then: an hour on, or once someone runs
 * mu daemon reset, it starts afresh.
 */
export async function counted(path: string, io: Io, body: () => Promise<number>): Promise<number> {
  let at = Date.now()
  let parked = guard.begin(path, at)
  if (parked) {
    io.err(`error: ${parked.why}`)
    io.err(`  Stopped since ${parked.at}. What made it fail is earlier in this log.`)
    io.err(`  It tries again at ${guard.retryAt(parked)}. Fix it, then, to try now: mu daemon reset`)
    while (parked) {
      await sleep(GUARD_POLL, io.stop)
      if (io.stop.aborted) return 0
      at = Date.now()
      parked = guard.begin(path, at)
    }
    io.err('trying again')
  }
  // Counted under its board now: the start counted before the module loaded is taken back.
  endLaunch()
  const code = await body()
  if (code === 0) guard.ended(path, at)
  return code
}

/**
 * The service a daemon on a board module is, from the board the module opens: its restart guard, and
 * the name of its LaunchAgent and log. Named for the board; with the folder's hash beside it when the
 * board isn't where MUSTER_DIR would put one of its name, so two modules for two boards never share one.
 */
export function serviceOf(team: Board): { name: string; path: string } {
  const where = team.backend.where
  const board = /^[a-z0-9_-]+$/.test(basename(where, '.db')) && where.endsWith('.db') ? basename(where, '.db') : 'module'
  let usual = ''
  try {
    usual = boardPath({ name: board })
  } catch {
    // Not a name MUSTER_DIR could hold.
  }
  const hash = createHash('sha256').update(where).digest('hex').slice(0, 8)
  return { name: where === usual ? board : `${board}-${hash}`, path: guard.guardPath(board, where) }
}

/**
 * The board the daemon's restart guard is kept for: from --board, --dir and --url as the board itself is
 * opened, and worked out without opening it.
 */
export function guardOf(flags: Flags, env: NodeJS.ProcessEnv): { name: string; path: string } {
  const name = str(flags, 'board') ?? env.MUSTER_BOARD ?? 'main'
  const url = str(flags, 'url') ?? env.MUSTER_URL
  const dir = str(flags, 'dir') ?? env.MUSTER_DIR
  return { name, path: guard.guardPath(name, url ?? boardPath({ ...(dir ? { dir } : {}), name })) }
}

/**
 * Who the daemon is on its board. A board at a URL that can't be reached yet (the network is still
 * coming up, the server is restarting) is waited for, as a tick that fails is, never taken for a crash.
 * Returns null when stopped while waiting.
 */
async function reach(run: Run): Promise<Awaited<ReturnType<Board['whoami']>> | null> {
  for (let failing = 1; ; failing++) {
    try {
      return await run.team.whoami()
    } catch (error) {
      if (!UNREACHABLE.has((error as Failure).reason)) throw error
      if (failing === 1) run.io.err(`error     ${(error as Error).message} Trying again.`)
      else if ((failing & (failing - 1)) === 0) run.io.err(`error     ${(error as Error).message}  (${failing} tries in a row)`)
      await sleep(Math.min(FAILING_PAUSE, 1000 * 2 ** failing), run.io.stop)
      if (run.io.stop.aborted) return null
    }
  }
}

export const daemonCommands: Record<string, Command> = {
  daemon: {
    spec: DAEMON_SPEC,
    async run(run, parsed) {
      const { name, path: guardAt } = run.module && !run.module.error ? serviceOf(run.team) : guardOf(parsed.flags, run.io.env)
      const verb = parsed.positionals[0] ?? 'status'
      if (verb === 'check') {
        const me = await run.team.whoami()
        return checkWatcher(run, parsed, me.mode, guardAt)
      }
      if (verb === 'run') {
        const me = await reach(run)
        if (!me) return 0
        // A board at a URL is ticked by its server: every tick from here would be refused. Exit 0, so a
        // service manager leaves it stopped rather than restarting it into the same answer.
        if (!run.team.backend.leases) {
          run.io.err(`error: The board at ${me.where} is ticked by the server it is on.`)
          run.io.err('')
          run.io.err('  Run mu daemon run on that machine, or mu serve there.')
          return 0
        }
        let workflows
        try {
          workflows = daemonWorkflows(run.module ? declaredIn(run, run.module) : undefined)
        } catch (error) {
          // A config a restart can't fix: say so and exit cleanly, so the service manager leaves it stopped.
          run.io.err(`error: ${(error as Error).message}`)
          run.io.err('')
          run.io.err('  Fix it and start the daemon again.')
          return 0
        }
        run.io.out(`board     ${me.where}`)
        if (run.module) run.io.out(`module    ${run.module.path}  muster ${VERSION} ${thisCopy().root}`)
        if (run.module) run.io.out(`watching  ${run.team.watchers.length ? run.team.watchers.map((watcher) => watcher.name).join(' ') : 'none'}`)
        if (run.team.sync.length) run.io.out(`syncing   ${run.team.sync.map((each) => each.key).join(' ')}`)
        if (run.team.hooks.length) run.io.out(`hooks     ${run.team.hooks.length}`)
        if (run.team.sources.length) run.io.out(`sources   ${run.team.sources.map((each) => (each.enabled ? each.name : `${each.name} (disabled)`)).join(' ')}`)
        if (workflows.length) run.io.out(`workflows ${workflows.length}`)
        // The module's watchers, each on its own lease, its sync on `sync` and its hooks on `hooks`: another host running one leaves this one standing by.
        let host: Host | null = null
        try {
          host = run.module ? run.team.start({ signal: run.io.stop, log: run.io.out }) : null
        } catch (error) {
          // A sync's or a hook's secret that isn't set: a restart can't fix it, so a clean exit leaves the service stopped.
          if (!(error instanceof Failure)) throw error
          run.io.err(`error: ${error.message}`)
          if (error.hint) run.io.err(`  ${error.hint}`)
          run.io.err('  Fix it and start the daemon again.')
          return 0
        }
        try {
          // A run that stays up, and ticks, clears the restart guard's count: the starts before it were not a storm.
          const steady = { after: guard.STEADY_AFTER, then: () => guard.steady(guardAt) }
          const tick = () => runDaemon({ team: run.team, workflows, stop: run.io.stop, log: run.io.out, steady })
          let ended = await tick()
          if (ended === 'held') {
            run.io.out('another process already ticks for this board')
            // With a module's watchers to run it stays up, and keeps asking for the tick: when the process
            // that has it stops, this one ticks, so schedules, hooks and workflows never go unrun.
            if (run.team.watchers.length > 0 || run.team.sync.length > 0 || run.team.hooks.length > 0 || run.team.sources.length > 0) {
              run.io.out(`standing by: its ${run.team.watchers.length ? 'watchers' : run.team.sync.length ? 'sync' : run.team.hooks.length ? 'hooks' : 'sources'} run${run.team.watchers.length || run.team.sources.length ? '' : 's'} here, and it ticks when the other stops`)
              while (ended === 'held' && !run.io.stop.aborted) ended = await tick()
            }
          }
        } finally {
          host?.stop()
          await host?.done
        }
        return 0
      }
      // launchd on macOS, a systemd user unit on Linux; none elsewhere, where only install refuses.
      const manager = managerFor(run.io.env)
      const service = manager ? services[manager] : null
      if (verb === 'install') {
        if (!manager) throw new Failure('no_service_manager', `mu daemon install knows launchd on macOS and systemd on Linux, not ${process.platform}.`, { hint: "Run mu daemon run under the supervisor you have, and treat exit 0 as \"don't restart\"." })
        const cliPath = fileURLToPath(new URL('./bin.ts', import.meta.url)).replace(/\/src\/cli\/bin\.ts$/, '/src/cli/bin.ts')
        // A module is recorded by its absolute path, the default one too, and run from the folder it was installed from.
        // The mu that was run, not one a module's project re-exec'd into: that one can vanish with an npm i, and the service with it.
        const program = [process.execPath, invokedAs() ?? process.argv[1] ?? cliPath, 'daemon', 'run', ...(run.module ? ['--module', run.module.path] : [])]
        const log = join(configDir(), 'logs', `daemon-${name}.log`)
        // A service manager starts it with almost no environment: it needs a PATH to find agents and mu, and which board and config.
        const env: Record<string, string> = { PATH: run.io.env.PATH ?? '/usr/bin:/bin' }
        for (const key of ['MUSTER_BOARD', 'MUSTER_CONFIG']) if (run.io.env[key]) env[key] = run.io.env[key]!
        // A board named with --board is the one the service runs, and the one its restart guard is kept for.
        if (str(parsed.flags, 'board') !== undefined) env.MUSTER_BOARD = name
        // What your sync and watchers need, by name: its value now is written into a file only you can read. The
        // LaunchAgent holds it; a systemd unit names a file of its own beside it, so the unit holds no secret.
        const secrets: Record<string, string> = {}
        for (const key of list(parsed.flags, 'env')) {
          if (run.io.env[key] === undefined) throw misuse('missing_env', `${key} isn't set, so there is nothing to give the daemon.`)
          secrets[key] = run.io.env[key]!
        }
        // A launchctl or systemctl muster won't run is said before anything changes, the restart guard included. One that isn't
        // there at all is said by the install, which knows what to say of it.
        try {
          if (manager === 'systemd') systemProgram('systemctl', 'MUSTER_SYSTEMCTL')
          else systemProgram('launchctl', 'MUSTER_LAUNCHCTL')
        } catch (error) {
          if (refusedProgram(error)) throw error
        }
        // Installing again is trying again: a daemon the restart guard stopped starts afresh.
        guard.reset(guardAt)
        const cwd = process.cwd()
        const home = run.io.env.HOME ?? homedir()
        const xdg = run.io.env.XDG_CONFIG_HOME
        const common = { board: name, program, ...(run.io.env.MUSTER_DIR ? { dir: run.io.env.MUSTER_DIR } : {}), log, ...(run.module ? { cwd } : {}) }
        const path = manager === 'systemd' ? systemd.install({ ...common, env, secrets, home, ...(xdg ? { xdg } : {}) }) : launchd.install({ ...common, env: { ...env, ...secrets }, home })
        const kept = manager === 'systemd' && Object.keys(secrets).length ? systemd.envPath(name, home, xdg) : null
        return print(run, { installed: path, log, ...(kept ? { secrets: kept } : {}), ...(run.module ? { module: run.module.path, cwd } : {}) }, () => [`installed  ${path}`, `log        ${log}`, ...(kept ? [`secrets    ${kept}`] : []), ...(run.module ? [`module     ${run.module.path}`, `cwd        ${cwd}`] : []), 'starts at login, restarts after a crash', list(parsed.flags, 'env').length ? `carries    ${list(parsed.flags, 'env').join(' ')}` : 'pass --env NAME for each secret your sync, watchers or outgoing webhooks need'].join('\n'))
      }
      if (verb === 'uninstall') {
        const home = run.io.env.HOME ?? homedir()
        const removed = manager === 'systemd' ? systemd.uninstall({ board: name, home, ...(run.io.env.XDG_CONFIG_HOME ? { xdg: run.io.env.XDG_CONFIG_HOME } : {}) }) : manager === 'launchd' ? launchd.uninstall({ board: name, home }) : { path: '', wasLoaded: false }
        return print(run, removed, () => (removed.wasLoaded ? `removed  ${removed.path}` : 'not installed'))
      }
      if (verb === 'reset') {
        // Asked first: a launchctl or systemctl muster refuses stops the reset before it clears anything.
        const installed = service?.loaded(name) ?? false
        // The starts counted before the module loaded, too: a module whose install was broken.
        const launched = run.module ? guard.reset(launchGuard(run.module.path)) : null
        const parked = guard.reset(guardAt) ?? launched
        if (installed) service!.start(name)
        return print(run, { reset: parked !== null, started: installed }, () =>
          [
            parked ? `reset     stopped since ${parked.at}` : 'reset     it had not stopped',
            installed ? `started   ${service!.label(name)}` : 'not installed: start it with mu daemon run',
          ].join('\n'),
        )
      }
      if (verb === 'status') {
        // A stopped daemon is said first: it is the line that matters most.
        const kept = guard.readGuard(guardAt)
        const recent = kept.starts.filter((at) => run.now() - at < guard.RESTART_WINDOW).length
        const loaded = run.module && !run.module.error ? run.module : null
        if (loaded) daemonWorkflows(declaredIn(run, loaded))
        // A file from before board modules, left in the config folder: run and serve refuse to start while it is there.
        const retired = leftover().map((file) => file.path)
        const running = service?.loaded(name) ?? false
        const watching = loaded ? await moduleWatchers(run) : []
        // The module's sync, by name, and which host holds its lease. Its secrets aren't read: status runs where they aren't.
        const syncHolder = loaded && run.team.sync.length ? ((await run.team.backend.leases?.holder('sync'))?.holder ?? null) : null
        // A platform the sync found down, as the board keeps it: whichever process found it.
        const down = loaded && run.team.sync.length ? await (run.team.backend.syncOutages?.() ?? []) : []
        const syncing = loaded
          ? run.team.sync.map((each) => {
              const outage = down.find((found) => found.key === each.key)
              return { key: each.key, type: each.type, env: each.env, holder: syncHolder, outage: outage ? { times: outage.times, since: outage.since, until: outage.until } : null }
            })
          : []
        const sending = loaded ? await moduleHooks(run) : []
        // Status reads what it can: a board it can't open has its own line elsewhere, and this one waits.
        const refused = await refusedWakes(run).catch(() => null)
        const module = run.module ? { path: run.module.path, ...(run.module.error ? { error: run.module.error.toJSON() } : {}), watchers: watching, sync: syncing, ...(sending.length ? { hooks: sending } : {}) } : null
        // A module watcher nothing holds is declared and not running: the module may be fine, and nothing hosts it.
        const idle = watching.filter((watcher) => watcher.holder === null)
        return print(run, { installed: running, parked: kept.parked ? { ...kept.parked, retry: guard.retryAt(kept.parked) } : null, starts: recent, module, ...(refused ? { hops: refused } : {}), ...(retired.length ? { retired } : {}) }, () =>
          [
            `service   ${running ? 'loaded' : 'not installed'}`,
            kept.parked ? `stopped   since ${kept.parked.at}: ${kept.parked.why} It tries again at ${guard.retryAt(kept.parked)}, or now with mu daemon reset.` : `restarts  ${recent} quick starts in ${guard.RESTART_WINDOW / 60_000} minutes; it stops at ${guard.RESTART_LIMIT}`,
            run.module ? `module    ${run.module.path}${run.module.error ? `  not loaded: ${run.module.error.message}` : ''}` : `module    none: watchers, sync and outgoing webhooks are declared in one, ${defaultModule()} or --module`,
            ...watching.map((watcher) => `watch     ${watcher.name}  ${tailText(watcher.tail)}${watcher.as ? `  as ${watcher.as}` : ''}  ${watcher.holder ? `held by ${watcher.holder}` : 'not running'}  ${watcher.lag === null ? 'not started' : `lag ${watcher.lag}${watcher.lag >= LAG_PAGE ? '+' : ''}`}`),
            ...syncing.map((each) => `sync      ${each.key}  ${each.type}${each.env.length ? `  reads ${each.env.join(' ')}` : ''}  ${each.holder ? `held by ${each.holder}` : 'not running'}${each.outage ? `  ${outageText(each.outage)}` : ''}`),
            ...sending.map((hook) => `hook      ${hook.name}  ${new URL(hook.url).host}  ${tailText(hook.tail)}  ${hook.holder ? `held by ${hook.holder}` : 'not running'}  ${hook.lag === null ? 'not started' : `lag ${hook.lag}${hook.lag >= LAG_PAGE ? '+' : ''}`}`),
            ...(idle.length || (sending.length && !sending[0]!.holder) ? [`warning   declared but not started: ${[...idle.map((watcher) => watcher.name), ...(sending.length && !sending[0]!.holder ? sending.map((hook) => hook.name) : [])].join(' ')}. Run mu daemon run or mu serve with this module, or start() it in your own process.`] : []),
            ...(refused && refused.count > 0 ? [`warning   ${refused.count} ${refused.count === 1 ? 'wake-up' : 'wake-ups'} refused at the hop limit in the last ${refused.looked} events, the latest at ${refused.latest}, past a limit of ${refused.limit}: a loop was stopped. mu wait --type wake.refused --after ${refused.latest! - 1} shows it.`] : []),
            ...retired.map((path) => `warning   ${path} is no longer read: mu daemon run and mu serve refuse to start until it is moved into a board module and deleted.`),
          ].join('\n'),
        )
      }
      throw misuse('unknown_command', `Unknown daemon command "${verb}".`, 'One of: run, check, install, uninstall, status, reset.')
    },
  },
}
