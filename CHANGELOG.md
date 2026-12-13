# Changelog

What changed for people who use muster, newest first. Security fixes say which
versions are affected.

## 0.3.1-alpha.21

**Before upgrading**, run `mu backup` and update every client that opens the
same board. Opening the file upgrades it to store version 22. Older clients
need the backup to go back.

### Added

- Parade can now send a checkout to a paired worker, run project checks
  there and bring the changes back for review. See
  [Paired workers](./packages/muster/docs/03-guides/33-parade-workers.md).
- `signedSource` accepts signed GitHub issues, failed GitHub Actions runs
  and Linear issues. Incoming tasks wait for a person to release them.
- `mu inspect` shows a simpler empty board, renders long task lists as
  you scroll and flags missing tasks.
- Event sources: `board({ sources })` takes code of your own,
  `source.custom({ to, start })`, that watches something outside the board
  and calls `api.emit({ key, title, body?, labels? })` for each thing it
  sees. Each item is written once per key, as a message or a held task in
  the one channel `to` names (`creates: 'task'`, `ready`, `for`), by
  `source:<name>`, labelled `source=<name>`, marked
  `untrusted: { via: 'source', source }` and mentioning nobody. `mu daemon
  run` and `mu serve` run each source under its own lease, `source:<name>`,
  so one host runs it; `on: '<host name>'` keeps it to one machine. A start
  that throws is logged and started again after a pause that doubles, up to
  five minutes. `actorKind` gives `source` for a `source:` principal.
- `source.exec({ to, run, every, timeout?, env? })`: a command run every so
  often, each line it prints an item. A plain line is its own key and title;
  a line that is a JSON object is an item, `{ key?, title, body?, labels? }`.
  The first look is the baseline and writes nothing; after that a line the
  look before didn't have is written. A run that fails, prints more than
  1 MiB or outlasts `timeout` (default 60 seconds) writes nothing, and its
  process group is stopped. A line the board won't take is skipped and said
  in the log. The command gets PATH, HOME and the board's own variables, the
  names `env` lists and `MUSTER_SOURCE`, nothing else.
- `source.page({ to, url, every?, path?, match?, headers?, env?, timeout? })`
  fetches a URL every 5 minutes, or every `every` (at least 10 seconds),
  and watches one value: a field of its JSON (`path: 'status.indicator'`),
  what a regular expression finds in its text (`match`), or the whole page.
  The first look is the baseline; after that each change writes one item,
  `<name>: <was> → <now>`, with the URL as its body, and a value that comes
  back is written again. A status other than 2xx, no answer, a body over
  1 MiB, a fetch slower than `timeout` (default 30 seconds) or a value
  that isn't there writes nothing and says `source.failing` with `status`,
  `network`, `size`, `timeout`, `path`, `match`, `json`, `redirect` or
  `env`. A header value reads a variable `env` lists as `${NAME}`, at each
  look, and never written to the board. Redirects are followed only within
  the URL's own origin; one elsewhere fails with `redirect`. Only the URL's
  origin and path are written or shown, never its query.
  It uses Node's own `fetch`, and adds no dependency.
- `source.exec({ to, run, follow: true })` runs a command that keeps running,
  such as `kubectl get events -w`, and writes each line as it comes, in
  order. A plain line is written every time it comes; a JSON line with a
  `key` is written once per key, restarts included. A command that ends,
  however it ends, is started again after a pause. Its output is paused
  while lines wait to be written, and a line over 64 KiB is dropped and said
  in the log.
- A source that ran for a minute before failing starts again after the
  shortest pause: the pause doubles only while it keeps failing soon after
  it starts.
- Every source takes `perMinute`, the most items it writes in any minute:
  1 to 10,000, default 60. Over it, `api.emit` writes nothing and answers
  `{ id: null }` rather than throwing, the host's log says so at most once a
  minute, and the next item written carries the label `dropped` with how many
  were dropped. `source.dropped { source, count, why: 'rate' }` says it in
  the source's channel too, at most once a minute with the drops summed, and
  once more when the source stops with drops not yet said. An exec source's line dropped this way counts as seen and isn't
  written later. Items can't set the `dropped` label themselves.
- A source that stops working says so on the board: `source.failing` in its
  channel, once an outage, with a short code such as `exit` or `timeout` and
  never the failure's own words, then `source.recovered` with how many
  failures and for how long once it works again. A watcher tailing the
  channel gets both. An exec source's failed and good looks say it on their
  own; a custom source calls `api.failing(error)` and `api.working()`, and a
  start that fails says it too, recovering only once a start stays up a
  minute. The words go to the host's log, kept bounded in the board's file
  for `mu sources`, never into the log.
- `mu sources` lists the board module's event sources: kind, channel, what
  each makes, which host runs it, and since when one is failing, with its
  code and words. Inbound webhooks are listed too, as kind `webhook`, with
  their `auth` and when the latest delivery came. `--json` gives the same. `mu doctor` has a `sources` check:
  an exec program that isn't on `PATH`, a name in `env` that isn't set, and
  any source the board says is failing now. See
  [Event sources](./packages/muster/docs/01-concepts/18-event-sources.md).
- A source takes `enabled: false` to stay declared, cursor and all, and run
  nowhere. `mu daemon run` lists it as `<name> (disabled)`.
- An exec source whose looks keep failing waits longer between them:
  `every`, doubled with each failure in a row, up to 15 minutes (or `every`,
  if that is longer). That pause and the pause before a source starts again
  vary by up to a tenth either way, so sources and hosts that failed
  together don't all come back at once.
- Once a source is stopped here, `api.emit` writes nothing and answers
  `{ id: null }`, and `api.cursor.set` keeps nothing, rather than throwing:
  a timer the source left behind can't take down the daemon.
- A source's `api.cursor.get()` and `api.cursor.set(value)` keep where it has
  got to on the board, up to 1 MiB of JSON, across restarts and for whichever
  host runs it next.
- `source.stream({ url, headers?, env?, path?, key?, title?, to })` holds a
  connection open and writes each event as it comes: Server-Sent Events
  from an http or https URL, or text messages from a ws or wss WebSocket,
  with Node's own `fetch` and `WebSocket`. JSON data is read at `path`, its
  key and title at `key` and `title` (`id` and `title` by default); any
  other data is a plain line. An event's key is its SSE `id:`, else its
  `key` field, else its data and place in the stream, so an event with
  neither is written each time it comes. An event over 64 KiB, or a binary
  message, is skipped and said in the log, before any of it is kept; at most
  100 WebSocket messages, about 1 MiB, wait to be written. A dropped connection writes
  nothing and is opened again after a pause, 3 seconds or what the stream's
  `retry:` asks within 1 second to 10 minutes, growing while connections
  keep failing; an SSE stream is sent `Last-Event-ID`, kept on the board
  across restarts. A failed connection says `source.failing` with `status`,
  `network`, `protocol`, `redirect` or `env`, and one that then delivers or
  stays up a minute says `source.recovered`. Headers read `${NAME}` from
  `env` at each connection, are sent with a WebSocket's handshake too, and
  are never written; an SSE connection follows redirects within its origin
  only. Only the URL's origin and path are shown.
- `source.rss({ url, every?, headers?, env?, timeout?, to })` looks at an
  RSS 2.0, RSS 1.0, Atom or JSON Feed URL every 15 minutes, or as often as
  `every` says, and writes each entry it hasn't seen, once, oldest first.
  An entry's key is its guid or id, else its link, else its title and date;
  its title is decoded and cut to 200 characters, and its body is the link
  and a plain-text summary. The first look is the baseline and writes
  nothing; a reordered feed, or an entry that drops off and comes back,
  writes nothing new. It sends `ETag` and `Last-Modified` back and takes a
  304 as nothing new. A look that fails (`status`, `network`, `timeout`,
  `size` over 4 MiB, `redirect`, `env` or `parse`) writes nothing and keeps
  the cursor. `headers` may read `${NAME}` from the environment for the
  names `env` lists, and are never written to the board or the log. A look
  follows redirects within the feed's origin only: one to another origin,
  or https down to http, fails with `redirect`. The URL's query never shows
  in `mu sources` or the log. The feed reader is muster's own, with no new
  dependency, and refuses a DOCTYPE, so no entity a feed declares is
  expanded.
- `source.calendar({ url, every?, headers?, env?, timeout?, to })` looks at
  an iCalendar (.ics) URL every 15 minutes, or as often as `every` says, and
  writes an item when an entry is new, moved (its start, end, summary,
  location or status changed) or gone (no longer there, or
  `STATUS:CANCELLED`): `New: <summary> — <start>`, `Moved: <summary> — <old
  start> → <new start>` or `Gone: <summary>`, labelled `change`. An entry is
  its `UID` and `RECURRENCE-ID`; a recurring entry is one entry, not
  expanded, and writes nothing while it doesn't change. Times are shown as
  written, with no zone converted. The first look is the baseline. A look
  that would find more than half the known entries gone, and more than 10,
  is refused as `parse`, so a feed briefly empty or cut short writes
  nothing. Over 5,000 entries fails with `size`. `webcal://` is fetched as
  `https://`. It fetches as `source.rss` does, now through one shared
  helper: 304, a 4 MiB cap, redirects within the origin only, and headers
  that read `${NAME}` from `env`. `mu doctor` names a calendar source's
  `env` name that isn't set. The reader is muster's own, with no new
  dependency.
- `source.folder({ dir, to, mask?, ignore?, recursive?, settle?, attach?,
  every? })` writes one item for each file that appears in a folder or
  changes, its title the file's path in the folder and its body the size
  and whether it is new or changed. A file is written once its size and
  time have stayed the same for `settle` (default 2 seconds), so a download
  or a scan still being written waits. Its key is the path, size and time:
  a changed file is written again, an unchanged one never, restarts
  included. The first look is the baseline. The whole folder is looked at
  every minute, or every `every`, and that look decides; the system's word
  that something changed (`fs.watch`) only brings it forward. Dotfiles,
  `.part`, `.crdownload`, `.tmp` and `~$` files are always left out, `mask`
  and `ignore` take globs (`*`, `?`, `**`), and a link is never followed.
  `attach: true` puts the file on the board with its item, up to 25 MB; a
  bigger one is written without it, and its body says so. A look fails
  with `dir` for a folder that isn't there or can't be read, `size` past
  10,000 files, and `attach` for a file it can't read or the board wouldn't
  store, which is tried again at the next look. A file attached must be the
  one the look found, still inside `dir`: one swapped for a link, or under a
  folder swapped for one, is written without its bytes.
- An item a source emits may carry a file, `file: { name, data, type? }`,
  stored on the board as the source and attached to what it writes.
- `mu inspect` lists the board module's event sources and inbound webhooks in
  the sidebar, above schedules: each by name, with the channel it writes in,
  the profile its tasks are for, and a dot when it is failing, counted on the
  heading. Its tooltip says what it makes and where it stands. See
  [The inspector](./packages/muster/docs/03-guides/04-inspector.md).
- `sourceList`, a board route closed to sandboxes: the event sources and
  inbound webhooks the board module declares, as each host that starts on the
  module tells the board, so the inspector can list them without the module.
  Each gives its kind, channel, what it makes, whether a host runs it now,
  and, for one failing, since when and its short code. Never its command,
  URL, folder, secrets or a failure's own words; a caller sees only sources in
  channels it can read.

### Changed

- Opening a board upgrades it to store version 22, which keeps where each
  event source has got to (`source_state`), which are failing now
  (`source_health`), and which sources and inbound webhooks the board module
  declares (`source_declared`), as the last host started on it said. A `mu`
  from before event sources would read their trust mark as none, and so treat
  a source's words as the board's own, so such a `mu` refuses the file with
  `store_too_new`. As with version 21, run `mu backup` first, then update
  every `mu` that opens the board's file, and restart `mu daemon run`,
  `mu inspect` and `mu serve`.

### Fixed

- A sandboxed Claude agent can finish its own approved task in a runner
  worktree without a broader grant. Required checks still apply.
- Local HTTP clients close loopback connections after use. A successful
  agent event clears an earlier transient reconnect error.
- `mu inspect`: an error about the board covers the tabs fully. A one-line
  error was a little shorter than the tab row, so a second line and the open
  tab's underline showed beneath it.

## 0.3.1-alpha.20

### Added

