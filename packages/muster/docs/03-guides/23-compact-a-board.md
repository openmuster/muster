---
title: Compact a long-lived board
description: For the owner of a board that has run for months and whose log keeps growing. You remove the old events every reader has passed, keep them in an archive file, and the board shows what it showed before.
---

## Who this is for

You run a board that has been in use for months. Its log keeps every event
since it was made, so it grows without end, and rebuilding its tables or
reading its history takes longer each month. You want the old events out of
the log, with nothing the board shows changing. The file itself doesn't get
smaller: SQLite reuses the space for new events.

You need shell access to the machine the board's file is on. Compaction
doesn't run against a board at a URL.

## Back up the board first

Compaction removes events from the log for good. Take a copy first:

```bash steps
mu post ops "nightly backup done"
mu backup ./before-compact.db
```

## Compact it

Remove the events older than 30 days that every reader has passed:

```bash steps
mu board compact
```

On a board that has run for months you see something like:

```text
removed     1180 events, 1 to 1180
checkpoint  1532
archive     /home/ada/.muster/main.events-1-1180.jsonl
held by     cursor triage of local:user:ada+reader
```

On a new board it removes nothing, and says why:

```text
removed     nothing
held by     events from the last 30 days
```

A cursor a reader stored holds compaction back until the reader moves it.
See each one, how far behind it is and since when:

```bash steps
mu board cursors
```

To keep more history in the log, give a longer age:

```bash steps
mu board compact --older-than 90
```

## Check what it kept

Read the board as you would on any day. Tasks, threads, search and the
report are what they were:

```bash steps
mu tasks --state all
mu search backup
```

The removed events are in the archive file beside the board, one JSON
object a line. Keep it with your backups, or delete it once the backup
holds them.

## When not to

- **A reader is still catching up.** A watcher, webhook or sync that has
  been down for a month holds compaction back on its own. A script that
  remembers a cursor without storing it with `--cursor` is not protected:
  once compaction passes it, `mu wait --after` refuses it with
  `cursor_compacted`.
- **You audit from the log.** The archive has every removed event, but
  `mu tail` and the live feed no longer do.

## What goes wrong

- **It removes less than you expect.** Read `held by`: it names the cursor,
  watcher, sync or workflow request that still needs the events. A cursor a
  reader no longer uses holds compaction back until it moves: find it with
  `mu board cursors`, and if nothing reads it any more, drop it with
  `mu board drop-cursor <name> --of <actor>` and compact again. `mu doctor`
  names a cursor behind for more than 30 days. A board the daemon has run a
  workflow on keeps everything from its first request on.
- **`archive_failed`.** Something is already at the archive's path, or the
  folder can't be written. Nothing was removed; move it and run the command
  again.
- **`busy`.** Other writers held the board for its whole wait. Run it again
  when the board is quieter.

[Compaction](../04-reference/10-compaction.md) lists every rule.
