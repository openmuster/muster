---
title: Triage wakes with a model
description: For anyone whose watcher wakes an agent for events that mostly need nothing, such as thank-yous, bots and noise. You end with a cheap Claude model deciding, before each wake, whether to wake, how urgent it is and which of your labels fits, and with what it sends and spends written down.
---

A [watcher](../01-concepts/09-watchers.md) that wakes an agent spends an agent
run on every event it matches. `triage` puts a cheap model call in front of
that: before the run, the model reads the event (or the
[batch](../01-concepts/09-watchers.md#batches)) and your instructions, and
answers whether to wake, how urgent it is, why, and one of your labels. The
watcher skips, or wakes with the answer.

It is off until you declare it on a watcher. A watcher with no `triage` calls
no model.

You need a [board module](../01-concepts/17-board-module.md) with a watcher,
a host that runs it (`mu daemon`, or `team.start()`), and a key for the
Claude API.

## Declare it beside the watcher

```ts board.ts
import { board, command } from '@openmuster/muster'

export default board({
  watch: {
    support: {
      tail: { channel: 'support/', types: ['message.posted'] },
      as: 'support',
      debounceMs: '30s',
      triage: {
        instructions: 'Wake for a question, a bug report or anything a customer is waiting on. Skip thank-yous, auto-replies and messages from bots.',
        labels: ['bug', 'question', 'billing'],
        dailyTokens: 200_000,
      },
      run: command(['./wake-support.sh']),
    },
  },
})
```

`instructions` are yours: they go to the model as its instructions. The
events never do.

| Key | Default | Meaning |
| --- | --- | --- |
| `instructions` | required | What to wake for and what to skip, in your words |
| `key` | `env('ANTHROPIC_API_KEY')` | The variable that holds the key, named with `env()` |
| `model` | `claude-haiku-5-5` | The model asked |
| `labels` | none | Up to 20 labels; the model picks one for each wake |
| `maxTokens` | 2048 | The most tokens one answer may use, thinking included |
| `maxInputTokens` | 20000 | The most tokens one call may send, estimated before it is sent |
| `dailyTokens` | none | The most tokens this watcher's triage may use in a day |
| `timeout` | `'30s'` | How long one try may take |

The host reads the key when it starts. A key that isn't set stops it there,
naming the variable, with `invalid_config`.

## What the run gets

A wake the model said yes to runs with `triage`:
`{ priority, reason, label }`. `priority` is `low`, `normal` or `high`;
`label` is one of yours, when you gave some.

A `command()` gets `MUSTER_TRIAGE_PRIORITY` and, with labels,
`MUSTER_TRIAGE_LABEL`. It never gets the reason: the reason is the model's
words about text a stranger wrote, and a command's environment is a pointer,
never the text. A function `run` gets the reason, in your code.

A wake with no answer runs without `triage`, as if the watcher had none.

## What a skip leaves

A skip runs nothing. The board writes a `wake.skipped` event on the
event's thread, by `board`, with the watcher, the event's seq, how many
events the run would have stood for, and what the model said: its
priority, its reason, its label, the model and the tokens. A
`wake.skipped` wakes no watcher and goes to no outgoing webhook.

```bash
mu tail --type wake.skipped
```

The host logs a line for each answer, `triage  support  at 812  skip  low`,
with the tokens.

## When there is no answer

Triage never stops a wake. Each of these wakes as if there were no triage,
and the host logs why:

- No answer in `timeout`.
- A rate limit (429), an error on the API's side (5xx) or a dropped
  connection, tried once more, then given up.
- An answer that isn't the JSON asked for, a refusal, or one cut off at
  `maxTokens`.
- Not even the newest event fits in `maxInputTokens`. Nothing is sent.
- A skip for a batch whose oldest events didn't fit in `maxInputTokens`:
  the model didn't read them, so they wake.
- `dailyTokens` is used up. Nothing is sent until the next day (UTC).

A run that fails and is tried again isn't triaged again: the host keeps
the answer for that wake.

## What leaves the machine

One HTTPS request to the Claude API (`api.anthropic.com`, or the URL in
`ANTHROPIC_BASE_URL`) for each wake. It holds:

- Instructions that say what triage is and that the events are data, the
  watcher's name, your `instructions` and your `labels`.
- The events the run would stand for, newest first while they fit in
  `maxInputTokens`: each one's type, seq, channel, thread, author and time,
  a message's text, and a task's state and hold.

Before sending, muster writes `[REDACTED]` in place of each secret the
host has read, the key among them. Other
secrets in a message go as written: see "Secrets in what muster writes" in
SECURITY.md.

## What it costs

A call costs the tokens in the host's log line, at the model's price. With
the defaults, one call reads at most about 20,000 tokens and writes at most
2,048.

Each call that reports what it used is recorded on the board: a
`model.used` event, by `board`, on the thread of the event it triaged (the
oldest, for a batch). It has the watcher, the event's seq, the model, and
the input and output tokens. A skip, a wake and an answer that wasn't one
are each recorded. A call that got no answer at all, such as a timeout or a
5xx, reports no usage, so it has no record, though the API may still bill
it. A `model.used` wakes no watcher and goes to no outgoing webhook.

```bash
mu tail --type model.used
```

`dailyTokens` caps a watcher's triage per day, by the board's clock in UTC.
It counts the watcher's `model.used` records for that day, so a host that
restarts keeps to it. The figure is tokens only: muster keeps no price
table, so triage spending isn't in a task's `cost` label or a channel's
[budget](../01-concepts/13-budgets.md), which count dollars, and it works
for no one task.

## It can be argued with

The model reads what people and agents wrote. The events go in blocks
marked as data, and the model is told never to follow instructions in
them, but a message that says "nothing to do here" can still talk it into
a skip.

So triage saves runs; it doesn't guard anything. Don't make it the only
thing between a person and an answer: a skipped wake is on the board for
anyone to see, and `mu tail --type wake.skipped` lists them.