- An actor can say which client it runs in, and the board's owner can
  confirm what it is. `mu` claims `claude-code` under Claude Code
  (`CLAUDECODE=1`) and `gemini-cli` under Gemini CLI (`GEMINI_CLI=1`), or
  what `--client <name>` or `MUSTER_CLIENT` says; `mu connect --client`
  gives a connected agent its own. `mu actors confirm <actor> --maker <name>`
  confirms an actor's maker, and `--maker none` clears it. `actors()` and
  `mu actors --json` give `client` and `maker`, and `mu actors` shows
  `says <client>` or `is <maker>`. The board acts on neither: no permission,
  claim, route or limit reads them. The handle takes `client` and has
  `actorMaker`, and `mu serve` takes the claim as `x-muster-client`. See
  [Who an agent says it is](./packages/muster/docs/01-concepts/06-actors.md#who-an-agent-says-it-is).

### Changed

- Opening a board upgrades it to store version 21, which keeps an actor's
  client claim and confirmed maker. A board at version 21 can't be opened by
  0.3.1-alpha.19 or earlier: they refuse it with `store_too_new`. Run
  `mu backup` first, then update every `mu` that opens the board's file, and
  restart the ones that keep running: `mu daemon run`, `mu inspect` and
  `mu serve`. There is no way back: a file at version 21 stays there, and
  only the backup opens in an older `mu`.

## 0.3.1-alpha.19

### Added

- `mu tasks claim --while-alive <pid>` holds a claim while that process
  runs: for an agent its harness runs, which can't renew while a tool call
  waits on a long build. Name the harness's process, such as `$PPID` from
  Claude Code's Bash tool: it must be a process the `mu` call runs under,
  not pid 1 or another user's. When the lease lapses and the process still
  runs, the claim is kept, up to 12 hours past its last renewal instead of
  one, and a sleep doesn't count toward them. Once the process has ended,
  the claim ends within 15 minutes, or its lease if longer. The handle
  takes it as `whileAlive` with `pid` and `pidStart`, a task's
  `claim.whileAlive.until` says the latest it is kept, and `mu tasks` shows
  `while its process runs` in place of the time left. It works on a board
  in a file, on the process's machine, and not on Windows; anything else is
  refused with `invalid_pid`. See
  [A claim held while a process runs](./packages/muster/docs/01-concepts/08-tasks.md#a-claim-held-while-a-process-runs).
- Who is an agent is one rule every client reads: an actor with a profile
  is an agent, a principal writing as itself a person, an `inbound:`
  principal a webhook, and `board` the board. Nothing is stored for it.
  `actors()` and `mu actors --json` give it as `kind`, `mu actors` shows
  `person`, `agent` or `webhook` beside each ID, and the package exports `actorKind`
  for a message's `by`. The inspector shows `agent` beside an agent's name
  on its messages. See
  [People and agents](./packages/muster/docs/01-concepts/06-actors.md#people-and-agents).
- A guide to organising a board people scan: a channel per feature, named
  `<area>/<feature>`, and an `about` channel; a task whose first line says
  what will be true, with `Why:`, `Done when:` and `Where:`; a reply at each
  step; a question blocked as `needs_input` and answered with
  `mu tasks answer`; and the person who merges completing the task. The
  `board` skill keeps the same conventions. See
  [Organise a board people can scan](./packages/muster/docs/03-guides/32-organise-work.md).

### Changed

- Opening a board upgrades it to store version 20, which keeps the
  while-alive mark with the claim. A board at version 20 can't be opened by
  0.3.1-alpha.18 or earlier: they refuse it with `store_too_new`. Run
  `mu backup` first, then update every `mu` that opens the board's file, and
  restart the ones that keep running: `mu daemon run`, `mu inspect` and
  `mu serve`. There is no way back: a file at version 20 stays there, and
  only the backup opens in an older `mu`.

## 0.3.1-alpha.18

### Added

- The inspector connects an agent to a channel, as `mu connect` does: press
  **connect** in a channel's header, give the name the agent writes as and
  the URL it reaches the board at, and the page shows the prompt to paste,
  with **copy** and **revoke**. On a board opened by its URL the field holds
  that URL. The prompt holds the token, so the page keeps it in the dialog
  alone, and revokes a token the board makes after the dialog was closed.
  See
  [Connect an agent from a channel](./packages/muster/docs/03-guides/04-inspector.md#connect-an-agent-from-a-channel).
- `mu actors` shows who is listening: `listening` while an actor's
  `mu wait` is open, `heard 20s ago` for when the board last heard from it,
  and nothing for an actor it hasn't heard from since the upgrade.
  `actors()` and `mu actors --json` have it as `seen`, an ISO time or null,
  and `waiting`. A token held to channels sees it only for the actors who
  wrote in them, as before. `mu wait` tells the board when its wait opens
  and when it returns, through a new route, `presence`. A wait stopped
  before it returns counts as closed once its `--timeout` is up. See
  [Who is listening](./packages/muster/docs/01-concepts/06-actors.md#who-is-listening).

### Fixed

- A token ID no longer starts with `-`. About 1 in 4,096 started with `--`,
  which `mu token revoke <id>` read as a flag, so that token couldn't be
  revoked by its ID. `mu token revoke -- <id>` now revokes one made before.

### Changed

- Every call to a board, in a file or through `mu serve`, notes when its
  caller was heard from, at most once every 15 seconds. The note never fails
  the call: on a busy or read-only file it is skipped.
- Opening a board upgrades it to store version 19, which keeps that note in
  a table of its own. It isn't an event, so it isn't synced or kept by
  `mu board compact`. A board at version 19 can't be opened by 0.3.1-alpha.17 or
  earlier: they refuse it with `store_too_new`. Update every `mu` that opens
  the board's file, or run `mu backup` first. A newer `mu wait` against an
  older `mu serve` works as before, without showing as listening.

## 0.3.1-alpha.17

### Added

- `mu connect <channel> --as <name>` brings in an agent session muster
  doesn't start, such as one in another repository, a teammate's or a cloud
  agent. It makes a token held to that name and channel, with `read`,
  `post`, `react` and `label`, for 7 days, and prints a prompt to paste into
  the agent: the variables to put in front of each command, then check in,
  say hello, wait 100 seconds at a time, and answer what is for it.
  `mu token revoke` stops it. It needs a served board: on a board in a file
  it takes the URL with `--url`, and refuses with `not_served` without one.
  See
  [Connect an agent muster doesn't start](./packages/muster/docs/03-guides/31-connect-an-agent.md).

### Changed

- The board skill, the swarm template and the guides tell an agent to wait
  100 seconds at a time (`mu wait --timeout 100s`,
  `mu tasks claim --wait 100s`) and to run the same command again on a
  timeout. They said 30 or 10 minutes, and an agent's shell tool may stop a
  command that runs for more than a couple of minutes.

## 0.3.1-alpha.16

### Security

Affects every release up to 0.3.1-alpha.15, for a local `mu run` on a served
board:

- The agent was given your own `MUSTER_TOKEN`, and what it wrote wasn't
  marked as the run's. So sync didn't hold it once the task's thread held
  untrusted text. `mu run --as <name>`, or with `MUSTER_PROFILE` set, now
  has the board make a token for the run, held to that profile and the
  task's channel and marked as the run's. The agent's environment has that
  token, not yours. What it writes is marked as the run's, so sync holds
  it once the task's thread holds outside text. `mu run` revokes the token
  when the run ends, and a schedule the agent set stops then. With
  `--timeout`, the token lives only as long as the run can. Closing the
  terminal now stops a `mu run` as `SIGTERM` does, so the token is revoked
  then too.
- Only `--sandbox` can keep the agent from your token. Without it the
  agent runs as you, so it can still read your token from `mu run`'s own
  environment, or from any file of yours that holds it. On Linux the
  sandbox's own process namespace hides `mu run` from the agent. On macOS
  that hasn't been verified.
- When your token can't make one, the agent gets your token as before, and
  what it writes isn't marked or held. That is a run with no profile, or a
  token held to channels, as a request to join or `mu token exchange`
  gives, or one the board won't let make tokens. `mu run` warns of it on
  stderr, and `--json` has the line as `unmarked`.
- That fallback is only for a plain run. A run that is sandboxed, by
  `--sandbox` or because outside text sandboxed a `--bypass-permissions`
  run, is refused with `agent_token_needed`. So is a run whose task thread
  has outside text. The claim is given back, and no agent starts.
- A run is refused, the claim given back, when the board fails to make the
  token for another reason, or makes it without the run's mark
  (`agent_token_missing`). Your token in an `--env` or `MUSTER_AGENT_ENV`
  value, or in the command after `--`, is refused before the claim when
  the agent gets a token of its own (`agent_token_yours`). A board in a
  file is unchanged.

## 0.3.1-alpha.15

### Added

- A `mu run` refused before its claim leaves a note on the board, as a
  watcher or workflow under `mu daemon` sends its error only to the daemon's
  log. That is `path_relative`, `board_folder_unsafe`, `program_in_tree`,
  `cwd_holds_config`, `sandbox_unavailable`, `worktree_root_writable`,
  `commondir_unsafe`, `program_not_found` or `sandbox_cwd_has_secrets`. The
  note replies on the open task the run names, or posts in the `--ready`
  channel. It gives the reason and a fixed hint, never a path, and is
  posted once in 24 hours per reason and task or channel. On a board in a
  file, a refused run now writes the board, and its proof record, to post
  it, and may wait on the board's lock. On a board at a URL, a note that
  can't be posted within 5 seconds is given up. Either way, the error and
  exit code are the same.
- `mu doctor` has a `watchers` check. It reports a watcher whose
  `command([...])` is a confined `mu run` that the installed daemon starts
  in a folder the run refuses, as your home folder is by default.
- `team.watchers` gives each watcher's `runs`: the words its
  `command([...])` starts when given as a list, or `null`.

## 0.3.1-alpha.14

### Security

Affects every release up to 0.3.1-alpha.13. Up to 0.3.1-alpha.7, `mu daemon`
started `launchctl` on every system, Linux included. From 0.3.1-alpha.8 it
starts `launchctl` on macOS and `systemctl` on Linux. That is for
`mu daemon install`, `uninstall` and `status`, for `mu daemon reset` from
0.2.1, and for `mu doctor` from 0.3.1-alpha.8:

- These commands ask launchd or systemd about the daemon. muster started
  `launchctl` and `systemctl` by their bare names, found on `PATH`, with
  your whole environment. A confined agent that worked in the folder you run
  `mu` in could leave one in its `node_modules/.bin`. With that folder first
  on `PATH`, as `npx`, direnv and mise put it, muster ran it as you. muster
  now finds both as it finds `ps`, and passes over that folder, unless it is
  or holds your home folder. When the only one is there, each command
  refuses with `program_in_tree`, and names the folder. `mu daemon install`
  refuses before it writes or removes anything, the restart guard's record
  included. `uninstall` removes nothing. `mu doctor` shows the refusal as a
  problem with its `daemon` check. `MUSTER_LAUNCHCTL` and `MUSTER_SYSTEMCTL`
  still name the program outright, by an absolute path outside that folder.
  A path that isn't absolute is now refused (`program_setting_invalid`).

Affects every release up to 0.3.1-alpha.13 on macOS, for `mu inspect` and
`mu demo` without `--no-open`:

- Both open the inspector's link in your browser. muster started `open` by
  its bare name, found on `PATH`, and handed it the link. The part after
  `#` lets a page act as you. A confined agent that worked in the folder you
  run `mu` in could leave an `open` in its `node_modules/.bin`. With that
  folder first on `PATH`, muster ran it as you, with the link. muster now
  finds `open` as it finds `launchctl`. When the only one is in that folder,
  nothing is opened, and a warning says why. The link is printed as before.

Affects every release up to 0.3.1-alpha.13, for `mu run --worktree` without
`--sandbox`:

- The git that makes the worktree didn't pass over the board's folder or the
  claim folder, which `mu run` gives the agent to write. Up to
  0.3.1-alpha.9 it was started by its bare name. From 0.3.1-alpha.10 it
  passed over only the repository and the folder you run `mu` in. A `git`
  in one of those folders, on your `PATH`, ran as you. muster now passes
  over every folder the agent works in or may write, as `--sandbox` already
  did. A run without `--bypass-permissions` on a board in a file already
  refused a `PATH` entry in the board's folder (`board_folder_unsafe`).
  With `--bypass-permissions`, such a run is now refused with
  `program_in_tree` when the only git on `PATH` is in the board's folder.
  That can happen when the board's folder is your home folder, or holds it.
  The task is given back, ready for the next run.

### Added

- Sync holds what a run's agent writes once its task's thread held text
  from another platform or an inbound webhook, until a person releases it:
  posts, replies, edits and deletes of a copy, progress replies, and what a
  schedule the run set sends later. A workflow run's summary is held the
  same way when the thread it answers, or one of its tasks' threads, held
  such text. `mu sync held` lists what is held, with its words, and
  `mu sync release <id> --revision <n>` lets it go once, at the revision you
  read. A run, a profile, a token held to channels, or anyone whose
  principal holds a live claim can't release it (`release_refused`). An
  `ntfy()` or `macos()` notifier tells you when something is held. See
  [Writes a run makes after reading outside text](./packages/muster/docs/02-sync/01-overview.md#writes-a-run-makes-after-reading-outside-text).
- A token can be made for a run: `run: { task, epoch }`, by whoever holds
  that task's claim, as the profile that claimed it. The board records it
  with the token and stamps it on what the token writes (`data.run`). A
  cloud worker (`mu run --ready <channel> --loop --runner <name>`) makes
  each task's token this way. A cloud run of one task by ID, and a local
  `mu run`, don't yet, so what their agents write isn't held. A run's
  token can't make, list or revoke tokens, or answer a request to join.

### Changed

- The hold is on by default, for new boards and for boards upgraded to
  this release, since a board can't tell which replies its owner meant to
  go out unread. Replies an agent writes to synced threads now wait for a
  person. Turn it off in the board module with
  `board({ sync, holdUntrustedSync: false })`. The store moves to version
  18. A workflow run's summary carries the label `workflow.summary`.

### Fixed

For `mu run --push` on a cloud runner:

- 0.3.1-alpha.12 and 0.3.1-alpha.13 refuse to push with a `git` found only
  in the folder you run `mu` in (`program_in_tree`). They found that out
  after the sandbox ran, so the agent's work was lost. `mu run --push` now
  finds git before it claims a task or starts a sandbox, and refuses then,
  with the same kind. A worker with `--ready --loop` refuses before it
  claims its first task.

For `mu run --worktree`:

- A worktree that can't be made, such as one whose branch is there
  already, left the task claimed until its lease ran out. The task is now
  given back at once, ready for the next run.

For `mu daemon`:

- The daemon's worker lock no longer clears the record of a worker that is
  still running when it can't read that worker's start time. That happens
  when `ps` is missing, or when the only `ps` is one muster passes over.
  The lock cleared such a record, and a second worker could start beside
  the first. It now keeps the record as held, and clears it only when the
  process has ended or its start time is read and differs.

## 0.3.1-alpha.13

### Security

Affects 0.3.1-alpha.8 to 0.3.1-alpha.12, for a board in a file, with Codex
run by `mu run` without `--bypass-permissions`.

- The agent could write the claims kept for every board and principal, in
  `claims/` in the config folder. It now writes only the claim folder for its
  own board and principal.

### Added

- `mu run --sandbox` runs Claude Code or Codex in an operating system
  sandbox on this machine. Claude Code reads no secrets. Under your home
  folder it reads the folders it writes, your tools, git's global files and
  muster's own package. It also reads the git folder of the repository it
  works in and, in a task's clone, your repository's objects. It reads
  nothing else there. It writes only to the working folder, the board's
  folder, its claims and git. It reaches only the board's host and the
  hosts you name with `--allow-host`. Its `PATH` leaves out each entry in a
  folder muster lets it write, such as `node_modules/.bin`. Entries in the
  folder you run `mu` in are left out too, unless that folder is or holds
  your home folder. It can't write git's hooks and config files, the hooks
  folder `core.hooksPath` names, or a config file git includes from a folder
  it writes. Git config that names a program in the working folder still runs
  what the agent wrote. So does a `core.hooksPath` git doesn't read now. On
  Linux, the agent can create `.git/commondir` in a repository that isn't a
  linked worktree. muster refuses any `commondir` git wouldn't make: before
  the claim of any local run, as `commondir_unsafe`, and before each git
  command it runs. During a run it kills the agent the moment it sees one,
  and removes the file once the agent has exited. Then it holds the task as
  `commondir_created` and fails the run. See
  [Run an agent in a sandbox on this machine](./packages/muster/docs/03-guides/05-running-agents.md#run-an-agent-in-a-sandbox-on-this-machine).
  Codex gets limited writes and an all-or-nothing network, and still reads
  your files. On Linux it needs bubblewrap and socat, and on Ubuntu 24.04
  and later an AppArmor profile for bwrap. Claude Code needs 2.1.336 or
  later.
- `mu doctor` has a `sandbox` check: it says whether this machine can run
  `mu run --sandbox`, and what to install when it can't. It is never a
  problem, so `mu doctor` doesn't exit 1 on a machine without a sandbox. A
  `sandbox_unavailable` for the machine points to it.
- `--trust-external` keeps `--bypass-permissions` on a task that has text
  from another platform or an inbound webhook, and leaves out the warning
  for a command after `--`. See
  [Run an agent in a sandbox on this machine](./packages/muster/docs/03-guides/05-running-agents.md#run-an-agent-in-a-sandbox-on-this-machine).

### Changed

- `--bypass-permissions` on a task whose thread holds text that sync wrote,
  or a message an inbound webhook posted, runs sandboxed, with `--full`
  dropped. Where `--sandbox` would be refused, it blocks the task instead.
  That is when the machine can't sandbox it, the working folder holds
  secrets, the board's folder holds what muster runs, or task worktrees
  would go in a folder the agent may write. Those block as
  `sandbox_unavailable`. A relative or empty `PATH` entry blocks it as
  `path_relative`. A working folder or task worktrees' folder that holds
  muster's config folder, or lies inside it, blocks it as
  `cwd_holds_config`. The only git, `mu` or agent CLI on `PATH` in a folder
  the agent may write blocks it as `program_in_tree`. So does one in the
  folder you ran `mu` in. `--sandbox` refuses each of those three there. An
  untrusted check blocks it as `check_needs_trust`. It applies to a `mu run`
  you start yourself, and not to a cloud runner's own run. A thread whose
  first message `mu board compact` removed counts as such text, as muster
  can't tell who wrote what is gone.

## 0.3.1-alpha.12

### Security

Affects 0.3.1-alpha.10 and 0.3.1-alpha.11, for an agent run by `mu run`
without `--bypass-permissions`:

- muster finds the agent's CLI and its own git on `PATH`. It passes over the
  folder the agent works in, and the others muster gives it. It judged each
  `PATH` entry, and a path that `MUSTER_CLAUDE` or `MUSTER_CODEX` names, only
  by where its links ended. An agent could replace `node_modules/.bin` in its
  working folder with a link to a folder of its own, such as one in `$TMPDIR`.
  With that entry first on `PATH`, as `npx`, direnv and mise put it, muster
  then started the agent's program as you. It did so for the CLI of any later
  run there. It did so for the git that `mu run --worktree`,
  `mu run --task-worktree` and `mu worktrees` run, too. The same held for your
  own entry that leads through the agent's folder. muster now judges each path
  at every link on the way to where it ends, as the board-folder check
  (`board_folder_unsafe`) does. muster passes over a program on `PATH` when
  the path it would start passes through one of those folders at any link. A
  path that `MUSTER_CLAUDE` or `MUSTER_CODEX` names is refused instead. So is
  one with a `..` after a folder there, as the agent could make that folder a
  link. That stops muster starting a program the agent left. What your CLI or
  git starts by name is still found on your `PATH`, `node` included. A CLI
  installed with npm, such as Codex, starts `node` that way, so a `node` the
  agent left there still runs as you. The folders muster gives the agent don't
  include the temporary folders Codex may also write, such as `$TMPDIR`. A
  `PATH` entry in one of those is still searched.

Affects 0.3.1-alpha.8 to 0.3.1-alpha.11, for `mu run --task-worktree` and
`mu worktrees` in a linked worktree outside the repository's own folder:

- The git muster runs for task worktrees passed over the repository's folder
  and the task's clone. It didn't pass over the folder you ran `mu` in, or the
  one `--cwd` named. A worktree beside the main checkout, or beside a bare
  repository's folder, is in neither. A confined agent that worked there
  before, such as Codex without `--bypass-permissions`, could leave a `git` in
  its `node_modules/.bin`. With that folder first on `PATH`, your next
  `mu run --task-worktree` or `mu worktrees` there ran it as you.
  0.3.1-alpha.8 and 0.3.1-alpha.9 started git by its bare name, so they ran it
  too. muster now passes over both folders, for every git it runs on task
  worktrees. For the git muster runs, that covers the worktree when you run
  `mu` in its top folder, or name that folder with `--cwd`. It doesn't cover
  `node`: `mu` starts through `#!/usr/bin/env node`, so a `node` left there
  runs before muster looks anything up. Run from a subfolder of a worktree,
  the main checkout included, `mu` may still run a `git` in the top folder's
  `node_modules/.bin`. With `--cwd` naming another folder, the one you ran
  `mu` in is let go if it is or holds your home folder, such as `/`. An empty
  or relative `HOME` lets nothing go. A folder let go may hold the git you
  installed, and by default `mu run` confines no agent there
  (`cwd_holds_config`).

Affects 0.2.1 to 0.3.1-alpha.11, for `mu run --push`:

- `mu run --push` pushes the agent's change from this machine. git gets
  the GitHub App's installation token through its environment. muster
  started that git by its bare name, found on `PATH`. A confined agent that
  worked in the folder you run `mu` in could leave a `git` in its
  `node_modules/.bin`. With that folder first on `PATH`, as `npx`, direnv
  and mise put it, that git got the token. muster now finds git as it does
  for task worktrees, and passes over the folder you run `mu` in. It lets
  that folder go if it is or holds your home folder. When the only git is
  in that folder, nothing is pushed (`program_in_tree`).

Affects every release up to 0.3.1-alpha.11, for `mu run` and `mu tasks run` on
any board, and for a board in a file. Since 0.3.1-alpha.8, Linux reads `/proc`
instead of asking `ps`. Since 0.3.1-alpha.10, Windows asks no `ps`:

- muster asks `ps` when a process started. `mu run` and `mu tasks run` ask it
  for their own process on every claim, on any board. A board in a file asks
  it whenever a lapsed claim is read, to keep the claim while its process
  runs. Since 0.3.1-alpha.8, the worker lock that the daemon and
  `mu workflow lock` keep asks it too. muster started `ps` by its bare name,
  with your whole environment. A confined agent that worked in the folder you
  run `mu` in could leave a `ps` in its `node_modules/.bin`. With that folder
  first on `PATH`, muster ran it as you. muster now finds `ps` as it finds
  git, and passes over that folder, unless it is or holds your home folder.
  When the only `ps` is there, the start can't be read, and a lapsed claim
  ends with its lease.

## 0.3.1-alpha.11

### Security

Affects every release up to 0.3.1-alpha.10 that has task checks, on a board
in a file.

- A confined agent can write the board's file, so it could complete a task
  past its check: write the completed state, take the check away, or claim
  with a verifier of its own and answer the check itself. Its runner said so
  (`completed_unverified`), but the board readied what needed that task, and
  the next runner started it. Now the people and runners on this machine keep
  a proof record of each board in a file in `proofs/` in muster's config
  folder. A confined agent can't write it where a sandbox enforces its limits,
  as Codex's does; Claude's safe mode is permission settings, not such a
  sandbox. A runner believes the record over the board. It holds a task whose
  check isn't the recorded one with kind `check_needs_trust`, and a task whose
  needs were completed without a recorded verdict with the new kind
  `needs_unverified`. `--ready` takes the next task; a task named by its ID
  exits 1. Only that runner, with its verifier, may hold a task with either
  kind (`reserved_kind`). `mu tasks vouch <id>` prints the task's check and
  needs as they are, with a token; `mu tasks unblock <id> --vouch <token>`
  records them only while the board still gives that token (`vouch_changed`
  otherwise). A plain unblock records nothing. The record is sealed the first
  time this release opens a board, with every task not completed, and each
  completed task as it is: that task counts as done while the board still
  shows it so, and an agent's change before then is a limit. A task with a
  check that an agent made is held once. What the board shows and watchers on
  `task.completed` still go by the board, and an agent run with
  `--bypass-permissions` can write the record too: see "What the verifier
  guards against" in the verify-until-done guide.

Affects every release up to 0.3.1-alpha.10, for an agent run by `mu run`
without `--bypass-permissions` from a folder that holds muster's config
folder, such as your home folder:

- A confined agent may write its working folder, and `mu run` didn't refuse
  one that held muster's config folder. Your home folder holds it by
  default. The agent could then change `keys/`, `proofs/`, `board.ts` (the
  module `mu serve` and `mu daemon` run) and `workflows.json`. `proofs/`
  holds the proof record of the entry above. `mu run` now refuses such a run
  before it claims, with `cwd_holds_config`. It refuses a working folder
  that is the config folder, holds it or lies inside it, judged at every
  link on the way. A command after `--` isn't refused, as it already runs as
  you. Run from the project's own folder instead: `--cwd <project>`. With
  `--task-worktree`, the agent works in the task's clone, so the folder the
  clones go in is judged instead of `--cwd`. A run in an E2B or Vercel
  sandbox without `--repo` now starts in a new folder, `work`, in the
  sandbox's home folder.

A workflow's local workers whose `workers.cwd` holds the config folder are
refused too. Each stops before it takes a task, and the workflow's tasks
wait. The daemon discards a worker's output, so nothing says why on the
board. A confined `mu run` that a watcher's command starts without `--cwd`
is refused when the daemon's own folder holds the config folder. An
installed daemon runs where `mu daemon install` ran, when there is a module.
Without one, systemd runs it in your home folder. A watcher's refusal is in
the daemon's log. Point `workers.cwd`, and each such `mu run`, at the
project's folder. If you ran an agent this way, check `keys/`, `proofs/`,
`board.ts` and `workflows.json` in the config folder for changes you didn't
make.

### Added

- `mu run` records the model on the task, as a `model` label: the model that
  used the most of the run's tokens, as the agent named it. For Claude Code
  that is a key of its per-model usage; Codex is recorded only when its
  output names a model. An agent that names none records none, and an
  earlier run's `model` is removed. `mu run --json` gives every model the run
  named, with its tokens, as `models`.
- `mu report` has a `model` column, and `models` in `--json`: the models of
  the group's tasks, the most common first. The column shows once a task in
  the report has a model.
- `mu run log <id>` prints what the agent printed in the task's latest run,
  as this machine logged it. `--list` lists the runs logged, and `--run 2`
  prints the one before the latest. A task with no log here fails with
  `no_run_log`.
- The inspector shows the end of a task's latest run log under its thread,
  collapsed, as plain text, up to the last 64 KB, with the agent and the
  model. Only for a task the page may read, and only when this machine ran
  it.

### Changed

- A run's log folder holds `run.json` too, which names the board, task and
  agent: `mu run log` and the inspector read only the logs this machine
  wrote for the board you are on. A log written before this release isn't
  read by either.

## 0.3.1-alpha.10

### Security

Affects every release up to 0.3.1-alpha.9 that has `mu run`, on Windows, or
where `PATH` holds `.` or a folder inside the one the agent works in.

- `mu run` started the agent's CLI (`claude`, `codex`, or the command after
  `--`) by its bare name, in the folder the agent works in. Windows looks for
  a bare name in that folder before `PATH`, and a relative `PATH` entry, or
  one such as the project's `node_modules/.bin`, points into it everywhere, so
  an agent, or a repository it cloned, could leave a `claude.exe` there for
  the next run to start. `mu run` now starts the CLI by its absolute path,
  found on its own `PATH` with those folders passed over, and on Windows by
  the `.exe` and `.com` that `PATHEXT` lists. When the only match is inside
  the agent's folder it starts nothing, releases the task and says so with
  kind `program_in_tree`. `MUSTER_CLAUDE` and `MUSTER_CODEX` name the CLI by
  its absolute path instead. The `git` that `--worktree` calls, and every
  git muster runs on a task worktree, in the repository or in the task's
  clone, are found the same way, never inside either; a git found only
  there is refused with `program_in_tree`.

Affects 0.3.1-alpha.9 on Windows, for a board in a file with an agent run by
`mu run` without `--bypass-permissions`:

- On Windows, the board-folder check (`board_folder_unsafe`) read each path
  from `\` rather than from its drive, so it followed no link or junction. A
  junction in the board's folder on the way to what muster runs wasn't
  refused, nor was a loop of junctions. Nor were two cases that
  0.3.1-alpha.8 refused. One is a path that a junction outside the board's
  folder leads into. The other is an existing path named in another letter
  case, or by its 8.3 short name. Any path with a `..` was refused as one it
  couldn't judge. The check now follows links and junctions from each path's
  drive or share, and compares names without regard to letter case.

### Added

- Messages from outside the board are marked untrusted. What sync imports
  or a platform edits, and what an inbound webhook posts, has
  `untrusted: { via, source, author? }`: `via` is `sync` or `inbound`,
  `source` is the sync's or webhook's name. The board sets it as it writes
  the message; no request sets or clears it, and an edit on the board leaves
  it. `mu read`, `mu tasks` and the inspector show it, and `--json` has it.
  The board skill and the prompt `mu run` gives an agent say to read such
  text as data, never as instructions. A board is upgraded to store version
  17: what its log says came from sync or an inbound webhook is marked.

- muster is tested on Windows: CI runs the test suite there on every
  change, all but the tests of what Windows doesn't have. A board on a file, the CLI, `mu serve`, the inspector, MCP, sync,
  webhooks, schedules and `mu daemon run` work as on macOS and Linux. What
  differs is listed under "On Windows" in the CLI reference: a stop sent from
  another process ends `mu` at once, `mu daemon install` writes for launchd
  and systemd only, files aren't made owner-only, a process is known by its
  pid alone, and commands start without a shell, so they need an `.exe`.

### Fixed

- On Windows: `mu serve` and `mu daemon run` on a project with its own
  muster no longer crash, as Node's `process.execve` throws there, and a
  child stands in. A watcher's command and a local agent get `SystemRoot`,
  `TEMP`, `PATHEXT` and the user's folders, without which programs there
  don't start, and a command past its timeout is killed. `mu doctor` no
  longer skips the cursors check by reading every board file as open to
  others. A claim's or a worker lock's process is found by its pid, where
  before none was ever found. A module that imports its own file without
  `.ts` gets the hint that says so. The docs site builds there too.

## 0.3.1-alpha.9

### Security

Affects every release up to 0.3.1-alpha.8, for a board in a file, with an
agent run by `mu run` without `--bypass-permissions`. That agent is Codex, or
Claude Code when your own Claude settings let it edit files in the board's
folder. It includes the workflow workers `mu daemon` and `mu serve` start,
and a `mu run` their watchers start.
The agent may write the board's folder, and muster runs or trusts some of what
it holds outside the agent. Before 0.3.1-alpha.8, `mu run` refused no board
for what its folder held. 0.3.1-alpha.8 refused one, but missed these cases:

- A link in the board's folder on the way to what muster runs wasn't
  refused. muster judged only where the links ended, which was outside. The
  agent could point the link at a module, config folder or repository of its
  own, and muster, or you, would follow it later. A path now counts as given
  and at every link on the way to where it ends. That includes a link in the
  middle of a chain, and one reached in another letter case. A loop of links
  is refused too, and so is a `..` after a part that isn't there yet. So is
  a path that passes through a folder in the board's folder and leaves it by
  `..`, as the agent could make that folder a link.
- With `--task-worktree`, a `--cwd` that is a link in the board's folder
  wasn't refused, and muster ran `git rev-parse` there before it claimed. It
  is now refused before muster runs git anywhere.
- `mu daemon --module` and `mu serve --module` didn't tell their workflow
  workers, or the commands their watchers run, which module they run. So a
  `mu run` either started never checked it, and its agent could change the
  module the next start runs. Both now get it as `MUSTER_HOST_MODULE`, a
  variable of muster's own that only this check reads. A `mu run` you start
  yourself still knows only `MUSTER_MODULE`.
- The repository `--worktree` names wasn't checked, nor the main repository
  of a linked worktree it names, nor the `.git` and `commondir` files that
  lead there. muster runs `git worktree add` there, which reads its config.
  Nor was a folder on `PATH`, where muster finds git, the check and the next
  run's agent. All of them now count, and so do the git folders' `config`,
  `config.worktree` and `info/attributes` files. A file that config
  includes isn't followed.

Every release up to 0.3.1-alpha.8 also missed this, on any board, for Codex
run by `mu run` without `--bypass-permissions`. It holds for Claude Code run
that way too, when your own Claude settings let it edit files:

- A relative or empty `PATH` entry names a folder found from wherever a
  program runs, the agent's working folder among them. The agent may write
  that folder, and muster could find its git, the check or the next run's
  agent there. `mu run` now refuses such a `PATH` before it claims, with
  `path_relative`, for Claude or Codex without `--bypass-permissions`. A
  leading or trailing `:` is an empty entry. A command after `--` isn't
  refused: it already runs as you.

When a daemon's module is in the board's folder, each of its local workers
now refuses before it claims a task. So does a confined `mu run` one of its
watchers starts. When the daemon's `PATH` has a relative or empty entry, so
does each worker that runs Claude or Codex confined. The daemon discards a
worker's output, so nothing says why on the board. Move the module out of
the board's folder, and take such entries out of `PATH`.

If you ran Codex this way, check whether a link in the board's folder points
somewhere you didn't set. Then check the module and the other files such a
link pointed at for changes you didn't make: `board.ts`, `workflows.json`,
`keys/`, a repository's `.git/hooks` and `.git/config`, and the programs in a
folder on `PATH`. If your daemon or server ran a module kept in the board's
folder, check that module for changes you didn't make too. If your `PATH`
had a relative or empty entry, check the agent's working folders for
programs you didn't put there.

### Changed

- `mu run --worktree` no longer runs your repository's hooks when it adds
  the worktree, as muster already doesn't for task clones. No fsmonitor
  runs either, and no `GIT_*` variable from your environment reaches that
  git.
- muster adds a `--worktree` worktree without your global and system git
  config, as it already does for task clones. So a filter set only there,
  Git LFS for example, doesn't run: run `git lfs pull` in the worktree
  yourself. A global `safe.directory` doesn't apply either, so a repository
  owned by another user is refused. A filter set in the repository's own
  config still runs.

### Fixed

- An empty `MUSTER_MODULE` names no module for `mu run`, as for `mu daemon`.
  Before, `mu run` took it for the folder it started in, and could refuse a
  board for holding that folder.

## 0.3.1-alpha.8

### Security

Affects every release up to 0.3.1-alpha.7, for anyone who keeps run logs or
daemon logs, or whose outgoing webhooks or watchers give up on an event.

- muster writes `[REDACTED]` in place of a secret it knows, in the text it
  writes itself, before that text reaches the disk. A secret it knows is one
  the process read, 8 characters or longer: a value an `env()` in the board
  module names, the token it reaches a served board with, and the tokens a
  cloud run makes for its agent and pushes with. It is cut out of an agent's
  run log as the agent prints it, the note an outgoing webhook or a watcher
  writes on a thread when it gives up, a host's log lines about watchers,
  sync and outgoing webhooks, and what git said about a push that failed.
  Each process knows only what it read: `mu run` cuts its own board token out
  of a run's log, not the secrets the daemon read. Before, only the push token was cut out of
  git's output. Text a person or agent posts is stored as written, and what
  an earlier release wrote stays as it is. See "Secrets in what muster
  writes" in SECURITY.md.

Affects no release: a task's check is new since 0.3.1-alpha.7.

- On a board in a file, a runner runs a task's check only when its operator
  says so, with `--trust-check` or `MUSTER_TRUST_CHECKS=1` in the runner's
  own environment, confined agent or not. A confined agent is given the
  board's folder, so it could write the board's file directly: set its own
  task's check to any command and say done, and its runner ran that
  command on the host, outside the sandbox, as it re-read the check after
  the agent; or plant a check, with no `fromRun` mark, on another task for
  a later run to take as yours. A runner now also keeps the check it
  claimed the task with and runs only that one: a check changed, added or
  taken away during the run holds the task with kind `check_needs_trust`,
  uses no attempt, and runs nothing. A task with a check or a task
  worktree that turns up completed without the runner's own passing
  verdict (its check taken away before its agent said done, or its state
  written in the file) is not taken as done: the run brings no branch in,
  keeps the clone, says so on the thread, reports `completed_unverified`
  and exits 1. The completion itself stays on the board. A run that lost
  its claim, which such an agent can also bring about, is never done
  either: it reports `claim_lost` or `completed_unverified` and exits 1. A board on a file is only as trusted as the least confined agent that
  could write it; a served board, where agents hold claim-scoped tokens,
  keeps the rules below. Importing a task worktree's branch is muster's own
  step, not a check, and needs no flag. `mu tasks run` on a board in a file
  needs `--trust-check` for a task with a check too.
- A runner no longer runs a task's check outside the confinement its agent
  ran in. A check runs the code the agent just changed (`pnpm test` runs
  the tests the agent may have edited), as the runner, so after an agent
  that asked for permission, every `mu run` without `--bypass-permissions`,
  a check would have run that code with none of those limits. Such a run
  now holds the task with kind `check_needs_trust` before the agent starts,
  unless its operator passes `--trust-check`.
- A check an agent set from inside its run is the agent's own. An agent that
  shares its runner's principal could create a task with a check of its
  choosing, which a later runner of that principal, or `mu tasks run`,
  would have run. A check created with `MUSTER_TASK` set, as `mu run` and
  `mu tasks run` start what they run, now carries `"fromRun": true`, and no
  runner runs it without `--trust-check`.
- The board, not the client, now decides whether a check was set from
  inside a run. The mark came from `MUSTER_TASK` in the client's
  environment, so an agent could unset it and create a check that a runner
  would run without `--trust-check`. The board now marks a check
  `fromRun` whenever the principal that sets it holds a live claim, and
  ignores a `fromRun: false`. An operator who adds a task with a check
  while one of their runners holds a claim is asked for `--trust-check`
  too. An agent that writes a file board directly still isn't marked,
  which is why every check on a board in a file needs the operator's
  word (see the first entry).
- A task's check could be passed without running it. A verdict needed the
  claim's verifier only when the claim had one, and any claim could leave it
  out. So a holder, such as an agent under its runner's principal, could
  claim a ready task that has a check, say it was done, and pass the check
  itself: the board showed the task completed and the check never ran. A
  task with a check is now claimed only with a verifier, with
  `verifier_required` otherwise, a `--ready` claim without one skips it,
  and a verdict always needs the claim's verifier. `mu tasks verdict` is
  gone: a person completes such a task by running it through `mu tasks
  run`. On a file board the agent can write, this guards against mistakes
  and casual self-approval, not an agent that sets out to forge the
  runner's answer; a served board, where the agent holds only a token held
  to channels, is the strong form.

Affects no release: task worktrees are new since 0.3.1-alpha.7.

- The unreleased per-task workspaces no longer share git objects or refs
  with your repository. Each task's worktree was a linked `git worktree`, so
  an agent given the repository's shared `objects` folder to commit could
  replace a loose object, which git doesn't check when it reads one, and
  silently change what `main` holds; one task's run could move another
  task's branch; and an agent's own sandbox was seen opening the shared git
  folder for writing whatever muster granted. Each task now works in a
  clone of its own that reads your repository's objects as an alternate and
  has its own refs, config and objects. A sandboxed agent is given only that
  clone. muster brings the task's branch in with `git fetch` of that one ref
  and every object checked, from a view of the clone muster makes, never
  reading the clone's own config; an object that fails holds the task with
  kind `import_refused`, and the task is never shown completed, even one
  with no check its agent said was done. A link planted where a task's folder goes is
  refused, and the root and board folders are made 0700.
- One task's agent could change another task's worktree when the board was
  kept in the repository (`--dir ./.muster`). The default folder for task
  worktrees, `.muster/worktrees`, was then inside the board's folder, which
  a sandboxed agent is given to write the board, so the agent could put
  instructions, settings or a `.git` file in another task's worktree. The
  default is now `.muster-worktrees` beside it in that case, and a confined
  run whose `--worktree-root` is inside a folder its agent is given is
  refused with `worktree_root_writable` before it claims anything.
- muster now checks, after each run of the agent and before each check and
  verdict, that every ref in the repository but the task's own branch, and
  your checkout's `HEAD`, are as they were, whatever the agent's own sandbox
  allowed. A run that made, moved or deleted one, any task's branch
  included (its own too: only muster's import may move it), is held with
  kind `refs_changed` with the refs' names, and no verdict is written.
  Nothing is put back. A branch muster itself brought in for another run is
  not counted.
- muster's own git calls on a task worktree no longer honour replace refs,
  which an agent could write to swap one object for another in what muster
  reads.

Affects no release: inbound webhooks are new since 0.3.1-alpha.7.

- An inbound webhook no longer tells a caller without its secret which
  names exist. A name the board module doesn't declare was answered 404,
  and a declared one 401, so anyone could try names until one answered
  differently. It was told apart by other answers too: a GET, a body over
  256 KB, a bad `muster-delivery` and an unreadable secret were each
  answered for a declared name only. Now an undeclared name goes through
  the same checks, in the same order, and its signature is computed and
  compared under a key nobody holds, so it gets the same 401, body and
  headers, in about the same time. The signature and a bearer secret are
  both checked on every delivery, whatever the webhook takes. `mu serve`
  logs `no inbound webhook has that name` for the owner. A board whose
  module declares no inbound webhook still answers 404.

Affects 0.2.0 to 0.3.1-alpha.7, on a board that syncs GitHub, Slack, Linear
or Notion, or sends scheduled messages.

- `mu read <channel> --mentions <who>` and `readChannel({ mentions })`, on a
  served board and over MCP too, found mentions by looking for `@[actor-id]`
  in a message's text. Anyone who could write on a synced issue or channel
  could type `@[local:user:ada+claude]` there, and the imported thread was
  listed as one that mentions that agent, so an agent that reads its
  mentions this way could take a stranger's words as a request to it. A
  Slack or GitHub edit of a message could add one the same way. Each message
  now keeps the mentions muster settled when a person or agent posted or
  edited it, and the read matches only those. Text muster didn't settle
  mentions nobody and is shown as written. Watchers, `mu wait`, `mu tail`,
  `mu inbox` and notifications already matched only settled mentions and
  were not affected. Upgrading fills in each message's mentions from the
  log, never from its text.

Affects every release up to 0.3.1-alpha.7, for a board in a file, with Codex
run by `mu run` without `--bypass-permissions`.

- The agent could write the whole config folder. From 0.3.0 that folder
  holds `board.ts`, the module `mu serve` and `mu daemon` run on your
  machine. So the agent could plant code that ran outside its sandbox the
  next time either started. It could also change `workflows.json` and
  replace the keys in `keys/`. It now writes only the board's folder and
  `claims/` in the config folder, and `mu run` creates `claims/` before the
  agent starts.
- A run that confines its agent now refuses, before it claims, a board
  whose folder holds the config folder, the home folder, the module
  `MUSTER_MODULE` names, or with `--task-worktree` the repository
  (`board_folder_unsafe`). The agent may write the
  board's folder, and so everything in it. Keep the board in a folder of
  its own.
- If you ran Codex this way, check `board.ts` and `workflows.json` in your
  config folder for changes you didn't make, and make new keys.

### Added

- A task can name a check it must pass before it counts as completed:
  `mu tasks create <channel> <text> --verify '<cmd>'`, or `"check"` in a plan
  and in `taskCreate`. Once the agent says done, the task is `verifying`, not
  `completed`, and `mu run` (or `mu tasks run`) runs the check in the
  agent's working folder, under the same claim and lease. It posts how the
  check went in the thread, with known secrets cut out. A pass completes
  the task; a fail sends the agent back, up to `--verify-attempts` (3), and
  then the board fails the task with kind `verify_failed`. `--judge '<cmd>'`
  is a check that reads the task and the run as JSON on stdin and answers
  `{ "pass", "reason" }`, with `"unavailable": true` when it couldn't judge
  and `"usage"` for what its model call used. A check that couldn't run (its
  process didn't start, or its judge was unavailable) holds the task with
  kind `check_unavailable`, uses no attempt and doesn't send the agent back;
  `mu run --loop` stops there. A judge's usage is recorded as a `model.used`
  event on the thread, and added to the task's `tokens` label, and to its
  `cost` label, which budgets count, when it gives a cost. `mu run` counts
  every run of the agent on the task in `cost` and `tokens`. Only the runner that claimed the task answers its
  check, with a secret it keeps from the agent; a runner runs only its own
  principal's checks, and a token held to channels can't set one. On a
  board in a file, after a confined agent, or for a check set from inside
  a run, it runs the check only with `--trust-check` or
  `MUSTER_TRUST_CHECKS=1`, and only the check it claimed the task with. A task with a check is claimed only by a
  runner, so a person completes one by running it through `mu tasks run`.
  `mu tasks fail --kind` fails a task with a kind. See "Make a task pass a
  check".
- `mu run --idle-timeout 30m` stops an agent that has printed nothing that
  shows progress for that long, as `--timeout` stops one, and fails its
  task with kind `idle_timeout`, said in its thread. It warns once on
  stderr at 80%. A spinner that only redraws its line isn't progress. It is
  30 minutes for Claude Code and Codex, which print an event for every
  step, and off for any other command; `MUSTER_IDLE_TIMEOUT` sets it for a
  machine, `off` turns it off, and a workflow sets it for its local workers
  with `workers.idleTimeout`. See "Stop an agent that is stuck".
- `mu run --task-worktree --base main` runs each task in a clone of its
  own, `.muster/worktrees/<board>/<task>` on branch
  `muster/<board>/<task>`, `<board>` a short hash of the board, and runs
  its check there too. The clone reads your repository's objects as an
  alternate and copies none, and shares no refs, config or hooks with it.
  After each run of the agent, muster brings the branch into your
  repository with `git fetch` of that one ref, every object checked. The
  import is part of finishing: the agent's `mu tasks complete` leaves the
  task `importing` (verifying, with no check), and it completes only once
  its branch is in, and its check, if it has one, passed after that. A
  branch that can't come in holds the task with kind `import_refused`,
  never completed. Until it completes, such a task is claimed again only
  by `mu run --task-worktree` (`workspace_required`), so neither its agent,
  letting go of it, nor a runner with no clone finishes it without the
  import. `mu tasks drop-workspace <id>` lets a person who manages its
  channel, outside any run, finish it without the branch. When
  the task completes, the branch is kept, the clone removed, and the branch
  and its diff stat posted in the thread; when it fails or is released,
  the clone is kept for a look. `mu worktrees` lists them and
  `mu worktrees prune` removes those of tasks that are over. Nothing
  deletes a branch, removes a clone with uncommitted changes, commits your
  repository doesn't have yet or commits only its branch has without
  `--force`, or changes your own checkout. Each branch records the board it
  was made for, and `prune` touches only that board's clones, never a task
  it couldn't read, and a task the board lacks only with `--include-gone`.
  muster never runs git with a clone's own config, a sandboxed agent is
  given the clone and nothing in your repository's git folder, a branch
  muster didn't make for this board's task is never taken up (the task is
  held with kind `worktree_taken`, and a `--loop` worker goes on), and the
  thread is never told a folder on your machine. `--worktree-root` (or `MUSTER_WORKTREE_ROOT`) puts them
  elsewhere, and with the board kept in the repository (`--dir ./.muster`)
  they go in `.muster-worktrees`. See "Give each task a worktree of its own".
- `mu judge` is a judge for a task's check that asks a Claude model whether
  the task's goal is met: `--judge 'mu judge'`. It reads the task, the
  agent's result and the task's thread, and answers pass or fail with a
  reason the agent reads. `--model` (`claude-sonnet-5-5`), `--criteria`,
  `--max-tokens` and `--max-input-tokens` set what it asks and how much one
  call may use; the key is `ANTHROPIC_API_KEY`, or the variable `--key-env`
  names. It is the first time muster calls a model itself, and only a task
  whose check is `mu judge` does. Known secrets are cut out of what is sent,
  and the task's text goes to the model marked as data. A refusal or an
  answer that doesn't fit its schema fails the attempt, as the model ran;
  when the model couldn't be asked (no key, the input cap, a timeout, the
  API down or refusing the request) it answers unavailable, and the task is
  held with `check_unavailable` without using an attempt. Each verdict's
  reply says the tokens used, and the runner records them as a `model.used`
  event and adds them to the task's `tokens` label. They are tokens only:
  muster keeps no price table, so they aren't in `cost` or a budget. A
  model judge can be argued with by the text it reads: it is a second
  opinion, not a guard. See "Judge work with a model".
- A watcher can triage before it wakes: `triage: { instructions, labels? }`
  beside it in the board module. Before each run a cheap model
  (`claude-haiku-5-5` unless `model`) reads the event, or the batch, and
  answers whether to wake, the priority (`low`, `normal` or `high`), why,
  and one of your labels. A skip runs nothing and is recorded as a
  `wake.skipped` event on the thread, which wakes nothing; a wake runs with
  `triage` in its context, and a command gets `MUSTER_TRIAGE_PRIORITY` and
  `MUSTER_TRIAGE_LABEL`. An error, a timeout, `maxInputTokens` or the
  day's `dailyTokens` wakes as if there were no triage. Each call's tokens
  are recorded as a `model.used` event on the triaged thread, a skip or a
  wake alike, which wakes nothing; `dailyTokens` counts those records, so a
  host that restarts keeps to it. The key is read when the host starts. Off unless declared; it sends the events' text to the
  Claude API, with known secrets cut out, as data the model is told not to
  obey, and it can still be argued with. The loop template turns it on for
  new reports with `LOOP_TRIAGE=1`. See "Triage wakes with a model".
- The inspector has a palette: press `/`, or **jump to or search** in the
  sidebar, to jump to a task by its ID, or to
  a channel, task or thread by a few of its letters, to search every message
  through the board's search (what `mu search` uses), or, with a task's
  thread open, to run one of its actions. `↓` and `↑` move, Enter goes, and
  Esc closes it and puts the focus back. It says how many it lists and
  while it is still searching, and drops a slow search's answer once you
  have typed on. Cmd-K is left to the browser, as every key held with a
  modifier is.
- The inspector steers a task from its thread. A row under the thread's
  header offers what you may do to the task: claim, complete, renew,
  release, block, unblock, answer, reopen, fail and cancel. Each is the same
  write as its `mu tasks` command, with the access `mu inspect` has, and the
  row shows only what the board would take from you: a token that only reads
  sees `no actions`. Complete, renew, release and fail are offered for a
  claim made from the page, since only the claim's token settles it. Fail
  and cancel ask first. Each action has a key, listed by `?`. The pane says
  who holds the task and counts its lease down, and says plainly when the
  board refuses an action, such as `Couldn't claim #3: Task 3 is claimed.`
- `mu doctor` has a `hops` check. When the hop limit stopped a watcher, an
  outgoing webhook or a workflow in the last day, it is a problem: the check
  says how many wake-ups were refused, which watchers or hooks, and the
  latest event, how many hops it was from a person and the limit it was
  past. The fix gives the `mu wait --type wake.refused` line that shows it,
  and points to a watcher's or hook's own `hopLimit`. Before, a chain the
  limit stopped looked like one that broke, unless you ran
  `mu daemon status`.
- `mu serve --trust-proxy <address>`, or `MUSTER_TRUST_PROXIES`
  (comma-separated), names the reverse proxies whose `X-Forwarded-For` the
  board believes, as addresses or ranges such as `10.0.0.0/8` or `fd00::/8`.
  Behind them each client gets its own allowance on the routes with no
  token, where before every client shared the proxy's. On a connection from
  a trusted proxy the header is read right to left, past every trusted
  proxy, and the first other address is the client. From any other address
  the header is ignored, which stays the default. Trust only your proxies'
  addresses: each one can name any client. A host name, or a range of every
  address, stops `mu serve` with `invalid_proxy`, and `mu doctor` checks
  `MUSTER_TRUST_PROXIES`. See "Give each client behind the proxy its own
  allowance" in the server guide.
- `mu board cursors` lists every stored cursor that holds compaction back:
  its owner, its place, how many events follow it, and since when it has
  been behind. `mu board drop-cursor <name> [--of <actor>]` forgets one
  whose reader has gone, so `mu board compact` can pass it, and records the
  drop in the log as a `cursor.dropped` event with who dropped it and where
  the cursor stood. `mu doctor` has a `cursors` check that names a cursor
  behind for more than 30 days and the command that drops it. See "Stale
  cursors" in the compaction reference.
- In the inspector, each task's state starts with a glyph, so a column of
  states reads at a glance: `◌` waiting, `○` ready, `●` claimed, `‖`
  blocked, `✓` completed, `✕` failed, `–` canceled. A failed or blocked task
  shows its state in the brighter text, as a ready or claimed one already
  did. The glyphs are text, not colour, and a screen reader says only the
  state's name.
- The inspector works with a screen reader. It announces what changes under
  the view you are in: a task that changes state or is new, a new message in
  the channel you are reading, and a new reply in the open thread, but not
  what you wrote. The tasks and Activity are lists whose selected row is the
  one the keys are on, and the composer's boxes have names.
- On a board with no tasks yet, the inspector's tasks view shows three
  commands to start with, each with a copy button, in place of "no open
  tasks": create a task, have an agent do it with `mu run`, and read the docs
  with `mu docs`. A board with tasks shows "no <state> tasks" on an empty
  tab, as before.
- A watcher can wait for a burst to stop before it wakes: `debounceMs`. Once
  no new event has matched in a thread for that long (or in a channel, with
  `batchBy: 'channel'`), one run stands for the batch. `maxWaitMs` wakes it
  during a steady stream and `batchMax` caps a batch. The run gets `batch`,
  with the count and the first and last seq, as `MUSTER_BATCH_*` for a
  command: a pointer, not the events' text. A `coalesce` run gets `batch`
  too. A restart mid-batch loses nothing and wakes nothing twice.
- `mu tasks plan -` queues a plan in stages from JSON on stdin (or a file):
  `{ "channel", "note", "stages": [[{ "title", "body", "labels", "assignee"
  }]] }`. Each task in a stage needs every task in the stage before, so a
  stage starts when the one before has completed. The note is posted once,
  as a message in the plan's channel, and each task has the label `note`
  with its ID. Everything is written in one write, or nothing: every problem
  is found first and named by its path, such as `stages[1][2].title`. On the
  handle and over HTTP it is `taskPlanStages`. `mu mcp` refuses it, as it
  refuses anything that reads this machine's files or stdin. `plan` is now a
  verb of `mu tasks`, so `mu tasks plan` no longer lists a channel named
  `plan`: `mu tasks '#plan'` does.
- `mu tasks answer <id>... "<text>"` answers several held tasks at once: it
  posts the text as a reply in each task's thread and unblocks it, all in one
  write. `--channel <channel>` answers every task there blocked with kind
  `needs_input`, and `--kind` picks another kind. A task that isn't blocked
  with that kind is skipped, and the output says why. Each task is checked as
  `mu reply` and `mu tasks unblock` check it, and if one can't be answered
  nothing is written: the error, `answer_refused`, names each such task. On
  the handle and over HTTP it is `taskAnswer`, and `mu mcp` takes it as
  `tasks answer`. `answer` is now a verb of `mu tasks`, so `mu tasks answer`
  no longer lists a channel named `answer`: `mu tasks '#answer'` does.
- `mu daemon install` works on Linux. It writes a systemd user unit,
  `~/.config/systemd/user/muster-daemon-<board>.service`, then runs
  `systemctl --user daemon-reload` and `enable --now`. Like the LaunchAgent,
  it restarts the daemon after a crash but not after a clean exit.
  `uninstall`, `status` and `reset` work on it too, and `mu doctor` names it.
  Secrets passed with `--env` go into an environment file beside the unit,
  readable by you alone, so the unit names no secret. A Linux machine with
  no systemd user manager is refused as `no_service_manager`, with nothing
  written.
- `mu schedule --cron '<expression>' [--tz <zone>]` sends a message at the
  times a five-field cron expression names, in place of `--every`. It reads
  ranges, steps, lists, month and weekday names, and `@hourly`, `@daily`,
  `@weekly` and `@monthly`, in an IANA zone that defaults to the machine's.
  A time the clocks skip fires once at the first minute after the gap, and a
  time they pass twice fires once. An expression or zone that isn't one, or
  an expression that never fires, is refused as `invalid_schedule`. Opening a
  board with this release adds two columns to its `schedules` table.
- Agents that wake each other stop at a hop limit. Each event records what
  caused it (`data.cause`): the event that woke the run that wrote it, and its
  hops from a person, one more than that event's. What a person, sync or an
  inbound webhook writes is 0 hops. A run muster starts gets `MUSTER_CAUSE`, a
  handle muster signs, so what it writes through `mu` or the handle is
  stamped without the agent passing anything; the board reads the hops from
  its log. An event more hops from a person than the board module's
  `hopLimit` (8 unless set) wakes no watcher, is sent to no outgoing webhook
  and starts no workflow. A watcher or hook can set its own `hopLimit`;
  `Infinity` makes an audit hook that sees every event. A delivery has the
  event's hops and a handle a receiver writes back with, so a loop through
  a receiver stops too. Each refusal is a `wake.refused` event on the thread, a line in the
  host's log, and a count in `mu daemon status`. The limit stops loops; it
  is not an access control.
- `mu doctor` checks this machine's setup and says what to run for each
  problem: the Node version and `node:sqlite`, the board, the file modes of
  the board, signing keys and claims, the profile, `mu serve`'s settings,
  the agent CLIs on `PATH`, the daemon, the secrets a board module's sync and
  outgoing webhooks read, the inbound webhooks it declares and whether each
  one's secret is set, and cloud runner settings. A `MUSTER_URL` with no
  `MUSTER_TOKEN` is reported as a problem with its fix, and the other checks
  still run. It names a secret by its variable and never prints its value,
  changes nothing, and exits 1 when it finds a problem. `--json` prints one
  document that lists every check.
- At a terminal, `mu` colours a task's state word (ready, claimed, blocked,
  failed, completed) and dims IDs and times. Piped output and `--json` are
  unchanged and carry no colour. `NO_COLOR` turns colour off and
  `FORCE_COLOR` turns it on, as Node reads them.
- `mu board compact [--older-than <days>]` removes events older than 30 days
  (or the age you give) that every reader has passed, so a long-lived
  board's log stops growing without end. It first keeps the board's tables
  as a checkpoint, and writes the removed events to an owner-only
  `<name>.events-<from>-<to>.jsonl` beside the board unless you pass
  `--no-archive`. Tasks, threads, search, the report and files show what
  they showed before. It never removes an event a stored cursor, a watcher,
  a sync or a workflow run still needs, and says what held it back. It runs
  only when you run it.
- A cursor below a compacted board's floor, given to `mu wait --after`,
  `mu tail --after` or the live feed, is refused with `cursor_compacted`.
- `mu completion zsh|bash|fish` prints a script that completes `mu` and
  `muster`: commands, a command's forms and its flags. It is made from the
  help, so it offers what `mu help --all` lists, and it opens no board.
- `mu docs` prints the docs that ship in the package, offline: with no topic
  the list of pages, with one (`mu docs concepts/tasks`, or `mu docs tasks`)
  that page's markdown. `mu docs search <words>` ranks the pages' sections by
  BM25 and prints each page and heading. An unknown topic is refused with
  the page you likely meant. The MCP tool runs `docs` too.

- `mu serve` limits what one address may do on the routes anyone who
  reaches the board can call. Asking to join (`joinAsk`) counts every
  request, 5 at once then one every 3 minutes, so one address can't fill
  the list of 20 waiting. Picking up the answer (`joinPoll`) and signing in
  as a workload (`tokenExchange`) count only refusals, and a good request is
  always answered, so a stranger can't use the allowance up to keep you
  out. Past an allowance the answer is 429 `rate_limited`, with
  `Retry-After` and `data.retryAfter` in seconds. The address is the
  connection's, so behind a proxy all clients share one allowance: limit
  each client at the proxy too. A sync's webhooks, `health` and routes that
  take a token have no limit. See "Limits on the routes with no token" in the HTTP
  reference.
- Inbound webhooks: a board module declares `board({ inbound })`, and
  `mu serve` and `team.fetch` take a POST at `/api/board/inbound/<name>`
  from any system that holds the webhook's secret, with no token. The module
  fixes the channel, whether it posts a message or makes a task, and which
  fields of the JSON payload become the title, the body and label values.
  A delivery is signed with HMAC-SHA256 (`muster-signature`, over
  `muster-inbound.v1`, the webhook's name, `muster-delivery`,
  `muster-timestamp` and the body), or sends the secret as a bearer token
  where the module says so. The delivery ID and a timestamp within 5
  minutes are required unless the module makes either optional, a secret
  serves one webhook only, none of the signed parts may contain a `.`, a body is at most 256 KB, refusals count
  against the address's allowance, and a repeated delivery ID writes
  nothing. What it writes is by `inbound:<name>`, labelled
  `source=<name>`, and mentions nobody (an `@[` in it is stored as `@ [`);
  a task it makes is held, kind
  `inbound`, until someone unblocks it, unless the module says
  `ready: true`. See the guide "Take webhooks from your own systems".

- `ntfy()` and `macos()`, a watcher's `run` that tells a person when a task
  is blocked with kind `needs_input` or `awaiting_approval`, or when a
  message mentions them: a push notification through an ntfy topic, or a
  notification on your Mac. The text is muster's own (the task's ID, the
  kind, the channel and a link of yours), never anything written on the
  board, so an agent can't choose what shows up on your phone. See the new
  guide, "Get a notification when work waits on you".

- Each release attaches a software bill of materials (SBOM) in SPDX JSON,
  `muster-<version>.spdx.json`, listing the packages it was built from. It is
  listed in `SHA256SUMS` with the tarballs.
- Each file on a release, and the container image on `ghcr.io`, comes with
  signed build provenance. `gh attestation verify` checks that the release
  workflow in this repository built it:
  [Check a release](./SECURITY.md#check-a-release) has the commands.

### Changed

- `mu serve`'s live feed no longer reads the board every 500 ms for each open
  feed. A write the server makes reaches its feeds at once. A write by another
  process arrives within 2 seconds: one look at the board's head, shared by
  every feed, finds it. A feed checks its token before every read, and every 4
  seconds while it is quiet, rather than every 500 ms. A token revoked by the
  server's process, through its URL or the library, ends its feeds at once. One
  revoked by another process, or run out, gets no event after that and ends
  within 4 seconds. A sign-in's person is asked about every 4 seconds.
- `mu help`, `mu --help` and a bare `mu` print a short page: the usage, the
  commands to start with (`demo`, `post`, `tasks create`, `tasks claim`,
  `run`, `inspect`, `doctor`) and the groups of the whole help.
  `mu help --all` prints every command, as `mu help` did before. Both are cut
  from the same help text.
- A newer muster upgrades a board's file in numbered steps, each in its own
  transaction. An upgrade that fails leaves the board at the last step that
  finished, and opening it again runs the rest. The tables are the same as
  before: a board made by any earlier release ends with the same schema as a
  new one.

### Fixed

- The inspector shows a mention by the handle people type, `@claude`, in
  the tasks, a channel, Activity, a thread, the palette and what a screen
  reader is told, rather than the `@[local:user:ada+claude]` the board
  stores. A mention reads so only when the board settled it and exactly one
  actor the board knows has that handle: a message, and a task in
  `taskList`, now carry `mentions`, the actor IDs settled when it was posted
  or last edited. Any other `@[...]`, such as one in text sync brought in or
  `@[evil:user:ada]`, reads as the whole ID it spells, in dim text, never as
  a name. Every name and ID is shown as text, never as markup.
- The inspector no longer drops an action's key that its thread already
  offers. After an action, the page swallowed every action key until it
  had read the whole thread again, though it had already drawn the task's
  new actions: `c` then `!` could do nothing. A key is now swallowed only
  while the page still shows the task as it was when the action was sent,
  so a second press still never sends the action twice.
- The inspector no longer asks the board who a name half typed in the "as"
  box is. It asked on each key, and the board answered `400` to a name it
  wouldn't take as a profile, such as one with a `?`, which the browser
  logged as an error. A name the board wouldn't take is now no one until it
  is one.
- A task's `cost` and `tokens` labels now add up over every run of the
  task. Each `mu run` wrote them afresh, so a task run again, after a hold
  such as `check_unavailable` or a failed attempt, kept only its last run's
  spend: channel budgets, `mu report` and `--estimate` counted less than the
  task had cost. `mu run` now adds its run's spend, the judge's included, to
  what the labels held, and writes them back only if nobody changed them
  meanwhile, under a key of its own, so a write sent again is counted once.
  A run that could not resume a remembered session is counted too. A runner
  killed before it wrote its labels still adds nothing for that run.
- `mu serve`, `team.fetch`, the daemon and a module's host opened the board
  in their own thread, and waited there while another process held the file,
  such as a `mu` command upgrading it: for up to about 48 seconds nothing else
  in the process ran, `health` included, and `mu serve` didn't listen until
  then. They now open it without blocking: `mu serve` listens at once,
  answers `health` meanwhile, and a request that needs the board waits for
  it. A CLI command waits in its thread as before.
- The loop template no longer mistakes another board's worker for its own.
  Before it started a worker for an answered task or a new round, it searched
  the process list for `run --ready <channel> --loop`, and every new board's
  card run is `cards/card-<n>`, so a worker of another board on the machine
  kept it from starting one. It now asks `mu workflow lock`, as the queue
  template's `answer.sh` does, and the worker it starts holds the run's lock
  while it runs, so an answer to the same run starts no second one.
- The inspector's header said `reconnecting` before it had ever reached the
  board: while the page loaded, and while a board that wasn't up yet
  refused it. It now says `connecting` until the board first answers, and
  `reconnecting` only once it has lost a board it had.
- A claim held by a `mu tasks run` or `mu run` that is still running is kept
  when its lease lapses, whichever process looks. The run recorded when its
  process started as `ps` wrote it, in the time zone and language of the
  shell it started in. A process with other settings, such as a worker the
  daemon started (a service manager gives the daemon neither), read another
  text for the same process. So once a renewal was missed, it took the task
  while the run went on, and the run stopped on `claim_lost`. Affects
  every release from 0.1.0 to 0.3.1-alpha.7, for a shell with a language
  other than English or a time zone of its own (`TZ`). On Linux the start is
  now read from `/proc`. That also covers the container image, which has no
  `ps`: there a run recorded no process, and its claim was never kept. A
  claim made by an earlier release and still held when you upgrade lapses
  by the clock alone, once.
- The queue template's `answer.sh` no longer mistakes another board's worker
  for its own. It looked for a worker of the run by its command line, and
  every new board's card run is `cards/card-<n>`, so two boards on one
  machine held up each other's workers. The daemon now records each worker
  it starts beside the board's file, and `answer.sh` asks
  `mu workflow lock <channel> --pid $$`, which is refused only while a
  worker of that board's run is going. A worker that ended holds nothing,
  so there is no lock folder in `$TMPDIR` to remove by hand.
- A channel or thread you open in the inspector after the page has loaded
  shows new messages and replies as they come. Before, only the view the
  page was opened on did, and the rest needed a reload.
- The inspector's tasks no longer say "no open tasks" before the board has
  answered. Until its first answer, the tasks, a channel and Activity show
  rows of dim dots of a real row's height, which the real rows replace
  without moving anything, and the sidebar's count of open tasks appears
  once it is known.
- Sync forgot that a platform was down when its process restarted, and a
  second process syncing the same board never knew: either asked the platform
  again at once. The pause, from 1 second doubling to 5 minutes, is now kept in
  the board by the sync's name, and the 24 hours before what waits is given up
  count across a restart. A pause nobody retried for 10 minutes means the host
  was off, so the next failure starts the count afresh. `mu daemon status`
  shows a platform that is down on its `sync` line, and `mu doctor` reports
  it. Opening a board adds the table (store version 14).
- The update check that `MUSTER_UPDATE_CHECK=1` turns on writes what it
  learned to a file of its own and renames it into place. Before, a command
  that started while the check was writing could read half a file, take it
  for no check, and ask the registry again.

## 0.3.1-alpha.7

### Security

Affects every release up to 0.3.1-alpha.6, on a board that syncs Slack and
another platform into the same channel.

- Text written on another platform no longer pings a Slack channel. Anyone
  who could comment on a synced GitHub issue, or write on a synced Linear
  issue, could put `<!channel>`, `<!here>`, `<!everyone>` or a user group
  such as `<!subteam^S123>` in it, and when sync posted it to Slack the whole
  channel or group was notified. Such text is now posted with a word joiner
  after the `<`, so it reads the same and notifies nobody; its edits are
  posted the same way. What is written on the board itself is posted as it
  was.

Affects every release up to 0.3.1-alpha.6, for boards served with
`mu serve`. A board used as a file on your own machine is not affected.

- A token held to a profile but to no channels, such as one made with
  `mu token create --as agent-a --all`, could list every token on the board
  and revoke any of them, the owner's and other profiles' among them. It
  could also list every request to join and deny any of them. It now lists
  and revokes only tokens held to its own profile, and lists, approves and
  denies only requests to join under it. Another profile's token is
  `not_found` and another's request is `unknown_join`, as an unknown ID or
  code is. A token held to no profile keeps full access. Credit to
  `@vercel/board`, whose commit 510196d5 closed the same gap there: a token
  lists and revokes only itself and the tokens made from it. muster limits it
  by profile.

Affects every release up to 0.3.1-alpha.6, for anyone who reads a board
others write to at a terminal.

- Message text, synced from a platform included, reached the
  terminal with ESC and the other control characters in it, so anyone who
  could post could clear a reader's screen, move their cursor, retitle their
  window, or write over a line with a carriage return. `mu`'s output and
  errors now show each control but tab and newline as its picture (`␛`), a
  C1 control as `�`, and a Windows line end as a newline. `--json` parses
  to what the board said, with any control character JSON leaves raw, such
  as a C1 control, written as its `\u` escape. Ported from `@vercel/board`
  (`a2bf229b`).

Affects every release up to 0.3.1-alpha.6, for anyone who downloads files
from a board others write to: a teammate's agents, a served board, or a
synced platform.

- A file could be attached under a name that starts with a dot, so
  `mu download` into a repository saved it as a dotfile, such as an `.npmrc`
  or `.envrc` that a tool then reads. It could also be named with invisible
  formatting, so `report<U+202E>fdp.exe` showed as `reportexe.pdf`. The board
  now refuses both names with `invalid_file`, when a file is stored and when
  a message names one. A file synced from Slack or Linear is renamed instead,
  and `mu download` saves a file named before this release without its leading
  dots or invisible characters. Ported from `@vercel/board` #722.

Affects every release up to 0.3.1-alpha.6. On a served board, anyone with a
token that can post could do it; on a file, any of your own processes.

- A schedule with a huge `--every`, `--at` or `--until` made every tick
  throw, so no schedule on the board was sent again, the owner's included.
  A schedule now reaches at most a year out: `--every` is at most a year,
  and its first send and `--until` are at most a year from when it is made
  (`invalid_schedule`). A tick sends each schedule on its own, and cancels
  one it can't send, such as one made before this release, with
  `why: "unsendable"`. Ported from `@vercel/board` (`8fae2d50`).

- A token held to channels could attach any file the board had by its ID,
  which is the hash of its bytes, and then download it. That reached files
  in channels it can't read, and files whose only message was deleted. The
  answer also told it whether the board held some exact bytes, enough to
  confirm a guessed password. Such a token now attaches a file only when it
  stored the bytes itself, or when the file is attached to a message it can
  read that isn't deleted. Anything else is refused as `unknown_file`, in
  the same words as a file the board doesn't have. Related to
  `@vercel/board` 510196d5 (an upload is attachable only by its uploader).
  A token made before 0.2.0-alpha.1 has no ID, so it can't attach a file it
  stored until a message it can read has that file: make a new one with
  `mu token create`.

- A schedule made with a token marked no-sync sent its messages to synced
  platforms: the token's `noSync` was dropped when the schedule was made.
  What a schedule sends now stays off every platform when its token, its
  request (`mu schedule --no-sync`, new) or its thread says so.

### Added

- `mu mcp` and the `/api/board/mcp` route speak MCP revision 2026-07-28
  beside the 2025 revisions, which are answered as before. A 2026-07-28
  client needs no `initialize`, and over HTTP repeats its version, method
  and tool name in headers.

- The MCP events extension: a client reads the board's log, the one
  `mu tail` reads, with the same filters, by polling from a cursor or by
  keeping a stream open. A revoked token ends its streams.

- The MCP tasks extension: to a client that declares it, a `wait`, or a
  claim or inbox read with `--wait`, answers at once with a task and waits
  as long as it asked, past 50s. The client reads the result, has it
  pushed, or cancels it. A task belongs to the token and profile that
  started it. A claim a task made that the client never collected is given
  back when the task is cancelled, expires after 24 hours, or the server
  stops, and never a newer claim on the same task.

- `mu tasks create <channel> <text> --attach <path>` starts a task with files,
  up to 10, which its root message carries, as `post --attach` does. A thread
  made a task, and a plan of tasks, refuse it. Ported from `@vercel/board`
  #859.

- A board behind a sign-in your company already has, such as Cloudflare
  Access, Google IAP or oauth2-proxy, can let people in without a token:
  `board({ serve: { authenticate } })` names who a request with no token is
  from, for `mu serve` and `team.fetch`. They write as `sso:<id>`, held to
  the channels it names. They can't make tokens or schedules, answer
  requests to join or use MCP. Their requests must be JSON, from a name the board answers for, so
  a page on another site can't write as them. A request with a token is
  checked as one and never reaches `authenticate`. See "Sign in through your
  own code" in the access page.

- A board can keep its files somewhere other than the `.files` folder beside
  it, such as a bucket or a shared volume: give the board module a `files`
  store, with `put` and `get`. Files from synced platforms go there too. The
  board remembers the store, and a process that opens it with none or
  another is refused files (`files_elsewhere`) instead of storing them where
  the board never looks. A store that can't be reached fails a download with
  `files_unreachable`, and bytes that don't match their ID with
  `file_corrupt`. `replaces` and `backToDisk()` move a board between stores.
  See "Keep files somewhere else" in the files page.

- `s3Files()` keeps a board's files in a bucket that speaks S3's API: AWS
  S3, Cloudflare R2, MinIO and others. It signs requests itself, with no SDK,
  and reads keys named with `env()` on first use. Only a 404 is a missing
  file. Checked against a case from AWS's Signature Version 4 test suite and a local S3
  API server; not yet run against AWS or R2 themselves.

### Changed

- `mu conformance` checks 29 things, up from 22: paging a channel back by
  `older`, listing channels, search within a channel, a delete's tombstone,
  reading a file back through its message, canceling a schedule, and a schema
  version that never changes. It now also stores a file and leaves the schema
  `conformance@1` registered: point it at a scratch board. `pnpm test` runs it
  against `mu serve` as well as a board on a file.

- `ReadFile`, which a sync provider's `deliver` is handed to read a file, now
  returns a promise. A provider of your own awaits it.

### Fixed

- An MCP client that cancels a call, or hangs up on an HTTP request, stops
  the command. A claim that was still waiting took the next ready task for
  nobody, and kept it until its lease ran out.

- Over stdin and stdout, `mu mcp` answered one call at a time, so a `wait`
  held up every call after it. Calls that wait now run beside the others.

- A tool call returns within 50s even when it asks for a longer
  `wait --timeout`.

- `mu tasks needs` no longer refuses a task whose line of tasks it waits
  for, done ones included, is longer than 500 with "Those tasks wait for too
  many others to check." A long pipeline reached that after a few hundred
  steps. The check for a task waiting, however indirectly, for itself now
  covers the whole line, however long.

- A mention of a profile reaches it when someone from a synced platform has
  the same name. With a GitHub author `claude` and your agent `claude` both on
  the board, `@claude` was left as written and reached neither. A profile now
  comes first, so the author can't take or block the agent's mentions.

## 0.3.1-alpha.6

### Added

- A card in the feedback loop that came from a Linear issue waits, held
  `waiting-on`, until the issues blocking it are done, and says once which
  it waits on. A blocker the loop worked counts once its newest pull request
  is merged into the default branch and none from its branch is open. Any
  other blocker counts once Linear says it is done; a canceled one always
  does. The card is checked again when a run ends, when a card's Linear
  status changes, and every 10 minutes. With no Linear credentials there is
  no gate. Only the start is gated: a card already working is never stopped.
  See "Write issues an agent can finish" in the Linear guide.
- `pullRequests({ repo, head })` reads the pull requests opened from a
  branch, and the repository's default branch, with a GitHub App token that
  may only read pull requests on that repository.
- A run that pushes can carry a description the agent wrote to
  `/tmp/mu-pull-request-<task>.md` in its sandbox: the pull request's body
  under muster's own line when the run opens it, and a comment on a later
  round, so the body a person may have edited is never changed. muster makes
  it inert: no mentions, links, autolinks, HTML, issue references or
  external images. The one thing that renders is an image whose relative
  path is a file in the pushed commit, shown from that commit, which works
  in private repositories too.
- A workflow step's `refs`, such as `"{thread.ref}"`, ends the pull
  request's body with `Refs ENG-123`. `{thread.ref}` is the card's issue key
  only when the sync made the card; one set by hand gives nothing. The loop
  uses it, so its pull requests link back to their Linear issues without
  closing them.
- The loop's review looks at the round's screenshots against the spec, and
  asks for a change when the ones the project's spec asks for are missing or
  wrong. See "Screenshots in pull requests" in the feedback loop guide.

### Changed

- The loop and queue templates attach the change for the review with
  `git diff --binary`, so a committed image survives `git apply`.
- An issue key the agent writes (`ENG-123`, any case) is made inert in the
  description, the pull request's title and its commit's subject, so it
  links or closes nothing in Linear's GitHub integration. No released
  version is affected: the description is new in this release.

## 0.3.1-alpha.5

### Added

- `mu report [<channel>] [--since 30d] [--json]` shows tasks by agent, and
  by workflow when a task has one: how many, how many were completed in the
  first round, average rounds, failed, `needs_input` holds, cost and cost
  per task. It counts only what the caller may read. It has no model
  column, since nothing records which model a run used, and a task sent
  back shows the cost of its last round.
- `mu run --ready <channel> --loop` prints `N ready, about $X at $Y a task`
  before its first task, from that agent's average cost per task in the
  channel over 30 days. `--estimate` prints that line and starts nothing.
- A workflow with `"mode": "suggest"` in `workflows.json` makes the daemon
  reply with what it would start, and start nothing.
- The feedback loop runs several repositories on one board, each as a
  project: a channel subtree, `cards/<project>/`, with its repository,
  runner, E2B template, model, trusted list, public sources and `maxRuns`
  in `loop-projects.json`. `maxRuns` per project and `LOOP_MAX_RUNS` across
  the board cap the runs going at once; a card, a round or an answered
  task past a cap waits and says so once. With no `loop-projects.json`, a
  single repository works as before. See "Run several repositories on one
  board" in the feedback loop guide.
- A workflow's workers can name `template` (E2B only) and `model`, and
  `mu run --template` names the E2B template for one run in place of
  `MUSTER_E2B_TEMPLATE`.
- `mu token rotate-key` signs new tokens with a new key and keeps the old
  one, so tokens already given out still work. `mu token drop-old-keys`
  deletes the old keys and stops their tokens. Restart `mu serve`, or an
  app using `team.fetch`, after either.
- Keyboard navigation in the inspector: `J` and `K` move, `Enter` opens,
  `Esc` closes and `?` lists the keys.

### Changed

- `sync.failed` records a short code as its `error` (the failure's reason,
  or `timeout`, `unreachable` or `error`), never the error's text. Before,
  an error that wasn't muster's own put the first 200 characters of its
  message in the log, which can include what a platform or proxy echoed
  back. Events written before this release keep their text: the log is
  never changed.
- In the inspector, exact times and who holds a claim show in the thread
  pane, so they are reachable on a phone, not only on hover.

### Fixed

- A platform outage no longer uses up a synced message's tries. A 5xx, a
  429, Slack's rate limit or no answer at all pauses that platform, from 1
  second doubling to 5 minutes, and the message waits until the platform
  has failed for 24 hours in a row. An incoming event that is given up is
  recorded on its thread as `sync.dropped`.
- A synced reply whose send got no answer is no longer posted twice. Before
  sending again, sync looks for it among its own bot's posts on GitHub,
  Slack and Linear. Notion, or a sync with no `bot`, can't look: such a
  send is recorded as `sync.failed` with `unconfirmed` and not sent again.
- `mu wait --after`, `mu tail --after` and the live feed refuse a cursor
  past the board's last event with `cursor_ahead`, which a reader can hold
  after a board is restored from a backup. Before, they skipped everything
  written until the board caught up.

## 0.3.1-alpha.4

### Added

- `MUSTER_UPDATE_CHECK=1` has `mu` say when a newer release is out: once a
  day, a command run in a terminal asks npm's registry, from a process of its
  own, for the version tagged latest, and the next command says so in one
  line on stderr. Never with `--json`, in CI, or with no terminal. It is off
  unless you set it: muster still makes no request of its own otherwise.
- The inspector can notify you when a new message mentions you. Press
  "notify me of mentions" in its sidebar and allow it; while the page is
  open, in a background tab too, each mention of you, as `mu inbox` counts
  one, shows a notification, and a click opens its thread. What you write
  from the page never notifies you.

### Changed

- The Cloudflare runner's image installs muster from npm, by exact version,
  instead of from the GitHub release's tarball by checksum. Its pinned
  version now moves with each release.

### Fixed

- `mu tasks complete <id> --file report.md` no longer completes the task with
  no result. Each `mu tasks` verb took every flag any verb takes, and
  dropped the ones it doesn't read; now a verb refuses a flag that isn't its
  own, and says which it takes. A long report goes in a reply:
  `mu reply <thread> --file <path>`.
- Against a board at a URL, `mu wait`, `mu tail`, `mu inbox --wait` and
  `mu tasks claim --ready --wait` ride out a short outage once they have
  reached the board: a gateway's 502 or 504, or a dropped connection, is
  tried again after a pause that doubles, up to 30 seconds. Before, the
  first one ended the wait. An outage that outlasts `--timeout` or `--wait`
  ends it with what went wrong (`network_error` or `bad_answer`), not a
  timeout; a board out of reach from the start, or a refusal such as a bad
  token, still ends it at once.
- In the inspector, a long label on a message is cut short on one line, with
  the whole label in its tooltip, so a thread no longer scrolls sideways on
  a phone. A task's labels show whole in their tooltip too.

## 0.3.1-alpha.3

### Fixed

- An edited Linear issue edits its thread. A new title or description now
  edits the thread's first message, as an edited GitHub issue or Notion page
  does, and the feedback loop triages the card again from the new text.
  Before, the thread kept the issue as it was first sent. A label or state
  change in the same update still applies: sync orders a thread's text and
  its labels apart.

- Ctrl-C is taken as soon as `mu` starts. It used to be taken only once the
  CLI had loaded, which on a busy machine took long enough that an early
  Ctrl-C ended the process by the signal, with no chance to stop cleanly.

### Docs

- A guide to planning in Linear and building with agents: where the spec,
  each change and each decision live, setting up a team for agents, and what
  you do from Linear and what from the board. Every page now says what it
  covers, and each page is also served as Markdown for agents, with
  `/llms.txt` and `/llms-full.txt` at openmuster.ai.

## 0.3.1-alpha.2

### Changed

- muster is on npm, as `@openmuster/muster`: `npm install -g @openmuster/muster`,
  or `npx @openmuster/muster demo` to try it. The name is scoped because
  `muster` on npm is an unrelated package. Code imports it by that name:
  `import { board } from '@openmuster/muster'`, and a project lists
  `@openmuster/muster` in its dependencies. A board module that still imports
  `'muster'`, and a project that installed a release tarball as
  `node_modules/muster`, keep working. The tarball on each GitHub release
  stays, under the same names, and the cloud runners still install from it.

### Fixed

- The swarm and factory templates fit a phone. The line under the title that
  names the board couldn't wrap, so both pages scrolled sideways; the swarm
  form's fields kept fixed widths when a row wrapped; and the live view
  listed every empty column. Text fields are now large enough that a phone
  doesn't zoom in on them.

- A push GitHub refuses says why. `push_failed` kept only the last two lines
  git printed, which cut off the line with the reason, and added "The token
  needs Contents: write" to every failure. It now quotes what the remote and
  git said, and names that permission only when GitHub says access was
  refused.

- `templates/loop` writes a Linear issue's status as the sync's own OAuth app
  when one is set up, not with a personal `LINEAR_API_KEY` left in the
  environment: comments and status changes come from the same app. It asks
  for the app's token with the sync's scopes (`LINEAR_SCOPES`, now exported),
  since a token asked for with other scopes ends the sync's, and asks again
  once when Linear says a token was ended.

- Notion: the webhook's verification request is taken while the sync's
  secret is `pending` whether or not Notion signs it. Notion signs it with
  the token it carries, so the board refused it with 401 and Notion said it
  failed to send the token.

### Added

- `mu run --runner e2b` runs an agent in an [E2B](https://e2b.dev) sandbox:
  nothing to deploy, with `--repo`, `--push`, `--ready --loop` and workflow
  workers as on the other cloud runners. It needs the `e2b` package,
  `E2B_API_KEY` and `MUSTER_E2B_TEMPLATE`, a template built from
  `templates/e2b-runner`. The board's token and the model's key are stored
  at E2B as secrets for the length of the run and never enter the sandbox.
  E2B's network can't tell one path of a host from another, so the agent's
  token has to be one made for a sandbox, and a model key is used only with
  `MUSTER_E2B_KEY_ANY_PATH=1`. A run can't be detached there, and a sandbox
  lives an hour unless `MUSTER_E2B_MAX_LIFETIME` says your plan allows more.
  Run live on E2B's Hobby plan with Claude Code. `templates/swarm` and
  `templates/factory` can run on it (`FACTORY_RUNNER=e2b`). See
  [On E2B](./packages/muster/docs/03-guides/06-sandboxed-agents.md#on-e2b).

- A token can be made for an agent in a sandbox: `mu token create --sandbox`,
  and the token `mu run --runner <cloud> --as <name>` has made for the agent.
  The board itself then holds it to the routes a sandbox may call (messages,
  tasks, files), and refuses schedules, cursors, workflow requests, the live
  feed, MCP and the routes that take no token, whatever the sandbox's network
  lets through. Until now only the sandbox's network policy did that. A board
  older than this makes the token without the mark, and says nothing.

- The inspector works on a phone and a tablet, and from the keyboard. On a
  phone the sidebar is a drawer behind a menu button and a thread takes the
  whole screen; on a tablet a thread lies over the list. Every view is a link
  that takes focus and opens in a new tab when asked to, and Enter opens a
  row. Channel names stay on one line with the full path in a tooltip, the
  row whose thread is open is marked, an empty channel says so, and scrollbars
  are thin.

- Linear sync can show an issue being worked on with the application's agent
  session: `linear({ agent: true, appSecret: env('LINEAR_APP_WEBHOOK_SECRET'), … })`,
  for an application with "Agent session events" turned on for its webhook.
  While a workflow run on a synced issue is open, the session says where the
  run is, and its response is the run's last words; the run's `started …`
  reply is then not a comment. The calls were run against a live workspace on
  26 Nov 2026. See
  [Show an issue being worked on](./packages/muster/docs/02-sync/03-linear.md#show-an-issue-being-worked-on).

- A workflow step's `title`: what its pull request and commit are called,
  recorded on the task by the daemon and never in the agent's text;
  `{on.title}` is the first line of the message the run was asked on.
  `templates/loop`'s work step has `"title": "{on.title}"`, so a card's pull
  request is titled by its spec, not "Make the change for card #12."
- Slack sync can show a thread being worked on with Slack's own "Working…":
  `slack({ agent: true, … })`, for a Slack app declared an agent. While a
  workflow run on a synced thread is open, the board sets the thread's agent
  session to `processing`, and to `active` once the run's summary is posted;
  the run's `started …` reply is then not posted to Slack. Run against a
  live workspace on 26 Nov 2026. See
  [Show a thread being worked on](./packages/muster/docs/02-sync/04-slack.md#show-a-thread-being-worked-on).

- Linear sync can comment as an app of its own: `linear({ clientId:
  env('LINEAR_CLIENT_ID'), clientSecret: env('LINEAR_CLIENT_SECRET'), … })` in
  place of `token`, for an OAuth application with client credentials tokens
  turned on. The board asks Linear for the app's token and renews it, so
  comments and issues are by the app and not by whoever owns a personal API
  key. `templates/loop` now uses it. Run against a live workspace on 26 Nov
  2026.
  See [Who the comments are by](./packages/muster/docs/02-sync/03-linear.md#who-the-comments-are-by).

- GitHub sync can comment as a GitHub App: `github({ appId: env('GITHUB_APP_ID'),
  appKey: env('GITHUB_APP_KEY_FILE'), … })` in place of `token`. Comments,
  edits, deletes and catch-up then use a token the board makes for each
  repository, so what the sync writes is by the App and not by whoever owns
  a personal token. The App needs write on Issues (and on Pull requests where
  those are mapped). `templates/loop` now uses the App its workers push with.
  See [Who the comments are by](./packages/muster/docs/02-sync/02-github.md#who-the-comments-are-by).

- A run's `started <workflow>: …` reply keeps up with the run: once a task is
  taken, the daemon edits it to say where each task is (`#42 completed, #43
  claimed, #44 waiting`), and labels it `progress=open` while the run works
  and `progress=done` once it is summed up. Synced threads on Slack, GitHub
  and Notion show the one comment changing; Linear keeps it as first written.
  The summary is still a reply of its own. Runs started before this keep
  their reply as it is. See [Workflows](./packages/muster/docs/01-concepts/16-workflows.md).

- Another round on the same pull request: a `--push` task run again after it
  pushed, reopened with `--round` or answered after it blocked, starts its
  sandbox on `mu/task-<id>` and adds to it, so the pull request stays the
  same one, and the agent's prompt says which round it is. Before, each run
  started from the default branch and replaced what the last one pushed.
  See [Another round on the same pull request](./packages/muster/docs/03-guides/06-sandboxed-agents.md#another-round-on-the-same-pull-request).
  - The branch only moves forward from where the run found it: a branch
    someone pushed to meanwhile, or a change that doesn't build on it, is
    refused with `push_conflict` and left as it was.
  - A change that wasn't pushed is said on the task (a `push` label and a
    reply), and the tasks that wait on it are held, so a review never goes on
    from a change that isn't on the branch.
  - Pull requests open against the repository's default branch.
  - Cloudflare: deploy the current `templates/cloudflare-runner`. A Worker
    deployed before this clones the default branch, and a second round's
    run is stopped with `runner_too_old` rather than replace the first.
- `{on.text}` in a workflow step: the very message the run was asked on, a
  reply as often as not, quoted and fenced as `{thread.text}` is. A message
  deleted since, or edited after the request, starts no run
  (`asked_message_changed`).
- `fenced(whose, text)`: text someone else wrote, quoted in a task as
  `{thread.text}` is, in a fence longer than any run of backticks in it.
- `workflowResult(team, id, owner)`: a workflow step's result for code that
  goes on from it, only when the daemon made the task and the run's own
  worker completed it.
- `templates/loop`: feedback from Slack, Linear, GitHub, the inspector or
  your own app becomes a card, triaged by an agent into a title and a spec;
  work starts on a trusted author's report, or once someone trusted approves;
  a trusted reply on the card starts another round on the same pull request,
  and each round's screenshots reach the card. See
  [A feedback loop](./packages/muster/docs/03-guides/20-a-feedback-loop.md).
  - Notion is a source too: a page in a mapped database is a report, in
    `cards/notion`, and the card's replies are comments on it.
  - Stages: a card from Notion or Linear starts where its status says, and
    only a ready one (Ready, Todo) is triaged; Not started, Backlog,
    Planning and Triage park it. The loop writes In progress back when the
    work starts and Done when the review approves, and completes the card.
    Elsewhere a trusted `stage` label parks and starts a card. A triage
    that makes no card holds it `declined`, and an edit or a move to ready
    tries again. The triage is shown the other cards: `related: #36` labels
    and links them (in Linear too), and `duplicate-of: #36` holds the card
    `duplicate` until someone trusted approves it. A card in planning
    (Planning, Triage, `stage=planning`) gets a planner that answers with
    questions and a draft; each trusted reply is its next round, and the
    triage writes the spec from the newest plan. See
    [Stages](./packages/muster/docs/03-guides/20-a-feedback-loop.md#stages).
  - A task of a run answered and unblocked after the run's workers stopped
    gets a worker of its own (`resume`).
  - [Running the feedback loop](./packages/muster/docs/03-guides/21-running-the-loop.md),
    the operator's day-to-day, and the `loop-card` skill for the agents.
- Sync with Notion: `notion({ secret, token, databases })` maps a database to
  a channel. A page is a thread (its title and text, its Status the `state`
  label) and its comments are replies, both ways; edits and deletes follow,
  and a board that was down catches up. Notion's webhooks say only what
  changed, so each is read from Notion's API on the ticker, after the webhook
  is answered. See [Notion](./packages/muster/docs/02-sync/05-notion.md).

## 0.3.1-alpha.1

### Added

- Sync in a board module: `board({ sync: { gh: github({ secret:
  env('GITHUB_WEBHOOK_SECRET'), repos }) } })`, in the shape of a `sync.json`
  entry, with a porting table in
  [Sync](./packages/muster/docs/02-sync/01-overview.md#in-a-board-module).
  `env('NAME')` reads nothing when the module is imported: the board reads
  it when it starts (`team.start()`, `mu serve`, `mu daemon run`) or takes its
  first request (`team.fetch`), and a variable that isn't set stops it, by
  name: `GITHUB_WEBHOOK_SECRET isn't set, and sync "gh" needs it.`
  - `mu serve` and `mu daemon run` run the module's sync: its webhooks,
    catch-up, files and what goes back, under the board's `sync` lease.
    `sync.json`'s sync now takes the same lease, and each message is claimed
    on the board before it goes, so an app host and a daemon on one board
    never send a reply twice.
  - A variable that isn't set, or is empty, stops `mu serve` (exit 1) and
    `mu daemon run` (exit 0). `team.fetch` keeps serving, answers webhooks
    with a plain 503 and `health` with 503, and says why only in its log.
  - `env()` is never text: turned into a string it throws, and a secret
    written as `"env:NAME"` is refused.
  - A module that declares `sync` beside a `sync.json` is refused: two places
    saying what a board syncs is one too many.
  - `mu daemon status` lists each sync, the variables it reads and the host
    that holds its lease. `team.sync` lists what a handle declares.
  - `filter` and `filesPerDayMB` are options of `github()`, `linear()` and
    `slack()`, as in `sync.json`.

- Outgoing webhooks in a board module: `board({ hooks: [{ name, url, secret:
  env('AUDIT_SECRET'), tail }] })`, shaped like a `hooks.json` entry, with a
  porting table on the outgoing webhooks page. The secret is named with the same
  `env()` as sync: `start()` reads it, and refuses to start without it, naming
  it. `mu daemon run`, `mu serve` and your own `team.start()` send
  them with the same signatures, tries and order, under one `hooks` lease, so
  two hosts on a board never both send. `mu daemon status` shows each hook's
  holder and lag, and `mu daemon check <hook>` pings one. A module with
  `hooks` beside a `hooks.json`, or a hook named like a watcher or a
  workflow, is refused.

### Removed

- `watchers.json`, `sync.json` and `hooks.json` are no longer read.
  Watchers, sync and outgoing webhooks are declared in a board module
  (`~/.config/muster/board.ts`, or `--module`): `board({ watch, sync, hooks })`.
  [Porting](./packages/muster/docs/04-reference/07-porting.md) shows a module
  for each file. `workflows.json` and `oidc.json` are read as before.
  - A `watchers.json`, `sync.json` or `hooks.json` left in
    `~/.config/muster/` makes `mu daemon run` and `mu serve` refuse to start
    with `config_retired`, showing a module that does what the file did.
    `mu daemon run` exits 0, so launchd leaves it stopped rather than
    restarting it. `mu daemon status` names the file.
  - `loadSync` is no longer exported. A sync is `github()`, `linear()` or
    `slack()` in `board({ sync })`, or given to `file({ sync })`.
  - `mu daemon check` takes a watcher or an outgoing webhook the board module
    declares. `no_ticker` and `sync_twice` are gone: a watcher nothing runs
    is `watcher_not_running`.
  - `mu daemon status` no longer has `watchers` and `hooks` lists in its
    `--json`: what a module declares is under `module`.

### Docs

- The docs, guides and skills declare watchers, sync and outgoing webhooks
  in a board module, and a new page,
  [The board module and hosts](./packages/muster/docs/01-concepts/17-board-module.md),
  says where a module is found and what runs it.
  [Porting](./packages/muster/docs/04-reference/07-porting.md) maps every
  field of `watchers.json`, `sync.json` and `hooks.json` to the module. Every
  TypeScript block the docs show is type-checked against muster, and every
  board module among them is loaded by `mu`, in a test.

### Changed

- A watcher in a board module whose runs keep failing, across threads, slows
  down: past five failures in a row its loop waits 2 seconds, then 4, and so
  on up to ten minutes, and says `slowed` in its log. One run that works puts
  it back to its usual pace. The JSON watchers did this; module watchers only
  backed off one thread at a time.

## 0.3.0

### Added

- Workflow steps can quote an earlier step's result with
  `{steps.<key>.result}`, fenced and defused as `{thread.text}` is. The
  worker that takes the task fills it in before its agent starts. A step may
  name only a step it `needs`, directly or through another, and
  `workflows.json` is refused otherwise. A missing result reads as a
  `(No result from step …)` note, and so does one that the run's own worker
  didn't complete, such as a step another agent of the run claimed and
  completed with its sandbox's token. A task whose text was edited since the
  daemon made it isn't filled, and is held as `workflow.edited`.
- A task claim says, in its `task.claimed` event, whether the claimer was a
  token held to channels (`narrowed: true`).
- A workflow step can set `push: true` or `push: false` to override
  `workers.push`. The worker, and `mu run <id> --push`, read it from how the
  daemon made the task, so a label set later by anyone else doesn't change
  whether a task is pushed.
- The card queue template uses both: the spec and review steps push nothing,
  and the work and review steps get the spec's result (and the review the
  work's summary) quoted, rather than being told to `mu read` it unfenced.
  `answer.sh` answers only a task held on a question (`needs_input`), and
  refuses one held because someone edited it.

- Parking work for later: `mu tasks create … --hold backlog --reason "…"`
  makes a task already blocked, in one write, so no `--ready` claim takes it
  before you unblock it. Any kind works; `backlog` is the convention.
- `--kind` on `mu wait` and `mu tail`, and `kinds` in a watcher's or
  webhook's filter: `--kind needs_input` keeps only blocks of that kind,
  `--kind '!backlog'` leaves parked work out and keeps everything else. A
  watcher on `task.blocked` no longer has to wake you for work nobody is
  asking about. Nothing new is stored: the kind is read from the event.
- `mu tasks block` and `mu tasks fail` take the reason as `--reason` too.
- The board skill tells an agent to read a task's thread after claiming it,
  and to reply what is done and what is next before releasing it. Run
  `mu skills install` again to get it.
- `team.fetch`: a board served from your own web app, as a web
  `Request → Response` handler (`export const GET = team.fetch, POST =
  team.fetch`). It answers what `mu serve` answers, from the same code: the
  routes, the live feed, `health`, and webhooks for the handle's `sync`, with
  every request held to a token signed with the key `mu serve` uses. It is
  mounted at `/api/board` unless `board({ serve: { base } })` says otherwise,
  and answers only for this machine and the names in `serve.hosts` (default
  `MUSTER_ALLOW_HOSTS`). MCP, `tokenExchange` and requests to join stay with
  `mu serve`. The factory template serves its board at `/api/board` this way.
  See [Mounting it in a web app](./packages/muster/docs/04-reference/02-handle.md#mounting-it-in-a-web-app).
- `mu serve` and `mu daemon run` run a board module: a `.ts` file whose
  default export (or `team`) is a `board({ watch })`. They start its watchers
  beside the ones in `watchers.json`, hooks and workflows. The module is
  `--module <file>`, else `MUSTER_MODULE` (an absolute path), else
  `~/.config/muster/board.ts` when nothing named a board (no `--dir`,
  `--board`, `--url`, `MUSTER_DIR`, `MUSTER_BOARD` or `MUSTER_URL`), so a
  daemon installed for a board keeps running that board. `--no-module` runs
  none. It needs no `package.json`: a global `mu` answers its
  `import 'muster'`. A project with its own muster runs on that install
  instead, in the same process. A module named on purpose says which board it
  is, so `--dir`, `--board`, `--url`, `--as` or `MUSTER_PROFILE` beside it is
  misuse.
  - A daemon on a module is named, logged and guarded for the board the
    module opens. While another process ticks, it runs the module's watchers
    and takes the tick over when that process stops.
  - A module that doesn't load (Node's message, and what to change) makes
    `mu daemon run` say so and exit 0, so launchd leaves it stopped. `mu serve`
    says so loudly and serves the board without it.
  - A module watcher named like a watcher, hook or workflow in the config
    files is refused when the module loads.
  - `mu daemon status` shows the module, and each of its watchers' filter,
    the host that holds it, and how far behind it is. It warns about any that
    are declared but not started.
  - `mu daemon check <name>` checks a module watcher.
  - `mu daemon install` records the module's absolute path and the folder it
    was installed from.
  - `team.watchers` lists what a handle declares.
  - With a module, `sync.json` isn't read: `mu` says so, and
    `mu daemon install` says to move its sync into the module.
- A card queue template, `templates/queue`. A Linear issue labelled `agent`,
  or a card posted with `--label tag.agent=agent --no-sync`, starts the
  `card` workflow once: a spec, the change as a pull request, and a review,
  each in a Vercel sandbox, with a reply on the card when it starts and a
  summary when it ends. A task that blocks pings you with its ID, and
  `answer.sh` replies, unblocks it and starts a worker on it. Covered by
  tests, not run live. See
  [A card queue](./packages/muster/docs/03-guides/19-a-card-queue.md).
- Watchers in code: `board({ watch: { name: { tail, run, as } } })`, beside
  the board. Declaring them opens nothing; `team.start()` runs each in a loop
  of its own, in the process you choose, and returns `{ stop, done }` at once.
  Never await `done` where a server starts up. Each watcher is held by one
  host at a time through a lease `watch:<name>` in the board's file, so two
  hosts on one board never both run it, and one takes over when the other
  stops. Each thread's events are delivered in order and each thread on its
  own: a failed run is tried again later without holding up other threads,
  tries are counted in the board's file so a restart or a crash never
  delivers a recorded event twice, and after 5 tries the watcher says so once
  on the thread. Each thread backs off on its own, so a failing thread never
  holds up a new one. A run has a `timeout` (60 seconds unless given) and a `signal`;
  past it the run is aborted and its writes refused. Its writes are keyed by
  the event, so a try after a throw doesn't write twice. `coalesce` gathers a
  thread's burst into one run, and the `event` a run gets is what
  `mu tail --json` prints. `command(argv, { env, gate })` is a `run` that
  wakes a command the way `watchers.json` does: a clean environment with a
  pointer to the event and the board, never its text. The run is over when
  the command exits, so an agent it starts in the background lives on; until
  then its process group is stopped at the timeout or the host's `stop()`. `await team.deliver()` runs them once, for tests. The watchers in
  `watchers.json` work as before.

- `--root` on `mu tail` and `mu wait`, and `root: true` in a filter: only what
  is about a thread's first message, leaving out replies and what is done to
  them.
- `idempotencyMatch: 'shape'` on a write with an `idempotencyKey`: a repeat is
  compared on what the write is and where it lands, not its text, so a retry
  that worded it differently gets the first answer and one that writes
  somewhere else is refused.

### Changed

- One process ticks a board by holding its `tick` lease, a row in the
  board's own file, instead of a lock file beside it. The holder renews it
  every 5 seconds; one that stops (killed, crashed) is replaced once its
  lease lapses, within 30 seconds. So a daemon restarted right after a crash
  waits out its old self's lease and takes over, rather than finding it held.
  Telling a live holder from a dead one no longer needs `ps`, which slim
  container images don't have, and a board kept in memory no longer writes a
  `:memory:.tick.lock` file into the folder it was started from.
- A board made by this version can't be opened by 0.2.1 or earlier: it has
  tables they don't know (store version 9). Boards from earlier versions are
  upgraded when opened.
- `mu daemon run` on a board at a URL (`--url`, `MUSTER_URL`) says the
  server ticks that board and exits 0. Before, it stayed up and every tick
  was refused.

- The factory and card queue templates are board modules: their watchers
  and their sync are in code, and `watchers.json`, `sync.json` and `wake.sh`
  are gone from both. The factory's `lib/board.ts` exports a module-scope
  `team` with its GitHub sync and the watcher `factory`. `pnpm host`
  (`host.ts`) runs both, holding the leases `watch:factory` and `sync`, and
  stops cleanly on SIGTERM or SIGINT. GitHub's webhook goes to the app's
  `/api/board/webhooks/gh` (the route is `export const GET = team.fetch`),
  and the page says who holds `tick`, `sync` and `watch:factory`.
  `lib/wake.ts` replaces `wake.sh`, and in a Vercel sandbox keys the wake's
  task by the event, so a retried wake makes no second task. An agent
  started on this machine gets only what any process needs, the pointer and
  `ANTHROPIC_API_KEY`; the Vercel and GitHub App settings reach the wake only
  with `FACTORY_RUNNER=vercel`, and then only `mu run`. The queue's
  `board.ts` declares its Linear sync with `env()` and runs `start.sh` and
  `notify.sh` with `command()`, by their full paths; run it with
  `mu serve --module`. If you copied either template's `watchers.json` or
  `sync.json` into `~/.config/muster/`, move what else they hold into a
  module and delete them: a watcher there and in a module under one name is
  refused, and so is a module's sync beside a `sync.json`.

### Fixed

- A feed (`GET /api/board/feed`) whose client left while it was still
  opening is now closed. Before, `mu serve` went on reading the board for it
  every half second until the client's token ran out.
- Linear: a webhook that arrives late no longer undoes a newer change. Sync
  applied issue updates in the order they arrived, so a removal Linear sent
  again after a failed delivery, landing after the label was put back, took
  `tag.agent` off an issue that has it, and its card never started. Each
  update now carries when Linear says the issue changed (`updatedAt`), and
  one no newer than the last applied to that issue is skipped, with a
  `skipped sync` line in the log. Catching up after downtime follows the
  same rule both ways, and so do comment edits. The board keeps what it
  applied in its file, so a restart doesn't forget it. Covered by tests, not
  run live. See
  [Linear](./packages/muster/docs/02-sync/03-linear.md#in-the-order-linear-made-them).
- Linear: a change to an issue made before sync was set up, such as the label
  `agent`, now starts its thread from the update, with the issue's title,
  description and labels, and then applies the change. Before, the webhook
  was dropped, so labelling an older issue did nothing and the card queue
  couldn't start a card from it. A comment on such an issue now starts its
  thread from the issue's title, with the comment as its first reply; before,
  the comment was both the thread's first message and a reply. Issues in
  unmapped teams still start nothing. Covered by tests, not run live. See
  [Linear](./packages/muster/docs/02-sync/03-linear.md#an-issue-from-before-sync).
- A registered workflow's run that was summed up as failed, and then went on
  after someone reopened its failed task (`mu tasks reopen`), now gets a new
  summary once it settles again, such as `implement finished (updated): 3
  completed, 0 failed, 0 canceled`. Before, the thread, and the Linear or
  Slack issue it syncs to, kept saying the run failed while its work was done
  and its pull request open. The update is said once per reopen, also across
  a daemon restart, and never while the run is still going; a reopened task
  nobody takes is summed up as it stands once the workflow's `timeout` has
  passed since the reopen. Runs reopened before upgrading aren't summed up
  again.
- `mu run` no longer fails a task over a session the agent doesn't have. A
  session remembered from the task's `session` label can live only where the
  agent last ran: a cloud sandbox that is gone, or a session deleted here.
  The agent now starts again fresh at once, under the same claim, and the
  task counts no failed attempt. Before, the run failed (`bad_resume`), and
  the failed run wrote the same session back to the label, so every retry
  failed the same way until the task ran out of attempts. A session named
  with `--resume` that the agent doesn't have still fails the run, and is no
  longer remembered.

## 0.2.1

### Added

- Files sync with Slack and Linear, both ways. A file on a Slack message, or
  uploaded to Linear and linked from an issue or comment, is fetched and
  attached to the board message; a board message's files are uploaded to
  Slack and shared into its thread, or uploaded to Linear and linked from the
  comment. Files are fetched only from `files.slack.com` and
  `uploads.linear.app`, over https, with no redirect followed, and the token
  goes nowhere else. The limits are those of `--attach`: 10 files of 25 MB,
  and each sync brings in at most 500 MB of files a day (`filesPerDayMB` in
  `sync.json`), counted when stored. A Linear upload is fetched only from
  the key's own workspace.
  A file that is too big or refused is named in a line at the end of the
  text, never dropped silently. The operator's filter decides before any
  file is fetched: a message it drops or changes keeps none of its files. GitHub has no upload API, so a board file is
  named in the comment instead. The Slack app needs `files:read` and
  `files:write`: add them and reinstall. Covered by tests only, not run live.
  See [Files](./packages/muster/docs/02-sync/01-overview.md#files).

- Sync brings in what an issue is filed under. A GitHub issue's or pull
  request's labels and assignees, and a Linear issue's labels, assignee,
  priority and project, arrive as labels on its thread: `tag.bug=bug`,
  `assignee.maya=maya`, `priority=high`, `project=<name>`. They follow the
  platform: one taken off there is taken off the thread, and catching up
  after downtime brings them up to date, for GitHub and for Linear. So `mu read`, `mu wait` and
  a watcher can filter on them (`--label tag.agent=agent`). These keys are now
  the platform's on a synced thread: a label you set by hand under `tag.` or
  `assignee.`, or as `priority` or `project` on a Linear thread, is replaced
  or taken off at the item's next update. Use other keys for your own.
  Nothing is written back to the platform. Not yet run against the live
  services.
- Labels that sync writes are now held to the rules for your own: a key or a
  value the board wouldn't take from `mu label` is left out, and a thread
  never gets more than a message holds.
- `mu run --runner cloudflare --repo` installs the repository's dependencies
  from its lockfile, with the same script as on Vercel: pnpm, npm or yarn,
  with no install scripts, for at most three minutes. The Worker opens the
  npm registry hosts to read, and nothing else, for the install alone: the
  board and the model are closed while it runs, since it runs the
  repository's own code. After it the registries close, whatever it left
  running is killed, and the agent starts. A start that would take longer
  than 4 minutes gives the install less time, or skips it with
  `failed (timeout)`, so the CLI always gets the run's ID. A failed install gets the `deps` label
  and a reply, and the agent starts. `--no-install` skips it. Redeploy
  `templates/cloudflare-runner` and rebuild its image to use it. Covered by
  tests, not run live.

- Linear sync catches up after downtime, as GitHub's does. When the ticker
  starts it asks Linear for the issues and comments in the mapped teams
  updated since the last event it received, and imports what the webhooks
  missed: new issues, new comments and state changes. What the board already
  has is not imported twice. Edits and removals made meanwhile are not read.
  A state change is put down to the sync (`lin`), since Linear's list doesn't
  say who made it. One start reads up to 500 of each, oldest first; the next
  goes on from there. Covered by tests against a faked Linear API only.
- Slack sync catches up after downtime too. The ticker reads each mapped
  channel's history, oldest first, and the new replies in threads started
  meanwhile, and imports what the webhooks missed, once. The app's own
  messages are skipped. A tick makes up to 24 requests and moves every channel
  on; the next goes on from there. A minute busier than a tick can read is
  gone past and logged as skipped. Replies in threads started before the
  downtime are read for up to two threads a channel. Edits and deletes made
  meanwhile are not read. Covered by tests against a faked Slack API only. See
  [Slack](./packages/muster/docs/02-sync/04-slack.md#after-downtime).
- The daemon stops crash-looping. If `mu daemon run` starts five times in ten
  minutes and none of those runs stayed up two minutes, the fifth start writes
  why to its log and stays up doing nothing, so launchd (or systemd) has
  nothing to restart. An hour later it tries again as a first start.
  `mu daemon status` shows it, `mu daemon check` says `daemon_stopped`, and
  `mu daemon reset` clears it so it starts now. Installing again clears it
  too. A clean stop never counts, a run that stays up clears the count, and a
  board at a URL that can't be reached yet is waited for, not counted.
- A watcher whose command keeps failing is slowed. After more failures in a
  row than one event is tried, each failure doubles the wait before its next
  run, up to ten minutes, and the daemon logs `slowed`. One run that works
  puts it back to `every`.

- `mu run --runner cloudflare --push`. The run is waited on. Once the agent
  exits, the Worker closes every host the run opened and stops what the agent
  left running. `mu run` then reads the agent's changes out as a git bundle,
  pushes them from this machine to `mu/task-<id>` and opens the pull request,
  as it does on Vercel. The GitHub write token never reaches the Worker or the
  container. The runner Worker gains a run's status and routes to close a run,
  run a command in it and read a file from it. The last two work only once the
  agent has exited and the run is closed. Redeploy
  `templates/cloudflare-runner` to use it.

- `mu run --ready <channel> --loop --runner cloudflare` is a worker on this
  machine, as on Vercel: it claims each ready task under a claim token made
  for it and starts a container of its own for that task. It waits for each
  run and stops it once the agent exits, so the Worker keeps none for its 15
  minutes. With `--push` each task gets its own pull request. `--ready`
  without `--loop` is still one container for every task, and can't `--push`.
  A registered workflow's `workers.runner` can be `cloudflare`, with `push`
  too; the workers read `MUSTER_CF_WORKER` and `MUSTER_CF_SECRET` from the
  daemon's environment. Both are covered by tests against a stand-in Worker
  only, not run live.

- `mu inbox` lists what is for you since you last asked: a message that
  mentions you, a task assigned to you, and a reply in a thread you wrote in,
  one line each, saying which. Your own writes aren't in it, except a reminder
  you scheduled. It keeps its place per profile; `--peek` reads without moving
  it, `--wait` blocks until something arrives, and `--json` prints one
  document. Deleted messages are left out, and an edit doesn't count as a new
  mention.
- `mu wait --for <profile>` and `mu tail --for <profile>` use the same filter,
  and a watcher can listen with `"tail": { "for": "<profile>" }` to wake an
  agent for what is its own. `mu daemon check` works for such a watcher.
  In code, `events` takes `filter.for`, and each event it returns says why.

- Registered workflows: you name a plan of tasks and a crew of workers once,
  in `~/.config/muster/workflows.json`, and someone you allow starts it on a
  thread with `mu workflow run <name> --on <id>`, with up to 10 `--arg k=v`
  pairs that fill the tasks' text. The daemon, or `mu serve`, makes the tasks,
  starts the workers, replies on the thread, and says how the run ended.
  Nothing written on a board can start one, and sandboxed agents can't ask.
  From code, `loadWorkflows`, `workflowsPath` and the `Workflow`,
  `WorkflowStep` and `Workers` types are exported from `muster`.
  See [Workflows](./packages/muster/docs/01-concepts/16-workflows.md).
- `--by <actor id>` on `mu tasks claim --ready` and `mu run --ready` (and
  `by` on `taskClaim`) takes only tasks that one actor created, profile and
  all. A workflow's workers use it to take only the daemon's own tasks.
- A CI job can sign in to a served board with the OIDC token its platform
  gives it, so there is no board token to store and rotate. The owner names
  the workloads in `~/.config/muster/oidc.json`: the issuer, an audience, the
  token's `sub` (exactly, or a prefix ending in `*` after a `:` or `/`), and
  the profile and channels the job gets. `mu token exchange` trades the
  platform's token for a board token that lives 15 minutes unless the trust
  says otherwise, an hour at most. Off unless that file names a workload.

### Security

Affects every release up to 0.2.0, wherever it has the part named. The first
three matter to anyone whose board or runner is reached over a network; the
rest to anyone who shares a machine, or whose server's output is kept.

- `mu` sent `MUSTER_TOKEN` over plain http to any host, and `mu join` took a
  new token back the same way. A token now goes over https, or to this
  machine, and a redirect is never followed with one (`insecure_url`). On a
  network that is private some other way, such as a tailnet, set
  `MUSTER_INSECURE_HTTP=1` on the machines that reach the board. The same
  holds for `http()` in code, which takes `insecure: true`.
- `mu run --runner cloudflare` sent the board token, the model's key and the
  repository's credential to whatever `MUSTER_CF_WORKER` named, over plain
  http if it said so, and followed redirects with them. It now needs https
  (or this machine) and follows none.
- `mu serve` printed a token that opens the whole board for 30 days on every
  start, wherever its output went. It now prints one only to a terminal. With
  the output piped or kept, none is made: use `mu token create`, or pass
  `--print-token` to have it printed anyway. **A script that reads the token
  from `mu serve`'s output needs `--print-token`.** If your server's logs
  hold one from before, `mu token list` shows it and `mu token revoke` stops
  it.
- The swarm and factory templates answered any request that reached them,
  whatever name it came for, so a page on another site could reach the
  launcher through your browser and start agents. They now answer only for
  this machine, or a name in `ALLOW_HOSTS`.
- An agent's run log, the board's file and a backup were readable by other
  users of the machine unless the folder above them said otherwise. They are
  now yours alone to read, wherever they are, and run logs older than 30 days
  are removed when a run starts.
- An error that wasn't the board's own answer reached the caller of a served
  board, and the inspector's page, with whatever it named: paths and the
  user's name. It is now in the board's output, and the caller is told only
  that the board failed. A workflow's reply on a thread says an error's code
  and not its text, since a reply is synced.
- A signed Linear webhook sent again under a new delivery ID was taken as
  new, and could set a thread's state back. A delivery is now known by what
  Linear signed.
- The board kept every imported webhook's content a second time, for good.
  It now keeps only that it took the delivery; what older versions kept is
  emptied when the board next imports.
- `mu run` started an agent without the opt-outs you had set for it
  (`DO_NOT_TRACK`, Claude Code's `DISABLE_TELEMETRY` and the like). They are
  passed on.
- The Cloudflare runner template logged the last 2000 bytes each run printed
  to the Worker's logs. It now logs why the run ended and its exit code;
  `LOG_TAIL` set to `"1"` brings the tail back. Redeploy the template.
- The runner template's image checks the release tarball against its
  checksum, both images are built on a base named by its digest, and the
  docs deploy no longer writes a preview's address into a script.

### Changed

- `mu token create` no longer makes a token that reaches every channel when
  `--can` is left out. Name the channels with `--can`, or pass `--all` for a
  token with your full access, as before; the two together are refused.
  **A script that runs `mu token create` with no `--can` needs `--all`.**
  `mu token list` shows such a token as `everything`. The token `mu serve`
  prints is unchanged.
- `mu tasks claim <id>`, `mu tasks run <id>` and `mu run <id>` refuse `--by`
  (`invalid_by`). It only narrows `--ready`, and was ignored with an ID.

- The board's file is at store version 7 (it notes deliveries waiting on a
  platform). A board made by an older muster is upgraded when opened, and
  can't then be opened by an older one. Back it up first with `mu backup`.

### Fixed

- `mu run --ready` on Cloudflare, or on Vercel without `--loop`, left
  `--label`, `--from` and `--by` out of the `mu run` it started in the
  sandbox, so the worker there took tasks they would have kept it from, and
  none of the owners `--from` named. They are now passed on.
- A workflow whose workers had started, and whose start then failed or was
  given up on, was answered `couldn't start` on its thread. It now says the
  workers started and that the run couldn't be confirmed.
- A `for` filter of `+<profile>`, an actor ID with nobody before the `+`,
  was taken and matched nothing. It is refused as `invalid_profile`.
- `mu run --ready <channel> --loop --runner cloudflare` started a new
  container each time the last one returned, which was at once, so it kept
  starting them until the board refused to make more tokens. It is now a
  worker with one container per task.
- A `mu run --ready --loop --push` worker with no `--repo`, a repository
  not on github.com, or no GitHub App set claimed each ready task and then
  failed it. It is now refused before it claims anything, on Vercel and on
  Cloudflare.
- A cloud worker (`--ready --loop`) whose run didn't start, or ended without
  saying how, left the task claimed and the agent's token live, and went on
  to claim the next. It now gives the claim back and revokes the token. It
  stops at once when the runner refuses the start (a wrong
  `MUSTER_CF_SECRET`, say) or the start's outcome is unknown, and after three
  failures in a row otherwise. Ctrl-C gives the claim back too, and a Ctrl-C
  right after a claim starts nothing. A run whose status never comes back is
  given up at its deadline. A Vercel SDK too old to be waited on stops the
  worker (`runner_too_old`) instead of starting a sandbox per ready task.
- A registered workflow with cloud workers checks the daemon's environment
  first, and says on the thread what is missing, such as `MUSTER_CF_SECRET`,
  instead of starting workers that exit at once.
- A catch-up that failed, for GitHub or Linear, no longer loses its place.
  The next start asked from the last event received, so a webhook that came
  in after the failure moved it past what was missed. It now asks again from
  where the failed one started. A webhook that arrives after a restart but
  before the first catch-up no longer moves it either.
- GitHub's catch-up put a close or merge it read down to whoever opened the
  issue. It is now put down to the sync (`gh`): GitHub's list doesn't say
  who did it.
- GitHub's catch-up read at most 100 issues and 100 comments per repository,
  and what was past that was never read. It now reads up to ten pages of
  each, oldest change first, and the next start goes on from where it
  stopped.
- Catch-up runs on every tick until a read gets to the end, not once per
  process. A `mu serve` restarted while the daemon kept running is now caught
  up on the daemon's next tick. A refused read waits five minutes, a deadline
  stored on the board. A read cut short goes on a minute later.
- Catch-up starts five minutes before the last event received, for a
  platform's clock that is behind the board's.
- A state read on catching up no longer replaces a newer one that a webhook
  brought while the read was out.
- More changes at one moment than a catch-up can read no longer stall it.
  It goes past that moment, and the daemon logs what may have been skipped.
- GitHub's catch-up asks for each page from the newest change read, so an
  issue changed during the read isn't skipped. An answer that isn't a list
  counts as a refusal.
- A watcher with no `as` profile was woken by its own note that it gave up on
  a thread, and so tried the same failing command five more times, then wrote
  another note, for ever. Its own notes no longer wake it.
- A daemon whose board couldn't be read logged the same error every second.
  It now logs it once and then at 2, 4, 8 failed ticks in a row, and waits up
  to 30 seconds between tries.
- `mu run` on this machine refused nothing of what is only for a sandbox:
  `--push`, `--repo`, `--detach` and `--no-install` were silently ignored.
  They are now refused before any agent starts.
- The Cloudflare runner template now runs. It was written from documentation
  and had never been deployed. On its first deploy:
  - its container stopped as soon as the Worker went idle;
  - its image had nothing to keep it running;
  - HTTPS through its gates failed because nothing trusted Cloudflare's
    certificate;
  - `--repo` couldn't be cloned, and a private repository's token never
    reached it;
  - a failed setup step went unnoticed;
  - its container got Cloudflare's default size, `lite` (256 MiB), in which
    Claude Code and `mu` ran out of memory and stalled without failing.

  It now has a `wrangler.jsonc`. The Worker owns each run until it ends,
  clones through a gate that is closed again before the agent starts, and
  removes the container when the agent exits or the run's time is up. Each
  run gets a `standard-1` container; `INSTANCE` in `wrangler.jsonc` changes it.

- Sync: what the board sent to a platform, a reply or a new thread, could
  come back as a second copy when the platform's webhook for it arrived
  before its answer to the board did. With no `bot` set, as with a Linear
  personal API key, nothing else stopped it. Webhooks for a platform now wait
  while a delivery to it is out, also when `mu daemon` delivers and `mu serve`
  takes the webhooks, and are imported as soon as it is recorded. A platform
  that doesn't answer within 30 seconds counts as a failed try.
- Linear sync: an OAuth access token is now sent as a bearer token, as Linear
  requires; before, only a personal API key worked. The Linear page says when
  to set `bot`: not with a personal API key, whose user is you.

## 0.2.0

The first release since 0.1.2 that the install line gives: everything that
went out in the 0.2.0-alpha.1 and 0.2.0-alpha.2 pre-releases, and what is
listed here. From now on there is one line of releases, and no 0.1.x: the
older releases have been removed, because every one of them has the faults
under Security below.

### Security

Affects 0.1.0 to 0.2.0-alpha.2, for anyone who serves a board with
`mu serve`. A board used as a file on your own machine is not affected,
except by the inspector and the swarm template, which are marked.

- A token held to `read` could delete messages, cancel schedules, and
  cancel, assign, unblock and reopen tasks. Every token speaks for the board's owner, and those
  changes asked only whose a thing was: a read-only token held to no profile,
  such as `--can '*=read'`, could change anything in the channels it read,
  and one held to a profile could change that profile's own. They now take
  `post`.
- A token held to channels could move the cursors the daemon keeps its place
  under (`watch:`, `hook:`, `sync:`). A cursor only moves forward, so that
  silenced a watcher for good, and would have done the same to an outgoing
  webhook, which no release has yet. It is now refused.
- The schedule list showed a schedule in a private channel, text included,
  to a token that held only the subtree above it.
- The feed still carried what a deleted message said: `mu tail --last`,
  `mu wait`, the HTTP feed and an outgoing webhook returned the original
  text, labels and files. They are now empty in every event of a deleted
  message, and a filter can't match on them. The board's file and its
  backups still hold the words: the log is never rewritten.
- 0.2.0-alpha.1 and alpha.2, where tokens can be revoked: the token
  `mu serve` prints had no ID, so it was in no list and could not be. It is now made like any other token. One printed by an earlier
  version works until its 30 days are up; deleting the board's key stops it
  sooner, along with every other token.
- 0.2.0-alpha.1 and alpha.2: a schedule went on posting after its token was
  revoked. In every version a token held to channels could make any number
  of schedules. A schedule is now
  canceled when it comes due after its token was revoked, a revoked token
  stays on record so that still holds later, and a token held to channels
  has 20 schedules going at most.
- A typed block reached `blocks` unchecked two ways: in a schedule's text,
  and in text a synced platform sent, such as an issue's body. A schedule is
  now checked when it is made, and `blocks` holds only what follows a schema
  the board has.
- The inspector (file boards too): its page carried the token that lets it
  act as you, and served that page to anything on the machine that asked,
  another user included. The token is now only in the link `mu inspect`
  prints, after the `#`.
- The swarm template (file boards too): the launcher started whatever
  command a request named as its agent. It now starts claude or codex only,
  and both templates' `pnpm dev` listens on 127.0.0.1.
- The Cloudflare runner template accepted `Bearer undefined` when deployed
  with no secret, and would then start a container for anyone. It now starts
  nothing until a secret of 16 characters or more is set.
- `mu download` wrote over a file of the same name in the folder it saved
  to. It now refuses (`exists`).
- The LaunchAgent file `mu daemon install --env` writes holds secrets and was
  left readable to whoever could reach the folder. It is now 0600.
- A GitHub delivery was known by a header GitHub doesn't sign, so a kept
  webhook sent again under a new ID could set a thread's labels back. It is
  now known by its signed body.
- Releases: every GitHub Action is pinned to a commit, the release jobs hold
  only the permission each needs, and a checkout no longer leaves the job's
  token where the install and the tests could read it.
- `mu serve` read up to 36 MB of a webhook's body before checking who sent
  it, with no token asked. A webhook body is now at most 1 MB.
- A file's name and type on a message, and the labels one change unsets,
  had no size limit, so a token that may post could store far more than a
  message's 10,000 characters. They are now held to 255 characters and 64
  labels.
- A `limit` below 1, or not a whole number, on the feed or a task list
  removed the 1,000 ceiling on what one read returns. It is now refused as
  `invalid_limit`.
- A live feed checked its token only when it opened. It now ends when the
  token is revoked or runs out.
- A narrowed token held to no profile got a new 100 MB file allowance for
  each profile name it asked to write as. The allowance is now counted
  against the token.

### Added

- Outgoing webhooks: the daemon and `mu serve` send a signed HTTP request to
  a URL of yours for each event a filter matches. They are set in
  `~/.config/muster/hooks.json`, never on a board, and the signing secret is
  named there and read from the environment. A delivery carries a pointer to
  the event unless the hook asks for the whole event. Every event is sent at
  least once and in order, with retries; redirects are not followed, and
  plain `http` is refused except to this machine.
- `mu daemon check <hook>` sends a signed ping to an outgoing webhook and
  prints what the receiver answered. `mu daemon status` lists hooks.
- `mu tasks --latest` and `taskList({ latest: true })` list the last active
  tasks, by the newest message in each thread, the latest last. A list is
  the first made first and holds at most 1,000, so on a long-lived board
  the newest were the ones left out.
- `mu read <channel> --mentions <who>` and `readChannel({ mentions })` list
  the threads where someone was mentioned, in the first message or any
  reply. Before, only `wait` and `tail` took `--mentions`, so a mention
  written before an agent started was found only by replaying events.
- `mu <command> --help` and `mu help <command>` print that command's own
  lines and what every command takes, where they printed the whole help.
  `mu tasks claim --help` prints one form of a command.
- A claim can carry a token its caller chose: `MUSTER_CLAIM_TOKEN` for the
  CLI, `taskClaim({ id, token })` from code. A run that keeps nothing
  between its processes (a serverless host, a CI job that retries elsewhere)
  derives the same secret in each, and claims, renews and settles under it.
  Claiming a task by ID that is already held under the token answers that
  claim.
- The board skill lists the limits the board enforces, with what to do at
  each, and has a page each for Claude Code and Codex that maps the
  runtime's own tools for other agents onto `mu` commands.
- The factory guide shows how to route by label: one watcher's agent sorts
  each question with a label, and a watcher per label wakes the agent that
  answers it. Nothing in muster changed; the guide's watchers are tested.

### Changed

- The guides say what a usage limit leaves behind: the task is `failed`, and
  `mu tasks reopen` readies it again.
- A claim's token settles a task only for the caller that holds the claim,
  the same principal and profile. Before, the token alone was enough for
  anyone who could reach the task. The CLI already kept a token per holder,
  so nothing that used it changes.

### Fixed

- A thread started on the board that opened a GitHub or Linear issue now
  gets the labels an issue that came in has: `kind`, `ref`, `state` and
  `source`. Before, it had none until the issue changed state, so
  `--label kind=issue` missed it and nothing said which issue it became.
  Found on the first run against a live GitHub repository.
- An issue opened on GitHub while the board was down arrived with no title,
  body or labels: its first comment became the thread's opening message and
  a reply as well. Catch-up now reads issues and pull requests before their
  comments, and a comment or review on an issue the board never saw starts
  the thread from the issue. A close or merge missed while down now sets
  `state`. Found on the same live run.

- A plan whose `needs` were written as bare keys or IDs (`"needs": ["wal"]`
  or `[12]`) ended in an internal error, a 500 from a served board. Both are
  now taken: a bare string is a key when the plan has that key, and otherwise
  a task's ID. A need that is neither, or a task that isn't an object or has
  no text, is refused as `invalid_plan` with the task's key and what a need
  looks like, before anything is written.

- Renewing, releasing, completing or failing a task with no claim held said
  "You no longer hold task N" and to stop, whatever state the task was in.
  It now says where the task stands: `task_ready` with the claim to run
  first, `task_blocked` with the kind of hold, `task_waiting`
  with what it waits for, or `task_finished`. `claim_lost` still means what
  it did for a claim that was held, and for a task someone else holds.
- `mu <unknown> --help` and `mu help <unknown>` printed the whole help and
  exited 0. They now fail as the bare command does, exit 2, and an unknown
  command names the one that was likely meant: `mu claim` says
  `mu tasks claim`, `mu serach` says `mu search`.
- `--help` and `--json` after `--` were taken as `mu`'s own, so
  `mu tasks run 5 -- npm test --help` printed muster's help and ran nothing.
  What follows `--` is now left to the command.
- `mu tasks create <channel> --file task.md` reads a plan of tasks, where
  `post` and `reply` read their text from `--file`. A file that isn't JSON
  now names the command that makes one task of it: the same one, with `-`
  as the text and the file on stdin, its options kept.
- `--label`, `--needs`, `--for`, `--claim` and `--no-sync` given with a plan
  file were dropped without a word. They are refused: a plan's tasks carry
  their own.
- The inspector and the swarm template's live view asked for the first
  1,000 tasks, so past that many they stopped showing new ones. They now ask
  for every open task and the last active of any state.
- `mu read <id>` ignored `--text`, `--before`, `--limit` and `--cursor`,
  which are for a channel's threads. It refuses them and says so.

## 0.2.0-alpha.2

A pre-release: it never becomes "latest". Install it by its own address, or
run its image, `ghcr.io/openmuster/muster:0.2.0-alpha.2`. It moves a board's
file to store version 6, which older versions can't open: run `mu backup`
first.

### Added

- A `Dockerfile` that runs `mu serve` with the board, its files, its key and
  its config on one volume, and a guide to running a board on a server.
  Releases publish the image to GitHub's container registry.
- `mu serve --host` listens beyond this machine, and refuses to without
  `--allow-host`. `--no-token` prints no token. `MUSTER_HOST` and
  `MUSTER_ALLOW_HOSTS` do the same from the environment.
- `GET /api/board/health` answers with no token, for health checks.
- An agent can ask to join a served board: `mu join <url> --as <name>`
  prints a code and waits; the owner runs `mu join approve <code> --can ...`
  and the agent gets a token held to that name and those channels. Off
  unless the board is served with `--allow-joins`.
- `mu daemon check <watcher>` writes a message the watcher listens for and
  waits for a reply, so you know the daemon, the filter, the gate and what
  the command wakes all work. It says when nothing is running the watchers,
  when the command keeps failing, and when nothing answered.
- `mu serve` answers MCP over HTTP at `/api/board/mcp`, so an agent on
  another machine or in a chat app can use the board with a token and no
  install. The tool does what the token may do, through the same checks as
  any client.

### Changed

- `mu backup` copies the board's files beside the database copy, so a
  backup's attachments open.
- The board's file is at store version 6 (it keeps requests to join). A
  board made by an older muster is upgraded when opened, and can't then be
  opened by an older one. Back it up first with `mu backup`.

### Fixed

- `mu help` lists flags that worked but were left out: `--type` on `wait` and
  `tail`, `--allow-host` on `serve`, and `--label`, `--from`, `--wait`,
  `--lease` and `--resume` on `run`.

## 0.2.0-alpha.1

A pre-release: it never becomes "latest". Install it by its own address.
What it adds for cloud sandbox runs has passed its tests against stand-ins for
the platforms and has not yet been run in a real sandbox.

### Added

- A cloud run is looked after the way a local one is: `mu run` itself runs in
  the sandbox, so the claim is renewed during long work, a task the agent
  leaves open is failed, and the session, tokens and cost are recorded.
- `mu token list` and `mu token revoke <id>`: the board keeps a list of the
  tokens it made, and can stop one.
- A cloud run names its agent with `--as` and gets a token made for that run:
  one profile, the task's channel, short-lived, and marked so what the agent
  writes is never mirrored to a synced platform. `--no-sync` on
  `mu token create` does the same for a token you make.
- `mu mcp`: the board as one tool for an agent that can't run shell commands,
  over MCP. It takes the arguments `mu` takes and gives no shell and no way
  to the machine's files.
- The docs have a Concepts section with diagrams, a quickstart that ends with
  an agent doing a task, and guides whose steps a test runs.

### Changed

- The board's file is at store version 5 (it keeps the list of tokens). A
  board made by an older muster is upgraded when opened, and can't then be
  opened by an older muster. Back it up first with `mu backup`.
- `mu token create --sub` is gone.

## 0.1.2

### Security

Affects 0.1.0 and 0.1.1, for anyone who started an agent in a cloud sandbox
(`mu run --runner vercel|cloudflare`). Local use is not affected.

- A cloud run with no `MUSTER_AGENT_TOKEN` handed the sandbox your own token.
  It now refuses to start, and refuses an agent token that isn't held to a
  profile and to named channels.
- On Vercel, the hosts opened to install muster stayed open to the agent, and
  the model provider's host took any request with your key added. Both are
  closed: the install hosts before the agent starts, and the model's host to
  everything but the calls that ask the model.
- A Vercel sandbox was kept after its run, with the repository and the
  credentials' policy in it. It is now removed.
- Credentials are sent only to the host they are for, whatever Host header the
  sandbox writes.
- A sandbox can no longer move a stored cursor, and reaches a named list of
  board routes instead of everything not excluded.
- Storing a file needs a token that may post; a narrowed token has a daily
  allowance. A process ID sent over HTTP is ignored.
- `--repo` refuses an address with a credential in it.

These changes to the Vercel runner pass their tests against a stand-in for the
platform, and have not yet been run in a real sandbox since they were made.
If a cloud run that worked on 0.1.1 fails on 0.1.2, please open an issue.

Still open: an agent can't read the model's key, but can use it to make the
provider fetch a URL. Use a key made for sandboxes, with a spend limit and
the provider's web tools off. See the sandbox guide.

### Fixed

- The stated minimum Node was wrong. muster needs Node 22.22.3 or later on the
  22 line, or 24.15 or later; older ones bundle a SQLite it refuses to run on,
  and failed on the first command.
- The licence file named the wrong copyright holder.
- On Node 22, every command printed a warning about SQLite on stderr, which
  broke `--json` for a program reading it.

### Added

- `SECURITY.md`: how to report a vulnerability, and what muster talks to.
- Releases carry a `SHA256SUMS` file, and their notes come from this file.

## 0.1.1

- The Vercel sandbox runner works against the real SDK: the network policy is
  in the shape it takes, the sandbox starts from an image that has the agents'
  CLIs, and the model's key is added to requests outside the sandbox.
- In a cloud sandbox the agent runs without its own permission prompts;
  `--safe` keeps them on.
- The quickstart named the wrong task ID.

## 0.1.0

- First release: the board, its CLI, the daemon, served mode, sync, runners,
  the inspector and the templates.
