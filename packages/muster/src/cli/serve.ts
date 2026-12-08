// What `mu serve` does: serve this machine's board over HTTP and the MCP endpoint at /mcp, run the board module's watchers and
// hooks beside it, and print the token a terminal asks for. `mu daemon` is in daemon-command.ts, which shares `declaredIn` and
// `sayModuleFailed` from here. The command is a function of `main` because the MCP tool runs the CLI against this same server,
// and main.ts is not imported from here; its entry in the commands table is built by passing it in.
import { VERSION } from '../version.ts'
import { Failure } from '../failure.ts'
import type { Host } from '../watch/host.ts'
import { list, on, str } from './args.ts'
import { clashWithWorkflows, runDaemon } from '../daemon/daemon.ts'
import { SERVE_SPEC, self as thisCopy, type ModulePath } from './module.ts'
import { loadWorkflows } from '../daemon/workflows.ts'
import { boardOpened } from '../daemon/lease.ts'
import { answer as answerMcp, headerProblem as mcpHeaders } from './mcp.ts'
import { stopAll as stopMcpTasks } from './mcp-tasks.ts'
import { isLoopback, listen, type Authenticate } from '../serve/server.ts'
import { boardKey, retiredKeys } from '../serve/token.ts'
import { loadOidc } from '../serve/oidc.ts'
import { armInbound } from '../serve/inbound.ts'
import { type Command, type Io, type Module, type Run } from './context.ts'

/** The CLI's entry, for the MCP tool that runs it against this server. */
type Main = (argv: readonly string[], io: Io) => Promise<number>

/** A module that didn't load, said so nobody misses it: in a log, it is the line that explains the rest. */
export function sayModuleFailed(io: Io, module: Module) {
  const error = module.error!
  io.err(`error: board module not loaded: ${error.message}`)
  if (error.hint) io.err(`  ${error.hint}`)
}

/** What a module declares, by name, for the check against workflows.json. */
export const declaredIn = (run: Run, module: ModulePath) => ({ path: module.path, names: run.team.watchers.map((watcher) => watcher.name), hooks: run.team.hooks.map((hook) => hook.name) })

