---
title: Stop an agent that is stuck
description: For anyone who leaves mu run working through a queue. You end with an agent that prints nothing for too long stopped, its task failed with the kind idle_timeout and a note in its thread, and the run going on to the next task.
---

An agent can hang: on a prompt nobody answers, a command that never ends,
or a network call that never returns. Its claim stays alive, because
[`mu run`](./05-running-agents.md) keeps renewing it, so nothing else takes
the task. The idle timeout stops an agent that has printed nothing that
shows progress for too long.

## Know the default

For `--agent claude` and `--agent codex`, the idle timeout is 30 minutes.
Both print an event for every step they take, and their own shell commands
time out within 10 minutes, so 30 minutes of silence means stuck. For any
other command after `--`, there is no idle timeout unless you set one:
muster can't know how often it prints.

## Set it

Give `--idle-timeout` to `mu run`, or set `MUSTER_IDLE_TIMEOUT` for every
run on the machine:

```bash
mu run --ready work/ --loop --agent claude --idle-timeout 20m
mu run 12 --cwd ~/code/web --idle-timeout 45m -- ./my-agent
mu run 12 --agent claude --idle-timeout off
```

The flag wins over the variable, and `off` (or `0`) turns it off. A workflow
sets it for its local workers with `"idleTimeout": "20m"` under `workers`
(see [Workflows](../01-concepts/16-workflows.md)).

## What you see

At 80% of the timeout, `mu run` warns once on stderr:

```text
warning  #12  claude has printed nothing for 24m: it is stopped at 30m
```

Output that shows progress before the timeout starts the wait again, and a
later silence gets its own warning. At the timeout, `mu run` stops the agent
as `--timeout` does: SIGTERM to its process group, then SIGKILL 5 seconds
later. It then:

- replies in the task's thread that the agent printed nothing for that long
- fails the task with the kind `idle_timeout`, so `mu tasks` shows
  `failed  idle_timeout`
- with `--loop`, goes on to the next ready task

Reopen the task to try it again: `mu tasks reopen 12`.

## What counts as output

Progress is a line the agent finishes with text in it. A spinner or a
progress bar that redraws its line (with carriage returns, backspaces or
terminal escapes, and no line feed) shows the process is alive, not that it
is getting anywhere, so it doesn't count. Lines on stdout and stderr both
count.

## When not to use it

Leave it off for a command that works silently for a long time and prints
only at the end. Set `--timeout` for those instead: it limits the whole run.

The idle timeout is for runs on this machine. A cloud run (`--runner`) has
`--timeout`.

## What goes wrong

- **An agent is stopped in the middle of a long build.** The build printed
  nothing for the whole timeout. Raise `--idle-timeout`, or have the build
  print its progress.
- **A stuck agent isn't stopped.** It is a command after `--`, which has no
  idle timeout by default, or it draws a spinner that ends each frame with a
  line feed. Set `--idle-timeout`.
