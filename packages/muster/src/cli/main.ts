import { VERSION } from '../version.ts'
import { ask as askForUpdate, checkPath, readChecked, updateNotice } from './update.ts'
import { Failure, misuse } from '../failure.ts'
import { board, type Board } from '../handle.ts'
import { on, parse, str, type Flags, type Parsed, type Spec, distance } from './args.ts'
import { jsonText, terminalText } from './format.ts'
import { leftover, refuseRetired } from '../config/retired.ts'
import { chooseModule, endLaunch, loadBoard, loadsModule, refusal } from './module.ts'
import { HELP, helpFor, startHelp } from './help.ts'
import { PLAIN, painter } from './colour.ts'
import { DOCTOR_SPEC, doctor, doctorText } from './doctor.ts'
import { JUDGE_SPEC, judgeCommand } from './judge.ts'
import { basename } from 'node:path'
import { CHECK_UNAVAILABLE } from '../runner/verify.ts'
import { http } from '../backend/http.ts'
import { openBoard, whereOf } from './open.ts'
import { confinedCwd, refusesIn } from './run-guards.ts'
import { estimate, estimateLine, runAgent, runLog, worktreesCommand } from './run.ts'
import { tasks } from './tasks.ts'
import { NO_BOARD, joined, refuseByWithoutReady, print, stopCode, type Command, type Io, type Module } from './context.ts'
import { accessCommands, connectCommands } from './access.ts'
import { adminCommands, boardCommands, demoCommands, syncCommands } from './board-commands.ts'
import { listenCommands, messageCommands } from './messages.ts'
import { counted, daemonCommands, guardOf, serviceOf } from './daemon-command.ts'
import { sourcesCommands } from './sources-command.ts'
import { sayModuleFailed, serveCommands } from './serve.ts'