export const serveCommands = (main: Main): Record<string, Command> => ({
  serve: {
    spec: SERVE_SPEC,
    async run(run, parsed) {
      const me = await run.team.whoami()
      if (me.mode !== 'file') throw new Failure('forbidden', 'mu serve serves a board on this machine.')
      // A module's sync that can't run stops the server before it listens, as it stops mu daemon run: served
      // without it, the module's watchers and sync would both be off, and only its log would say so.
      if (run.module && !run.module.error) run.team.backend.syncCheck?.()
      const key = boardKey(me.where)
      const port = Number(str(parsed.flags, 'port') ?? run.io.env.MUSTER_PORT ?? 4100)
      const host = str(parsed.flags, 'host') ?? run.io.env.MUSTER_HOST ?? '127.0.0.1'
      // In a container the names come from its environment, beside any given as flags.
      const allowed = [...list(parsed.flags, 'allow-host'), ...(run.io.env.MUSTER_ALLOW_HOSTS ?? '').split(',').map((name) => name.trim()).filter(Boolean)]
      // The reverse proxies whose X-Forwarded-For names a request's client, for the limits on the routes with no token.
      const proxies = [...list(parsed.flags, 'trust-proxy'), ...(run.io.env.MUSTER_TRUST_PROXIES ?? '').split(',').map((name) => name.trim()).filter(Boolean)]
      let serving
      // The MCP tool runs the CLI against this same server, with the caller's token: every request it makes
      // passes the token checks any other client's does.
      let self = ''
      const allowJoins = on(parsed.flags, 'allow-joins') || run.io.env.MUSTER_ALLOW_JOINS === '1'
      const mcp = (message: unknown, as: { token: string; profile: string | null }, signal: AbortSignal, notify: (note: object) => void) =>
        // It is this server calling itself, at the address it listens on: nothing crosses a network it doesn't own.
        answerMcp(message, { MUSTER_URL: self, MUSTER_TOKEN: as.token, MUSTER_INSECURE_HTTP: '1', ...(as.profile ? { MUSTER_PROFILE: as.profile } : {}) }, main, { signal, notify })
      // The workloads the owner trusts to sign in with their platform's token. A file that is wrong stops the board here.
      const oidc = loadOidc()
      // Who a request with no token is from, when the module says so: board({ serve: { authenticate } }).
      const authenticate = run.module && !run.module.error ? ((run.team as unknown as Record<symbol, unknown>)[Symbol.for('muster.authenticate')] as Authenticate | undefined) : undefined
      if (authenticate) run.io.err('sign-in  requests with no token are named by the module\'s authenticate')
      // The module's inbound webhooks: a secret that isn't set stops the board before it listens, as a sync's does,
      // rather than leave a webhook that refuses every delivery and says so only in its log.
      const inbound = run.module && !run.module.error ? (run.team.inbound ?? []) : []
      const outgoing = run.module && !run.module.error ? (run.team.hooks ?? []).map((hook) => hook.secret) : []
      armInbound(inbound, run.io.env, outgoing)
      try {
        serving = await listen({ backend: run.team.backend, key, retired: retiredKeys(me.where), port, host, hosts: allowed, ...(proxies.length ? { proxies } : {}), mcp, mcpHeaders, allowJoins, oidc, log: (line) => run.io.err(line), ...(authenticate ? { authenticate } : {}), ...(inbound.length ? { inbound, env: run.io.env, outgoing } : {}) })
        self = serving.url
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') throw new Failure('port_in_use', `Port ${port} is taken.`, { hint: 'Pass --port, or stop what holds it.' })
        throw error
      }
      run.io.out(`board  ${me.where}`)
      // Which module, and which muster runs it: after a re-exec, the project's own.
      if (run.module && !run.module.error) run.io.out(`module ${run.module.path}  muster ${VERSION} ${thisCopy().root}`)
      run.io.out(`url    ${serving.url}`)
      run.io.out(`mcp    ${serving.url}/mcp`)
      if (!isLoopback(host)) run.io.out(`listen ${host}  for ${allowed.join(', ')}`)
      if (proxies.length) run.io.out(`proxies ${proxies.join(', ')}  trusted: their X-Forwarded-For names the client`)
      if (allowJoins) run.io.out(`joins  open: mu join <url> --as <name>, then mu join approve <code>`)
      for (const hook of inbound) run.io.out(`inbound ${serving.url}/inbound/${hook.name}  ${hook.creates === 'task' ? (hook.ready ? 'a task' : 'a held task') : 'a message'} in ${hook.channel}`)
      if (oidc.length) run.io.out(`oidc   ${oidc.length === 1 ? '1 workload signs' : `${oidc.length} workloads sign`} in with mu token exchange: ${oidc.map((trust) => trust.name).join(', ')}`)
      // What follows reads the board: its file is opened without blocking, so the server answers its health check
      // while another process holds it.
      let opened = false
      try {
        opened = await boardOpened(run.team.backend, run.io.stop)
      } finally {
        // Stopped, or the board can't be opened at all: the port is given back, as when it stops later.
        if (!opened) await serving.close()
      }
      if (!opened) return 0
      if (on(parsed.flags, 'no-token')) {
        // A server's output usually ends up in a log: a token there is a token anyone reading the log holds.
        run.io.out('token  none printed: make one with mu token create')
      } else if (!run.io.tty && !on(parsed.flags, 'print-token')) {
        // Piped or redirected, it is being kept: under a service manager, in a container, in CI. A token that
        // opens the whole board for a month isn't written there unless whoever started it says so.
        run.io.out('token  none printed: this is not a terminal. Make one with mu token create, or pass --print-token')
      } else {
        // Made the way `mu token create` makes one, so the board has a record of it: it is in `mu token list`,
        // and `mu token revoke` stops it if this output ends up somewhere it shouldn't.
        try {
          const made = await run.team.backend.tokens.create({ profile: null, can: {}, ttl: 30 * 86_400 })
          run.io.out('')
          run.io.out(`    # a token for you, good for 30 days (mu token revoke ${made.record.id} stops it):`)
          run.io.out(`    export MUSTER_URL=${serving.url}`)
          run.io.out(`    export MUSTER_TOKEN=${made.token}`)
        } catch (error) {
          // A board that already keeps as many tokens as it will is still served: it only prints no new one.
          if (!(error instanceof Failure) || error.reason !== 'too_many_tokens') throw error
          run.io.out(`token  none printed: ${error.message} Revoke some with mu token revoke.`)
        }
      }
      // A workflows file that is wrong means requests aren't read at all: they wait, and are answered once
      // it is fixed and the server restarted, never refused for a typo. The board is served either way.
      let workflows: ReturnType<typeof loadWorkflows> | undefined
      try {
        workflows = loadWorkflows()
      } catch (error) {
        run.io.err(`error: ${(error as Error).message}`)
        run.io.err('  No workflow requests are read until that is fixed and the server restarted.')
      }
      // A server's output is its address and its token. What a workflow couldn't start is worth adding.
      const log = (line: string) => {
        if (/^(failed|dropped) {2,}workflow /.test(line)) run.io.err(line)
      }
      // The module's watchers run here too, each on its own lease. A module that didn't load is said
      // loudly, and the board is served without it; one whose names clash costs its watchers, never the server.
      if (run.module?.error) {
        sayModuleFailed(run.io, run.module)
        run.io.err(`  Serving ${me.where} without it: none of its watchers run until it is fixed and the server restarted.`)
      }
      let watching: Host | null = null
      if (run.module && !run.module.error) {
        const clash = clashWithWorkflows(declaredIn(run, run.module), workflows ?? [])
        if (clash) {
          run.io.err(`error: ${clash.message}`)
          run.io.err(`  The module's watchers ${run.team.hooks.length ? 'and hooks ' : ''}don't run until that is fixed and the server restarted.`)
          if (clash.hint) run.io.err(`  ${clash.hint}`)
        } else {
          try {
            // A hook that delivered is not news on a server's error output; what failed is.
            watching = run.team.start({ signal: run.io.stop, log: (line) => (/^sent {6}hook /.test(line) ? undefined : run.io.err(line)) })
          } catch (error) {
            run.io.err(`error: ${(error as Error).message}`)
          }
        }
      }
      try {
        // The same lease the daemon takes: whichever started first ticks, and the other only serves.
        const ended = await runDaemon({ team: run.team, ...(workflows ? { workflows } : {}), stop: run.io.stop, log })
        if (ended === 'held') await new Promise<void>((resolve) => (run.io.stop.aborted ? resolve() : run.io.stop.addEventListener('abort', () => resolve())))
      } finally {
        // Each run in flight is recorded before the board is closed.
        watching?.stop()
        await watching?.done
        // MCP tasks end with the process: a claim one made that nobody collected is given back while the
        // server can still take the request.
        await stopMcpTasks()
        // Whatever went wrong, the port is given back: a server left listening would keep the process alive for ever.
        await serving.close()
      }
      return 0
    },
  },
})
