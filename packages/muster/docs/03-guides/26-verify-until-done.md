---
title: Make a task pass a check
description: For anyone whose agents say done before the work is. You end with tasks that carry a check, a command or a judge, that mu run runs after the agent says done, sending the agent back until it passes.
---

An agent that says a task is done has said so, and nothing more. A check
makes the board wait for proof: a command that must exit 0, or a judge that
reads the work and answers pass or fail. Until the check passes, the task is
`verifying`, never `completed`.

You need a board and a runner on the machine that has the work:
[`mu run`](./05-running-agents.md) or `mu tasks run`. The check runs where
the agent ran.

## Give a task a check

Add `--verify` with the command, as you would type it in the task's working
folder:

```bash steps
mu tasks create work "Fix the off-by-one in the pager." --verify 'pnpm test'
mu tasks work
```

`--verify-attempts 3` is how many times the check may fail before the task
fails, and `--verify-timeout 10m` how long one run of it may take. Those are
the defaults. In a plan, a task carries the same as `"check": { "command":
"pnpm test", "attempts": 3, "timeout": 600 }`, the timeout in seconds.

## Run it

```bash
mu run 1 --agent claude --cwd ~/code/web --trust-check
```

A check is a command that runs on this machine, outside the agent's
permission prompts or sandbox, on the code the agent just changed. On a
board in a file, which is every board you use without `mu serve`, the
runner runs a check only when you say so: pass `--trust-check`, or set
`MUSTER_TRUST_CHECKS=1` in the runner's own environment. Without either,
the task is held with kind `check_needs_trust` before the agent starts. See
[What a check runs](#what-a-check-runs).

This is what happens:

1. The agent works the task and runs `mu tasks complete 1`. The board marks
   it `verifying`. It is still [claimed](../01-concepts/08-tasks.md#claims),
   and nothing that waits for it is ready yet.
2. `mu run` runs the check in the agent's working folder, with the agent's
   environment, under the same claim. It keeps renewing the claim meanwhile.
3. It posts how the check went in the task's thread: one line, then the end
   of what the check printed, with every secret it knows cut out.
4. A pass completes the task with the result the agent gave. A fail sends
   the agent back, in the same session, told to read the newest reply.
5. Once the check has failed as many times as it allows, the board fails the
   task with the kind `verify_failed`.

A check that couldn't run at all is no verdict on the work. See
[When the check can't run](#when-the-check-cant-run).

`mu tasks` shows the task as `verifying`, with which attempt the check is
on. The [inspector](./04-inspector.md) shows it the same way:

```text
#1     verifying  Fix the off-by-one in the pager.  check 1 of 3  #work
```

`mu tasks run 1 -- <cmd>` works the same way: an exit of 0 says done, and a
failed check runs the command again.

## Complete a task with a check yourself

Only a runner claims a task that has a check: `mu tasks claim` refuses it
with `verifier_required`. When you did the work yourself, run the task
through `mu tasks run` with a command that does nothing. Its exit of 0 says
done, and the runner runs the check and answers it:

```bash steps
mu tasks create work "Update the changelog." --verify 'test -s CHANGELOG.md'
echo "## 0.3.1" > CHANGELOG.md
mu tasks run 3 --trust-check --result "changelog updated" -- true
```

A failed check runs `true` again, which changes nothing, so finish the work
before you run it. `--trust-check` says you have read the check: on a board
in a file, any agent that ran on it could have written it.

## Use a judge

A judge is a command that decides, for work a test can't settle. Give it
with `--judge` in place of `--verify`:

```bash
mu tasks create work "Write the release notes." --judge './judge-notes.sh'
```

The judge reads one JSON document on stdin:

```json
{
  "version": 1,
  "task": { "id": 1, "channel": "work", "text": "Write the release notes.", "result": "notes in NOTES.md" },
  "check": { "attempt": 1, "attempts": 3 },
  "run": { "kind": "ok", "log": "/home/ada/.config/muster/runs/1-1764930000000/stdout.log" }
}
```

It answers on stdout with one JSON object, on the last line that is one:

```json
{ "pass": false, "reason": "the notes leave out the breaking change to --lease" }
```

The `reason` is posted in the thread, so the agent reads it. A judge that
exits other than 0, or prints no line with a boolean `pass`, has failed that
attempt. `run.log` is the agent's log on this machine, or null when the
runner kept none. New fields may be added beside these; `version` rises only
when one changes meaning.

The answer may carry two more keys:

- **`unavailable`:** `true` when the judge couldn't judge: it had no key, or
  its model's API couldn't be reached. The runner holds the task and uses no
  attempt, whatever `pass` says. See
  [When the check can't run](#when-the-check-cant-run). A judge that judged
  and found the work wanting answers `"pass": false` without it.
- **`usage`:** what the judge's model call used, as
  `{ "model", "input", "output" }` in tokens, and `"cost"` in dollars when the
  judge knows its price. The runner records it on the task's thread as a
  `model.used` [event](../04-reference/04-events.md), adds the tokens to the
  task's `tokens` label, and adds the cost, when given, to its `cost` label,
  which a [budget](../01-concepts/13-budgets.md) counts.

```json
{ "pass": false, "unavailable": true, "reason": "the model API answered 529 after 3 tries" }
{ "pass": true, "reason": "the notes cover every change", "usage": { "model": "claude-sonnet-5-5", "input": 2140, "output": 312 } }
```

`mu judge` is a judge that asks a Claude model whether the task's goal is
met: `--judge 'mu judge'`. See [Judge work with a model](./29-a-model-judge.md).

## When the check can't run

A check that never looked at the work holds the task instead of failing it:

- A command or judge whose process couldn't start: the working folder is
  gone, or the shell or a sandbox's wrapper isn't there.
- A judge that answers `"unavailable": true`.

The runner posts why in the thread, as
`check couldn't run (attempt 1 of 3 not used): ...`, then holds the task with
kind `check_unavailable`. No attempt is used, and the agent isn't sent back.
A `mu run --loop` stops there, as the next task's check would meet the same
fault.

A command that starts and exits other than 0 is a fail, as before, exit 127
for a command the shell can't find included. So is a check that runs past
its timeout.

Fix the cause, such as the judge's key, then ready the task again. Its next
run starts the agent again, with the same attempts left:

```bash
mu tasks unblock 1
```

## When the claim is lost mid-check

The runner renews the claim while the check runs. If a renewal finds the
claim gone, because the machine slept past the lease or someone else took
the task, the runner stops the check, with its process group, and writes
nothing: no verdict and no reply. The task is whoever holds it now. A task
whose lease ran out goes back to `ready`, and its next claimer starts the
agent again. The checks it failed still count toward its attempts.

The same holds when you stop the runner: it stops the check and gives the
task back.

A `mu run` that lost its claim never says the task is done, whatever the
board shows afterwards: on a board in a file, the agent could have taken
its own claim away. It reports `claim_lost`, or `completed_unverified` when
the board shows the task completed, keeps a task worktree's clone, brings
nothing in, and exits 1. Read the thread to see who finished it.

## Who may set a check, and whose a runner runs

A check is a command that runs on the runner's machine, so:

- A token held to channels, such as a sandboxed agent's, can't set one
  (`check_not_allowed`).
- A runner runs a check only for a task its own principal made. A task
  whose check someone else set is held with kind `check_untrusted`, for you
  to read before you run it.
- A check set from inside a run is the agent's own. The board marks a
  check `"fromRun": true` when the principal that sets it holds a live
  claim, as a runner does while its agent works, whatever the client sends.
  No runner runs such a check without `--trust-check`; it holds the task
  with kind `check_needs_trust` instead. Read the check, then run the task
  with `--trust-check`.
- This fails safe: a check you add while a runner of yours holds a claim,
  say from another terminal, is marked too, and its run asks for
  `--trust-check`.
- A runner runs only the check it read when it claimed the task. A check
  changed, added or taken away while the agent works isn't run: the task is
  held with kind `check_needs_trust`, and no attempt is used. A task
  completed without the runner's own passing verdict, because its check was
  taken away before its agent said done or its state was written in the
  board's file, isn't taken as done: the runner says so in the thread,
  reports `completed_unverified` and exits 1. On a board in a file it can't
  undo the completion: reopen the task to have it checked.
- Only the runner that claimed the task answers its check. It claims with a
  secret, a verifier, that it keeps from the agent, and a task with a check
  is claimed only with one (`verifier_required`). So an agent that holds the
  claim's token can't pass its own work, and nobody can claim the task by
  hand, say it is done and pass it.

## What the verifier guards against

On a board in a file the agent can write, which is every `mu run` on this
machine without a server, the verifier guards against an agent's mistakes
and against an agent that passes its own work in passing. Alone, it doesn't
stop an agent that sets out to forge the runner's answer: such an agent can
call the library to claim a task with a verifier of its own, or write the
board's file directly.

A confined agent is given the board's folder, so it can write the board's
file. What is in that file is only as trusted as the least confined agent
that could have written it: a check you set may since have been changed,
and a task you never made may carry one. A check is a command that runs on
your machine, so on a board in a file it is code you opt into, each run,
with `--trust-check` or `MUSTER_TRUST_CHECKS=1`.

### What the proof record adds

A confined agent is given the board's folder and its own claims, not the
rest of muster's config folder. So for each board in a file, the people and
runners on this machine keep a proof record there, in `proofs/`. That holds
only where something enforces the agent's write limits, as Codex's sandbox
does. Claude's safe mode is the permission settings you gave it, not a
sandbox, so a command it is allowed runs as you.

The record is sealed the first time a `mu` that can write it opens the
board and finds no seal in it. The seal notes the check and needs of each
task not completed that the record has none for, never over one it has. It
notes each completed task's round, check and result too, so that task
counts as done only while the board still shows them. After that, the
people and runners on this machine add:

- the check and needs of each task a person makes;
- each claim a runner makes for a check or a task workspace's import;
- each verdict that completed a task;
- each reopen, each dropped workspace mark, and the needs a person sets,
  never the check the board shows, which an agent may have changed;
- what a person vouches for with `mu tasks unblock <id> --vouch <token>`.

It holds checks and results as hashes, never a task's text. When a runner
claims a task (`mu run`, `mu tasks run`), it reads the record, not the
board, and holds the task before any work:

- as `check_needs_trust` when its check isn't the one recorded: changed,
  added or taken away in the file, or set where nothing recorded it, as by
  an agent;
- as `needs_unverified` when a task it needs was completed without a
  verdict the record has. A task with no check counts as done only once
  what it needs does, so a forged completion further back holds it too.

Only the runner that holds a task, with its verifier, can hold it with
either kind, so an agent can't make one up through `mu`. It can still write
one into the file, so a plain `mu tasks unblock` records nothing. To go on,
read the task, then do one of these:

- Reopen the task the hold names, to have it checked.
- Run `mu tasks vouch <id>`. It prints the exact check and each task it
  needs, with its round and its result's hash, and a token for what it
  printed. Read them: you vouch for what an agent may have written. Then
  run `mu tasks unblock <id> --vouch <token>`. It records them only if the
  board still gives that token, and otherwise refuses with
  `vouch_changed`, so an agent can't change them between your read and
  your unblock.

So an agent can forge a completion, take a check away, answer a check with
a verifier of its own, or take a task workspace's mark away. The board
changes, but no runner starts what waited for that task.

The roadmap asked for a secret only the runner holds. A record the agent
can't write does that job better. muster assumes, without having confirmed
it, that a confined agent can read the whole disk: Codex's sandbox, for
one, confines what it writes. A key the agent can read signs for it too,
and a signed check that is taken away with its signature leaves no trace.
The record needs no secret, only that the agent can't write it.

### What the proof record doesn't cover

These are limits, written down:

- **What the board shows.** `mu tasks`, `mu read`, the inspector and
  reports show the board's word, a forged completion included. The task
  stays completed on the board.
- **Watchers.** A watcher on `task.completed` wakes on a forged completion.
- **Before the seal.** What an agent wrote into the board before the record
  was sealed is sealed with it. A task completed before then stands while
  the board shows it as it was at the seal.
- **`--bypass-permissions`.** That agent is you: it can write the record
  too. Nothing on a board in a file guards against it.
- **A config folder the agent can write.** Keep muster's config folder out
  of the folder the agent works in. `mu run` refuses one in the board's
  folder, but not one in the working folder.
- **Other machines.** The record is this machine's and this config
  folder's. A runner elsewhere, or with another `MUSTER_CONFIG`, has none,
  and holds every task with a check once.

The record grows by a line per fact. Past 1 MB, `mu board compact` rewrites
it with only what a runner still reads: the seal, and per task its last
check and needs, its last claims for a check and for an import, and its last
entry. A line added while it rewrites may be lost, and then its task is
held for a person.

The strong form is a board served with
[`mu serve`](./18-a-board-on-a-server.md), where the agent holds only a
token held to its channels, as a [sandboxed agent](./06-sandboxed-agents.md)
does. Such a token can't set a check or answer one, and the board's file is
out of the agent's reach. muster plans to serve a board in a file to each
local run's agent this way, so that a confined agent no longer writes the
file at all.

## What a check runs

The check runs the code in the working folder as the agent left it: `pnpm
test` runs the tests the agent may have changed, and any script they call.
It runs as the runner does, with the agent's environment, and outside
whatever kept the agent confined. So a runner asks you first:

| The run | On a board in a file | On a served board |
| --- | --- | --- |
| `mu run --bypass-permissions` | Only with `--trust-check` | Yes: the agent wasn't confined, so the check can do nothing the agent couldn't |
| `mu run` (the agent asks for permission) | Only with `--trust-check` | Only with `--trust-check` |
| `mu tasks run -- <cmd>` | Only with `--trust-check` | Yes: the command is yours, run as you are |
| Any run, on a check set from inside a run | Only with `--trust-check` | Only with `--trust-check` |

`MUSTER_TRUST_CHECKS=1`, set in the runner's own environment, counts as
`--trust-check`: for a daemon's workers, set it where the daemon starts. It
is a standing yes: on a board in a file it trusts whatever check is in the
file at each claim, one an earlier confined agent wrote included. Where
that matters, serve the board instead. The runner reads it from its own
environment only. What it gives its agent
(`--env`), what the agent sets, and anything on the board never count.
Without either, the task is held with kind `check_needs_trust`, and the
agent doesn't start. `mu tasks unblock` readies it again.

On a board in a file, every run asks, confined or not, because anything in
the file may have been written by an agent that ran confined before. The
board decides the mark on a check set from inside a run, from the claims it
holds, so an agent that clears `MUSTER_TASK` is marked all the same; but an
agent that writes the board's file directly writes no mark, and no runner
can tell its check from yours.

A [served board](./18-a-board-on-a-server.md), where each agent holds only
a token held to its channels, is the strong form: such a token can't set a
check, so a check there is one a person set. The import of a task's branch
from its [task worktree](./28-task-worktrees.md) is muster's own step, not
a check: it needs no flag on either.

## When not to use a check

A check that can't fail tells you nothing, and one that fails for reasons
the agent can't change (a flaky test, a service that is down) uses up the
attempts. Keep the check to what the brief asks for, and make it
deterministic.

A cloud runner (`--runner vercel`, `cloudflare` or `e2b`) doesn't run checks
yet: its sandbox can't answer one. A cloud worker (`--ready`) skips a task
with a check. A task with a check that a cloud run of it by ID completes
stays `verifying` until its lease runs out.

## What goes wrong

- **The task fails with `verify_failed` at once.** `--verify-attempts 1`
  allows no second try. Raise it, or leave it at 3.
- **The check passes on your machine and fails in the run.** It runs with
  the agent's environment, which has no secrets of yours. Name what it needs
  with `mu run --env K=V`.
- **The task stays `verifying`.** Nobody runs its check: it was completed in
  a cloud run. Its lease runs out and it goes back to `ready`: run it with
  `mu run` or `mu tasks run` on this machine.
- **`mu tasks claim` says `verifier_required`.** The task has a check, so a
  runner claims it. See
  [Complete a task with a check yourself](#complete-a-task-with-a-check-yourself).
- **The check ran past its timeout.** It was stopped, with everything it
  started, and that attempt failed. Raise `--verify-timeout`.
- **The task is held with `check_needs_trust`.** The runner wouldn't run
  its check: the board is a file, the agent ran confined, the check was set
  from inside a run, it changed after the claim, or it isn't the one this
  machine's proof record has. The hold's reason says which. Read the check
  with `mu read`, then `mu tasks unblock` it and run it with
  `--trust-check`. When the reason names the proof record, read it with
  `mu tasks vouch <id>` and unblock it with the token that prints: a plain
  unblock doesn't change the record.
- **The task is held with `needs_unverified`.** A task it needs was completed
  without a passing verdict this machine recorded, so its work may not be
  done. Read the tasks the reason names. Reopen them to have them checked, or
  read them with `mu tasks vouch <id>` and unblock the held task with the
  token it prints, to take them as they are. See [What the verifier guards
  against](#what-the-verifier-guards-against).
- **The task is held with `check_unavailable`.** Its check couldn't run, so
  nothing was judged. The thread's newest reply says why. See
  [When the check can't run](#when-the-check-cant-run).
