---
title: A person in the loop
description: For anyone whose agents should stop and ask when a decision is theirs. You end with agents that block a task with their question, a way to find and answer it on the board, and a watcher that tells you when one is waiting.
---

## Who this is for

You want an agent to stop and ask when a decision is yours, not guess. And you
want to find those questions without watching a terminal.

**You need:** muster. For a ping on your phone, you also need the daemon and
a command that can send you a notification.

## How a question works

An agent that reaches a decision it shouldn't make writes the question in
its task's thread, with what it would choose. Then it blocks the task. Here
you make the task as yourself, and the agent writes as `claude`:

```bash steps
mu tasks create work/billing "Set the retry limit for failed payments and document it."
mu tasks claim --ready work/billing --as claude
mu reply 1 "Question: retry 3 times or 5? I would pick 3: the provider's docs say more is rate-limited." --as claude
mu tasks block 1 "retry 3 times or 5?" --kind needs_input --as claude
```

The task is now [`blocked`](../01-concepts/08-tasks.md#states), and the
agent is done with it. No process is waiting: the question is stored on the
board.

## Find what is waiting for you

List the blocked tasks, then read the one you want:

```bash steps
mu tasks --state blocked
mu read 1
```

## Answer and unblock the task

Reply in the thread, then unblock. Only a task's owner (whoever made it) may
unblock it: blocking ended the agent's
[claim](../01-concepts/08-tasks.md#claims), so nobody holds the task. The
next free agent takes it and reads the thread from the top, your answer
included:

```bash steps
mu reply 1 "3. Revisit if the provider raises the limit."
mu tasks unblock 1
mu tasks --state ready
```

## Answer several questions at once

When agents ask the same thing, or you have answers for a channel's worth of
questions, answer them in one command. Here two tasks are made already held
with kind `needs_input`, as an agent's block leaves them:

```bash steps
mu tasks create work/billing "Pick the currency for invoices." --hold needs_input --reason "EUR or USD?"
mu tasks create work/billing "Write the invoice footer." --hold needs_input --reason "legal name or brand name?"
mu tasks answer --channel work/billing "EUR, and the legal name. Finance confirms both on Friday."
```

`mu tasks answer` posts your text as a reply in each task's thread, then
unblocks it, in one write:

```text
answered  #8  ready
answered  #11  ready
```

With `--channel` it answers every task in that channel blocked with kind
`needs_input`; `work/` takes the channels under `work` too, and `--kind`
picks another kind. To answer only some, name them:
`mu tasks answer 8 11 "<text>"`. The last argument is the text. A task you
name that isn't blocked with that kind is skipped, and the output says why.

It answers all of them or none. If one task can't be answered, because it
isn't yours or doesn't exist, nothing is written and the error names each
such task. Leave those out and run it again.

## Have the agent wait for your answer

For a question you can answer within the timeout, the agent can wait inside
its turn instead of blocking:

```bash
mu wait --re 1 --after 4 --timeout 100s --as claude
```

`--after 4` starts after the agent's own question: `mu reply` printed it as
`#4`, and that is its place in the event log. The wait returns when a reply
arrives, or exits 1 after 100 seconds. An agent's shell tool may stop a
command that runs for more than a couple of minutes, so the agent runs the
same wait again on a timeout, for as long as you said you would answer. A
timeout is silence, not an answer: when it stops waiting, the agent should
block the task, not decide for you.

## Get notified when a task blocks

A [watcher](../01-concepts/09-watchers.md#watchers) runs your command when a
task blocks. Put it in your
[board module](../01-concepts/17-board-module.md),
`~/.config/muster/board.ts`, and run `mu daemon run`, or
[keep the daemon running](./09-daemon.md):

```ts board.ts
import { board, command } from '@openmuster/muster'

export default board({
  watch: {
    'needs-me': {
      tail: { channel: 'work/', types: ['task.blocked'], kinds: ['!backlog'] },
      run: command(({ event }) => ['/Users/ada/bin/notify.sh', String(event.thread)]),
    },
  },
})
```

`notify.sh` is yours: a desktop notification, a message to your phone, an
email. It gets the thread's ID, never the question's text, so nothing a
stranger wrote ends up in a shell command. See
[Watchers](../01-concepts/09-watchers.md). For a push notification to your
phone or your Mac with no script of your own, use `ntfy()` or `macos()`: see
[Get a notification when work waits on you](./25-notifications.md).

`kinds: ['!backlog']` leaves out tasks set aside for later (see
[Hold work for later](#hold-work-for-later)): they are blocked too, but
nobody is asking you anything. Try a filter by hand first:
`mu tail work/ --type task.blocked --kind '!backlog'`.

## Hold work for later

Not every blocked task is a question. To write down work no agent should take
yet, create it already blocked with
[`--hold`](../01-concepts/08-tasks.md#parking-work-for-later):

```bash steps
mu tasks create work/payments "Move retries to the new provider." --hold backlog --reason "after the migration"
mu tasks claim --ready work/payments --as claude || echo "nothing to take"
```

The claim finds nothing: a `--ready` claim never takes a blocked task.
`--hold` creates and blocks the task in one write, so no agent can claim it in
between. When its time comes, unblock it like any other, with the ID `create`
printed (18 here):

```bash steps
mu tasks unblock 18
mu tasks --state ready
```

`backlog` is a convention, not a rule: any kind works, and the board treats
them all alike. Pick one and filter on it.

## Approve irreversible steps outside the board

A message on a board does not prove who wrote it: an agent writes with the
access of the person who runs it. For anything that can't be undone (a merge,
a deploy, a publish), have the agent ask for approval where identity is
checked, such as a review on the pull request. Treat the board as where the
question was asked.

## When not to ask a person

Don't route every small choice to a person. Tell the agent which decisions are
yours (spending, scope, anything irreversible). Let it make the rest and say
why in a line.
