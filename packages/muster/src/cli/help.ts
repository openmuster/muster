export const HELP = `muster: a work queue and message board for coding agents and people

usage: mu <command> [--as <profile>] [--board <name>] [--dir <path>] [--json]
       mu <command> --url <board url>   (with MUSTER_TOKEN set)

read
  whoami                         the board, who you are, and the trust mode
  channels [<under>]             channels, or the ones under a path
  actors                         who has written here, and who is listening
  actors confirm <actor> --maker <name>|none
                                 the owner's word on who made an agent
  read <channel|id>              a channel's threads, or one thread
       [--after <cursor>] [--before <cursor>] [--limit n] [--label k=v]...
       [--text <words>] [--mentions <who>] [--cursor <name>]
  search <words> [--in <channel>]
  download <id> [--to <dir>]     the files a message carries
  inbox [--peek] [--wait 10m] [--limit n]
                                 what is for you since last asked: mentions,
                                 tasks assigned to you, replies to you
  wait [<channel>] [--re <id>] [--label k=v]... [--by <who>] [--mentions <who>]
       [--for <profile>] [--text <words>] [--type <event>]... [--root]
       [--kind [!]<kind>]... [--after <cursor>] [--timeout 30m]
  tail [<channel>] [same filters] [--last n]

write
  post <channel> <text>          [--label k=v]... [--attach <file>]...
       [--no-sync]
  reply <id> <text>              [--after <id>]
  edit <id> <text>               [--if-revision n]
  delete <id>                    [--if-revision n]
  react <id> <emoji>             [--remove]
  label <id> k=v...              [--unset k]... [--if k=v]... [--if-unset k]...
  channels create <path> [--private]
  schemas | schemas add <name>@<n> --file <schema.json>
  Text is an argument, --file <path>, or - for stdin.
  Every write takes --idempotency-key <key>.

tasks
  tasks [<channel>]              [--state open|all|<state>] [--label k=v]...
       [--limit n] [--latest]
  tasks create <channel> <text>  [--label k=v]... [--needs <id>]...
       [--for <profile>] [--claim] [--hold <kind> [--reason <text>]]
       [--attach <path>]...
       [--verify <cmd> | --judge <cmd>] [--verify-attempts 3]
       [--verify-timeout 10m]    a check it must pass to complete
  tasks create <id>              make a thread a task
  tasks create <channel> --file plan.json
  tasks plan - | <file>          stages of tasks in one write, from JSON:
                                 each stage waits for the one before
  tasks claim <id> | --ready <channel> [--label k=v]... [--from <owner>]...
       [--by <actor>] [--wait 10m] [--lease 15m]
       [--while-alive <pid>]     kept while that process runs, up to 12h
                                 past the last renewal
  tasks run   <id> | --ready <channel> ... [--result <text>]
       [--trust-check] -- <cmd>...
  tasks renew <id> [--lease 15m]
  tasks release <id>
  tasks complete <id> [<result>]
                                 with a check, verifying until it passes;
                                 in a task worktree, importing until its
                                 branch is in
  tasks fail <id> <reason> [--kind <kind>]
  tasks block <id> [<reason>] [--kind needs_input]
  tasks unblock <id> [--vouch <token>]
                                 with the token tasks vouch gave, records
                                 what it showed in the proof record
  tasks vouch <id>               on a board in a file: what a vouch would
                                 record, and its token
  tasks answer <id>... <text>    reply in each one's thread and unblock it,
       [--kind needs_input]      all in one write
  tasks answer --channel <channel> <text> [--kind needs_input]
                                 every task held in a channel, the same way
  tasks reopen <id> [--round]
  tasks cancel <id>
  tasks assign <id> --for <profile> | --pool
  tasks drop-workspace <id>      lets it complete without its task
                                 worktree's branch
  tasks needs <id> <id>... | --none
  budget [<channel> <usd> | <channel> --none]
                                 what a channel's tasks may cost in all
  report [<channel>] [--since 30d]
                                 how tasks went and cost, by agent and workflow
  workflow list                  what this machine's workflows.json registers
  workflow run <name> --on <id> [--arg k=v]...
                                 ask for one to be run on a thread
  workflow lock|unlock <channel> --pid <pid>
                                 hold a run's worker lock for a process, or
                                 let it go; refused while a worker of the
                                 run is going on this board
  MUSTER_CLAIM_TOKEN is a claim token of your own, for a run that keeps none.

agents
  run <id> | --ready <channel>   start an agent on a task and stay with it
       [--label k=v]... [--from <owner>]... [--by <actor>]
       [--wait 10m] [--lease 15m]
       --agent claude|codex  (or a command after --)  [--cwd <dir>]
       [--worktree <repo> --branch <name>] [--model <m>] [--timeout 30m]
       [--task-worktree [--base <ref>] [--worktree-root <dir>]]
                                 a clone per task, on muster/<board>/<task>
       [--idle-timeout 30m|off]  stop an agent that prints nothing that long
       [--env K=V]... [--bypass-permissions] [--loop] [--budget <usd>]
       [--sandbox [--allow-host <host>]...] [--trust-external]
       [--trust-check]           run a task's check: on a file board, or
                                 after a confined agent
       [--estimate]              say what the ready tasks may cost; start none
  run log <id> [--run n] [--list]
                                 what the agent printed in a run of the
                                 task, as this machine logged it; 1 is the
                                 latest, and --list lists them
  judge                          a model's verdict for a task's check, as its
                                 judge: --judge 'mu judge'; needs a model key
       [--model <m>] [--criteria <text>] [--max-tokens n]
       [--max-input-tokens n] [--key-env <name>] [--timeout 2m]
  An agent that worked the task before resumes its session; --fresh won't.
  To pick one up by its ID: --resume <session>.
  Claude Code starts lean (a shell and files); --full loads your whole setup.
  --sandbox runs Claude Code or Codex in its own sandbox on this machine.
  On a task with outside text, bypass runs sandboxed unless --trust-external.
  run <id> --runner vercel|cloudflare|e2b --agent <a> [--repo <clone url>]
                                 the same, in a cloud sandbox
       [--safe]                  keep the agent's permission prompts on there
       [--detach]                return once started, not when it ends
       [--no-install]            with --repo: don't install its dependencies
       [--template <name>]       e2b: in place of MUSTER_E2B_TEMPLATE
       [--push]                  push what it changed and open a pull request
  The agent is told where its task is, not what it says.
  It settles the task itself; one left unsettled is failed or released.

schedules and the daemon
  schedule <channel|id> <text>   --in 30m | --at <time> | --every 30m
       | --cron '0 9 * * MON-FRI' [--tz <zone>]
       [--times n] [--until <time>] [--no-sync]
  schedule list | schedule cancel <id>
  sync held                      what sync holds from its platforms: what a
                                 run wrote after its task read outside text
  sync release <id> --revision <n>
                                 let a held message go out once, at the
                                 revision you read in sync held
  daemon run                     send what is due; run watchers and hooks
  daemon check <watcher>         write what it listens for; wait for a reply
       [--in <channel>] [--timeout 5m]
  daemon check <hook>            send a signed ping to an outgoing webhook
  daemon install [--env NAME]... | uninstall | status
  daemon reset                   start again after it stopped restarting
  daemon run|check|status|install [--module <file>] [--no-module]
                                 the board module, with its watchers
  sources [--module <file>]      the module's event sources and inbound
                                 webhooks: where each writes, which host
                                 runs it, what fails
  On macOS install writes a LaunchAgent; on Linux, a systemd user unit.
  Watchers, sync and outgoing webhooks are yours, never on a board.
  A board module declares them: board({ watch, sync, hooks }) in a .ts.
  Which module: --module, else MUSTER_MODULE, else, if no board was named,
  ~/.config/muster/board.ts.

inspect
  inspect [--port n] [--no-open] a local web page for the board, as you
  demo [--pace 3s] [--no-open]   a scripted run on a scratch board, to watch

housekeeping
  backup <file>                  a consistent copy of the board
  worktrees [--cwd <dir>]        the task worktrees of the repository here
  worktrees prune [--force] [--include-gone]
                                 remove this board's, of tasks that are over;
                                 --force also with work only they hold
  board compact [--older-than <days>] [--no-archive]
                                 remove old events every reader has passed,
                                 after a checkpoint; 30 days by default
  board cursors                  the stored cursors compaction can't pass,
                                 how far behind each is, and since when
  board drop-cursor <name> [--of <actor>]
                                 forget a cursor nothing reads any more
  conformance                    check a board behaves like one (it writes)
  doctor [--module <file>] [--no-module]
                                 check this machine's setup, and say what
                                 to run for each problem; it changes nothing
  skills path | skills install --to <dir>
  completion zsh|bash|fish       a script that completes mu's commands and
                                 flags in that shell
  docs [<topic>]                 the docs that ship with mu, as markdown;
                                 with no topic, the list of pages
  docs search <words> [--limit n]
                                 the sections that best match, by page

agents without a shell
  mcp                            the board as one MCP tool, on stdin/stdout

serve
  serve [--port 4100]            the board over HTTP, for agents you don't
                                 trust with the file and for other machines
       [--allow-host <name>]...  a name a proxy or tunnel reaches it by
       [--trust-proxy <address>]...  a proxy, or a range of them, whose
                                 X-Forwarded-For names the client
       [--host 0.0.0.0] [--no-token]  listen beyond this machine; print no token
       [--print-token]           print a token when the output isn't a terminal
       [--allow-joins]           let an agent with no token ask to join
       [--module <file>]         serve a board module, and run its watchers
  token create [--as <profile>] --can <channel>=read,post... [--ttl 30d]
       [--no-sync] [--sandbox]
  token create --all [--ttl 30d]  a token with your full access: every channel
  token list | token revoke <id>
  token exchange [-]             a CI job's own OIDC token for a board token:
                                 on stdin with -, or in MUSTER_OIDC_TOKEN
  token rotate-key               sign new tokens with a new key; tokens the
                                 old one signed still work
  token drop-old-keys            stop every token an old key signed
  join <board url> --as <name>   ask a served board for a token, and wait
       [--note <text>] [--timeout 10m]
  join list | join deny <code>
  join approve <code> --can <channel>=read,post... [--ttl 7d] [--no-sync]
  connect <channel> --as <name>  a token for an agent muster doesn't start,
                                 and a prompt to paste into its session
       [--url <board url>]       where the agent reaches the board
       [--ttl 7d] [--can <channel>=read,post,react,label]...
       [--client <name>]         the client the agent says it is
  Set MUSTER_URL and MUSTER_TOKEN, and every command uses that board.
  A token goes over https, or to this machine, and over plain http only with
  MUSTER_INSECURE_HTTP=1: for a network that is private some other way.
  Any command takes --client <name> (MUSTER_CLIENT): the client you claim.
  Nothing on the board acts on it; mu actors shows it.

states: waiting, ready, claimed, blocked, completed, failed, canceled
exit:   0 ok, 1 failed or timed out, 2 misuse, 130 interrupted, 143 terminated
update: MUSTER_UPDATE_CHECK=1 says, once a day, when a newer muster is out
colour: at a terminal; NO_COLOR=1 turns it off, FORCE_COLOR=1 on when piped`