const commands: Record<string, Command> = joined(accessCommands, messageCommands, boardCommands, {
  judge: {
    spec: JUDGE_SPEC,
    board: false,
    run: (run, parsed) => judgeCommand(run.io, parsed),
  },

  doctor: {
    spec: DOCTOR_SPEC,
    // It opens the board itself: a board it can't open, such as a URL with no token, is a problem it reports.
    board: false,
    async run(run, parsed) {
      let team: Board | Failure
      try {
        team = openBoard(whereOf(parsed.flags, run.io.env))
      } catch (error) {
        if (!(error instanceof Failure)) throw error
        team = error
      }
      try {
        const report = await doctor({ team, flags: parsed.flags, env: run.io.env, service: (module) => (module ? serviceOf(module) : guardOf(parsed.flags, run.io.env)), refuses: refusesIn, judgeWatcher })
        print(run, report, () => doctorText(report))
        return report.checks.every((check) => check.ok) ? 0 : 1
      } finally {
        if (!(team instanceof Failure)) team.close()
      }
    },
  },

  worktrees: {
    spec: { value: ['cwd', 'worktree-root'], bool: ['force', 'include-gone'] },
    run: (run, parsed) => worktreesCommand(run, parsed),
  },
}, adminCommands, listenCommands, syncCommands, {
  run: {
    spec: { value: ['agent', 'cwd', 'worktree', 'branch', 'base', 'worktree-root', 'model', 'timeout', 'idle-timeout', 'lease', 'ready', 'wait', 'resume', 'budget', 'runner', 'repo', 'by', 'template', 'run'], many: ['label', 'from', 'env', 'allow-host'], bool: ['bypass-permissions', 'safe', 'loop', 'fresh', 'full', 'detach', 'no-install', 'push', 'estimate', 'trust-check', 'task-worktree', 'sandbox', 'trust-external', 'list'] },
    async run(run, parsed) {
      if (parsed.positionals[0] === 'log') return runLog(run, parsed)
      if (str(parsed.flags, 'run') !== undefined || on(parsed.flags, 'list')) throw misuse('unknown_flag', '--run and --list are for mu run log.', 'mu run log <id> --list lists the runs of a task logged here.')
      // Checked here, on what was typed: a cloud worker passes its flags on to each task it runs by ID.
      refuseByWithoutReady(parsed)
      if (on(parsed.flags, 'estimate')) {
        if (str(parsed.flags, 'ready') === undefined) throw misuse('nothing_to_claim', '--estimate says what the ready tasks may cost: pass --ready <channel>.')
        const found = await estimate(run, parsed)
        return print(run, found, () => estimateLine(found))
      }
      // Before a worker takes one task after another, what they may cost, from what this channel's cost lately. Said once, never with --json.
      // A board that won't say (a token closed to reports, a server older than the route) costs the worker nothing: it starts as before.
      if (on(parsed.flags, 'loop') && str(parsed.flags, 'ready') !== undefined && !run.json) {
        const found = await estimate(run, parsed).catch((error: unknown) => {
          if (error instanceof Failure && error.exit === 2) throw error
          return null
        })
        if (found) run.io.out(estimateLine(found))
      }
      if (!on(parsed.flags, 'loop')) return runAgent(run, parsed)
      if (str(parsed.flags, 'ready') === undefined) throw misuse('nothing_to_claim', '--loop takes the next ready task each time: pass --ready <channel>.')
      // A cloud worker keeps its own loop here, a sandbox (on Cloudflare, a container) per task.
      const runner = str(parsed.flags, 'runner')
      if (runner !== undefined && runner !== 'local') return runAgent(run, parsed, () => {}, () => {})
      // A worker: one task after another until the queue has nothing for it.
      let done = 0
      let stopped = ''
      let spent = 0
      const budget = str(parsed.flags, 'budget') === undefined ? undefined : Number(str(parsed.flags, 'budget'))
      if (budget !== undefined && !(budget > 0)) throw misuse('invalid_budget', '--budget is an amount in dollars, more than 0.')
      for (;;) {
        try {
          const code = await runAgent(run, parsed, (kind) => (stopped = kind), (cost) => (spent += cost))
          done += 1
          if (code === 130 || code === 143) return code
          // A usage limit or a sign-in error will meet the next task too: stop, and say why.
          if (stopped === 'quota' || stopped === 'auth') {
            if (!run.json) run.io.out(`stopped: the agent hit ${stopped === 'quota' ? 'a usage limit' : 'a sign-in error'} after ${done} ${done === 1 ? 'task' : 'tasks'}`)
            return 1
          }
          // A check that couldn't run (no key, the model's API down) would hold every task after an agent run each.
          if (stopped === CHECK_UNAVAILABLE) {
            if (!run.json) run.io.out(`stopped: a task's check couldn't run after ${done} ${done === 1 ? 'task' : 'tasks'}, and the task is held`)
            return 1
          }
          if (budget !== undefined && spent >= budget) {
            if (!run.json) run.io.out(`stopped: spent $${spent.toFixed(2)} of a $${budget.toFixed(2)} budget after ${done} ${done === 1 ? 'task' : 'tasks'}`)
            return 0
          }
        } catch (error) {
          if (error instanceof Failure && error.reason === 'over_budget') {
            if (!run.json) run.io.out(`stopped: ${error.message}`)
            return 0
          }
          if (error instanceof Failure && (error.reason === 'nothing_ready' || error.reason === 'timeout')) {
            if (!run.json) run.io.out(`nothing more is ready: worked ${done} ${done === 1 ? 'task' : 'tasks'}`)
            return 0
          }
          throw error
        }
        if (run.io.stop.aborted) return stopCode(run.io.stop)
      }
    },
  },
}, demoCommands, connectCommands, serveCommands(main), daemonCommands, sourcesCommands, {
  tasks: {
    spec: {
      value: ['state', 'limit', 'for', 'lease', 'ready', 'wait', 'result', 'kind', 'file', 'idempotency-key', 'by', 'hold', 'reason', 'channel', 'verify', 'judge', 'verify-attempts', 'verify-timeout', 'vouch', 'while-alive'],
      many: ['label', 'needs', 'from', 'attach'],
      bool: ['claim', 'no-sync', 'round', 'pool', 'none', 'no-count', 'latest', 'trust-check'],
    },
    run: tasks,
  },
})

