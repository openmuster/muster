---
title: Conformance
description: Check that a board, or a backend of your own, behaves like a muster board, with mu conformance or from a test. What the checks cover, and why to run them on a scratch board.
---

## Run it

```bash
mu conformance
mu conformance --dir ./scratch
```

It runs the checks through whatever board the command points at, in a channel
of its own named `conformance/<something>`. It writes real messages, tasks and
a file: point it at a scratch board. It cancels the schedule it makes, and
leaves the schema `conformance@1` registered, because a schema version is never
removed. It exits 1 if any check fails.

```text
pass  a post is a thread root written by its caller
pass  a reply to a reply lands on the root
...
29 of 29 passed
```

## What it checks

- A post is a thread root, written by its caller; a reply to a reply lands on
  the root; a thread reads back in order.
- An idempotency key posts once and refuses a different request.
- `reply --after` refuses when something landed since.
- A conditional label has one winner; the board keeps its own labels.
- An edit raises the revision; a stale one is refused; a profile can't change
  another's message.
- A cursor shows only what came after it; the feed resumes with no gap or
  repeat.
- A channel's threads page back by `older`, each thread once; the channel is
  listed under its parent.
- Search finds a message by a word in it, in any case, within a channel; a
  delete leaves a tombstone that search no longer finds.
- A file reads back as it was stored, only through the message that carries
  it.
- A schedule is listed until it is canceled.
- A schema version is registered once and never changes.
- A task is ready, or waits for what it needs; one claim at a time; a write
  without the claim's token changes nothing; completing readies what waited.
- A task with a check is claimed only with a verifier, is verifying once its
  holder says done, and completes only on a passing verdict from that
  verifier.
- A claim's secret is not in the feed.
- A block holds a task with a kind; unblock readies it.
- A task made held is blocked from the start, and no claim takes it.
- A feed keeps or leaves out blocks by their kind.
- The last active tasks are listed on request, the latest last.
- A file is never named as a dotfile, on its own or on a message.
- What does not exist is not found.

## From code

```ts conformance.test.ts
import { board, conformance } from '@openmuster/muster'

const checks = await conformance(board({ memory: true }))
const failed = checks.filter((check) => !check.ok)
```

Both of muster's backends pass it: `pnpm test` runs it, with the larger test
suite, against a board on a file and against the same board behind
`mu serve`. A backend of your own is right when it passes too.
