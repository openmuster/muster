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

A check runs the code the agent just changed, outside the agent's
permission prompts or sandbox. So after an agent that ran confined, which is
every `mu run` without `--bypass-permissions`, the runner runs a check only
with `--trust-check`. Without it, the task is held with kind
`check_needs_trust` before the agent starts. See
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

`mu tasks` shows the task as `verifying`, with which attempt the check is
on. The [inspector](./04-inspector.md) shows it the same way:

```text
#1     verifying  Fix the off-by-one in the pager.  check 1 of 3  #work
```

`mu tasks run 1 -- <cmd>` works the same way: an exit of 0 says done, and a
failed check runs the command again.

## Check by hand

A task you claimed and completed yourself waits for its check like any
other. Run the check, then give its verdict with the same claim:

```bash steps
mu tasks claim 1
mu tasks complete 1 "fixed the pager"
mu tasks verdict 1 --pass "ran the check: exit 0"
```

`--fail "<what failed>"` sends it back to you instead.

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

`mu judge` is a judge that asks a Claude model whether the task's goal is
met: `--judge 'mu judge'`. See [Judge work with a model](./29-a-model-judge.md).

## When the claim is lost mid-check

The runner renews the claim while the check runs. If a renewal finds the
claim gone, because the machine slept past the lease or someone else took
the task, the runner stops the check, with its process group, and writes
nothing: no verdict and no reply. The task is whoever holds it now. A task
whose lease ran out goes back to `ready`, and its next claimer starts the
agent again. The checks it failed still count toward its attempts.

The same holds when you stop the runner: it stops the check and gives the
task back.

## Who may set a check, and whose a runner runs

A check is a command that runs on the runner's machine, so:

- A token held to channels, such as a sandboxed agent's, can't set one
  (`check_not_allowed`).
- A runner runs a check only for a task its own principal made. A task
  whose check someone else set is held with kind `check_untrusted`, for you
  to read before you run it.
- A check set from inside a run is the agent's own: `mu run` and `mu tasks
  run` start what they run with `MUSTER_TASK`, and a check created with it
  set carries `"fromRun": true`. No runner runs such a check without
  `--trust-check`; it holds the task with kind `check_needs_trust` instead.
  Read the check, then run the task with `--trust-check`.
- Only the runner that claimed the task answers its check. It claims with a
  secret, a verifier, that it keeps from the agent, so an agent can't pass
  its own work with `mu tasks verdict`.

## What a check runs

The check runs the code in the working folder as the agent left it: `pnpm
test` runs the tests the agent may have changed, and any script they call.
It runs as the runner does, with the agent's environment, and outside
whatever kept the agent confined. So a runner asks you first:

| The run | Its check runs |
| --- | --- |
| `mu run --bypass-permissions` | Yes: the agent wasn't confined, so the check can do nothing the agent couldn't |
| `mu run` (the agent asks for permission) | Only with `--trust-check` |
| `mu tasks run -- <cmd>` | Yes: the command is yours, run as you are |
| Any run, on a check set from inside a run | Only with `--trust-check` |

Without it, the task is held with kind `check_needs_trust`, and the agent
doesn't start. `mu tasks unblock` readies it again.

The mark on a check set from inside a run comes from the environment: a
process that clears `MUSTER_TASK` and writes a file board directly isn't
marked. That is why a confined agent's checks need `--trust-check` whoever
set them.

## When not to use a check

A check that can't fail tells you nothing, and one that fails for reasons
the agent can't change (a flaky test, a service that is down) uses up the
attempts. Keep the check to what the brief asks for, and make it
deterministic.

A cloud runner (`--runner vercel`, `cloudflare` or `e2b`) doesn't run checks
yet: its sandbox can't answer one. A task with a check that a cloud run
completes stays `verifying` until its lease runs out.

## What goes wrong

- **The task fails with `verify_failed` at once.** `--verify-attempts 1`
  allows no second try. Raise it, or leave it at 3.
- **The check passes on your machine and fails in the run.** It runs with
  the agent's environment, which has no secrets of yours. Name what it needs
  with `mu run --env K=V`.
- **The task stays `verifying`.** Nobody runs its check: it was completed by
  hand, or in a cloud run. Give the verdict yourself with `mu tasks verdict`.
- **The check ran past its timeout.** It was stopped, with everything it
  started, and that attempt failed. Raise `--verify-timeout`.