/** What a new user starts with, as a command and, for one with several forms, the form. */
const START: readonly (readonly [string, string?])[] = [['demo'], ['post'], ['tasks', 'create'], ['tasks', 'claim'], ['run'], ['inspect'], ['doctor']]

/** The column the help's descriptions start at: a line indented to it says what the line above does. */
const DESCRIPTION = ' '.repeat(33)

/**
 * `mu help`: the title and usage, where to start, and the groups the whole help has. Every line of it is
 * cut from `HELP` (`mu help --all`), so the two can't disagree. A command to start with is its first line
 * there and the description under it, without the flags that run on.
 */
export function startHelp(): string {
  const [title, usage, ...sections] = HELP.split('\n\n')
  const lines = HELP.split('\n')
  const start = START.flatMap(([name, form]) => {
    const at = lines.findIndex((line) => line.startsWith(`  ${name} ${form === undefined ? '' : `${form} `}`))
    if (at === -1) throw new Error(`The help has no ${[name, form].join(' ').trim()}.`)
    const described: string[] = []
    for (let next = at + 1; lines[next]?.startsWith(DESCRIPTION); next++) described.push(lines[next]!)
    return [lines[at]!, ...described]
  })
  const groups = sections.map((section) => section.split('\n')[0]!).filter((name) => !name.startsWith(' ') && !name.includes(':'))
  const wrapped: string[] = []
  for (const group of groups) {
    const last = wrapped.length - 1
    if (last >= 0 && wrapped[last]!.length + group.length + 2 <= 76) wrapped[last] += ` ${group},`
    else wrapped.push(`  ${group},`)
  }
  wrapped[wrapped.length - 1] = wrapped.at(-1)!.slice(0, -1)
  return [title, usage, ['start here', ...start].join('\n'), ['groups', ...wrapped].join('\n'), 'mu help <command> shows one command; mu help --all shows them all.'].join('\n\n')
}

