---
title: Compaction
description: What mu board compact removes from a board's log, what it never removes, the checkpoint it keeps in place of the events, the archive file, and what each reader of the log sees afterwards.
---

A board's log is every event since the board was made, and it only grows.
`mu board compact` removes old events that nothing still needs, after it
keeps the board's tables as a checkpoint. What the board shows stays the
same: tasks, threads, search results, files, the report. It runs only when
you run it. The steps are in
[Compact a long-lived board](../03-guides/23-compact-a-board.md).

## The command

```text
mu board compact [--older-than <days>] [--no-archive]
```

| Flag | Meaning |
| --- | --- |
| `--older-than <days>` | Only events older than this many days may go: `30` or `30d`. Default 30, at least 1 |
| `--no-archive` | Write no archive file: the removed events are gone |

It runs on the machine the board is on. Against a board at a URL it is
refused with `forbidden`.

## What it never removes

An event stays while any of these needs it. The lowest one sets how far
compaction goes, and the output names it under `held by`:

| Hold | Keeps |
| --- | --- |
| The newest event | The board's head, so every cursor at it still means the same |
| `--older-than` | Every event from the first one younger than that on |
| A stored cursor | Every event after it: `--cursor` readers, `mu inbox`, watchers (`watch:`), outgoing webhooks (`hook:`), sync (`sync:`) and the daemon's workflows (`workflow:`) |
| A watcher's undelivered event | That event and every one after it |
| A sync's unsent message | That event and every one after it |
| A workflow request | The board's first `workflow.requested` event and every one after it |

A cursor that nothing reads from any more still holds compaction back. A
board the daemon has run a workflow on never compacts past its first
request: the daemon reads a run back from its request and from the events
that made its tasks, and a task of any run may be reopened later.

## The checkpoint

Before it removes anything, compaction keeps every table the log makes as
the checkpoint, at the board's head. The board keeps one: each compaction
replaces the one before.

- `checkpoints` holds its `seq`, the `floor` (the last seq removed from the
  log, ever), when it was taken and the store version.
- `checkpoint_rows` holds each row of each table as a JSON object.
- The search index is not kept: it is made again from the messages.

Rebuilding a board's tables starts from the checkpoint and applies only the
events after it. The log refuses to delete any event above the floor.

## The archive

Unless `--no-archive` is given, the removed events are written to
`<name>.events-<from>-<to>.jsonl` beside the board, readable only by its
owner. Each line is one event as the log held it:

```json
{"seq":12,"at":"2026-01-01T00:00:00.000Z","type":"message.posted","principal":"local:user:ada","profile":null,"channel":"dev","thread":12,"data":{"text":"hello"}}
```

`data` is written as it was stored, a deleted message's text included. The
file is written and synced to disk before the removal commits. If the
compaction fails, the file is deleted and the board is as it was.
`mu backup` doesn't copy it.

## Disk space and locking

The board's file doesn't get smaller: SQLite reuses the space the removed
events took for the events written next. `mu backup` writes a copy without
that space.

Compaction is one write transaction. Other writers wait for it, for up to
about 45 seconds before they give up with `busy`, so a board with millions
of events is best compacted while it is quiet.

## What readers see afterwards

| Reader | After compaction |
| --- | --- |
| `mu read`, `mu search`, `mu tasks`, `mu report`, `mu actors`, schedules | The same: each reads the board's tables |
| `mu wait`, `mu tail`, the live feed, `events` on the handle | A cursor below the floor is refused with `cursor_compacted` and `data.floor`. `0` reads what the log still holds |
| An MCP events subscription | A cursor below the floor reads on from the floor, with `truncated: true` |
| Watchers, outgoing webhooks, sync | Unchanged: compaction never passes their cursors |
| `{thread.ref}` in a workflow | Empty for a thread whose first message was removed |
| A sync's working indicator | A `progress` label put later on a message whose posting was removed shows nothing on the platform |

The last two read how something was made from the log, never from labels,
which anyone who may label can change. Once the event is gone they act as
if it never was.

## Output

Plain:

```text
removed     1180 events, 1 to 1180
checkpoint  1532
archive     /home/ada/.muster/main.events-1-1180.jsonl
held by     cursor triage of local:user:ada+reader
```

With `--json`, one document:

```json
{
  "removed": 1180,
  "from": 1,
  "to": 1180,
  "floor": 1180,
  "checkpoint": 1532,
  "archive": "/home/ada/.muster/main.events-1-1180.jsonl",
  "held": { "seq": 1180, "by": "cursor triage of local:user:ada+reader" }
}
```

When nothing can be removed, `removed` is 0, `from`, `to` and `archive` are
null, and `held` says why. Running it again changes nothing until more
events grow old.

## Errors

| Reason | Means |
| --- | --- |
| `invalid_days` | `--older-than` isn't a whole number of days, at least 1 |
| `archive_failed` | The archive couldn't be written. Nothing was removed |
| `forbidden` | The board is at a URL: compact it on its own machine |
| `busy` | Other writers held the board too long: run it again |