/**
 * What `mu doctor` reads of a watcher's command started in `folder`: whether it is a `mu run` whose working folder the run refuses,
 * as `startAgent` judges it. A `mu` that isn't `mu run`, or a run not confined there, is judged fine; anything else, such as a
 * function, a shell or words that don't parse, can't be judged.
 */
function judgeWatcher(words: readonly string[] | null, folder: string, env: NodeJS.ProcessEnv): { judged: false } | { judged: true; refused?: Failure } {
  if (words === null || !['mu', 'muster'].includes(basename(words[0] ?? ''))) return { judged: false }
  if (words[1] !== 'run') return { judged: true }
  let parsed: Parsed
  try {
    parsed = parse(words.slice(2), commands.run!.spec)
  } catch {
    return { judged: false }
  }
  const cwd = confinedCwd(parsed, folder)
  const refused = cwd === undefined ? undefined : refusesIn(cwd, env)
  return refused ? { judged: true, refused } : { judged: true }
}

function fail(io: Io, json: boolean, error: unknown): number {
  if (error instanceof Failure) {
    if (json) io.err(JSON.stringify({ error: error.toJSON() }, null, 2))
    else {
      const lines = [`error: ${error.message}`]
      // Why, kept out of what a server answers: here, on a board in a file, the one reading is its owner.
      if (error.cause instanceof Error) lines.push(`why:   ${error.cause.message}`)
      const ways = [...(error.hint ? [error.hint] : []), ...error.next].slice(0, 2)
      if (ways.length) lines.push('', ...ways.map((way) => `  ${way}`))
      io.err(lines.join('\n'))
    }
    return error.exit
  }
  const message = error instanceof Error ? error.message : String(error)
  if (json) io.err(JSON.stringify({ error: { reason: 'internal', message } }, null, 2))
  else io.err(`error: ${message}`)
  return 1
}

/** What other tools call a command here. Only names: nothing reads what a message says. */
const ALIASES: Record<string, string> = {
  claim: 'tasks claim',
  assign: 'tasks assign',
  complete: 'tasks complete',
  task: 'tasks',
  find: 'search',
  grep: 'search',
  mentions: 'wait --mentions <who>',
  watch: 'tail',
  ls: 'channels',
  send: 'post',
}

/** The command a name that isn't one was most likely meant to be: what another tool calls it, or a slip of the keys. */
export function meantCommand(name: string, names: readonly string[]): string | undefined {
  if (Object.hasOwn(ALIASES, name)) return ALIASES[name]
  const near = names.map((known) => [known, distance(name.toLowerCase(), known)] as const).sort((a, b) => a[1] - b[1])[0]
  return near && near[1] <= Math.min(2, Math.floor(name.length / 2)) ? near[0] : undefined
}

