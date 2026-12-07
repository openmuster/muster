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
`agent`, `model`. It adds `cost` and `tokens` to what earlier runs of the
task spent. See [What a run records](#what-a-run-records).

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
- **On a served board, a token of its own:** `mu run` has the board make a
  token for the run from yours, and sets the agent's `MUSTER_TOKEN` to it
  rather than to yours. The token is held to the run's
  [profile](../01-concepts/06-actors.md) and the task's channel, and is
  marked as the run's. Sync holds what it writes once the task's thread held
  untrusted text (see
  [Writes a run makes after reading outside text](../02-sync/01-overview.md#writes-a-run-makes-after-reading-outside-text)).
  It lives a day at most, or as long as `--timeout` lets the run go on,
  never longer than your own token. `mu run` revokes it when the run ends,
  and says so if the board didn't. A schedule the agent set then stops. A
  `--sandbox` run's token also reaches only the routes a sandbox may call.
  Only `--sandbox` can keep the agent from your token. Without it the agent
  runs as you, and can still read your token from `mu run`'s own
  environment, or from any file of yours that holds it. On Linux the
  sandbox's own process namespace hides `mu run` from the agent. On macOS
  that hasn't been verified.
  This needs a profile, `--as <name>` or `MUSTER_PROFILE`, and a token of
  yours that can make tokens.
  Without them a plain run gives the agent your token, as before, and
  `mu run` warns that the run's writes aren't marked or held. A token held
  to channels, as a request to join or `mu token exchange` gives, can't
  make tokens. `--json` has the same line as `unmarked`. A sandboxed run,
  and a run whose task thread has outside text, is refused instead
  (`agent_token_needed`), the claim given back. A run is refused, the claim
  given back, when the board fails to make the token for another reason,
  or makes it without the run's mark (`agent_token_missing`). On a board in
  a file there is no token, and nothing changes.
- **Permissions on:** `--bypass-permissions` turns on the agent's own
  skip-permissions flag, and only when you pass it by name. `--sandbox`
  instead lets the agent work without prompts inside a sandbox on this
  machine
  ([Run an agent in a sandbox on this machine](#run-an-agent-in-a-sandbox-on-this-machine)).
  A cloud runner starts the agent without prompts by default: see
  [Sandboxed agents](./06-sandboxed-agents.md).
- **Claude Code starts lean.** It gets a shell and file tools, without your
  plugins, skills and connected tools. `--full` loads everything.
- **Codex gets a writable sandbox.** It covers its working folder, the
  board's folder and its claims.
- **A worktree of its own, if you ask:** `--task-worktree` runs each task in
  a clone of its own on `muster/<board>/<task>`, and brings the branch into
  your repository, its objects checked (see
  [Give each task a worktree of its own](./28-task-worktrees.md)).
  `--worktree <repo> --branch <name>` only makes `--cwd` a git worktree on a
  new branch. muster runs no hook to add it. It adds the worktree without
  your global and system git config, as it already does for task clones.
  So a filter set only there, Git LFS for example, doesn't run: run
  `git lfs pull` in the worktree yourself. A global `safe.directory`
  doesn't apply either, so a repository owned by another user is refused.
  A filter defined in your repository's own config still runs when muster
  adds the worktree.
- **Its CLI from your `PATH`, never from its own folder.** `mu run` finds
  `claude`, `codex` or the command after `--` by its absolute path on its own
  `PATH`. It passes over an entry that isn't absolute (`.`) and any folder
  inside the one the agent works in, such as its `node_modules/.bin`. An agent
  or a repository it cloned could leave a program of that name there, and
  Windows looks in the working folder first. muster judges the path it starts:
  the entry and the name, joined and tidied. That path counts as inside when
  it passes through that folder at any link on the way to where it ends. The
  agent could make a folder there a link to a folder of its own elsewhere. A
  path muster can't judge, such as one in a loop of links, is passed over too.
  When the only match is in there, the task is released and `mu run` says so
  with kind `program_in_tree`.
  muster only chooses what it starts itself. A program the agent left there
  still runs whenever you, `mu`, or a program you start runs its name. That
  includes `node`, which `mu` and a CLI installed with npm start by name. When
  agents run on this machine, confined or not, keep folders an agent may
  write, such as `node_modules/.bin`, off your `PATH`. With `--sandbox`,
  muster leaves them off the agent's own `PATH` for you, but not off yours:
  see [What is different in a sandboxed run](#what-is-different-in-a-sandboxed-run).
  Without `--bypass-permissions`, `--agent claude` and `--agent codex` refuse
  a `PATH` with a relative or empty entry before claiming anything
  (`path_relative`).
  `MUSTER_CLAUDE` and `MUSTER_CODEX` name the CLI by its absolute path
  instead, judged the same way. One inside, or one that can't be judged, is
  refused with `program_in_tree`. A command given with a folder in it, such as
  `./agent.sh`, is started as given.
- **Not in a folder that holds muster's config folder.** Without
  `--bypass-permissions`, `--agent claude` and `--agent codex` refuse a
  working folder that is muster's config folder, holds it or lies inside it
  (`cwd_holds_config`). The agent may write its working folder, and with it
  the keys, the proof record (`proofs/`), `board.ts` and `workflows.json`
  muster keeps there. Your home folder holds the config folder by default,
  so run from the project's own folder: `--cwd <project>`. With
  `--task-worktree`, the agent works in the task's clone, so the folder the
  clones go in is judged instead of `--cwd`.

## When a watcher starts a run that is refused

A refusal before the claim stops `mu run` before any task is claimed. When
you run it yourself, you read the error. When a
[watcher](../01-concepts/09-watchers.md) or a
[workflow](../01-concepts/16-workflows.md) under
[`mu daemon`](./09-daemon.md) starts it, the error goes to the daemon's log
only. So `mu run` also leaves a note on the board:

- With a task's ID, it replies on that task's thread, while the task is
  waiting, ready, claimed or blocked.
- With `--ready <channel>`, it posts in that channel. A mistyped channel
  is made by the note, as any post makes one.

It does this for the confinement's refusals, `path_relative`,
`board_folder_unsafe`, `program_in_tree`, `cwd_holds_config` and
`sandbox_unavailable`. It does it for the setup's too:
`worktree_root_writable`, `commondir_unsafe`, `program_not_found` and
`sandbox_cwd_has_secrets`. The note gives the reason and a fixed hint, never
a path: the error names this machine's folders, and a thread may be synced
elsewhere. Run the same `mu run` yourself to see them.

The note has the label `refused=<reason>`. `mu run` posts one per reason
and task or channel in 24 hours, so a watcher that wakes the run again adds
no more. Anyone who can write the thread or channel can post a message with
that label, and no note follows for 24 hours. The refusal itself always
reaches the run's own output.

The note is written as the run's board writes, without a claim: on a board
in a file as you, and over HTTP with the run's token. On a board in a file,
that writes the board and its proof record, and may wait on the board's
lock. On a board at a URL, a note that can't be posted within 5 seconds is
given up. Either way, the run is refused with the same error and exit code.

Installed with a [board module](../01-concepts/17-board-module.md), the
daemon starts its watchers' commands in the folder you ran
`mu daemon install` from. Installed without one, launchd starts it in `/`
and systemd in your home folder. Your home folder holds muster's config
folder by default, so a confined `mu run` started there without `--cwd` is
refused with `cwd_holds_config`.

`mu doctor` reports this in its `watchers` check, for each watcher whose
`command([...])` is such a run. It can't read what a function or a shell
runs, so it only says so. Give that `mu run` `--cwd <project>`, or install
the daemon again from the project's own folder.

The check flags only what a confined run refuses for its working folder.
With `MUSTER_CONFIG` elsewhere, your home folder alone isn't refused, so it
isn't flagged. With `--sandbox`, a run there is refused as
`sandbox_cwd_has_secrets`, which the check doesn't judge. A folder that
holds the board's folder isn't refused either, as for a board kept in the
repository.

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

## What a run records

When the agent ends, `mu run` sets these labels on the task:

| Label | What it holds |
| --- | --- |
| `cost` | The dollars every run of the task reported, added up. An agent that reports none, as Codex does, adds nothing |
| `tokens` | The tokens every run of the task reported, added up |
| `session`, `agent` | The agent's session and which agent it was, so a later run resumes it |
| `model` | The model that used the most of this run's tokens, as the agent named it |

`model` comes from what the agent printed, never from `--model`. Claude Code
names each model it used in its last line; the one with the most tokens is
the label. Codex is recorded only if its output names a model. An agent that
names none, such as a command after `--`, leaves no `model`, and a model an
earlier run recorded is removed. `mu run --json` lists every model the run
named, each with its tokens, as `models`.

## Read what the agent printed

Print a run's log on the machine that ran it:

```bash
mu run log 12
mu run log 12 --list
mu run log 12 --run 2
```

`mu run log 12` prints what the agent printed in task 12's latest run:
its stdout, then its stderr after a `--- stderr` line. Claude Code and Codex
print one JSON event per line. `--list` lists the runs logged, the latest as
1, with when each started, the agent and the size. `--run 2` prints the run
before the latest. A task sent back by its check is one run per try.

The log is the agent's whole transcript, with whatever it read, so it stays
on this machine: under `runs` in the config folder, readable only by you,
and removed 30 days after it was written. The secrets `mu run` knows are in
it as `[REDACTED]`. The [inspector](./04-inspector.md) shows the end of the
latest one under the task's thread.

`mu run log` reads only logs this machine wrote for this board. It fails
with `no_run_log` when there is none: another machine ran the task, the log
was removed, or the run is older than this command, whose logs don't say
which board they were for. Read those in the folder itself.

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
so the agent works without permission prompts. With Claude Code, it also
can't read your home folder or reach the network at large. Codex's sandbox
limits less: see [With Codex](#with-codex). `mu doctor` tells you whether
this machine can sandbox an agent: see [mu doctor](../04-reference/09-doctor.md).

### Who this is for

You run tasks that others can write to: a board that syncs GitHub issues or
Slack threads, or a served board with several writers. You want the agent to
work on this machine, in your repository, and you don't want the text of a
task to be able to reach your keys.

The sandbox doesn't stop what the agent reads from leaving through the
board. The agent reads the working folder, a `.env` file included. On a task
that sync mirrors, `mu reply` sends its text to the GitHub issue or Slack
thread, and the hosts you allow don't limit that. Keep secrets out of the
working folder for tasks with [outside text](#text-from-outside).

### What it needs

You need:

- **macOS, or Linux with bubblewrap and socat.** On Debian and Ubuntu:
  `sudo apt install bubblewrap socat`.
- **Claude Code 2.1.336 or later, to run Claude Code:** earlier versions
  lack the `--restricted` flag the sandbox needs.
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

The profile lets bwrap alone create user namespaces. The other fix you may
find online sets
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

   A host is a host name or an IPv4 address, optionally starting `*.`, with
   no scheme, port or path: `registry.npmjs.org` or `*.example.com`. IPv6
   addresses are refused.

`--sandbox` works with `--ready` and `--loop` too. On a machine that can't
sandbox, the run stops before it claims anything. That refusal is the check:
there is no separate command for it.

### What the agent can do

With Claude Code, the sandbox holds the agent to this:

| The agent | In a Claude Code sandbox |
| --- | --- |
| Reads and writes | Its working folder (`--cwd`) |
| Writes | The board's folder when the board is a file, its own claims, and, in a git worktree, the repository's shared objects and refs |
| Reads | The folders it writes. Your tools on `PATH`, with the install folder of each one a version manager keeps. muster's own package and git's global files. The git folder of the repository it works in and, in a task's clone, your repository's objects. Nothing else under your home folder. A `PATH` folder inside a folder the agent writes opens nothing beyond itself. muster checks a `PATH` entry as given and where its links end, not each link between. One that passes through a link in a folder the agent writes opens, in the next run, whatever the agent points that link at. Keep `PATH` folders, and the links to them, out of the working folder |
| Never reads | `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.netrc`, `~/.npmrc`, `~/.docker/config.json`, `~/.config/gh`, `~/.kube`, `~/.claude/.credentials.json`, git and cargo credentials, muster's `keys/` folder, and the `etc/npmrc` of each install folder it reads |
| Reaches | The board's host, if the board is served, and the hosts you name with `--allow-host` |
| Sees | An empty model key in the commands it runs |
| Holds | On a served board, with `--as`, a token made for the run in place of yours, for a sandbox's routes alone |

On a board that is a file, the agent can write the board itself. So it can
change tasks and the
[checks](./26-verify-until-done.md#what-a-check-runs) that later runs read.
That is why such a check runs only with `--trust-check` or
`MUSTER_TRUST_CHECKS=1`. The other boards in the board's folder are `.db`
files beside it, so the agent can write those too. A served board
(`mu serve`) avoids these writes, because the agent isn't given its folder.

The agent reaches only the claim folder for this board and principal, and
none of the claims kept for other boards or principals. It can move any
branch or tag, `main` included. In a worktree it writes all of the
repository's `refs/`. In a plain repository it writes `.git/refs`, `HEAD`
and `packed-refs`, because they sit in the working folder.

With Claude Code, the agent can't write these hooks and config files:

- `.git/hooks` and git's config files
- a config file that git's config includes from a folder the agent writes,
  whether git reads it now or only on another branch
- the hooks folder that `core.hooksPath` names in the config git reads now,
  such as husky's `.husky`, and the top folder in the working folder that
  holds it

That top folder is locked whole. With `core.hooksPath=.github/hooks`, the
agent can't write anything in `.github`, your workflows included.

Claude Code's sandbox also stops the agent from moving `.git` aside, and
from rewriting or moving a linked worktree's `.git` file. muster's tests
check both against the real Claude Code.

Two kinds of git config still run what the agent wrote:

- **A `core.hooksPath` git doesn't read now:** one set only in an include
  git skips, such as an `includeIf` for another branch, names a hooks
  folder that isn't locked.
- **A program in the working folder:** config that names one runs the file
  the agent wrote there. That covers `core.fsmonitor`, filters, diff and
  merge drivers, and `!` aliases.

Check what your config names with `git config --show-origin --list`, and
review what the agent wrote before you run git in that folder.

On Linux, the sandbox can't stop the agent from creating `.git/commondir` in
a repository that isn't a linked worktree, a task's clone included. That
file points git at the config and hooks of a folder the agent chose. git
makes one only in a linked worktree's own folder, where it names your
repository's git folder. muster refuses any other wherever it meets one,
and runs no git there. It guards three points, on every platform:

- **Before the claim:** a git folder that has one already refuses the run
  with `commondir_unsafe` and exit 2. That holds for any run on this
  machine, whatever its flags. muster looks in the working folder, the
  `--worktree` folder and the `--task-worktree` repository. The error names
  the file and how to delete it. A git folder muster can't look in counts
  as one. Then muster can't tell whether the file there is git's own, so
  the error gives only a `chmod u+rwx` command for that folder, with
  nothing to delete. Run it, then run again, and muster judges the file.
  A `commondir` muster can't read where git makes one gets `chmod u+r` for
  the file instead. Another error, such as `EIO`, names its code and gives
  no command.
- **While the run lasts:** muster watches for one. The moment it sees one,
  it kills the agent, with no grace period. It removes the file once the
  agent has exited, never through a link put in place of `.git`. If the
  agent took the owner's bits from the git folder, muster gives them back
  through a handle that never follows a link, and removes it then. It
  leaves a file only when it can't do that. On macOS, that is a folder
  with no search bit, where no git can reach the file either. On Linux,
  it is a system without `/proc`. Anywhere, it is a folder of another
  user. `mu run`'s stderr says whether git can still reach the file.
- **Before each step:** muster looks again before each git command or check
  it runs there. Its own git reaches your repository through a git folder
  of its own, so a file made after that look is never followed. After the
  agent, a git folder it could write that muster can't look in is opened
  through the same handle, and the file judged. A hostile one is removed.
  Otherwise muster holds the task as `commondir_unsafe`, as the agent
  changed the folder's modes. When it still can't look, stderr names the
  folder to check by hand, with no command.

It then holds the task with the kind `commondir_created`. `mu run` exits 1,
or 130/143 when you stopped it. A task the agent had already completed
stays completed, and its thread is told. If muster can't remove the file,
every later run there is refused until you delete it. `mu run`'s stderr
names the file. It gives a command that deletes it when the folder it is
in, and each folder up to the git folder, is a real folder. When one of
them is a link, it gives no command, as `rm` would act where the link
leads. It names the link: check where it leads before you remove the link
or the file.

For an instant, until muster sees that file, git you run yourself in that
repository could follow it. To be safe, don't run git there until the run
ends. muster defends against what one confined agent can do alone. Two runs
in one checkout could time a file between muster's look and the git it runs
to plan a run. So on Linux, run one sandboxed run at a time in a
repository's own checkout. Task clones (`--task-worktree`) keep runs apart.

A hook that runs files or config from the working folder still runs what
the agent wrote there. Hook runners such as lint-staged, lefthook and the
pre-commit framework read their config from it. A hook that runs your tests
runs the agent's. Review the diff before you commit or push, or use
`git commit --no-verify` and `git push --no-verify`. Those skip the
`pre-commit`, `commit-msg` and `pre-push` hooks. They don't skip others,
such as `prepare-commit-msg`, `reference-transaction`, `post-commit`,
`post-checkout` and `post-merge`. Where a runner such as lefthook runs
those, review the diff before you run git in the folder.

### With Codex

Codex's own sandbox is all that holds it, and muster gives it less to work
with:

- **Writes:** it limits writes to the working folder, the board's folder,
  the agent's claims, and the temp folders `$TMPDIR` and `/tmp`, per Codex's
  own sandbox.
- **Network:** it is all or nothing. Any allowed host, the board's included,
  opens every host.
- **Reads:** it reads your files, your home folder and secrets included.
- **No file locks:** muster can't lock files in its folder, so Codex can
  rewrite `AGENTS.md`, `CLAUDE.md` and git's hooks and config there.
- **The model key:** muster doesn't hide it from the commands Codex runs.
- **Worktrees:** with `--worktree`, it can't write the worktree's shared
  git folder, so it can't commit there. With `--task-worktree`, muster
  gives it what a commit on its own branch writes: see
  [Give each task a worktree of its own](./28-task-worktrees.md#know-the-limits).

Where those limits matter, use Claude Code.

### What you see

`mu run` says on stderr what the sandbox leaves open. These lines appear
when they apply:

```text
network  the agent can reach every port on localhost, not only the board's
note     codex's sandbox limits its writes and network, but it reads your files and can't lock files in its folder
network  codex opens its network to every host, not only the ones this run allows
note     <dir> holds shims the sandbox can't follow: tools from it may not run
```

The lines mean:

- **The first line:** appears when the board's address is this machine
  (`localhost`, an address in 127.0.0.0/8, or `::1`). The board's host is
  opened to the agent, and a host name has no port, so every port on this
  machine opens with it. The line names the host as the board's address
  gives it.
- **The second line:** appears for Codex. Codex's sandbox limits what it
  writes, but it reads your files, and muster can't lock files in its folder.
- **The third line:** appears for Codex when any host is open, the board's
  included. Codex's network switch is all or nothing, so it opens to every
  host.
- **The fourth line:** appears for Claude Code, once for each folder named
  `shims` on `PATH` under your home folder: asdf's, pyenv's, rbenv's,
  nodenv's, or mise's in shims mode. A shim runs its tool through the
  version manager's own files under your home folder. The sandbox closes
  those, so the tool may not run. See [What goes wrong](#what-goes-wrong).

A machine that can't sandbox stops the run with `sandbox_unavailable`. The
message says why, and the hint says what to do:

```text
error: This machine can't sandbox Claude Code: missing bwrap and socat.

  Install them: sudo apt install bubblewrap socat
```

### Text from outside

Text that sync or an inbound webhook wrote into a task's thread is
instructions that nobody on the board wrote. muster calls it outside text,
and runs the agent sandboxed when it finds some.

**Which runs this covers:** a `mu run` you start yourself, including your
own `mu run --ready --loop` worker. The daemon's local workers start without
`--bypass-permissions`, so the rule doesn't change them.

**When muster checks:** `mu run` reads the task's thread once, when it
claims the task. These count as outside text:

- messages that sync posted
- edits that sync applied, to any message in the thread
- messages that an inbound webhook posted, the brief of a task it made
  included
- a thread whose first message `mu board compact` removed from the log:
  muster can't tell who wrote what is gone, so it names that part `a part
  of the thread that was compacted`

These don't count:

- text that syncs in after the claim
- text a workflow quotes into a task it writes (`{thread.text}`,
  `{on.text}`)
- label values from a platform
- text the agent writes on the board, a sandboxed agent's included: it
  writes as you, so a task it makes with `mu tasks create`, or a reply it
  posts to another task with `mu reply`, reads as yours

So an agent can pass outside text on as text you wrote. A `--ready` claim
takes any ready task your principal owns, so the next round of the same
`mu run --ready --loop --bypass-permissions` worker runs such a task with
bypass. On a board that is a file, the agent can write every board in the
board folder (`~/.muster`, or the folder `MUSTER_DIR` names).

**What changes with outside text:**

- **`--bypass-permissions` runs sandboxed.** On a task with outside text,
  muster starts the agent in a sandbox and says why on stderr, for example
  `sandboxed #12  its thread has text from gh:user:nico; --trust-external
  runs it as asked`. The network is the board's host alone, and `--full` is
  dropped, because a sandboxed run is lean.
- **The task is blocked where it can't be sandboxed.** A
  `--bypass-permissions` run that outside text sandboxes is held wherever
  `--sandbox` would be refused. That is when:
  - the machine can't sandbox the agent;
  - the working folder holds secrets;
  - the board's folder holds what muster runs or trusts outside the agent,
    as `board_folder_unsafe` lists it;
  - task worktrees would go in a folder the agent may write, such as the
    board's;
  - `PATH` has a relative or empty entry;
  - the working folder, or the folder task worktrees go in, is muster's
    config folder, holds it or lies inside it;
  - the only git on `PATH` is in the folder you ran `mu` in, or in a
    folder the agent may write;
  - a `.git` in the working folder, or above it, is one git doesn't read
    as a repository, as when its `HEAD` was renamed;
  - every folder on the agent's `PATH`, `/usr/bin` and `/bin` included, is
    one it may write, which would leave it an empty `PATH`;
  - muster couldn't find where its task worktrees go, to lock them.

  With `--task-worktree`, the folder checked for secrets is the one its
  worktree would go in, and every check comes before the worktree is made.
  `mu run` blocks the task with the kind `sandbox_unavailable` and says
  why, for example `blocked  #12  its thread has text from gh:user:nico,
  and this machine can't sandbox claude:` and the cause. A relative or
  empty `PATH` entry blocks it as `path_relative` instead, and a folder
  that holds the config folder, or lies inside it, as `cwd_holds_config`.
  The only git in a folder the agent may write, or in the folder you ran
  `mu` in, blocks it as `program_in_tree`.
  A check you didn't trust with `--trust-check` blocks it as
  `check_needs_trust`. `mu run` names the folder on stderr alone. A
  blocked task can't be claimed. Unblock it with `mu tasks unblock <id>`,
  then run it with `--bypass-permissions --trust-external`, or on a machine
  that can sandbox it.
- **A sandbox plan that fails gives the task back.** muster makes the plan
  after the claim, once the agent's folder is there. When that fails, for
  example because git can't read an include in the folder's config, `mu run`
  stops with `sandbox_unavailable`. It gives the task back instead of
  blocking it. The task is ready again with its outside text, so the next
  run that takes it with `--trust-external` runs it unsandboxed, with no
  person asked first.
- **The instruction files are locked, for Claude Code.** In a sandboxed run
  on such a task, the agent can't write `CLAUDE.md` or `AGENTS.md` at the
  working folder's root, because the next agent reads them. Codex has no
  file locks: it can still rewrite `AGENTS.md`.
- **An agent muster can't sandbox gets a warning.** A command you name after
  `--` runs as it always did, with a line such as
  `warning  #12  its thread has text from gh:user:nico, and sh runs
  unsandboxed`. With `--trust-external` the line is left out.

**`--trust-external` keeps bypass.** It tells `mu run` that you trust the
text, so a bypass run stays a bypass run, and a command after `--` runs
with no warning. It changes nothing else: a `--sandbox` run on a task with
outside text still locks the instruction files.

**Cloud runners are outside this rule.** A cloud runner's own run keeps
bypass, because the cloud sandbox is the boundary there. `MUSTER_RUNNER`
marks it, and `IS_SANDBOX=1` keeps bypass too. Either one skips this
rule: there is no bypass switch, no lock on the instruction files and no
warning for a command after `--`. Dev containers set `IS_SANDBOX=1` as
well, so set it only where the container is the boundary. Only
`MUSTER_RUNNER` skips the run's own token on a served board. With
`IS_SANDBOX=1` alone, a run that would give the agent your token still
reads the thread, and is refused (`agent_token_needed`) when it holds
outside text.

### What is different in a sandboxed run

Expect these:

- **Your Claude Code setup doesn't load.** `~/.claude/CLAUDE.md`, hooks,
  skills, plugins and Model Context Protocol (MCP) servers stay out. The
  repository's `CLAUDE.md`
  does reach the agent: muster reads it, and passes on its text, when it is
  a regular file of at most 100 KB.
- **Claude Code's file tools run outside the operating system sandbox.**
  Permission rules hold them to the working folder, and to the locks above.
- **`--full` is refused.** `--sandbox` with `--full` fails with
  `sandbox_and_full`.
- **Commits aren't signed.** The agent can't reach your signing key. Sign
  them yourself when you merge.
- **The agent's `PATH` leaves out the folders muster lets it write.** An
  entry in one, such as `node_modules/.bin` in the working folder, is left
  out. So is an entry that reaches one through a link on the way, and one
  that isn't absolute. The rest is the `PATH` that `--env PATH=<path>`
  gives, or your shell's. With nothing left, it is `/usr/bin` and `/bin`.
  When the agent may write those too, muster won't start it with an empty
  `PATH`. It refuses `--sandbox`, and holds a run that outside text
  sandboxes. muster names the entries it left out on stderr. The agent
  runs their tools by path, or through `npx`. An entry in the folder you
  run `mu` in is left out too, unless that folder is or holds your home
  folder.
- **An entry in the temporary folder stays on the agent's `PATH`.** Codex
  may write there. Keep the temporary folder off `PATH` when you run
  Codex.
- **A `mu` or agent CLI found only in such a folder stops the run.**
  muster refuses `--sandbox`, and holds a run that outside text sandboxes.
  The agent could have put it there. Install muster where the agent can't
  write, with `npm install -g @openmuster/muster`. Put Claude Code or Codex
  elsewhere on `PATH`, or name it with `MUSTER_CLAUDE` or `MUSTER_CODEX`.
- **muster runs no git, Claude Code or bwrap from the agent's folders.**
  Claude Code finds the programs it starts outside its sandbox on the
  agent's `PATH`. For a sandboxed run, muster finds the git, Claude Code
  and bwrap it runs outside the folders muster gives the agent. It looks
  past the folder you run `mu` in too. The one exception is the git that
  finds the task worktrees' folder: it may come from that folder itself.
  Codex may also write the temporary folder, as above.
  What the agent leaves on your own `PATH` still runs in your shell: see
  [What the agent starts with](#what-the-agent-starts-with).
- **Each run gets a fresh npm cache.** It is removed when the run ends, so
  a repeated `npm install` downloads again. Only npm's cache is moved into
  it: see [What goes wrong](#what-goes-wrong) for the others.
- **On Linux, `git add -A` fails.** Claude Code masks shell startup files in
  the working folder, such as `.bashrc` and `.zshrc`, and git can't stage
  them. Tell the agent, in the brief or the repository's `CLAUDE.md`, to
  stage files by name.
- **In a worktree, the agent can't write the repository's shared
  `packed-refs` or `HEAD`.** `git gc`, `git pack-refs` and deleting a packed
  ref fail inside the sandbox. Do those from your own shell.
- **Check for repositories the agent made before you open the folder.**
  Only the working folder's own `.git` is locked. A `.git` the agent made in
  a subfolder is a repository, as a folder or as a file that points
  elsewhere. Your git runs its hooks and config there. A git-aware shell
  prompt or editor runs git as soon as you open that subfolder. Run this
  first, and look into each one it lists that you don't recognise. It lists
  a submodule's or a vendored repository's too:

  ```bash
  find <dir> -name .git -not -path '<dir>/.git'
  ```

  A repository needs no `.git` name, and `find` misses one without it: a
  folder holding `HEAD`, `objects` and `refs` is one too. Run
  `git config --global safe.bareRepository explicit` once, so git uses
  such a folder only when you name it with `--git-dir`.

  With that setting, git refuses `git worktree add` in a bare repository,
  so `mu run --worktree` from one fails after it claims the task. The task
  stays claimed until its lease ends. Create the worktree yourself and run
  `mu run --cwd <dir>` in it, or leave the setting off on a machine that
  runs `mu run --worktree` from bare repositories.

### When not to use it

Use something else when:

- **The task needs your ssh keys, your git credentials or your home
  configuration:** they are closed to the agent. Run it without `--sandbox`,
  or give it a [cloud sandbox](./06-sandboxed-agents.md).
- **You are on Windows outside the Windows Subsystem for Linux (WSL):**
  there is no sandbox for it.

### What goes wrong

| What you see | Why, and what to do |
| --- | --- |
| `sandbox_unavailable` from `mu run --sandbox` | This machine can't sandbox Claude Code: bwrap or socat is missing, or Ubuntu's AppArmor stops bwrap. Follow the hint, and install the profile above |
| A task blocked with the kind `sandbox_unavailable` | A `--bypass-permissions` run found outside text where `--sandbox` would be refused. The machine couldn't sandbox it, or the working folder holds secrets. Or the board's folder holds what muster runs or trusts, or task worktrees would go in a folder the agent may write. When stderr names a `.git` git doesn't read, put its `HEAD` back, or move that `.git`. Unblock it with `mu tasks unblock <id>`. Then run it with `--bypass-permissions --trust-external`, fix the cause, or use `--cwd <repo>`, `--worktree-root <dir>` or a board folder of its own (`--dir <dir>`) |
| `sandbox_unavailable` naming a Claude Code version | Claude Code is older than 2.1.336. Run `claude update` |
| `sandbox_unavailable` naming git's config or an include | git can't list the folder's config, or can't expand the name in one of its includes, read now or not. The cause can be a line it can't parse, includes nested more than 10 deep, or a name such as `~ada/` for a user this machine doesn't have. muster can't tell which file git would read, so it gives the task back. Fix the config or the include |
| `sandbox_cwd_has_secrets` | The working folder is your home folder, when muster's config folder isn't in it (otherwise `cwd_holds_config`), or holds or sits inside a folder of your secrets. Pass the repository's folder with `--cwd <repo>` |
| A task blocked with the kind `commondir_created` | On Linux, the agent created `.git/commondir` in its repository. muster killed the agent, removed the file, and ran no git and no check there. `mu run` exited 1, or 130/143 when you stopped it. If muster couldn't remove the file, its stderr gives the command that deletes it, or names a link to check first. Delete the file before any git there. Then run `mu tasks unblock <id>` |
| `commondir_unsafe` from `mu run`, or a task blocked with that kind | A git folder there has a `commondir` file git never makes, or muster can't look in it. muster ran no git there. Run the command `mu run` printed: it deletes the file, or, for a folder or file muster can't read, gives the owner's bits back. When it named a link, or a folder to check by hand, look at that first. Then run again, or `mu tasks unblock <id>` |
| `npm install` can't reach the registry | The registry isn't open. Add `--allow-host registry.npmjs.org` |
| `git push` fails | Your keys and credentials are closed to the agent. Push from your own shell after the run, once you have reviewed the diff: a `pre-push` hook can run files the agent changed. `git push --no-verify` skips that hook |
| A tool on `PATH` fails with "operation not permitted" | Its folder holds shims, and `mu run` named it in a `note` line. A shim runs its tool through the version manager's files under your home folder, which are closed. Put the tool's own install folder's `bin` on `PATH` for the run, as `mise activate` does |
| `pnpm install`, `cargo build` or `go build` can't read or write its store | Only npm's cache moves to the run's own folder. pnpm's store, cargo's registry and Go's module cache stay under your home folder, which is closed. Give such a task a [cloud sandbox](./06-sandboxed-agents.md). Without `--sandbox` the agent runs as you, with your files, keys and network |
| Codex reaches hosts you didn't name | Codex's network switch is all or nothing: any host opens every host. Use Claude Code where the network limit matters |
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
