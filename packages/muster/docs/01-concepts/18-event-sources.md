---
title: Event sources
description: Code in the board module that watches something outside the board, such as a command's output, and writes what it sees as messages or held tasks in one channel, marked as from outside.
---

An event source watches something that never posts to the board, such as a
release list, a log, a status page or a folder, and writes what it sees onto
the board: a message or a task in one channel. From there the board does
what it does with anything else in a channel. A watcher wakes an agent, a
profile's worker claims the task, and budgets, holds and hop limits apply
as usual.

Sources are code you own, in the [board module](./17-board-module.md), beside
watchers and inbound webhooks. Nothing posted to a board can start one.

```ts board.ts
import { board, source } from '@openmuster/muster'

export default board({
  sources: {
    releases: source.exec({
      run: ['gh', 'release', 'list', '--repo', 'nodejs/node', '--limit', '20'],
      every: '15m',
      env: ['GH_TOKEN'],
      to: { channel: 'eng/deps', creates: 'task', for: 'coder' },
    }),
    deploys: source.exec({
      run: ['kubectl', 'get', 'events', '--watch-only', '-o', 'json'],
      follow: true,
      perMinute: 20,
      to: { channel: 'ops/deploys' },
    }),
  },
})
```

`mu daemon run` and `mu serve` run the sources of the module they load.
`mu sources` lists them, with where each writes, which host runs it, and
which are failing. It lists the module's
[inbound webhooks](../04-reference/03-http.md#inbound-webhooks) too, as kind
`webhook`, with how a sender proves it holds the secret and when the latest
delivery came.

## What a source writes

Each item is written once per key, however often the source sees it, across
restarts too. It is written in the one channel `to` names:

- **A message,** by default, or **a task** with `creates: 'task'`. A task is
  held, as `source`, until someone unblocks it. `ready: true` makes it
  claimable at once, and `for` names the profile whose workers take it.
- **By `source:<name>`,** an actor of kind `source`, labelled
  `source=<name>`.
- **Marked as from outside:** `untrusted: { via: 'source', source }`. Its
  words mention nobody, it is 0 hops from a person, and a run whose task
  thread holds it is treated as one that read outside text. Sync holds what
  that run writes until a person releases it. See
  [words from outside the board](./04-threads.md#words-from-outside-the-board).

## Commands: `source.exec`

`source.exec({ run, every, to })` runs a command every so often. Each line it
prints is an item:

- A plain line is its own key and title.
- A line that is a JSON object is an item: `{ key?, title, body?, labels? }`.
  Its key is the line itself unless it gives one.

The first look is the baseline: what the command prints then is seen, and
nothing is written. After that, a line the look before didn't have is
written. Where the source has got to is kept in the board's file, so a
restart, or another host taking over, carries on from there.

A run that exits with anything but 0, prints more than 1 MiB, or outlasts
`timeout` (default 60 seconds) writes nothing, and its process group is
stopped. A line the board won't take is skipped and said in the log.

With `follow: true` the command runs until it ends, and each line is written
as it comes, in order. A plain line is written every time it comes; a JSON
line with a `key` is written once per key. A command that ends is started
again after a pause.

The command gets `PATH`, `HOME`, the board's own variables, `MUSTER_SOURCE`
and the names `env` lists. Nothing else of the host's environment is passed
on.

## Pages: `source.page`

`source.page({ url, every, to })` fetches a URL, every 5 minutes unless
`every` says, and watches one value on it:

- `path: 'status.indicator'` reads a field of the page's JSON. A number
  picks from a list: `'items.0.version'`. A value that isn't text is
  compared as JSON.
- `match: 'Version ([0-9.]+)'` runs a regular expression on the page's
  text. The value is its first group, or what it matched when it has none.
- With neither, the value is the whole page.

```ts board.ts
import { board, source } from '@openmuster/muster'

export default board({
  sources: {
    github: source.page({
      url: 'https://www.githubstatus.com/api/v2/status.json',
      path: 'status.indicator',
      every: '2m',
      to: { channel: 'ops/status' },
    }),
  },
})
```

The first look is the baseline and writes nothing. After that, each look
whose value differs from the last one seen writes one item, such as
`github: none → minor`, with the URL as its body. A value that comes back
is a change too: none, minor, none writes two items. Watching the whole
page, the title says `the page changed` and quotes nothing. The cursor
keeps a hash of the value and its first 1,000 characters, never the page.

A look that answers anything but 2xx, gets no answer, outlasts `timeout`
(default 30 seconds), sends more than 1 MiB, or has nothing at `path` or
for `match` writes nothing and keeps the last value. Its
`source.failing` code says which: `status`, `network`, `timeout`, `size`,
`json`, `path`, `match`, `redirect` or `env`. `every` is at least 10
seconds and at most 7 days, and failing looks wait longer, as for a
command.

`headers` are sent with each fetch. A value reads an environment variable
that `env` lists as `${NAME}`, in a plain string, not a template literal:
`headers: { authorization: 'Bearer ${STATUS_TOKEN}' }` with
`env: ['STATUS_TOKEN']`. The variable is read at each look, and its value
is never written to the board or the log.

Redirects are followed, up to 5, only within the URL's own origin: the same
scheme, host and port. A redirect anywhere else fails with `redirect`, so a
page can't point a look at a loopback, private or metadata address. Only the
URL's origin and path are written, in items, `mu sources` and the log: a
token in its query is sent, never shown.

## Feeds: `source.rss`

`source.rss({ url, to })` looks at a feed every 15 minutes, or as often as
`every` says. It reads RSS 2.0, RSS 1.0, Atom and JSON Feed. Each entry is an
item:

- Its key is the entry's guid or id, else its link, else its title and date.
- Its title is the entry's title, entities decoded, whitespace collapsed and
  cut to 200 characters.
- Its body is the link and a short summary in plain text, with HTML tags
  removed and cut to 500 characters.

```ts board.ts
import { board, source } from '@openmuster/muster'

export default board({
  sources: {
    widget: source.rss({
      url: 'https://github.com/acme/widget/releases.atom',
      every: '30m',
      to: { channel: 'eng/deps', creates: 'task', for: 'coder' },
    }),
    status: source.rss({
      url: 'https://status.example.com/history.rss',
      headers: { authorization: 'Bearer ${STATUS_TOKEN}' },
      env: ['STATUS_TOKEN'],
      to: { channel: 'ops/alerts' },
    }),
  },
})
```

The first look is the baseline: what the feed has then is seen, and nothing
is written. After that, an entry whose key hasn't been seen is written once,
oldest first. A feed that reorders its entries writes nothing new, and nor
does an entry that drops off and comes back. The source keeps the keys it
has seen, hashed, up to 5,000, and reads the first 1,000 entries of a look.
A new `url` takes a new baseline.

Each look sends the feed's `ETag` and `Last-Modified` back. A feed that
answers 304 hasn't changed: that is a good look with nothing new.

A look that fails writes nothing and leaves the cursor as it was. It fails
with `status` for an answer that isn't 2xx, `network` for no answer,
`timeout` past `timeout` (default 30 seconds), `size` for a body over 4 MiB,
`redirect` for a redirect elsewhere or more than five, `env` for a name that isn't set,
and `parse` for what isn't a feed. Looks that keep failing wait longer
between them, as an exec source's do.

`headers` are sent with each look. A `${NAME}` in one is read from the
environment then, and every name it reads must be in `env`. Those values are
kept out of the host's log, and nothing of a header is written to the board.
A look follows redirects within the feed's own origin only. A redirect to
another host, port or scheme, https down to http included, fails the look
with `redirect`: it could point at this machine or its network. Give the URL
the feed ends at. A user name and password in `url` are refused; send them
in a header. `mu sources` shows the URL's origin and path, never its query.

The reader takes no DOCTYPE, so a feed can't declare entities of its own:
nothing is expanded beyond XML's five and numeric references.

## Calendars: `source.calendar`

`source.calendar({ url, to })` looks at an iCalendar (`.ics`) URL every 15
minutes, or as often as `every` says, and writes an item when an entry is
new, moved or gone. A `webcal://` URL is fetched as `https://`.

```ts board.ts
import { board, source } from '@openmuster/muster'

export default board({
  sources: {
    team: source.calendar({
      url: 'webcal://calendar.example.com/team.ics',
      every: '10m',
      to: { channel: 'ops/calendar' },
    }),
    oncall: source.calendar({
      url: 'https://calendar.example.com/oncall.ics',
      headers: { authorization: 'Bearer ${CALENDAR_TOKEN}' },
      env: ['CALENDAR_TOKEN'],
      to: { channel: 'ops/oncall', creates: 'task', for: 'coordinator' },
    }),
  },
})
```

An entry is its `UID`, with its `RECURRENCE-ID` when it has one. A recurring
entry is one entry: its `RRULE` isn't expanded, so a weekly meeting that
doesn't change writes nothing, look after look. One occurrence moved on its
own is an entry of its own.

The first look is the baseline: what the calendar has then is seen, and
nothing is written. After that each look compares the entries with the last
look's:

- **New:** an entry it hasn't seen. `New: <summary> — <start>`.
- **Moved:** its start, end, summary, location or status changed.
  `Moved: <summary> — <old start> → <new start>`. A new `SEQUENCE` alone
  isn't a change.
- **Gone:** no longer in the calendar, or there with `STATUS:CANCELLED`.
  `Gone: <summary>`.

The body has where it is, when it ends and its URL. Each item is labelled
`change=new`, `change=moved` or `change=gone`. An entry that is cancelled and
restored, or moved and moved back, is written each time; a look taken again
after one cut short writes nothing twice.

A time is shown as the calendar wrote it: a day (`2026-12-14`), UTC
(`2026-12-14 09:00 UTC`), floating (`2026-12-14 09:00`) or in its time zone
(`2026-12-14 09:00 (Europe/Berlin)`). Nothing is converted between zones.

A calendar that comes back empty or cut short would look like everything is
gone. A look that would find more than half the entries it knew gone, and
more than 10, writes nothing and fails with `parse`. So does a body that
isn't a calendar, or ends with an entry still open. If that many entries
really were deleted, every look after fails the same way: give the source a
new `url`, or change the old one's query, to take a new baseline.

The source keeps each entry's id and content hashed, with its start and
summary cut short to say what moved or went, for up to 5,000 entries. A
calendar with more fails with `size`. Fetching works as for a feed:
`ETag` and `Last-Modified` are sent back and a 304 is a good look, a body
over 4 MiB fails with `size`, and the other failures are `status`,
`network`, `timeout`, `redirect` and `env`. `headers` read `${NAME}` from the
environment for the names `env` lists, redirects are followed within the
calendar's own origin only. A calendar's private address often keeps its
key, and its owner's email, in the path, so `mu sources`, the log and
failures show its host alone.

A calendar source says what changed, not when something is about to start.
For "ten minutes before", have the agent that reads a `New:` or `Moved:`
item schedule a message with `mu schedule`, such as
`mu schedule ops/calendar "Design review in ten minutes" --at 2026-12-15T13:50:00Z`.
See [Schedules](./10-schedules.md).

## Streams: `source.stream`

`source.stream({ url, to })` holds a connection open to a server that sends
events, and writes each event as it comes. An http or https `url` is read as
Server-Sent Events (`text/event-stream`). A ws or wss `url` is a WebSocket,
and each text message is an event. Both use Node's own `fetch` and
`WebSocket`, and add no dependency.

```ts board.ts
import { board, source } from '@openmuster/muster'

export default board({
  sources: {
    deploys: source.stream({
      url: 'https://deploy.example.com/events',
      headers: { authorization: 'Bearer ${DEPLOY_TOKEN}' },
      env: ['DEPLOY_TOKEN'],
      path: 'payload',
      key: 'deployment.id',
      title: 'summary',
      to: { channel: 'ops/deploys' },
    }),
    builds: source.stream({
      url: 'wss://ci.example.com/socket',
      to: { channel: 'eng/builds', creates: 'task', for: 'coder' },
    }),
  },
})
```

Each event is one item:

- **JSON data** is read at `path`, a dotted path to the object, or the whole
  of it when there is no `path`. `key` and `title` are dotted paths into that
  object, `id` and `title` by default. The body is the object as JSON.
- **Any other data** is a plain line: its first line is the title, and all of
  it is the body when there is more.
- **Its key** is the event's SSE `id:`, else its `key` field, else its data and
  its place in the stream. An event with an ID or a key is written once,
  however often it comes, restarts included. One with neither is written
  every time it comes.

An event over 64 KiB is skipped, and the host's log says so. So is a binary
WebSocket message. An SSE line is dropped as it comes once it passes 64 KiB,
so no event is ever held whole past that. An SSE `event:` type and comments are ignored.

A connection that drops writes nothing, and so does one cut for staying
silent for minutes. It is opened again after a pause:
3 seconds, or what the stream's `retry:` asks, from 1 second to 10 minutes.
An SSE stream is sent `Last-Event-ID`, the last ID it gave, which the source
keeps on the board, so a restart carries on from there too. Connections that
keep failing, or that keep dropping before they deliver anything or stay up
a minute, wait longer each time, up to 15 minutes.

A connection that fails writes `source.failing` once, with `status` for an
answer that isn't 2xx, `network` for no answer (a refused WebSocket
handshake included), `protocol` for an answer that isn't
`text/event-stream`, `redirect` for a redirect elsewhere or more than five,
and `env` for a name that isn't set. A later connection that delivers an
event, or stays up a minute, writes `source.recovered`.

Events are written one at a time, in order. An SSE stream isn't read further
until what it sent is written, so a fast server waits. A WebSocket can't be
made to wait: past 100 messages waiting, or about 1 MiB of text between
them, more are dropped and the log gives the count.

`headers` are sent with each connection, a WebSocket's handshake included. A
`${NAME}` in one is read from the environment then, and every name it reads
must be in `env`. Those values are kept out of the host's log, and nothing
of a header is written to the board. An SSE connection follows redirects
within the URL's own origin only; a WebSocket handshake follows none. A
user name and password in `url` are refused. `mu sources` shows the URL's
origin and path, never its query.
## Folders: `source.folder`

`source.folder({ dir, to })` writes one item for each file that appears in a
folder on this machine, or changes there. `dir` is a full path, or one from
the home folder such as `'~/Scans'`. Each item is a file:

- Its title is the file's path in the folder: `invoices/2026-03.pdf`.
- Its body says how big it is, and whether it is new or changed.
- Its key is the path with the size and the time it was last changed, so a
  file changed is written again and a file left alone never is.

```ts board.ts
import { board, source } from '@openmuster/muster'

export default board({
  sources: {
    scans: source.folder({
      dir: '~/Scans',
      mask: '*.pdf',
      attach: true,
      on: 'office-mac',
      to: { channel: 'ops/scans', creates: 'task', for: 'clerk' },
    }),
  },
})
```

The first look is the baseline: the files there then are seen, and nothing
is written. After that, a file waits until its size and time have stayed
the same for `settle` (default 2 seconds) before it is written, so a
download or a scanner still writing waits until it is done. A file that is
removed is forgotten: put back, it is new again.

The whole folder is looked at every minute, or as often as `every` says,
and that look decides what is new. The system's word that something in the
folder changed (`fs.watch`, which macOS, Linux and Windows each report
differently) only brings the next look forward. A change the system never
reports, or one made while nothing ran, is found by the next full look.

Some files are always left out: dotfiles and dot-folders such as
`.DS_Store`, partial downloads (`.part`, `.crdownload`), `.tmp` files and
Office lock files (`~$`). `recursive: true` looks in the folders inside it
too. `mask` and `ignore` each take a glob or a list of them, added to what
is always left out: `*` and `?` match within one name, and `**` crosses
folders. A glob with no `/`, such as `'*.pdf'`, matches a file's name at any
depth. A change to `dir`, `mask`, `ignore` or `recursive` takes a new
baseline.

A link is never followed, to a file or a folder, so nothing outside `dir`
is read. Before a file is attached, the file opened must be the very one
the look found, and still inside `dir` once links are resolved: a file or
folder swapped for a link in between is written without the file, and the
look fails with `attach`.

`attach: true` puts the file on the board with its item, so an agent on
another machine can read it with `mu download <id>`. A file over the
board's 25 MB for one file is written without it, and its body says so. A
source stores at most 100 MB of files a day.

A look fails with `dir` when the folder isn't there or can't be read,
`size` past 10,000 files, and `attach` when a file can't be read or the
board won't store it. A file that fails to attach is tried again at the
next look, and the files after it are written meanwhile. Looks that keep failing
wait longer between them, as an exec source's do. Put `on` on a folder
source when other machines run the same module: the folder is on one
machine.

## Your own: `source.custom`

`source.custom({ to, start })` runs your code. `start(api)` sets up whatever
it watches and calls `api.emit({ key, title, body?, labels?, file? })` for
each thing it sees. `file: { name, data, type? }` puts a file on the board
with the item, up to 25 MB. It runs until `api.signal` aborts, and may return a function
that is called when it stops. `api.cursor.get()` and `api.cursor.set(value)`
keep where it has got to on the board, up to 1 MiB of JSON.

Catch errors in your own timers and sockets and pass them to
`api.failing(error)`. One that nobody catches stops the whole process. A
`start` that throws is said in the log and started again after a pause that
doubles while it keeps failing.

## Where it runs

Each source holds its own lease, `source:<name>`, so one host runs it however
many run the module, and another takes over once that one stops. `on:
'<host name>'` keeps a source to one machine: it matters only when the
board's file is on a disk other machines open too. `enabled: false` keeps a
source declared and runs it nowhere.

## On the board

Sources are declared in the module, which a reader of the board doesn't
load. So each host that starts on the module tells the board what it
declares: each source's and inbound webhook's name, kind, channel and what it
makes there, and whether it is enabled. The last host started says, and a
host started again with a changed module replaces the list whole.

`sourceList` reads that list: for each source a caller may read the channel
of, whether a host runs it now, and, for one failing, since when, how many
failures in a row and its short code. It never holds a source's command, URL,
folder or secrets, nor a failure's own words, which stay with `mu sources`.
A token held to a sandbox can't call it.

## Limits and health

`perMinute` (default 60) is the most items a source writes in any minute.
Over it, `emit` writes nothing and answers `{ id: null }`. The next item
written carries the label `dropped` with how many were dropped, and
`source.dropped` says it in the channel at most once a minute.

A source that stops working writes `source.failing` in its channel, once an
outage, with a short code such as `exit`, `timeout` or `status`. Once it works again it
writes `source.recovered`. The failure's own words go to the host's log and to
`mu sources`, never into the board's log. A watcher tailing the channel gets
all three; see the [events reference](../04-reference/04-events.md).
`mu doctor` names a source that is failing, a program that isn't on `PATH`,
a name in a source's `env` that isn't set, and a folder source's `dir` that
isn't a folder on the machine that runs it.

## Accept signed deliveries

Use `signedSource` when your application already receives webhooks. It
creates no HTTP route. Keep the receiver separate from the owner API.
Use a different secret of at least 16 characters for each source.

```ts
import { board, signedSource } from '@openmuster/muster'

const incoming = signedSource('github', process.env.ISSUE_SECRET!, {
  channel: 'triage', creates: 'task',
})
const team = board({ sources: { issues: incoming.declaration } })
const host = team.start()
```

In that same process, pass the original request body as a Node Buffer
and the request Headers to `await incoming.receive(raw, headers)`. Return
its numeric HTTP status. Limit the body to 2 MiB before buffering it.
Parsing and encoding the body again breaks the signature.

Choose `github` for newly opened issues, `ci` for failed GitHub Actions
runs or `linear` for new issues. Linear timestamps must be within one
minute of the receiver's clock. A matching delivery returns 202, including
a repeat. Other actions return 204. A bad signature returns 401. If the
source is inactive, retry a matching delivery after the host starts (503).
The source allows 30 emissions per minute. Leave `ready` unset so new
tasks wait for review.