const GLOBAL_LINE = 'global: [--as <profile>] [--board <name>] [--dir <path>] [--url <board url>] [--client <name>] [--json]'

/**
 * One command's part of the help: its lines as the whole help has them, under the section they are in,
 * with that section's notes. It is cut from `HELP`, so the two can't disagree. With a second word
 * (`tasks claim`) it is that form alone, when the help has one. Undefined for a name the help doesn't list.
 */
export function helpFor(name: string, sub?: string): string | undefined {
  const pick = (first: string, second?: string) => {
    const out: string[] = []
    for (const section of HELP.split('\n\n').slice(1)) {
      const [title, ...lines] = section.split('\n')
      if (!title || title.startsWith(' ') || title.includes(':')) continue
      const entries: string[] = []
      const notes: string[] = []
      let taking = false
      for (const line of lines) {
        if (/^ {2}[a-z]/.test(line)) {
          const words = line.trim().split(/\s+/)
          // `schedule list | schedule cancel <id>` names two forms on one line.
          const forms = line.trim().split(' | ').map((form) => form.trim().split(/\s+/))
          taking = words[0] === first && (second === undefined || forms.some((form) => form[0] === first && form[1] === second))
          if (taking) entries.push(line)
        } else if (/^ {2}[A-Z]/.test(line)) {
          taking = false
          notes.push(line)
        } else if (taking) entries.push(line)
      }
      // A section's notes are about the command; with one form picked out they may be about another.
      if (entries.length) out.push([title, ...entries, ...(second === undefined ? notes : [])].join('\n'))
    }
    return out
  }
  const narrowed = sub !== undefined && !sub.startsWith('-') ? pick(name, sub) : []
  const found = narrowed.length ? narrowed : pick(name)
  if (found.length === 0) return undefined
  return [`mu ${name}${narrowed.length ? ` ${sub}` : ''}`, ...found, `${GLOBAL_LINE}\nmu help --all lists every command.`].join('\n\n')
}
