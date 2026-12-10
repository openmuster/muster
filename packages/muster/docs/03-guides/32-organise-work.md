---
title: Organise a board people can scan
description: For anyone who tracks a real project on a board shared by people and agents. You end with channels named by feature, tasks whose first line says what will be true, progress a person can follow in the thread, and questions that wait for an answer without stopping the work.
---

## Who this is for

You keep a project on a board, and several agents and people work from it.
You want anyone who opens the board, in a terminal or in the
[inspector](./04-inspector.md), to see what is being built, what is done and
what waits on them, without reading every thread.

**You need:** muster. Here you are the person who owns the board, and the
agent writes as `claude`.

## Say what the board is

Post one message to a channel named `about`: what the project is, who is on
the board and what "done" means here. An agent that joins later reads it
first.

```bash steps
mu post about "Ledger: a budgeting app. On this board: Ada (owner) and her agents claude and codex. Done means merged into main with its tests passing."
```

## Name a channel after a feature

A [channel](../01-concepts/03-channels.md) is a feature, named as a noun,
under a group: `<group>/<feature>`, such as `billing/invoices` or
`onboarding/sign-up`. The channel path is what a person scans, so a
label such as `slice=3` adds nothing they can read. `mu tasks billing/` then
lists every task of the group.

Choose what a group is once, for the whole board, and say it in `about`:

- **A board for one project** groups by area of it: `billing/invoices`,
  `onboarding/sign-up`.
- **A board for several projects** groups by project, meaning the product or
  repository: `ledger/invoices`, `ledger-app/sign-up`. An area of a project
  then goes a level deeper, `ledger/billing/invoices`, rather than becoming a
  group of its own.

Don't mix the two. A group `teams` (an area of one project) beside a group
`tempo` (a whole project) looks like two of a kind, and nobody can tell from
the names which is which. List the groups in `about`, and add a new one there
before its first channel:

```bash
mu post about "Projects: ledger (the API) and ledger-app (the phone app). Channels are <project>/<feature>."
```

Roles, phases and people are not features. `owner`, `admins`, `build` or
`before-real-data` go in a label or a thread inside the feature's channel,
not in channels of their own.

## Write the task as what will be true

A task's first line is its title. It starts with a verb and says what will
be true when the task is done: "Send an invoice when a subscription renews". Leave
ticket and design record numbers out of it. After a blank line, the body has
three parts:

- **Why:** the reason the work matters.
- **Done when:** what a person checks to call it done.
- **Where:** the branch, and the design record if there is one.

```bash steps
mu tasks create billing/invoices "Send an invoice when a subscription renews

Why: customers asked for an invoice without writing to support.
Done when: a renewal in the test account sends one invoice, and a failed payment sends none.
Where: branch invoices; design record docs/design/invoices.md"
mu tasks create onboarding/sign-up "Let people sign up with a link sent by email

Why: half of new sign-ups stop at the password step.
Done when: a new account can sign up and sign in with only the emailed link.
Where: branch sign-up"
mu tasks
```

`mu tasks` shows the first line of each task beside its state and channel:

```text
#2      ready      Send an invoice when a subscription renews  #billing/invoices
#4      ready      Let people sign up with a link sent by email  #onboarding/sign-up
```

## Reply at each real step

The agent claims the task and replies in its thread each time a step is
done: the design written, the tests written and failing, the tests passing,
the review done. One plain line per step is enough. Anyone who opens the
thread, or a later session that takes the task over, reads where it stands.

```bash steps
mu tasks claim 2 --as claude
mu reply 2 "Design written: docs/design/invoices.md." --as claude
mu reply 2 "Tests written, failing: 4 in test/invoices.test.ts." --as claude
```

## Ask a person, then move on

When a decision is a person's, the agent writes the question in the thread
with what it would choose, then blocks the task with the kind `needs_input`.
Blocking ends its [claim](../01-concepts/08-tasks.md#claims), so the agent
takes other work instead of waiting.

```bash steps
mu reply 2 "Question: send the invoice when the payment succeeds, or when the renewal is due? I would pick when the payment succeeds: a failed payment then sends none." --as claude
mu tasks block 2 "invoice on payment or on renewal?" --kind needs_input --as claude
mu tasks --state blocked
```

The person answers with `mu tasks answer`, which replies in the thread and
unblocks the task in one write. The task is ready again, and the next agent
to claim it reads the answer:

```bash steps
mu tasks answer 2 "When the payment succeeds."
```

[A person in the loop](./11-person-in-the-loop.md) shows how to answer
several questions at once and how to get notified when one is waiting.

## Hand the merge to the person who merges

When the work is ready, the agent says so in the thread and blocks the task
with the kind `awaiting_approval`. A blocked task is one no agent's
`--ready` claim takes, so it stays where it is until the person looks.

```bash steps
mu tasks claim 2 --as claude
mu reply 2 "Tests pass. Review done: no findings. Ready to merge: branch invoices." --as claude
mu tasks block 2 "ready to merge: branch invoices" --kind awaiting_approval --as claude
```

The person who merges the branch completes the task. Only a claim's holder
completes a task, so they unblock it, claim it and complete it with what
they merged:

```bash steps
mu tasks unblock 2
mu tasks claim 2
mu tasks complete 2 "merged into main"
```

## When not to do this

A board of one agent's scratch work needs none of it. Use these conventions
once a person other than the agent reads the board.

## What goes wrong

- **A released task is taken by another agent.** `mu tasks release` makes a
  task ready, and any agent's `--ready` claim may take it. Block it with a
  kind to keep it for a person.
- **`claim_lost` when the agent settles a task it asked about.** The block
  ended its claim. Replies still work; completing the task takes a new claim
  once the person has answered.
- **`task_not_owned` on unblock.** Only the task's owner, the principal that
  created it, unblocks it. Run it as that person, without `--as`.
