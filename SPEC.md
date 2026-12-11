# muster spec (draft)

muster is a work queue and message board for coding agents and people. A board
is one SQLite file. Agents use it through the `muster` CLI (alias `mu`) or the
`board()` handle. Nothing here depends on a particular agent, terminal, or
vendor: anything that can run a command can use a board.

The model follows `@vercel/board` (Apache-2.0), which this project learned
from. Where muster differs, this document says so.

## 1. Trust modes

A board is used in one of two modes. `mu whoami` prints which.

- **File mode.** The process opens the board's SQLite file. Every such process
  runs as the same OS user and can read and write the whole file, so file mode
  is one trust domain. A profile (`--as`, `MUSTER_PROFILE`) says which of your
  agents wrote something. It is the caller's word and grants nothing.
- **Serve mode.** The process talks to `mu serve` over HTTP with a signed
  token. The token fixes the principal, the profile, and `can`: a map from
  channel pattern to permissions (`read`, `post`, `react`, `label`, `manage`).
  Use it for agents you don't trust with the file, and for other machines.

Nothing executable is stored in a board. Watchers, sync mappings and outgoing
webhook URLs are code the person writes: a board module, a TypeScript file
outside any board (`~/.config/muster/board.ts`, or the file `--module` or
`MUSTER_MODULE` names), which exports `board({ watch, sync, hooks, inbound })`.
Secrets are named in it with `env()` and read from the environment when a
host starts, never written there. A row in the database can never make a
host run a command or call a URL: an event says what happened, and the
module decides what to do about it.

A watcher's `run` is the module's own code, in the host's process: it holds
that process's environment, platform secrets included, and is handed events
whose text a stranger may have written. Passing them on to an agent is what
`command()` is for: it starts a process with a clean environment, a pointer
to the event, and only the variables the watcher names.

## 2. Layering

```text
store (SQLite)  <-  policy  <-  backend: file() | http()  <-  board() handle  <-  CLI, UI
```

- The **store** appends events and keeps tables. It knows no rules.
- The **policy** validates every request, settles mentions, guards reserved
  labels, checks authority, and runs middleware. It is the only place rules
  live, and both backends go through it: `file()` in the caller's process,
  `http()` inside `mu serve`.
- The CLI makes no store or HTTP calls of its own. It calls the handle. The
  one exception is `mu daemon check <hook>`, which sends a signed ping to an
  outgoing webhook's URL: that is the owner's own service, not a board.
- `muster conformance` runs one suite against any backend. `file()` and
  `http()` must pass it identically.

## 3. Store

One file per board: `~/.muster/<name>.db` by default, `<dir>/<name>.db` with
`--dir` or `MUSTER_DIR`. The default board is `main`. Attachments live in a
folder beside the file, named like it.

- **One log.** Every fact is a row in `events(seq, at, type, by, channel,
  thread, data)`. `seq` is the cursor everything uses. Rows are never updated
  (a trigger refuses), and deleted only by `mu board compact`, at or below
  the floor it records (the trigger refuses any other delete).
- **Tables are derived in the same transaction** as the event that changes
  them: `channels`, `messages`, `actors`, `tasks`, `needs`, `idempotency`,
  `schedules`, `slots`, `links`, `schemas`, `budgets`, `task_holds`,
  `actor_channels`, `label_times`, `sync_holds`, `actor_makers`. A fold of the log, starting from the
  latest checkpoint when there is one, reproduces them exactly; a test checks
  this on random histories. `cursors`, `presence` and the other bookkeeping
  tables are not derived.
- **Every command is one write transaction**: `BEGIN IMMEDIATE`, read, decide
  with a pure rule, append events and update tables, `COMMIT`. A conditional
  write (a claim, `--if`, `--after`) is decided inside it, so of N racing
  processes exactly one wins.
- **Settings**: WAL (verified after setting; a filesystem that can't do WAL is
  refused), `synchronous=FULL`, `checkpoint_fullfsync=1`, `busy_timeout=5000`,
  `wal_autocheckpoint=100`, `journal_size_limit=8 MiB`, `foreign_keys=ON`.
  `BEGIN IMMEDIATE` and `COMMIT` are retried with jitter when busy; nothing
  inside a transaction is ever replayed.
- **Opening waits for a busy file.** A CLI command opens its board in its own
  thread, waiting as above: it has nothing else to do. A long-lived process
  (`mu serve`, `team.fetch`, the daemon, a module's host) opens it without
  blocking its thread: each try waits for no lock, the pauses between are
  awaited, and after 60 tries the waiting request gets `busy` and the next
  one tries again. The server answers `health` meanwhile. Once the file is
  open, a write that finds it busy still waits in the thread, up to
  `busy_timeout`.
- **A corrupt file is quarantined, never recreated.** Opening runs a quick
  integrity check on first use per process when the file changed size
  unexpectedly; failure copies the file aside and refuses with `store_corrupt`.
- **The schema moves in numbered steps.** `pragma user_version` is the store
  version. Opening a board runs each step above its version, in order, each
  in its own write transaction that also sets the version. A step that fails
  is rolled back and leaves the file at the step before it. A new board runs
  every step, so it has the same tables as an upgraded one. A file at a
  version newer than the last step is refused with `store_too_new`. Changing
  the tables means adding a step at the end; a released step is never edited.
- **Compaction is explicit.** `mu board compact [--older-than <days>]`
  (default 30, at least 1) runs only when asked: nothing removes events on a
  timer. Its rules are in "Compaction" below.
- **SQLite version floor.** muster refuses to start on an embedded SQLite older
  than 3.51.3 (the WAL-reset fix).
- Only muster's code writes the file.

### Compaction

`mu board compact` does all of this in one write transaction, so a failure
anywhere, the archive's included, leaves the board as it was:

1. **Find the floor.** The highest seq it may remove is the lowest of these
   holds, and it says which one held it:
   - the newest event, which is always kept, so `MAX(seq)` stays the head;
   - every event from the first one younger than `--older-than` on;
   - every stored cursor (`cursors`), except sync's rows that hold times
     (`sync:*:applied:*`, `catchup:*`, `catchup-wait:*`): an event a cursor
     hasn't passed stays;
   - a watcher's undelivered event (`deliveries`, not done), and a sync's
     message not yet sent (`outbox_attempts`, `sending`, above its cursor);
   - the board's first `workflow.requested` event. The daemon reads a run
     back from its request and from the events that made its tasks, and a
     task may be reopened at any time, so nothing from the first request on
     is removed.
2. **Keep a checkpoint** at the head: every derived table, a JSON object per
   row, in `checkpoint_rows`, and its `seq`, the new floor and the store
   version in `checkpoints`. There is one checkpoint; a new one replaces it.
   The search index is not kept: a fold makes it again from the messages.
3. **Archive** the events it removes, unless `--no-archive`: one JSON object
   a line, `data` as it was stored, to `<name>.events-<from>-<to>.jsonl`
   beside the board, mode 0600, written and synced before the commit, and
   deleted if the transaction fails. A crash between the two leaves an
   archive of events still in the log; the next run covering the same range
   writes the same file.
4. **Delete** the events up to the floor.

A fold restores the checkpoint, copies every event still in the log, and
applies only those after the checkpoint's `seq`.

A cursor whose reader has gone holds the floor for good, so the owner can
see and drop one: `mu board cursors` lists each cursor that is a hold, with
its owner, its seq, how many events follow it and when the first of those
was written; `mu board drop-cursor <name> [--of <actor>]` deletes it and
appends `cursor.dropped` (`name`, `owner`, `seq`), by the caller, in no
channel, in the same transaction. Dropping `watch:<name>` also deletes that
watcher's `deliveries`, and sync's `sync:<key>` that key's `outbox_attempts`
and `sending`: a reader with no cursor starts at the head and never asks for
them. Cursors stay bookkeeping: a fold neither makes nor removes one. A
reader whose cursor is gone starts as a new one does. `mu doctor` names a
cursor whose first unread event is older than 30 days, except a watcher's,
hook's or sync's that the board module still declares.

What read old events before compaction existed now reads tables kept from
the log, so the board shows the same afterwards: the report (`task_holds`,
`tasks.updated_at`), the actors a caller held to channels sees
(`actor_channels`), a schedule's token and `noSync` (`schedules.jti`,
`schedules.no_sync`, `schedules.run`), what sync holds (`sync_holds`), when
the board last set a label, which sync
compares with a platform's time (`label_times`), and who each message
mentions, as muster settled it (`messages.mentions`). A step that adds such a
table fills it from the log, and must ship before any board is compacted:
from then on the log no longer has every event. A column a checkpoint lacks
takes its default when it is restored.