/** Runs one command and returns its exit code. Everything goes through a handle from `board()`. */
export async function main(argv: readonly string[], given: Io): Promise<number> {
  // What follows `--` is a command to run, and its options are its own.
  const own = argv.includes('--') ? argv.slice(0, argv.indexOf('--')) : argv
  const json = own.includes('--json')
  // What a person reads can't drive their terminal. What a program reads (--json) parses to what the board said:
  // a control JSON leaves raw (C1, DEL) is written as its escape, which is the same string once parsed.
  const shown = json ? jsonText : terminalText
  // Colour goes on after that, so nothing a board says can colour itself (colour.ts).
  const colour = given.colour === true && !json ? painter() : null
  const io: Io = colour
    ? { ...given, out: (text) => given.out(colour.finish(shown(text))), err: (text) => given.err(colour.strip(shown(text))), paint: colour.paint }
    : { ...given, out: (text) => given.out(shown(text)), err: (text) => given.err(shown(text)) }
  const name = argv[0]
  // A bare `mu`, `mu --help` and `mu help` print where to start; with --all, every command.
  if (name === undefined || name === '--help') {
    io.out(own.includes('--all') ? HELP : startHelp())
    return 0
  }
  if (name === '--version' || name === 'version') {
    io.out(VERSION)
    return 0
  }
  // `mu help <command>` and `mu <command> --help` print the one page there is, for a command there is.
  const asked = name === 'help' ? argv[1] : name
  if (asked === undefined || (name === 'help' && (asked.startsWith('--') || asked === 'help'))) {
    io.out(own.includes('--all') ? HELP : startHelp())
    return 0
  }
  if (asked !== 'mcp' && !Object.hasOwn(commands, asked)) {
    const meant = meantCommand(asked, Object.keys(commands))
    return fail(io, json, meant ? new Failure('unknown_command', `Unknown command "${asked}".`, { exit: 2, hint: `Did you mean mu ${meant}?`, next: ['mu help --all'] }) : misuse('unknown_command', `Unknown command "${asked}".`, 'mu help --all lists the commands.'))
  }
  if (name === 'help' || own.includes('--help')) {
    // A command's own part of the help, cut from the whole; the whole when it has none.
    const rest = own.slice(name === 'help' ? 2 : 1)
    io.out(helpFor(asked, rest[0]) ?? HELP)
    return 0
  }
  if (name === 'mcp') return fail(io, json, misuse('not_a_terminal_command', 'mu mcp is started by an agent, as an MCP server on its pipes.', 'Add it to your agent: command "mu", argument "mcp".'))
  const command = commands[name]!
  try {
    const parsed = parse(argv.slice(1), command.spec)
    // The restart guard counts each start of the daemon before anything that can fail is opened: the
    // board, the sync config. A start that ends cleanly is taken off again; one that crashed stays counted.
    // A daemon on a board module is counted under the board the module opens, once it is loaded (dispatch).
    const code =
      name === 'daemon' && parsed.positionals[0] === 'run' && !runsModule(parsed.flags, io.env)
        ? await counted(guardOf(parsed.flags, io.env).path, io, () => dispatch(name, command, parsed, io, json))
        : await dispatch(name, command, parsed, io, json)
    newerRelease(io, json)
    return code
  } catch (error) {
    return fail(io, json, error)
  }
}

/** For whoever opted in with MUSTER_UPDATE_CHECK=1: one line when a newer release is out (update.ts). */
function newerRelease(io: Io, json: boolean) {
  if (io.env.MUSTER_UPDATE_CHECK !== '1') return
  const checked = readChecked(checkPath(io.env))
  const { notice, ask: again } = updateNotice({ version: VERSION, env: io.env, tty: io.tty === true, json, now: Date.now(), checked })
  if (notice) io.err(notice)
  if (again) askForUpdate(io.env, checked)
}

/** Whether this command line runs a board module. A choice that is misuse is dispatch's to say. */
function runsModule(flags: Flags, env: NodeJS.ProcessEnv): boolean {
  try {
    return chooseModule(flags, env).module !== null
  } catch {
    return false
  }
}

