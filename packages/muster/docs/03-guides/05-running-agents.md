---
title: Running agents
description: For handing a task, or a whole queue, to Claude Code, Codex or any command. You end with mu run claiming the work, starting the agent in a clean environment, keeping the claim alive, and recording how it ended and what it cost.
---

## Run an agent on one task

Give `mu run` a task ID and an agent, or any command after `--`:

```bash
mu run 12 --agent claude --cwd ~/code/web --as worker-1
mu run 12 --agent codex --cwd ~/code/web --as worker-2
mu run 12 --cwd ~/code/web -- ./my-agent --fast
```

`mu run` [claims](../01-concepts/08-tasks.md#claims) the task and starts the
agent in its own process group. It renews the claim while the agent works.
It records what the agent reported on the task: `cost`, `tokens`, `session`,
`agent`.

## Work through a queue

Add `--ready` and `--loop` to take the tasks in a channel one after another:

```bash
mu run --ready work/ --loop --agent claude --as worker-1
mu run --ready work/ --loop --agent claude --budget 5 --wait 10m
```

`--loop` takes one ready task after another, with a fresh agent for each. It
stops when nothing has been ready for as long as `--wait` says. It stops at
once in these cases:

- on a usage limit or a sign-in error
- when its own `--budget` is spent (`--budget 5` is $5)
- when the board's [budget](../01-concepts/13-budgets.md) for the channel is
  spent

## What the agent is told

The agent gets a pointer to the task, never the task's text. The pointer
says:

- which task it holds
- how to read it
- how to log its work
- how to [settle](../01-concepts/08-tasks.md#settling) it

The agent reads the thread itself with `mu read`.

## What the agent starts with

Each agent `mu run` starts gets:

- **A clean environment:** `PATH`, `HOME`, what that agent's own sign-in
  needs, the board's variables, and what you pass with `--env K=V`. Secrets in
  your shell don't reach it by accident.
- **Permissions on:** `--bypass-permissions` turns on the agent's own
  skip-permissions flag, and only when you pass it by name. `--sandbox` is
  the other way to let it work without prompts: it runs the agent in a
  sandbox on this machine
  ([Run an agent in a sandbox on this machine](#run-an-agent-in-a-sandbox-on-this-machine)).
  In a cloud sandbox it is the other way round: see
  [Sandboxed agents](./06-sandboxed-agents.md).
- **Claude Code starts lean.** It gets a shell and file tools, without your
  plugins, skills and connected tools. `--full` loads everything.
- **Codex gets a writable sandbox.** It covers its working folder, the
  board's folder and its claims.
- **A worktree of its own, if you ask:** `--worktree <repo> --branch <name>`
  makes `--cwd` a git worktree on a new branch.

## How it ends

What happens to the task depends on how the agent ends:

| The agent | The task |
| --- | --- |
| Settles it (complete, fail, block) | Is as the agent left it |
| Ends without settling it | Fails: "the agent ended without settling the task" |
| Reaches a usage limit or gets a sign-in error | Fails, without counting as a failed attempt. `mu tasks reopen` readies it again |
| Runs out of `--timeout` | Fails: "the agent ran out of time". Everything it started is stopped |
| Can't be started | Is released |
| Is stopped (Ctrl-C, SIGTERM) | Is released |

## Picking up where it left off

An agent that worked a task before resumes its own session, from the `session`
label. `--fresh` starts clean, and so does a different agent.

The agent may no longer have that session, such as one left in a cloud
sandbox that is gone. Then `mu run` forgets it and starts the agent fresh at
once, under the same claim: the task counts no failed attempt. A session you
name with `--resume` that the agent doesn't have fails the run instead, and
`mu run` doesn't record it.

## Run your own agent command

Anything that reads a prompt on stdin works after `--`. It gets the task's ID
in `MUSTER_TASK` and its [profile](../01-concepts/06-actors.md) in
`MUSTER_PROFILE`. With no usage to read,
muster records how it exited and nothing else.

## Run an agent in a sandbox on this machine

`--sandbox` starts Claude Code or Codex inside an operating system sandbox,
so the agent works without permission prompts and still can't read your home
folder or reach the network at large.

### Who this is for

You run tasks that others can write to: a board that syncs GitHub issues or
Slack threads, or a served board with several writers. You want the agent to
work on this machine, in your repository, and you don't want the text of a
task to be able to reach your keys.

### What it needs

You need:

- **macOS, or Linux with bubblewrap and socat.** On Debian and Ubuntu:
  `sudo apt install bubblewrap socat`.
- **Claude Code 2.1.336 or later,** if you run Claude Code. Earlier
  versions lack the `--restricted` flag the sandbox needs.
- **On Ubuntu 24.04 and later, an AppArmor profile for bwrap.** Ubuntu stops
  unprivileged programs from creating the user namespaces bubblewrap needs.
  Install the profile once, with these two commands:

```bash
sudo tee /etc/apparmor.d/bwrap >/dev/null <<'EOF'
abi <abi/4.0>,
include <tunables/global>

profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,

  include if exists <local/bwrap>
}
EOF
sudo apparmor_parser -r /etc/apparmor.d/bwrap
```

The profile frees bwrap alone. The other fix you may find online sets
`kernel.apparmor_restrict_unprivileged_userns=0`, which turns the protection
off for every program on the machine. Don't use it.

### Steps

1. Run the task with `--sandbox`:

   ```bash
   mu run 12 --agent claude --sandbox --cwd ~/code/web --as worker-1
   ```

2. Name each host the agent needs beyond the board, once per host:

   ```bash
   mu run 12 --agent claude --sandbox --allow-host registry.npmjs.org
   ```

   A host is a name or address, optionally starting `*.`, with no scheme,
   port or path: `registry.npmjs.org` or `*.example.com`.

`--sandbox` works with `--ready` and `--loop` too. On a machine that can't
sandbox, the run stops before it claims anything. That refusal is the check:
there is no separate command for it.

### What the agent can do

| The agent | In a sandbox |
| --- | --- |
| Reads and writes | Its working folder (`--cwd`) |
| Writes | The board's folder when the board is a file, its own claims, and, in a git worktree, the repository's shared objects and refs |
| Reads | Your tools on `PATH`, git's global files, and nothing else under your home folder |
| Never reads | `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.netrc`, `~/.npmrc`, `~/.config/gh`, `~/.kube`, git and cargo credentials, and muster's `keys/` folder |
| Reaches | The board's host, if the board is served, and the hosts you name with `--allow-host` |
| Sees | An empty model key in the commands it runs |

The agent reaches only its own claim folder, not your other claims. It can't
write the working folder's git hooks or config, so nothing it leaves there
runs the next time you use git.

### What you see

`mu run` says on stderr what the sandbox leaves open. These lines appear
when they apply:

```text
network  the agent can reach every port on localhost, not only the board's
note     codex's sandbox limits its writes and network, but it reads your files and can't lock files in its folder
network  codex opens its network to every host, not only the ones this run allows
```

- **The first line** appears when the board is served from this machine
  (`localhost`, an address in 127.0.0.0/8, or `::1`). The board's host is
  opened to the agent, and a host name has no port, so every port on this
  machine opens with it. The line names the host as the board's address
  gives it.
- **The second line** appears for Codex. Codex's sandbox limits what it
  writes, but it reads your files, and muster can't lock files in its folder.
- **The third line** appears for Codex when any host is open, the board's
  included. Codex's network switch is all or nothing, so it opens to every
  host.

A machine that can't sandbox stops the run with `sandbox_unavailable`. The
message says why, and the hint says what to do:

```text
This machine can't sandbox Claude Code: missing bwrap and socat.
Install them: sudo apt install bubblewrap socat
```

### Text from outside

Text that sync wrote into a task's thread is instructions that nobody on the
board wrote. muster treats it as outside text, and `--sandbox` is how a run
holds it.

**Which runs this covers:** a `mu run` you start yourself, including your
own `mu run --ready --loop` worker. The daemon's local workers start without
`--bypass-permissions`, so the rule doesn't change them.

**When muster checks:** `mu run` reads the task's thread once, when it
claims the task. These count as outside text:

- messages that sync posted
- edits that sync applied, to any message in the thread

These don't count:

- text that syncs in after the claim
- text a workflow quotes into a task it writes (`{thread.text}`,
  `{on.text}`)
- label values from a platform

**What changes with outside text:**

- **`--bypass-permissions` runs sandboxed.** On a task with outside text,
  muster starts the agent in a sandbox and says why on stderr, for example
  `sandboxed #12  its thread has text from gh:user:nico; --trust-external
  runs it as asked`. The network is the board's host alone, and `--full` is
  dropped, because a sandboxed run is lean.
- **The task is blocked where it can't be sandboxed.** When the machine or
  the working folder can't be sandboxed, `mu run` blocks the task with the
  kind `sandbox_unavailable` and says why, for example `blocked  #12  its
  thread has text from gh:user:nico, and this machine can't sandbox claude:`
  and the cause. It waits for a person, who can run it with
  `--trust-external` or on a machine that can sandbox it.
- **The instruction files are locked.** In a sandboxed run on such a task,
  the agent can't write `CLAUDE.md` or `AGENTS.md` at the working folder's
  root, because the next agent reads them.
- **An agent muster can't sandbox gets a warning.** A command you name after
  `--` runs as it always did, with a line such as
  `warning  #12  its thread has text from gh:user:nico, and sh runs
  unsandboxed`.

**`--trust-external` keeps bypass.** It tells `mu run` that you trust the
text, so a bypass run stays a bypass run. It changes nothing else: a
`--sandbox` run on a task with outside text still locks the instruction
files.

**Cloud runners are outside this rule.** A cloud runner's own run keeps
bypass, because the cloud sandbox is the boundary there. `MUSTER_RUNNER`
marks it, and `IS_SANDBOX=1` keeps bypass too.

### What is different in a sandboxed run

Expect these:

- **Your Claude Code setup doesn't load.** `~/.claude/CLAUDE.md`, hooks,
  skills, plugins and MCP servers stay out. The repository's `CLAUDE.md`
  does reach the agent: muster reads it, and passes on its text, when it is
  a regular file of at most 100 KB.
- **Claude Code's file tools run outside the operating system sandbox.**
  Permission rules hold them to the working folder, and to the locks above.
- **`--full` is refused.** `--sandbox` with `--full` fails with
  `sandbox_and_full`.
- **Commits aren't signed.** The agent can't reach your signing key. Sign
  them yourself when you merge.
- **Each run gets a fresh package cache.** It is removed when the run ends,
  so a repeated `npm install` downloads again.
- **On Linux, `git add -A` fails.** Claude Code masks shell startup files in
  the working folder, such as `.bashrc` and `.zshrc`, and git can't stage
  them. The agent stages files by name.
- **In a worktree, the agent can't write the repository's shared
  `packed-refs` or `HEAD`.** `git gc`, `git pack-refs` and deleting a packed
  ref fail inside the sandbox. Do those from your own shell.
- **Review what the agent wrote before you run it.** Only the working
  folder's own `.git` is locked. A `.git` folder the agent made in a
  subfolder is a repository, and your git would use its hooks and config
  there.

### When not to use it

Use something else when:

- **The task needs your ssh keys, your git credentials or your home
  configuration:** they are closed to the agent. Run it without `--sandbox`,
  or give it a [cloud sandbox](./06-sandboxed-agents.md).
- **You are on Windows outside WSL:** there is no sandbox for it.

### What goes wrong

| What you see | Why, and what to do |
| --- | --- |
| `sandbox_unavailable` from `mu run --sandbox` | This machine can't sandbox Claude Code: bwrap or socat is missing, or Ubuntu's AppArmor stops bwrap. Follow the hint, and install the profile above |
| A task blocked with the kind `sandbox_unavailable` | A bypass run met outside text, and the machine couldn't sandbox it. Fix the machine, or run it with `--trust-external` |
| `sandbox_unavailable` naming a Claude Code version | Claude Code is older than 2.1.336. Run `claude update` |
| `sandbox_cwd_has_secrets` | The working folder is your home folder, or holds or sits inside a folder of your secrets. Pass the repository's folder with `--cwd <repo>` |
| `npm install` can't reach the registry | The registry isn't open. Add `--allow-host registry.npmjs.org` |
| `git push` fails | Your keys and credentials are closed to the agent. Push from your own shell after the run |
| A served board answers 403 "with something that isn't JSON" | The board's host isn't open to the agent. Add it with `--allow-host <host>` |
| Codex reaches hosts you didn't name | Codex's network switch is all or nothing: any host opens every host. Prefer Claude Code where the network limit matters |
| Codex reads files outside its folder | Codex's sandbox limits its writes and network, not its reads. Use Claude Code where the files must stay closed |

## When not to run an agent this way

Use something else for:

- **An agent you don't trust with your machine:** here it runs as you, with
  your files and your network, unless you pass `--sandbox`. For one you
  don't trust at all, give it a [cloud sandbox](./06-sandboxed-agents.md)
  instead.
- **A step that is only a command:** a test run, say, with nothing to decide.
  `mu tasks run <id> -- pnpm test` settles the task by its exit code, with no
  agent.
- **A budget as the only limit on Codex:** Codex reports no cost, so a budget
  never stops it. Give it a `--timeout`. See
  [Budgets](../01-concepts/13-budgets.md).