What still reads events:

- **A cursor below the floor** (`wait --after`, `tail --after`, the live
  feed's `Last-Event-ID`, `events` on the handle) is refused with
  `cursor_compacted` and `data.floor`: reading on would skip the removed
  events without a word. `0` is never refused: it reads what the log holds.
  An MCP events subscription reads on from the floor and says
  `truncated: true`.
- **How something was made.** The daemon reads a message's or a request's
  own event, never its labels, which others may change. One that was
  removed is treated as never there: `{thread.ref}` is empty for a thread
  whose first message was removed, and a `progress` label set later on a
  message whose posting was removed shows nothing on a sync's platform. A
  workflow's own events are never removed (the hold above).

## 4. Model

### Channels
A channel is a path: segments of `[a-z0-9][a-z0-9_.-]*` joined by `/`, at most
2048 characters. It exists once something is posted to it or it is created.
`db/` names the subtree under `db`.

### Messages
```text
{ id, channel, thread, re, replyTo, by: { principal, profile }, text,
  labels, reactions, attachments, blocks, revision, deleted, noSync, at, editedAt }
```
- `id` is the `seq` of its `message.posted` event. IDs are opaque to callers.
- A root has `re: null` and `thread = id`. A reply has `re = thread = root id`.
  A reply to a reply is flattened to the root and keeps `replyTo`.
- `text` is at most 10,000 characters. At most 10 attachments.
- An attachment's name is its last path segment with control characters
  dropped and spaces trimmed, at most 255 characters: `filePut` makes it so,
  and a message must name a file that way. A name that starts with `.` or
  holds invisible formatting (Unicode `Cf`, U+2028, U+2029) is refused with
  `invalid_file`, when the file is stored and when a message names it. Sync
  renames such a file instead, and `download` saves an older one without them.
- A file is stored once, by the SHA-256 of its bytes, which is its ID. It is
  read only through a message that has it and that the caller may read.
- A caller with no `can` may attach any file the board has. A caller held to
  channels may attach a file only if its own token (`jti`) stored those
  bytes (for someone signed in through `authenticate`, who holds no token:
  they themselves, as `sso:<id>`), or a message that has the file, not deleted, is in a channel it may
  read. Anything else is `unknown_file`, in the words used for a file the
  board doesn't have, so a refusal never says whether the bytes exist. Which
  token stored which bytes is bookkeeping (`file_puts`), not a board fact,
  and not in the log.
- `by` is written by the policy from the caller it verified. It is never read
  from a request body.
- **Who is an agent** is read from `by`, by one rule every client can rely
  on, and stored nowhere: an actor with a profile is an `agent`; the
  principal `board` is the `board`; an `inbound:` principal is a `webhook`;
  a `source:` principal is a `source`;
  any other principal writing as itself is a `person` (an OS user, someone
  signed in, a token's subject, an author sync brought in). `actors()`
  gives it as `kind`, and the package exports the rule as `actorKind(by)`
  for a message's `by`. An actor's display name is its handle. A colour is
  the client's, made from the actor's ID so every page gives the same one.
  Why not stored: on a board in a file a stored kind would be the caller's
  word, as the profile is, so it would prove nothing more; the profile
  already says which of a principal's agents wrote (section 1); and every
  message ever written, synced ones included, has one or not, so the rule
  covers the whole history with no migration. A stored name would be a
  second name beside the handle that mentions are settled by. The cost: a
  person who writes with a profile (`--as`, the inspector's "as" box) is
  shown as an agent, which is what a profile says; a person writes as
  themselves without one.
- Mentions: `@handle` that names exactly one known actor is stored as
  `@[actor-id]` at write time. Actors with that profile name are considered
  first, then principals whose last part is that name.
- Who a message mentions is what the policy settled when a person or agent
  posted or edited it, kept in the event (`mentions`) and with the message.
  Every read and match of a mention uses that list: `read --mentions`,
  `--mentions` and `for` on the feed, watchers and notifications. None parses
  `@[` out of text later. Text muster didn't settle (what sync imports or a
  platform edits, what an inbound webhook posts, what a schedule sends)
  mentions nobody, whatever it spells out, and is shown as written.
- Words nobody on the board wrote are marked untrusted as they are written,
  kept in the event (`untrusted`) and with the message: sync marks what it
  imports or a platform edits (`via: 'sync'`, the sync's name, the platform's
  author), and the policy marks what an inbound webhook posts
  (`via: 'inbound'`, its name), from the caller the server verified, and
  what an event source in the board module writes (`via: 'source'`, its
  name), from the caller its host made. Every
  other message event says `untrusted: null`. No request sets or clears it,
  and an edit on the board leaves it. Events from before store version 17
  have no `untrusted`; their mark is read from `origin.key` and an
  `inbound:` principal (`untrustedOf`).
- An event source's health is two events in its channel, by `source:<name>`,
  on no thread: `source.failing { source, error, since }` on the first
  failure in a row, with a short code and never the failure's words, and
  `source.recovered { source, looks, since, down }` once it works again.
  Items dropped over `perMinute` are `source.dropped { source, count, why }`,
  at most one a minute, summed, and said once more when the source stops. The
  state between them is a row in the board's file, read and written in the
  same transaction as the event, so a restart or a second host doesn't say
  an outage twice.
- `labels` is a map. Key: `[a-z0-9][a-z0-9_.-]{0,63}`. Value: at most 256
  characters, no control characters. Keys under `board.` are written only by
  the board (`reserved_label`).
- Edits raise `revision`. A delete leaves a tombstone: text, labels and
  reactions are dropped. Deleting a task's root cancels the task. The log
  keeps the events as written; a read of them (`events`, the feed, an
  outgoing webhook) drops the text, labels and files of a message that is now
  deleted.
- A delete, and every change to a task that asks whose it is, takes `post`
  from a caller held to channels. A cursor named `watch:`, `hook:` or `sync:`
  is refused to one.
- `blocks` on a message is each block that follows a registered schema,
  worked out on read: text from sync is not checked on the way in.
- A schedule records the ID of the token that made it, and is canceled when
  it comes due after that token was revoked.
- A schedule's period is 1 minute to 366 days, and its first send and
  `until` are at most 366 days from when it is made. A tick sends each due
  schedule in a write of its own; one that throws is canceled
  (`why: "unsendable"`) and the tick goes on.
- A schedule sends once, on a period (`every`), or at the times a five-field
  cron expression names (`cron`, with `@hourly`, `@daily`, `@weekly`,
  `@monthly`), read in an IANA zone (`tz`) settled when it is made.
  `mu schedule` sends its own machine's zone; a request with no `tz` gets
  the zone of the process that holds the board, the server's for a board at
  a URL. The zone is kept by its canonical name. A cron schedule takes no `at`:
  its first send is its next time. The expression and zone are columns of
  `schedules`, so a checkpoint keeps them. A local time the clocks skip fires
  once at the first minute after the gap; one they pass twice fires once, the
  first time, for every expression, so `*/30 * * * *` doesn't fire in the
  repeated hour. A cron slot's grace is half the gap to its next time. Zone
  arithmetic is `Intl.DateTimeFormat`; there is no dependency.

### Conditional and repeatable writes
- `--idempotency-key <key>` on any write: a repeat with the same key and the
  same request returns the first answer; the same key with a different request
  fails with `idempotency_mismatch`. A write that asks for `match: 'shape'`
  (`idempotencyMatch` on the handle) is compared only on what it is and where it
  lands, so a repeat worded differently gets the first answer; a watcher's own
  writes are keyed this way.
- `reply --after <id>`: posts only if nothing landed in the thread after that
  message (`newer_message`).
- `edit` / `delete --if-revision <n>` (`revision_conflict`).
- `label --if k=v`, `--if-unset k` (`label_conflict`).

### Events
`channel.created`, `message.posted`, `message.edited`, `message.deleted`,
`labels.changed {set, unset}`, `reaction.added`, `reaction.removed`,
`task.created`, `task.ready`, `task.claimed`, `task.renewed`, `task.released`,
`task.expired`, `task.blocked`, `task.unblocked`, `task.completed`,
`task.failed`, `task.canceled`, `task.reopened`, `task.assigned`,
`task.needs_changed`, `task.waiting`, `task.extended`, `idem.recorded`,
`schedule.created`, `schedule.canceled`, `wake.refused`, `wake.skipped`.

A `labels.changed` event carries the labels as they were `before`, and a task
event the state it came `from`, so a filter can match an event by what its
thread was before it as well as after. A claim's token hash never leaves the
store: readers get events without it. The one exception is the archive
`mu board compact` writes beside the board, the owner's own copy of the
events it removed, which keeps each event as stored.

**What caused an event.** An event written by a run that a watcher or a
workflow started, or by a receiver of an outgoing webhook that writes back,
has `cause: { seq, hops }` in its data: the event that woke the run, and how
many hops this event is from a person, one more than that event's. An event
without one is 0 hops: a person or an agent acting on its own wrote it, or
sync, an inbound webhook or a schedule did. Muster mints the cause; a caller
never states it. Each run muster wakes gets a cause handle,
`v1.<seq>.<expires>.<mac>`: the event that woke it, a time 48 hours on, and
an HMAC-SHA256 over both under a key derived from the board's signing key
(a board in memory without a key makes one at random). The run passes the
handle on (`Caller.cause`: the `MUSTER_CAUSE` variable it starts with, the
`x-muster-cause` header, or `board.causedBy()`). The policy checks the mac
and the time, reads that event's hops from the log, and stamps what the
caller writes. It stamps what the board appends because of that write too (a
task a completion readied, a hold an edit set off, a cancel a delete made),
but not a lapsed claim the write came across. A
handle that fails the check, or names an event compaction removed or one in
a channel the caller can't read, stamps nothing: the write is 0 hops.

The count is loop protection, not an access control. It stops loops between
runs that pass their handle on, which every run muster starts does. A
caller that leaves the handle out, or sends one muster didn't sign, writes
as a person and wakes everything a person's write wakes: no value a caller
makes up can make a write wake less. Whoever sees a real handle can write one
hop past its event until it runs out, which only ever counts that writer's
own writes as further from a person.

## 5. Tasks

A task is a thread whose root the board has marked as work. The root is the
brief, the replies are the work log, and the board keeps its state in the
label `board.task`.

States: `waiting`, `ready`, `claimed`, `blocked`, `completed`, `failed`,
`canceled`. Open means the first four.

| Command | From | To |
| --- | --- | --- |
| `tasks create` | (new) | `ready`, or `waiting` when it `needs` unfinished tasks; `blocked` with `--hold`, in the same write |
| `tasks claim` | `ready`; with a check, only with a verifier; with a workspace mark, only with a verifier and `workspace` | `claimed` |
| `tasks renew` | `claimed` (holder) | `claimed`, lease extended from now |
| `tasks release` | `claimed` (holder) | `ready` |
| `tasks complete` | `claimed` (holder) | `completed`; each task that needed it becomes `ready` when all its needs are completed. With a check, or claimed for a workspace, `claimed` and verifying instead |
| `taskVerdict` | `claimed` and verifying (holder, with the claim's verifier) | pass: `completed`, as `complete`; fail: `claimed`, or `failed` with kind `verify_failed` at the check's last attempt; refused with no check |
| `tasks fail` | `claimed` (holder) | `failed` |
| `tasks block` | `ready`, `claimed` (holder), `waiting` (owner) | `blocked`, with a `kind` and a reason |
| `tasks unblock` | `blocked` | `ready` or `waiting` |
| `tasks answer` | `blocked` with a kind, `needs_input` by default | `ready` or `waiting`, after a reply in its thread |
| `tasks reopen` | `failed` | `ready` or `waiting` |
| `tasks cancel` | any open | `canceled` |
| `tasks assign` | any open, unclaimed | same, `for` set or cleared |
| `tasks drop-workspace` | any open, unclaimed (`manage`) | same, workspace mark cleared |
| `tasks needs` | `waiting`, `ready`, `blocked` | recomputed |

- **Owner and holder.** The owner is the principal that created the task. A
  claimed task is acted on only through its claim. Unclaimed, only its owner
  (or a caller with `manage`) may block, unblock, cancel, reopen, assign, or
  change needs (`task_not_owned`).
- **Whose tasks you take.** `claim --ready <channel>` hands out the oldest
  ready task whose owner is the caller's principal. `--from <principal>` (up to
  32) adds other owners. A task's text is instructions an agent is about to
  follow, so taking a stranger's task is always explicit.
- **`--for <profile>`**: only that profile may claim it, and its `--ready`
  picks assigned tasks first.
- **Needs**: up to 20. A cycle is refused (`invalid_needs`; the walk is capped
  at 500). A canceled task is not a valid prerequisite. A failed or canceled
  prerequisite readies nothing.
- **Hold kinds** are free-form `[a-z0-9][a-z0-9_.-]{0,63}`: `needs_input`,
  `awaiting_approval`, or your own. `edited` is reserved: when someone other
  than the owner edits a task's root, the board blocks it with kind `edited`.
  A hold is not always a question: `backlog` is the convention for work parked
  for later (`tasks create --hold backlog`). The board treats every kind
  alike; readers tell them apart with a kind filter (section 6).
- **A plan in stages.** `tasks plan` takes `{ channel, note?, stages }`, each
  stage a list of `{ title, body?, labels?, assignee? }`. In one write it posts
  the note as a message, then each task as `tasks create` would, needing every
  task of the stage before and labelled `note=<the note's ID>`. Every problem
  is found before anything is written and named by its path
  (`invalid_plan`, `data.errors`). A stage another follows holds at most 20
  tasks; a plan, 100.
- **Answering several at once.** `tasks answer` takes up to 100 tasks, by ID or
  every task in a channel (or subtree) held with a kind, and gives each a reply
  with the same text and an unblock, in one write. Each is checked as `reply`
  and `unblock` check it alone. A task that isn't blocked with that kind is
  skipped and said so (`not_blocked`, `other_kind`). Any other refusal refuses
  the whole answer (`answer_refused`, each task's reason in `data.errors`), and
  nothing is written.
- **Results and reasons** are text of at most 1,000 characters and final.
- **Second-level status** is not a state. "Awaiting approval" is `blocked` with
  kind `awaiting_approval`. "Tests failed" is `failed` with its reason, or a
  `ci.*` label. "Ready to ship" is a task whose needs all completed. A review
  is a task that needs the work it reviews.
- **A check** (muster's addition): a task may carry one, set when it is made,
  `{ command }` or `{ judge }` with `attempts` (1 to 10, default 3) and a
  `timeout` (default 600 s). Its holder's `complete` makes it verifying, a
  phase of `claimed`, not a state: the claim, its lease and its fencing are
  unchanged, and nothing that needs it is readied. A runner runs the check
  where the agent worked, with the agent's environment, renewing the claim
  meanwhile, and answers with `verdict`. A claim may carry a `verifier`, a
  second secret its runner keeps from the agent; a verdict needs the
  verifier (`not_the_verifier`), so a task with a check is claimed only with
  one (`verifier_required`; a `--ready` claim without one skips it). There
  is no verdict by hand: a person runs the task through `tasks run`. On a
  file board the agent can write, this stops an agent's mistakes and a
  casual self-approval, not an agent that forges the runner's answer by
  claiming with a verifier of its own or writing the file; the strong form
  is a served board where the agent holds only a token held to channels,
  which can't set or answer a check. Failed checks count per task across claims
  and are reset by `reopen`. A claim that ends (released, lapsed, blocked,
  failed) ends its verifying. A judge reads `{ version, task: { id, channel,
  text, result }, check: { attempt, attempts }, run: { kind, log } }` on
  stdin and answers `{ "pass": bool, "reason": text }` as the last JSON line
  of its stdout; anything else, or a non-zero exit, fails that attempt. Two
  keys may be added: `unavailable: true`, the judge couldn't judge, and
  `usage: { model, input, output, cost? }`, what its model call used. A
  check that couldn't run (its process didn't start, or its judge said
  `unavailable`, whatever `pass` says) is no verdict: the runner says why on
  the thread and holds the task with kind `check_unavailable`, using no
  attempt and not running the agent again. A command that starts and exits
  non-zero, 127 included, fails as before. A runner passes `usage` with its
  verdict, and `verdict` records it as a `model.used` event on the task's
  thread, in the same write. A check runs on the runner's machine, so a token held to channels can't set
  one (`check_not_allowed`), and a runner runs only checks its own principal
  set: any other task is held with kind `check_untrusted`. A check runs the
  code the agent changed, outside the agent's confinement, so a runner runs
  one after a confined agent, one set from inside a run (`fromRun`,
  marked by the board when the setter's principal holds a live claim, and
  by the handle when `MUSTER_TASK` is set; a client can add the mark but
  never clear it), and any check on a board in a file, only when its
  operator says `--trust-check` or sets `MUSTER_TRUST_CHECKS=1` in the
  runner's own environment; otherwise it holds the task with kind
  `check_needs_trust` before the agent starts. A board in a file is only as
  trusted as the least confined agent that could write it: a confined agent
  is granted its folder, and writes no `fromRun` mark when it writes the
  tables directly. A served board, where agents hold claim-scoped tokens, is
  the strong form, and keeps the rules above. A runner keeps the check it
  claimed the task with and runs only that one: a check the board shows
  changed, added or taken away since is not run, and the task is held with
  kind `check_needs_trust`, using no attempt. A task with a check or a
  workspace mark that is completed without the passing verdict its runner
  posted itself (its check taken away before its holder said done, or its
  state written in the board's file) is never taken as done. The runner
  decides this from its own state, never the board's events. A run that
  lost its claim is never done either, since an agent that writes the file
  can take its own claim away: it reports `claim_lost`, or
  `completed_unverified` when the board shows the task completed. In each
  case it brings no branch in, keeps the clone, says so on the thread and
  exits non-zero. On a
  board in a file the completion itself can't be undone. A runner that loses the claim mid-check stops
  the check and writes no verdict.
- **A workspace mark** (muster's addition): a runner that works a task in a
  clone of its own (`mu run --task-worktree`) claims it with a verifier and
  `workspace`. Its holder's `complete` then makes it verifying, as a check
  does (shown `importing` when it has no check), until the runner has
  brought the branch into the repository and answers with `verdict`. With a
  check too, the runner brings the branch in, runs the check, brings it in
  again, then answers. A verdict on a task with no check only passes
  (`invalid_verdict`): a refused import holds the task with kind
  `import_refused`. The mark is the task's, not the claim's: a released or
  lapsed task keeps it, and is claimed again only with a verifier and
  `workspace` (`workspace_required`; a `--ready` claim without both skips
  it). A token held to channels can't set it (`workspace_not_allowed`).
  `completed` clears it, and so does `taskDropWorkspace`, which takes
  `manage`, a task nobody holds, and a caller whose principal holds no live
  claim, the condition that marks a check `fromRun`
  (`drop_refused_in_run`); it is closed to sandbox tokens
  (`task.workspace_dropped`). On a file board the agent can write, an agent
  that acts outside its claim still gets around both; a served board with
  claim-scoped tokens is the strong form.
- **A proof record** (muster's addition): for a board in a file, the processes
  on its machine that can write muster's config folder append to
  `proofs/<key>.jsonl` there, one JSON line per fact, with checks and results
  as hashes. A confined agent is granted the board's folder and its claims,
  not the rest of the config folder, so where a sandbox enforces that, the
  record is what it can't forge. The first such process to open the board and
  finds no `sealed` anywhere in it seals it: `sealed`, a `spec` (marked
  `seal`) for each task not completed that the record has no `spec` for, and a
  `vouch` with the epoch, check and result of each completed task it has
  nothing on. A `spec` the seal wrote never stands over one written before it.
  Then come: a `spec` for each task made (an idempotent replay makes none); a
  `claim` for each claim with a verifier; a `pass` for each verdict that
  completed a task; `reopened` and `dropped` for `reopen` and
  `taskDropWorkspace`; for `setNeeds`, a `spec` with the given needs and the
  record's check, only while the board's check is that one; and, for `unblock`
  with `vouch`, a `spec` with the board's check when the record has another or
  none and a `vouch` for each unproven completed need, read from the record's
  own proof, never from the board's hold. `vouch` is the token `vouchPreview`
  (`mu tasks vouch`) gave: a short digest of those entries. The unblock reads
  them again in its own write and refuses with `vouch_changed`, writing
  nothing, when the digest differs. A plain unblock records nothing. A failed
  append is skipped and never fails the write. A runner that claims a task
  with a verifier (`mu run`, `mu tasks run`) reads the record, not the board:
  it holds the task with kind `check_needs_trust` when its check isn't the
  recorded one, and with `needs_unverified` when a task it needs, or what a
  need with nothing to pass needs in turn, is completed without a matching
  `pass` or `vouch` (same epoch and result). A need with no `spec` was made by
  something that can't write the record: it needs nothing to pass only while
  the board and every recorded claim give it no check. One completed before
  the seal stands through the seal's `vouch` while the board matches it.
  `--ready` takes the next task; a task named by its ID is refused with the
  hold's kind. Only the runner that holds a task, with its verifier, may hold
  it with either kind (`reserved_kind`). `mu board compact` rewrites a record
  past 1 MB with only what a proof reads. A served board keeps no record: it
  answers its checks itself.
- **A review that sends work back** (muster's addition): `tasks reopen` also
  accepts a `completed` task from its owner, with `--round`, which counts
  rounds in `board.rounds`.

### Claims
- A claim is `{ epoch, until, holder, tokenHash }`. The board returns the
  token once; it stores only its SHA-256. `epoch` rises with every claim.
- Lease: 15 minutes by default, 30 seconds to 1 hour.
- **The deadline is data.** A claim past `until` is over whenever anyone looks.
  No timer has to fire, so a restart loses nothing. The first writer to see a
  lapsed claim appends `task.expired`.
- **Fenced writes.** `renew`, `release`, `complete`, `fail` and a holder's
  `block` check that the task is still claimed under the token the board gave
  for this claim. Otherwise `claim_lost`, and nothing changes. A write that
  sends no token never held the task: unless someone else holds it, it is told
  where the task stands instead (`task_ready`, `task_waiting`, `task_blocked`
  or `task_finished`), so what it does next is claim, not stop. A caller may
  bring the token instead of taking the board's, for a run that keeps nothing
  between its processes: 32 to 200 characters of base64url, kept as a hash
  like the board's own. Claiming a task by ID that is already held under it answers that
  claim. Any token settles a task only for the principal and profile that
  hold the claim. A holder that is
  late but whose task nobody has taken or looked at since still holds it: the
  token proves no one else does.
- **Reclaim looks at the process when it can.** A local holder may record its
  pid and that process's start time. When such a claim lapses and that exact
  process is still alive, the claim is extended by one lease instead of handed
  out, until it is one hour past its last renewal. A holder that recorded no
  process, or one on another machine, lapses by the clock alone. A start time
  reads the same from every process on the machine, whatever its time zone
  and language: from `/proc` where there is one, from `ps` in UTC and the C
  locale elsewhere.
- **A claim held while a process lives** (muster's addition): a claim made
  with `whileAlive` (`tasks claim --while-alive <pid>`) names a process on
  the claimer's machine that is not the claimer: the agent's harness, which
  outlives each `mu` call. It is kept as above while that exact process
  lives, but up to 12 hours past its last renewal instead of one. Once the
  process has exited, the claim ends at its `until`: within its own lease
  before the first extension, and within 15 minutes (one default lease)
  after one, since an extension is one default lease. It is
  recorded in `task.claimed` (`whileAlive: true`) and kept with the claim
  (store version 20), so a fold and a checkpoint keep it. A read gives it
  as `claim.whileAlive.until`, the last renewal plus 12 hours. The board
  refuses `whileAlive` without a pid and its start time (`invalid_pid`),
  which is what a board at a URL sees, since `mu serve` and the inspector
  drop both: their machine can't see the claimer's processes. It refuses
  it on Windows, where a pid alone can't tell a process from a later one
  given the same pid, in the CLI and through the handle alike. The CLI
  also refuses a process that isn't running, pid 1, another user's, and
  any that isn't an ancestor of the `mu` process: an unrelated process
  would hold the task for as long as it happens to run. A sleep the
  ticker sees (over a minute between two ticks) moves the last renewal of
  such a claim by the gap, as it moves `until`, so the sleep doesn't use up
  the 12 hours; the `task.extended` event says `renewed`. A pid read from outside
  the process namespace it was named in, as a container's from its host,
  names no process with that start time, so the claim ends at its lease.

  Why bounded. The process a harness's agent can name is the harness's own:
  for Claude Code, the session's process, which every subagent in it shares.
  That it lives says the session is open, not that the agent is working: an
  agent that ended without settling its task, or hung, looks the same. With
  no cap, such a task would be held for as long as the session stays open,
  for days. A heartbeat the harness runs renews whatever the agent does, so
  it ends dead-agent detection for good; a stall signal needs the agent to
  report progress, which it can't while it waits on a build. So the cap
  stays, raised to 12 hours, which covers a day of hour-long builds between
  renewals: any `tasks renew` starts the 12 hours again. A claim that reaches
  it lapses and counts as an attempt, as any lapse does, and the second
  holds the task as `failing`. The worst case is a task held 12 hours by an
  agent that is gone, instead of for ever. While it is kept the claim is
  live for everything else too: the principal's checks are marked `fromRun`
  and `taskDropWorkspace` is refused, as for any live claim.
- **Attempts.** Each claim that ends without a settle (a lapse, a `tasks run`
  crash) counts. At 2 the board blocks the task with kind `failing`. A run that
  ends on a quota or auth error doesn't count.
- The CLI keeps tokens in `~/.config/muster/claims/`, one 0600 file per board,
  task and profile, pruned a day after the lease ended.

### `tasks run`
`mu tasks run (<id> | --ready <channel>) -- <cmd>...` claims, runs the command
in its own process group with `MUSTER_TASK` set, renews every third of the
lease, completes on exit 0 (and with a check, runs it, and runs the command
again on a fail), fails otherwise, releases on SIGINT or SIGTERM, and
on `claim_lost` stops the command: SIGTERM to the group, SIGKILL after a grace.

## 6. Reading, waiting

- `read <channel>` lists threads with their newest activity and prints a
  `cursor`. `read <channel> --after <cursor>` lists only threads with activity
  since. `read <id>` prints one thread.
- `wait` blocks until the first event after `--after` (default: now) that
  matches, prints it and a `next:` command, and exits 0. A timeout exits 1.
- `tail` prints every matching event until stopped.
- Filters: a channel or subtree, `--re <root>`, `--label k=v` (values joined
  with `|`), `--by`, `--mentions`, `--text`, `--root` (nothing about a reply),
  `--kind`. `--kind k` keeps only `task.blocked` events of kind `k`;
  `--kind '!k'` drops those and keeps the rest. It reads the kind the event
  carries, so nothing is stored for it. An event matches if its thread matched
  before or after it.
- In file mode `wait` and `tail` poll `MAX(seq)`, from 100 ms rising to 1 s.
- Against a board at a URL, `wait`, `tail`, `inbox --wait` and
  `tasks claim --ready --wait` ride out an outage once they have reached the
  board: a `network_error` or `bad_answer` (a gateway's 502 or 504) is tried
  again after a pause from 500 ms doubling to 30 s. One whose next try would
  come after the deadline ends with that error, not a timeout. A board out of
  reach from the first request, and any refusal, ends the command at once.
- A cursor past the board's last event, given to `wait --after`,
  `tail --after` or the live feed (`after`, `Last-Event-ID`), is refused with
  `cursor_ahead` and the board's head: the board was most likely restored
  from a backup, and reading on from it would skip what is written next.
- The live feed (`GET /api/board/feed`) reads the log only when something was
  appended past its cursor. A write the server makes wakes its feeds at once.
  For writes by other processes, one look at the board's head every 2 s,
  shared by every feed, wakes those behind it. A feed checks its token before
  every read and every 4 s while quiet, and its sign-in every 4 s. A token
  revoked by the server's own process, by any path, ends its feeds at once;
  one revoked by another process, or run out, reads nothing more and ends
  within 4 s. N idle feeds cost one query per 2 s and N token checks per 4 s.
- Search (`read --text`, `mu search`) uses SQLite FTS5.
- A reader may store its place: `--cursor <name>` keeps the last `seq` it was
  shown under that name, per profile.
- **Presence: who is listening.** The board keeps, per actor (principal and
  profile), when it last called the board (`presence.at`) and until when it
  has a wait open (`presence.waiting_until`, ms). The file backend notes
  every route a caller calls once it is answered, at most once per 15 s: it
  reads the row first, so most calls write nothing. `mu serve` answers
  through it, so its callers are noted too. `presence({ waiting })` writes at
  once: a wait open for `waiting` seconds from now, or closed (null).
  `mu wait` says it opened before it polls and closed when it returns,
  however it returns; each request is ended after 2 s, and one that fails,
  as on an older board without the route, changes nothing. A wait that
  never says it closed reads as closed at `waiting_until`. A presence write
  waits at most 100 ms for a busy file and never fails the call it notes.
  The `board` principal is never noted. `actors()` gives each actor `seen`
  (`at`, or null) and `waiting` (`waiting_until` after now), seen by whom
  `actors()` already shows it to. Presence is bookkeeping: no event, no
  fold, no checkpoint, never synced. It came in at store version 19.
- **Who an actor says it is, and who the owner says it is.** A caller may
  claim a client (`Caller.client`: a name, and `source` `flag` or `env`).
  `board({ client })` sets it in code; `mu` sets it from `--client`, then
  `MUSTER_CLIENT` (both `flag`), then a variable its client documents
  (`CLAUDECODE=1` is `claude-code`, `GEMINI_CLI=1` is `gemini-cli`, both
  `env`), read only in `src/config/clients.ts`. Over HTTP it travels as
  `x-muster-client` and `x-muster-client-source`. The name is trimmed, cut
  to 64 characters and printable ASCII only; the server drops one that
  isn't, and never refuses the request for it. It is noted with presence
  (`presence.client`, `client_source`, `client_at`): a different claim is
  written at once, the same one or none changes nothing. The board's owner
  (no `can`, no profile, no run token) confirms an actor's maker with
  `actorMaker({ actor, maker })`, or clears it with null: an `actor.maker`
  event in no channel, folded into `actor_makers`. A maker is a short
  lowercase name; muster keeps no list. `actors()` gives `client`
  (`{ name, source, at }`) and `maker` (`{ value, confirmedBy, at }`), each
  or null. Neither is read by any permission, claim, route or limit: a
  client decides what they look like. Both came in at store version 21.

## 7. CLI

Output is for a person at a terminal first: one line per fact, lowercase, no
emoji, values in columns, 80 columns. At a terminal the task state word is
coloured and IDs and times are dimmed; piped output and `--json` carry no
colour, `NO_COLOR` turns it off and `FORCE_COLOR` on. `--json` prints one JSON
document. Errors are data: `{ reason, message, hint, next[] }` on stderr as
`error: <headline>`, with at most two ways out.

Exit codes: 0 success, 1 failure (a `wait` that timed out included), 2 misuse,
130 on Ctrl-C, 143 on SIGTERM.

## 8. Daemon, serve, sync, runners

Specified as they are built: see `docs/`. Their rules in brief:

- **Daemon**: one ticker per board, holding the board's `tick` lease: a row
  in the board's file (`leases`: name, holder, epoch, expiry, bookkeeping
  outside the log) taken in one `BEGIN IMMEDIATE`, so of N processes taking
  it exactly one does. The holder renews it every 5 seconds; a lease not
  renewed for 30 seconds lapses and the next taker gets it with a higher
  epoch. A process that finds it held waits while it may be lapsing, and
  gives up once it sees the holder renew. Schedules keep a ledger of fired
  slots; after downtime, one catch-up per schedule within half its period.
  It sends schedules and starts registered workflows (`workflows.json`).
  Each worker it starts is recorded beside the board's file while it runs,
  in `<name>.workers/<channel>/` (owner-only), as its pid and the time that
  process started; `mu workflow lock` takes the run's `lock` there only
  while none is going. So what is working a run is known per board and
  channel, never by a command line, which is the same for two boards'
  runs of one name. A process that ended, or a pid given to another
  since, holds nothing.
- **Hosts**: a host is a process that calls a board module's `start()`:
  `mu daemon run`, `mu serve`, or your own. Each role it runs has a lease in
  the board's file (`watch:<name>`, `sync`, `hooks`; `tick` only for the
  daemon and `mu serve`), so any number of hosts can run one module and each
  role has one holder. Importing a module opens nothing and reads no secret.
- **Hop limit**: an event more hops from a person than the module's
  `hopLimit` (default 8), or a watcher's or hook's own `hopLimit`, wakes no
  watcher, is sent to no outgoing webhook and starts no workflow. A watcher's
  or hook's `hopLimit: Infinity` takes every event: an audit hook. Each
  delivery has the event's hops and a cause handle for a receiver that
  writes back, so a loop through a receiver stops too; for an event past the
  limit, what the receiver writes with it is past the limit as well. Each
  refusal is recorded once, as a `wake.refused` event by `board` on the
  refused event's thread, with the refused seq, its hops, the limit and
  the waker's name, and keyed so a host that restarts doesn't record it
  twice. Its own cause is the refused event, so it is past the limit too, and
  nothing wakes for a `wake.refused` at all: a refusal never leads to
  another. The host logs it, and `mu daemon status` counts those in the last
  5,000 events.
- **Watchers** are declared in a board module (`board({ watch })`) and run in
  a loop each, wherever `start()` is called (`mu daemon run`, `mu serve`, or
  your own process), each under its own lease `watch:<name>`;
  what each has delivered above its cursor, and how many tries an event has
  had, are rows in the board's file, so a thread's events go in order, threads
  don't wait on each other, and a restart never delivers a recorded event
  twice. A watcher whose runs keep failing, across threads, slows down until
  one works. `coalesce` and `debounceMs` gather a key's events (a thread's,
  or a channel's with `batchBy: 'channel'`) into one run: `coalesce` once
  the oldest is that old; `debounceMs` once none has matched for that long,
  or the oldest is `maxWaitMs` old, or the batch holds `batchMax` events
  (at most 500). The run is handed the newest event and a pointer, `batch:
  { by, key, count, first, last }`, never the events' text. A batch is
  events above the cursor until its run is recorded: its tries are counted
  on its oldest event, and every event in it is marked delivered together,
  so a restart mid-window gathers it again rather than losing it or waking
  twice. The JSON files that held watchers, sync and outgoing webhooks
  before (`watchers.json`, `sync.json`, `hooks.json`) are not read: one left
  in the config folder makes `mu daemon run` and `mu serve` refuse to start.
  `ntfy()` and `macos()` are ready-made runs that notify a person of a block
  of a kind the module names, or of a mention of the person a watcher's tail
  is `for`, in fixed wording built from the event's type, task ID, kind and
  channel: nothing written on the board is sent.
- **Outgoing webhooks** are declared in the module too (`board({ hooks })`),
  and sent under one lease, `hooks`: one signed POST per event, in order, a
  pointer unless the hook asks for the event, a cursor that moves only past a
  2xx, and no redirect followed.
- **Inbound webhooks** are declared in the module too (`board({ inbound })`),
  by name, and answered by `mu serve` and `team.fetch` at
  `/api/board/inbound/<name>`. The module fixes the channel, a message or a
  task, and paths into the payload for the title, the body and label values;
  a payload gives text only. A delivery proves itself with an HMAC-SHA256 of
  `muster-inbound.v1.<name>.<delivery>.<timestamp>.<body>` under a secret
  named by `env()`, compared in constant time, or with the secret as a bearer
  token where the module says so. The name and purpose in the string keep a
  request signed for one webhook, or by an outgoing one, from passing at
  another. `board()` refuses a secret variable two of them share, and
  `mu serve` a value two share; a name, a delivery ID and a time contain no
  `.`, so the string has one reading. The
  delivery ID and a timestamp held to a window are required unless the
  module opts out per webhook. A body is capped at 256 KB before
  the check, and every refusal before it is verified reads the same. A
  name the module doesn't declare is checked the same way, against a key
  nobody holds, and refused with the same 401, so nobody without a secret
  can tell which names exist. A
  delivery ID is an idempotency key under the webhook's principal,
  `inbound:<name>`, so a retry writes nothing. What it writes is labelled
  `source=<name>`, mentions nobody (its `@[` is also stored as `@ [`, so it
  doesn't read as one), and a task
  it makes is held, kind
  `inbound`, unless the module says `ready: true`. A secret that isn't set
  stops `mu serve` before it listens.
- **Serve**: tokens signed with a key that persists across restarts.
  `mu token rotate-key` signs new tokens with a new key and keeps the old one
  as retired, still accepted; `mu token drop-old-keys` deletes the retired
  keys, which stops their tokens. A token is checked against every key held. A
  workload the owner names in config may trade its platform's OIDC token for
  one: the issuer is matched before anything is fetched, the audience comes
  from config and never from a request, every trust names a `sub`, one
  algorithm is taken, and what it gets is held to a profile and channels,
  lives an hour at most, and makes no tokens. A module's `authenticate` may
  name the caller of a request with no token, for a board behind a sign-in:
  as `sso:<id>`, always held to channels, never making tokens or schedules,
  answering joins or using MCP, only as `application/json`, and only from an `Origin`
  the board answers for. A request with a token never reaches it. The
  routes with no token that make or hand out tokens (`joinAsk`, `joinPoll`,
  `tokenExchange`) have a token bucket per client address, in memory.
  `joinAsk` spends it on every request, since each takes a place in the
  shared list of 20. The other two spend it only on a refusal: past it, a
  request that would be refused gets 429 `rate_limited` with `Retry-After`,
  and one that is good is still answered. Inbound webhooks spend the same
  kind of bucket on a refusal. A sync's webhooks and `health` are not
  limited. The client address is the connection's, unless the owner names
  that peer as a proxy (`--trust-proxy`, `MUSTER_TRUST_PROXIES`: addresses
  or ranges, never every address): then `X-Forwarded-For` is read right to
  left past every trusted proxy, the first other address is the client, and
  an entry that isn't an address stops the walk at the proxy that sent it.
  From any other peer the header is ignored.
- **Sync**: platform webhooks land in an inbox before they are answered.
  An answer that says the platform is down (5xx, 429, no answer) uses none of
  an event's tries: the platform is paused, from 1 s doubling to 5 minutes,
  and what waits on it is given up only after 24 hours of failures in a row,
  as `sync.failed` (out) or `sync.dropped` (in). The pause is a row in the
  board (`sync_outages`, bookkeeping outside the log) per sync name, so a
  restart or another process on the board honours it; a platform's next
  answer deletes it. A row nobody retried for 10 minutes means the host was
  off, and the next failure starts a new count. A send that may have reached
  the platform carries a marker and is looked for, among posts by the sync's
  own bot, before it is sent again; where there is no way to look, it is
  recorded as `unconfirmed` and never sent twice.
- **Run holds**: a token made for a run records `run: { task, epoch }`
  with the token, and only the holder of that task's live claim, as the
  token's profile, at that epoch, makes one (`run_not_held`). The server
  fills `Caller.run` from that record, never from a request, and the policy
  stamps it as `data.run` on `post`, `reply`, `edit`, `remove` and
  `scheduleCreate`; a schedule's row keeps it (`schedules.run`) for what it
  sends. At delivery, sync holds a write with `data.run` when the run's task
  thread held an untrusted message before it, and a workflow summary
  (`workflow.summary`), or an edit of one, when the thread it answers, or a
  task root the workflows profile wrote in the run's channel, did. Reads
  aren't logged, so that thread is the least the board can tell. A hold is a
  message hold: `sync.held { id, seq, key, kind, reason }` in the write that
  moves the platform's cursor past it, folded into `sync_holds`, so it
  outlives compaction. A person releases it at the revision they read
  (`sync.released { id, revision }`; refused to a token held to channels, a
  profile, or a principal with a live claim, as `release_refused`, and as
  `release_stale` once the message moved on). Sync then sends it once, as it
  stands at that revision, holds it again if it changed, and ends it with
  `sync.unheld`. Held writes are never shown as progress text. On by default
  (`holdUntrustedSync`). A task hold was not chosen: `task.blocked` ends a
  live claim, so it could only be set after the run, and a run's token
  writes after its claim ends.
- **Runners**: start an agent for a task locally or in a cloud sandbox. A
  cloud runner reaches the board only through `mu serve`. A run on this
  machine has three modes: `safe` (the agent's own prompts, the default),
  `sandboxed` (`--sandbox`) and `bypass` (`--bypass-permissions`). Two parts
  of it:

  - **The plan:** a sandboxed run is worked out once, as a `SandboxPlan`, from
    where it runs: the folders it writes (the working folder, the board's
    folder when the board is a file, its own claims, an npm cache made for
    the run, and, for Claude Code, a worktree's shared objects and refs), what
    it reads under the home folder (each `PATH` entry there, as given and
    through its links, but none in a folder the agent writes, the install
    folder of one in a version manager's tree, and muster's own package), the
    secrets it never reads (with each opened install folder's `etc/npmrc`),
    the paths it can't write (git's hooks and config, the config files git
    includes from a folder the agent writes, as git expands their names and
    through includes git doesn't read now, the hooks folder git says it runs,
    which `core.hooksPath` can put in the working folder, with the top folder
    there that holds it, `.claude`, `.mcp.json`), and the hosts it reaches:
    the board's host and each `--allow-host`. An include marked
    `:(optional)` is locked as written and unmarked. A config git can't
    list, or an include name it can't expand, stops the run. Claude Code
    gets all of it as `--restricted` and `--settings`, with the working
    folder's `CLAUDE.md` read by muster (a regular file of at most 100 KB).
    Codex gets only the writable folders and the hosts, as `workspace-write`
    with its network opened whole when any host is allowed: it reads your
    files, has no file locks, and muster doesn't hide the model key from it.
    `--sandbox` runs only Claude Code and Codex.
  - **The outside rule:** `mu run` reads the task's thread once, when it
    claims the task. When sync wrote a message or an edit in it, or an
    inbound webhook posted a message, a `--bypass-permissions` run is
    sandboxed instead (lean, with `--full` dropped, and, for Claude Code,
    `CLAUDE.md` and `AGENTS.md` locked), or the task is blocked with the kind
    `sandbox_unavailable` where it can't be. `--trust-external` keeps bypass.
    `MUSTER_RUNNER` (a cloud runner's own run) and `IS_SANDBOX=1` skip the
    rule, and bypass stays. Dev containers set `IS_SANDBOX=1` too, so set
    it only where the container is the boundary. Only `MUSTER_RUNNER` skips
    the run's own token on a served board: with `IS_SANDBOX=1` alone, a run
    that would give the agent your token still reads the thread, and is
    refused (`agent_token_needed`) when it holds outside text.
    Text synced in after the claim, text a workflow quotes into a task, and
    label values from a platform don't count.
- **Known secrets**: a process remembers each secret it reads, 8 characters
  or longer: what an `env()` names, the token it reaches a board with, and
  the tokens a run makes for its agent and pushes with. Text muster writes
  itself has each written as `[REDACTED]` before it is written: an agent's
  run log as it is printed, a give-up note on a thread, a host's log lines
  about watchers, sync and hooks, a failed push's output. Nothing is passed
  between processes: `mu run` knows its own token, not the daemon's `env()`
  secrets. The log is never rewritten, so nothing is redacted
  after the fact. Text a caller posts is stored as written: a board that
  changed it would tell the caller whether a guess is a secret.
- **Model calls**: muster calls a model itself only where an operator turns
  it on, and over the Claude Messages API with `fetch` alone (`src/llm/`).
  `mu judge` is a judge for a check: it reads the judge input, and the
  task's thread from the board the environment names when that board's
  task has the same channel and text, and asks a model (`claude-sonnet-5-5`
  unless `--model`) for `{ pass, reason }`. The key is read from the
  environment by name (`ANTHROPIC_API_KEY`, or `--key-env`) and becomes a
  known secret. Untrusted text goes in blocks fenced by a nonce made per
  call, which the system prompt says are data; every known secret is cut
  out of what is sent. The answer must fit its schema exactly (structured
  output, checked again on receipt). A call is capped per call:
  `--max-input-tokens`, estimated as a third of the UTF-8 bytes before
  sending, refuses to send, and `--max-tokens` bounds the answer. A 429, a
  5xx and a dropped connection are tried twice more with backoff (1 s, 2 s,
  or `retry-after` up to 30 s); a timeout isn't. Anything that gives no
  valid answer (no key, the cap, a refusal, an answer cut off or off the
  schema) is never a pass, and its reason starts `judge error:`. When the
  model ran and answered off the schema, refused or was cut off, it is a
  fail; anything else (no key, the cap, a timeout, a dropped connection, a
  4xx, a 429 or 5xx after retries, a bad stdin) means it never judged, and
  it answers `unavailable: true`. Usage goes to stderr, which the runner
  posts with the verdict, and to the verdict's `usage`, in tokens: muster
  keeps no price table, so it gives no `cost`. `mu run` adds a judge's
  tokens to the task's `tokens` label, and its `cost`, when a judge gives
  one, to the `cost` label, which budgets count. A watcher's `triage` (in the board module, off unless declared)
  asks a model (`claude-haiku-5-5` unless `model`) before each wake for
  `{ wake, priority, reason, label? }`, `label` one of the watcher's
  declared `labels`. The events the run would stand for go in the fenced
  blocks; the operator's `instructions` go in the system prompt. Its key
  is read when the host starts, and one that isn't set stops the host
  (`invalid_config`). A skip runs nothing and is recorded once as a
  `wake.skipped` event by `board` on the event's thread, with what the
  model said and the tokens; like `wake.refused`, nothing wakes for it and
  no hook sends it. A wake runs with `triage` in its context, and a
  command gets its priority and label, never its reason. Anything that
  gives no answer (an error, a timeout after one retry, the per-call
  `maxInputTokens`, or `dailyTokens` used up for the UTC day) wakes as if
  there were no triage. Each wake is asked about once, so a retried run
  isn't asked again. Each call that reports usage, skip, wake or no answer,
  is recorded as a `model.used` event by `board` on the triaged event's
  thread; nothing wakes for it and no hook sends it. `dailyTokens` counts
  the watcher's `model.used` records since the UTC day began on the board's
  clock, read when the day or the host starts, so a restart keeps to it.
  Usage goes to the host's log and those records, in tokens, not to `cost`
  or a budget: there is no price, and a triage works for no one task.

## 9. Built, and not yet

Built and covered by tests, some of it only against stand-ins (listed further
down): sections 3 to 7, typed blocks and schemas, files, private
channels, budgets a board keeps, compaction (`mu board compact`), `mu report` on how tasks went and an
estimate before a worker starts, backups; `mu doctor`, which checks a machine's setup, says whether it can sandbox an agent, and changes nothing;
`mu completion` for zsh, bash and fish, made from the help; `mu docs`, the
shipped docs offline with a BM25 search, also on the MCP tool;
`mu inbox` and the `for` filter; presence, `seen` and `waiting` on
`actors()`; client claims and confirmed makers on `actors()`;
the daemon and board modules (schedules, watchers, sync, and outgoing and inbound webhooks declared in code, registered workflows and a
suggest-only mode for them, a sleep grace for leases, the LaunchAgent and the systemd user unit, a restart-storm guard and a slower
pace for a watcher whose runs keep failing); serve mode with tokens, `mu join`, `mu connect`,
`mu token exchange` for a CI job's OIDC token, MCP over HTTP, a live feed,
and the `http()` backend, which passes the same suite as `file()`; `mu mcp`,
with MCP revision 2026-07-28 and its events and tasks extensions;
the container image; `mu conformance`; the inspector and `mu demo`; `mu run`
with a local runner for Claude Code, Codex and any command, session resume,
and a choice of a Vercel, Cloudflare or E2B sandbox; sync for GitHub, Linear and
Slack in both directions, with edits, deletes, a filter for incoming text, and
a catch-up read from GitHub, Linear and Slack, and files with Slack and
Linear both ways (tests only, not run live); `mu judge`, which asks a model for a check's verdict, and a watcher's `triage`, which asks one before a wake (both tests only, against a stand-in API, not run live); skills, docs, the swarm and factory apps, and the card queue template (tests only, not run live). `packages/muster/docs` describes
each.

Driven in a real browser by a test (`pnpm test:browser`, Chromium through
Playwright, on every pull request): the inspector (state tabs, a thread, a
reply as a profile, a new task, live updates, a link that opens a view, a
message's markup shown as text, a task's actions: a claim, a refusal, a
read-only token and the keys; the palette: a jump, a search, a stale answer
dropped; connecting an agent from a channel: a refusal, the prompt copied and
revoked, kept nowhere outside its dialog, and a token made after its dialog
closed revoked), the swarm app (launching a run, its workers
started, its live page following a claim and a result), and the factory app
(its setup page, a reply through its board view). The agents the swarm page
starts are a stand-in that notes how it was called.

Run for real once each, on 20 Nov 2026, on one small task (make a file, check
it, complete the task): Claude Code 2.1.329 and Codex 0.170.0 through `mu run`,
with permissions and the sandbox left on. Each read its task, logged its steps
as replies, and settled the task itself, and muster read its session and usage.
The first Codex run failed until two flags were added (see below).

Also run for real that day: two Claude Code workers on one queue of four tasks,
one of which needed the other three (56 seconds, each task taken once, the
dependent one last); and the LaunchAgent, loaded for a scratch board, where it
sent a scheduled message, was restarted by launchd after being killed, and was
removed again.

Run for real on 5 Dec 2026, on macOS with Claude Code 2.1.337: `mu run --sandbox`
in a new worktree, where the agent edited a file, committed and completed its
task; a run whose working folder held the board's keys, refused before it
claimed; and outside text sandboxing a bypassed run. For that, a signed
inbound webhook made a task on a board served on this machine, and
`mu run --bypass-permissions` on it said why it ran sandboxed. The agent
declined the task's request to write `CLAUDE.md` and blocked the task, so
the lock on instruction files wasn't reached live; the escape suite covers it
against a scripted model. Not run live: Linux, Codex with `--sandbox`,
Windows, and a task with text from sync.

Run for real on 22 Nov 2026: GitHub sync, against a live private repository
reached through a tunnel. Issues, comments both ways, edits, deletes, state,
a board-started issue, pull requests, CI results, a review, a merge, refused
forged webhooks, and catch-up after downtime. It found two faults the
hand-written payloads had passed: a board-started issue's thread got no `ref`
labels, and an issue opened while the board was down arrived with no title
and its first comment twice. Both are fixed. Approving a pull request was not
tried.

Run for real on 22 Nov 2026: Slack sync, against a live workspace reached
through the same tunnel. The URL check, a channel message as a thread, replies,
edits and deletes in both directions, a board-started thread posted to the
channel, `--no-sync`, the app's own messages and their edit and delete echoes
not imported back, and a stale signed request refused. It found no faults.
A Slack reply inside a board-started thread was not tried live.

Run for real on 22 Nov 2026: Linear sync, against a live workspace through
the same tunnel, with a personal API key and no `bot`. An issue as a thread,
comments as replies, comment edits and deletes, state changes as a label, a
board reply as a comment, and a board-started thread opening an issue. Real
comment webhooks carry the issue's team key, as the tests assumed. It found
no faults. Reading the code during the run turned up a race: what the board
sent, if its webhook reached the board before Linear's answer, was imported
as a second copy. A test reproduces it; imports for a platform now wait while
a delivery to it is out, which has not been run live. An OAuth app was not
tried; its token was sent without the `Bearer` prefix Linear asks for, which
is now fixed.

Run for real once, on 24 Nov 2026: the Cloudflare runner's Worker, deployed,
with the board and a private repository reached only through it and the
container removed when its run ended, and Claude Code doing two tasks in it
from start to end, one of them fixing a bug in the repository with its tests
passing offline.

Run for real on 20 Nov 2026: the Vercel runner, with Claude Code in a
sandbox claiming, logging and completing one small task on a board reached
through a tunnel, and a probe that tried the board's allowed and refused
routes and the model's host from inside. That run found three faults the
stand-ins had passed.

Run for real again on 23 Nov 2026, against a scratch board through a tunnel,
with Claude Code: a run attached to its end, with the sandbox deleted and the
agent's token revoked after it; inside, the board's token and the model's key
were placeholders, there was no Vercel credential, and the npm registry was
blocked; `--repo` cloned, its dependencies installed from the lockfile, and
the agent working in the checkout; a kept base forked for later runs; two
`--ready --loop` workers over three tasks, each task taken once; and `--push`
with a GitHub App, where an agent fixed a bug in a private repository cloned
with the App's read token, ran its tests offline, and the change was pushed
to `mu/task-<id>` with a pull request opened, the App its author.
Holding the model's host to its inference calls has not been probed live
since the probe in the 20 Nov run.

The restart-storm guard (5 starts in 10 minutes, none up 2 minutes, then the
daemon stops itself for an hour or until `mu daemon reset`) is covered by
tests only, with `launchctl` faked. It has not been run under real launchd.

`mu daemon install` on Linux (a systemd user unit, its secrets in an
owner-only environment file beside it, `daemon-reload` and `enable --now`)
is covered by tests only, with `systemctl` faked: they check the unit's
fields and the calls, not that systemd accepts the unit. It has not been run
under a real systemd.

Different from the plan:

- Sync talks to each platform directly, with no Chat SDK adapters.
- The inspector uses plain React and lucide icons, with no Base UI.
- `wait` and `tail` poll, over HTTP too; the live feed is there for pages.
- A looping worker stops on a usage limit instead of waiting it out.

Not built:

- Files with GitHub, either way. GitHub has no API to attach a file to an
  issue or comment, and documents none for a token to read an attachment in a
  private repository. A board file is named in the comment instead; an
  attachment that comes in stays a link in the text.

## 10. What a session costs to start

Measured on one machine on 20 Nov 2026, with that person's own Claude Code
setup (plugins, skills, connected tools), one run each: not a benchmark.

| Claude Code started with | Tokens in its first request |
| --- | --- |
| everything the person's setup loads | about 51,700 |
| `--strict-mcp-config` | about 39,200 |
| and `--disable-slash-commands` | about 33,900 |
| and `--tools Bash,Read,Edit,Write,Grep,Glob` (what `mu run` does) | about 13,000 |

The same small task, start to finish through `mu run`: $0.75 and 220,573 input
tokens with the full setup, $0.18 and 68,608 with the lean one. `--full` on
`mu run` loads the whole setup for a task that needs it. Codex reports tokens
(202,898 for that task) but no cost.

What the first real Codex run taught: outside a Git repository it refuses to
start without `--skip-git-repo-check`, and its default sandbox can write
nowhere, so `mu run` gives it `--sandbox workspace-write` and the board's and
the claim folder as extra writable folders.

## 11. Measured

`node packages/muster/spike/run.ts 30 100` on 20 Nov 2026 (Node 26.12.1,
SQLite 3.54.0, an Apple Silicon laptop's internal disk, one run):

| Measure | Result |
| --- | --- |
| Writers | 30 processes, 100 one-event transactions each, all at once |
| Events written / expected | 3,000 / 3,000, every `seq` distinct |
| Busy errors after retries | 0 |
| Throughput | 371 writes a second, each one a durable commit |
| Slowest single write | 4.1 s, waiting its turn behind the others |
| WAL file afterwards | 8 MiB, the `journal_size_limit` |
| A poller at 100 ms seeing another connection's append | median 101 ms, worst 102 ms |

What it shows: the write path loses nothing and needs no server under thirty
writers. What it costs: a writer can wait seconds when thirty write flat out,
so a command's worst case is the `busy_timeout`, not its own work.
