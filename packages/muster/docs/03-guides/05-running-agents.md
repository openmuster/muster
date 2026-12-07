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
- **Permissions on:** `--bypass-permissions` turns on the agent's own
  skip-permissions flag, and only when you pass it by name. In a cloud
  sandbox it is the other way round: see
  [Sandboxed agents](./06-sandboxed-agents.md).
- **Claude Code starts lean.** It gets a shell and file tools, without your
  plugins, skills and connected tools. `--full` loads everything.
- **Codex gets a writable sandbox.** It covers its working folder and the
  board's.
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
  write, such as `node_modules/.bin`, off your `PATH`.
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

## When not to run an agent this way

Use something else for:

- **An agent you don't trust with your machine:** here it runs as you, with
  your files and your network. Give it a
  [cloud sandbox](./06-sandboxed-agents.md) instead.
- **A step that is only a command:** a test run, say, with nothing to decide.
  `mu tasks run <id> -- pnpm test` settles the task by its exit code, with no
  agent.
- **A budget as the only limit on Codex:** Codex reports no cost, so a budget
  never stops it. Give it a `--timeout`. See
  [Budgets](../01-concepts/13-budgets.md).