/** Opens the board the command asks for, runs it, and closes the board. */
async function dispatch(name: string, command: (typeof commands)[string], parsed: Parsed, io: Io, json: boolean): Promise<number> {
  let team: Board | null = null
  try {
    // Nothing of a board's is read, so none is opened: it works where none is set up, or with a URL and no token.
    if (command.board === false) {
      const code = await command.run({ team: NO_BOARD, json, io, now: () => Date.now(), paint: io.paint ?? PLAIN }, parsed)
      return typeof code === 'number' ? code : 0
    }
    const url = str(parsed.flags, 'url') ?? io.env.MUSTER_URL
    // Asking to join a board at a URL is done with no token: that is what the asker is after.
    const joining = name === 'join' && /^https?:\/\//.test(parsed.positionals[0] ?? '')
    // Nor does a workload that signs in with its platform's token: the board token is what it is asking for.
    const exchanging = name === 'token' && parsed.positionals[0] === 'exchange'
    // A network that is private some other way is the owner's to vouch for, by name: never the default.
    const insecure = io.env.MUSTER_INSECURE_HTTP === '1'
    // `mu serve` and `mu daemon` run the board a module exports, with its watchers. The module says
    // where the board is, so naming one here too is a mistake.
    const verb = name === 'daemon' ? (parsed.positionals[0] ?? 'status') : undefined
    // watchers.json, sync.json or hooks.json left from before board modules: what they list would stop
    // running without a word, so the processes that would have run it refuse to start until it is moved.
    if (name === 'serve' || verb === 'run') {
      const left = leftover()
      if (left.length) {
        const refused = refuseRetired(left)
        if (name === 'serve') throw refused
        // A restart can't fix it: said loudly, and a clean exit, so the service manager leaves the daemon stopped.
        io.err(`error: ${refused.message}`)
        io.err(`\n  ${refused.hint}`)
        io.err('')
        io.err('  The daemon has stopped. Move them, then start it again (mu daemon reset, if it is installed).')
        endLaunch()
        return 0
      }
    }
    const choice = loadsModule(name, verb) ? chooseModule(parsed.flags, io.env) : { module: null }
    // The default module is for the board nothing else chose: a daemon installed for one keeps running it.
    if ('skipped' in choice && choice.skipped && (name === 'serve' || verb === 'run')) io.err(`info: ${choice.skipped.path} isn't run: ${choice.skipped.because} chose the board. Pass --module to run it.`)
    const found = choice.module
    // The module this process runs, named in its own environment: the workflow workers it starts inherit it, and its watchers'
    // commands are given it (WATCHER_ENV). A `mu run` either starts then refuses a board whose folder holds it. A variable of
    // muster's own, read only by that check (hostPaths): as MUSTER_MODULE, it would make every mu a worker or a command runs take
    // the host's module for its own, and refuse what goes with no module, such as a watcher's `as` (MUSTER_PROFILE).
    if (found && (name === 'serve' || verb === 'run')) process.env.MUSTER_HOST_MODULE = found.path
    let module: Module | undefined
    if (found) {
      try {
        const refused = refusal()
        if (refused) throw refused
        team = await loadBoard(found)
        module = { ...found }
      } catch (error) {
        if (!(error instanceof Failure)) throw error
        module = { ...found, error }
        // A module a restart can't fix: said loudly, and a clean exit, so the service manager leaves the daemon stopped.
        if (verb === 'run') {
          sayModuleFailed(io, module)
          io.err('')
          io.err('  The daemon has stopped. Fix the module and start it again (mu daemon reset, if it is installed).')
          endLaunch()
          return 0
        }
        // `mu serve` serves the board without it, and `mu daemon status` says what is wrong; the rest fail.
        if (name !== 'serve' && !['status', 'reset', 'uninstall'].includes(verb!)) throw error
        // reset and uninstall still do what they can without it: by --board or MUSTER_BOARD, as before modules.
        if (verb === 'reset' || verb === 'uninstall') sayModuleFailed(io, module)
      }
    }
    if (team) {
      // The module's own board.
    } else if (joining) {
      team = board({ backend: http({ url: parsed.positionals[0]!, token: '', ...(insecure ? { insecure } : {}) }), as: null })
    } else if (url && exchanging) {
      // It carries the job's own token, which is for this board and nowhere else: never over plain http, whatever is set.
      team = board({ backend: http({ url, token: '', insecure: false }), as: null })
    } else {
      // `mu connect --url` is where the agent reaches the board, not the board this command opens: on the board's
      // own machine that is the file, served by a mu serve the agent reaches at that URL. Its --client is the agent's too.
      const { url: _given, client: _agents, ...opening } = parsed.flags
      team = openBoard(whereOf(name === 'connect' ? opening : parsed.flags, io.env))
    }
    const go = async () => {
      const code = await command.run({ team: team!, json: on(parsed.flags, 'json'), io, now: () => Date.now(), paint: io.paint ?? PLAIN, ...(module ? { module } : {}) }, parsed)
      return typeof code === 'number' ? code : 0
    }
    // A daemon on a module is counted under the board the module opened.
    if (verb === 'run' && module && !module.error) return await counted(serviceOf(team).path, io, go)
    return await go()
  } catch (error) {
    return fail(io, json, error)
  } finally {
    team?.close()
  }
}

export { VERSION }

/** What each command takes, for the test that checks the docs against the CLI. */
export const SPECS: Record<string, Spec> = { ...Object.fromEntries(Object.entries(commands).map(([name, command]) => [name, command.spec])), mcp: {} }
