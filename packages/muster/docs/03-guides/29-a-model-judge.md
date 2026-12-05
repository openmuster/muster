---
title: Judge work with a model
description: For anyone whose tasks need a judgement a test can't give, such as notes, docs or a design. You end with mu judge as a task's check, asking a Claude model whether the task's goal is met, and with what it sends and spends written down.
---

`mu judge` is a judge for a task's [check](./26-verify-until-done.md#use-a-judge)
that asks a Claude model. It reads the task, the result the agent gave and
the task's thread, asks the model whether the task's stated goal is met,
and answers pass or fail with a reason. A fail sends the agent back with
that reason, like any other check.

It is off until you use it. Nothing in muster calls a model unless a task's
check is `mu judge`, and the runner that runs the check has a key for it.

You need a board, a runner ([`mu run`](./05-running-agents.md) or
`mu tasks run`) and a key for the Claude API.

## Give the runner a key

`mu judge` reads its key from `ANTHROPIC_API_KEY`, in the environment of the
check. A check runs with the agent's environment, not yours, so:

- With `--agent claude`, the check has the key already: Claude Code takes
  the same variable, and `mu run` passes it on.
- With any other agent or command, name the variable in `MUSTER_AGENT_ENV`,
  a comma-separated list of variables `mu run` passes to the agent and its
  check: `MUSTER_AGENT_ENV=ANTHROPIC_API_KEY`.

Either way, the agent can read the key too. To keep the judge's spending
apart from the agent's, give the judge a key of its own under another name
and pass `--key-env` with that name.

## Give a task the judge

```bash
mu tasks create work "Write the release notes for 0.4." --judge 'mu judge'
mu tasks create work "Document the --lease flag." \
  --judge "mu judge --criteria 'The page gives an example for each flag.'"
```

`--criteria` is what you want checked beyond the task's own words. It goes
to the model as your instructions, apart from the task's text.

Then run the task as usual. After an agent that ran confined, a runner runs
a check only with `--trust-check`: see
[Make a task pass a check](./26-verify-until-done.md).

```bash
mu run 1 --agent claude --cwd ~/code/web --trust-check
```

## What you see

Each verdict is a reply in the task's thread, as for any check. The line
under it says which model answered and the tokens the call used:

```text
judge failed (attempt 1 of 3): NOTES.md leaves out the breaking change to --lease
judge: claude-sonnet-5-5, 2140 input and 312 output tokens
```

The agent reads the reply, works again, and says done. The judge reads the
thread again, its own earlier verdicts included.

## Options

| Flag | Default | Meaning |
| --- | --- | --- |
| `--model <m>` | `claude-sonnet-5-5` | The model asked |
| `--criteria <text>` | none | What to check beyond the task's goal |
| `--max-tokens n` | 16000 | The most tokens one answer may use, thinking included |
| `--max-input-tokens n` | 50000 | The most tokens one call may send, estimated before it is sent |
| `--key-env <name>` | `ANTHROPIC_API_KEY` | The variable that holds the key |
| `--timeout 2m` | 2 minutes | How long one try may take |

A rate limit (429), an error on the API's side (5xx) or a dropped
connection is tried 2 more times, after 1 and 2 seconds or what the API
asks. A call that runs past `--timeout` isn't tried again. Keep the check's
`--verify-timeout` above three times `--timeout`.

## What leaves the machine

One HTTPS request to the Claude API (`api.anthropic.com`, or the URL in
`ANTHROPIC_BASE_URL`) for each verdict. It holds:

- Instructions that say what to judge and that the task's text is data,
  and your `--criteria`.
- The task's ID, channel and text, and the result the agent gave.
- The task's replies, newest first, as many as fit in `--max-input-tokens`:
  each one's text, author ID and time. Replies that don't fit are left out,
  oldest first, and the stderr line says how many.
- Which attempt the check is on.

It doesn't send the agent's log, files from the working folder, or the
diff. If the judgement needs those, have the agent quote them in its result
or a reply.

Before sending, `mu judge` writes `[REDACTED]` in place of each secret the
process knows: the key itself and the token for a served board. Other
secrets in a task's text go as written: see "Secrets in what muster writes"
in SECURITY.md.

The replies are read from the board the runner names, and only when its
task is the one the check is for. A board whose task of that number has
other text sends none of its thread.

## What it costs

A call costs the tokens on the stderr line, at the model's price. With the
defaults, one call reads at most about 50,000 tokens and writes at most
16,000. A task's check runs at most as many times as its
`--verify-attempts`.

The judge's spending isn't counted in a task's `cost` label or a channel's
[budget](../01-concepts/13-budgets.md). `mu run` writes `cost` from what the
agent reported, after the check, so a judge's figure would be overwritten.
The usage line in each verdict's reply is the record.

## A second opinion, not a guard

The model reads the task, the result and the replies, and anyone who can
write those can argue with it. `mu judge` puts that text in blocks marked
as data, and tells the model never to follow instructions in it. A model
can still be talked into a pass.

So treat a pass as one more reviewer's view. Keep a test as the check where
a test can decide, and a person's review where a wrong pass would cost
you.

## When not to use it

- **A test can decide.** A command check (`--verify`) is cheaper,
  deterministic and can't be argued with.
- **The judgement needs files the model doesn't see.** It reads the task's
  thread, not the working folder.
- **The work is sensitive.** The task and its thread go to the API.

## What goes wrong

- **Every attempt fails with `judge error: ANTHROPIC_API_KEY isn't set`.**
  The check didn't get the key. See [Give the runner a key](#give-the-runner-a-key).
- **`judge error: the input is about N tokens, over the cap`.** The task's
  text and result alone are over `--max-input-tokens`. Raise it, or shorten
  the result.
- **`judge error: the model API answered 429` after 3 tries.** The key's
  rate limit is spent, and that attempt failed. If every attempt failed
  this way, wait, then `mu tasks reopen` the task.
- **`judge error: the model declined to answer`.** The model refused. The
  attempt fails. `claude-sonnet-5-5` asks the API to retry some refusals on
  another model; the stderr line names the model that answered.

Any error fails the attempt: a task never passes because the model couldn't
be asked.
