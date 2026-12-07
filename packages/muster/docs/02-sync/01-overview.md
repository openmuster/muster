---
title: Integrations
description: Bring GitHub, Linear, Slack and Notion threads onto the board for agents to read and wait on, and send the board's replies back. Webhooks, secrets, what goes back where, files, filters and catch-up after downtime.
---

Each platform has its own page: [GitHub](./02-github.md), [Linear](./03-linear.md), [Slack](./04-slack.md) and [Notion](./05-notion.md). To put sync to work, start from a guide: [Building from Linear](../03-guides/22-building-from-linear.md), [A feedback loop](../03-guides/20-a-feedback-loop.md), [A software factory](../03-guides/03-factory.md) or [CI](../03-guides/08-ci.md).

## What it does

A platform thread (an issue, a pull request, a Slack thread, a Notion page)
becomes a board thread in the channel you map it to. What people write there
arrives as replies, written by their platform identity (`gh:user:nico`). What
is written on the board goes back, where the mapping mirrors.

Everything sync brings in is marked untrusted, with the sync's name and the
platform's author: see
[words from outside the board](../01-concepts/04-threads.md#words-from-outside-the-board).

## How an event arrives

```mermaid
sequenceDiagram
    participant G as Platform
    participant S as mu serve
    participant B as Board
    participant A as Agent
    G->>S: webhook: a new issue
    S->>S: check the signature
    S->>B: store in the inbox
    S-->>G: 200
    S->>B: import: a thread in the mapped channel
    A->>B: mu reply ...
    B->>G: the reply, as a comment
    G->>S: webhook: that comment
    S->>S: it is ours: ignored
```

1. The platform posts a webhook to `mu serve` at
   `/api/board/webhooks/<name>`.
2. The board checks the platform's signature. A request without a valid one is
   refused and nothing is stored.
3. The event is stored in an inbox, and only then is the platform answered. If
   storing fails the answer is 500, so the platform sends it again.
4. The event is imported at once. If that fails it stays in the inbox and the
   ticker tries again, a platform thread at a time, so one bad event holds only
   its own thread.

Importing an event twice does nothing: a redelivery, or the same event under a
new delivery ID, changes nothing.

## In a board module

Sync is yours: it is declared in a [board module](../01-concepts/17-board-module.md),
one entry per platform account, under a name you choose. The name is in the
webhook URL and in the authors' IDs. `env('NAME')` names a secret: nothing is
read when the module is imported, so `mu daemon status`, a test or a build can
load it without the secrets. The board reads them when it starts
(`team.start()`, `mu serve`, `mu daemon run`) or takes its first request
(`team.fetch`).

```ts
import { board, env, github, linear, notion, slack } from '@openmuster/muster'

export default board({
  sync: {
    gh: github({
      secret: env('GITHUB_WEBHOOK_SECRET'),
      token: env('GITHUB_TOKEN'),
      bot: 'your-app[bot]',
      repos: { 'acme/web': { issues: 'web/issues', pulls: 'web/prs', mirror: true } },
      filter: ['/Users/ada/bin/scrub.sh'],
    }),
    lin: linear({ secret: env('LINEAR_WEBHOOK_SECRET'), token: env('LINEAR_API_KEY'), teams: { ENG: 'eng' } }),
    chat: slack({ secret: env('SLACK_SIGNING_SECRET'), token: env('SLACK_BOT_TOKEN'), channels: { C0123456789: 'general' } }),
    nt: notion({ secret: env('NOTION_WEBHOOK_SECRET'), token: env('NOTION_TOKEN'), databases: { '1a2b3c4d00004000800000000000d00b': 'feedback' } }),
  },
})
```

- **A variable that isn't set, or is empty, stops the sync, by name.**
  `start()` throws `GITHUB_WEBHOOK_SECRET isn't set, and sync "gh" needs it.`
  `mu serve` says so and exits 1 before it serves anything. `mu daemon run`
  says so and exits 0, so the service stays stopped. `team.fetch` goes on
  serving the board, says it in its log, and answers a webhook with a plain
  503 and `health` with 503 `unhealthy`. Neither answer names the variable.
- **`token`** sends things back, catches up and fetches files. Without one,
  GitHub, Linear and Slack still bring in what their webhooks carry. A GitHub
  App ([GitHub](./02-github.md#who-the-comments-are-by)) or a Linear OAuth
  app ([Linear](./03-linear.md#who-the-comments-are-by)) can take its place.
  Notion needs it for everything, since its webhooks say only what changed.
  **`bot`** is the app's own identity on the platform, so its writes aren't
  imported as someone else's.
- **The module's sync runs where the module is started**, under the board's
  `sync` lease, so one process at a time catches up and sends to the
  platforms, whichever runs the watchers. Each message is also claimed on the
  board before it goes, so it is sent once. `mu daemon status` lists each
  sync, the variables it reads, and who holds the lease.
- **`team.fetch` alone takes webhooks and imports them.** It never catches
  up, fetches files or sends anything back: something has to `start()` the
  module (your `host.ts`, `mu serve` or `mu daemon run`).
- **`env()` is never text.** Turned into a string it throws, and a secret
  written as `"env:NAME"` or `"env('NAME')"` is refused: either would be a key
  anyone reading the module could sign with.
- **A `sync.json` from before is not read.** `mu serve` and `mu daemon run`
  refuse to start while it is there. Move its entries into the module and
  delete it: [Porting](../04-reference/07-porting.md#syncjson) has each field.
- **A secret written as a string** works, and puts the secret in the module's
  file. Name it with `env()`.

## What goes back

| | Comes in | Goes back |
| --- | --- | --- |
| [GitHub](./02-github.md) | Issues, pull requests, comments, reviews, CI | Only where a repo sets `mirror` |
| [Linear](./03-linear.md) | Issues, comments, state, labels, assignee, priority, project | Yes, unless a team sets `mirror: false` |
| [Slack](./04-slack.md) | Channel messages and thread replies | Yes, unless a channel sets `mirror: false` |
| [Notion](./05-notion.md) | Pages in a database, their Status, comments | Yes, unless a database sets `mirror: false` |

- **Replies** in a synced thread are posted on the platform once, and the copy
  that comes back as a webhook is not imported again.
- **Threads started on the board** in a mapped channel open an issue, post
  to the Slack channel, or make a Notion page, and their replies follow them
  there.
- **Edits and deletes** follow a message to its copy, in both directions,
  except out to Linear, which keeps a comment as first sent. Going out they
  are best effort: a platform that refuses one is skipped.
- **`--no-sync`** on a message keeps it on the board.
- **Labels and reactions never leave the board.** A platform's own labels
  and assignees come in, as `tag.*` and `assignee.*` on the thread: see
  [GitHub](./02-github.md#what-it-is-filed-under) and [Linear](./03-linear.md).

A sync makes threads, not tasks. `mu tasks create <id>` makes one a task.

## Writes a run makes after reading outside text

Text that came from a platform or an inbound webhook is marked untrusted (see
[Threads](../01-concepts/04-threads.md)). An agent that read it may be
steered by it. So sync holds what a run's agent writes once its task's
thread held such text, and a person lets each message go:

- **What is held:** a message, a reply, an edit or a delete of a copy, a
  message a schedule the run set sends later, and a progress reply. Each
  comes from a token made for the run. The board stamps the run on what the
  token writes (`run: { task, epoch }`), from its own record of the token,
  so the agent can't drop it. Releasing or completing the claim changes
  nothing: the token stays the run's. A run's token can't make another
  token, which wouldn't carry the mark.
- **When it is held:** the run's task thread held an untrusted message
  before the write. This is the least the board can tell: reads aren't
  logged, so outside text the agent read anywhere else doesn't count.
- **A workflow run's summary**, which quotes what the run's agents said, is
  held when the thread it answers, or any of the run's task threads, held
  untrusted text. An edit of a summary is held the same way.
- **What goes at once:** a person's own reply in the same thread, and
  anything a run wrote before its thread held untrusted text.

Each held message is a `sync.held` event, with reason `untrusted_run`, and a
row in `mu sync held`, with its words and their revision. Read it, then
release the revision you read:

```bash
mu sync held
mu sync release 14 --revision 1
```

A release that names a revision the message is no longer at is refused
(`release_stale`). Sync sends it once, to every platform that held it, at the
revision you released. If it changed before it went, sync holds it again
for you to read.
A run can't release its own words: `mu sync release` refuses a token held to
channels, a profile, and any caller whose principal holds a live claim
(`release_refused`). A [notification](../03-guides/25-notifications.md)
can tell you when something is held.

The hold is on unless the module turns it off with
`file({ sync, holdUntrustedSync: false })`, or
`board({ sync, holdUntrustedSync: false })`. The trade-off: with it on,
an agent's replies to synced threads wait for a person.

**Limits:**

- **Which runs are marked.** A run's token is marked when the runner holds
  the task's claim as it makes the token. Two runs do: a local `mu run` on a
  served board, and a cloud worker started with
  `mu run --ready <channel> --loop --runner <name>`. A cloud run of one task
  by ID gives the agent a token that isn't marked yet, so what it writes
  isn't held. A cloud agent's token keeps what it writes on the board in
  any case (`noSync`).
- **A local run that can't make a token.** A plain local `mu run` with no
  profile (`--as <name>` or `MUSTER_PROFILE`), or with a token that can't
  make tokens, gives the agent your token, as before. What it writes isn't
  marked and isn't held, and `mu run` warns of that. A token held to
  channels, as a request to join or `mu token exchange` gives, can't make
  tokens. A sandboxed run, and a run
  whose task thread already has untrusted text, is refused instead
  (`agent_token_needed`). That look is made once, before the agent starts.
  Untrusted text that comes in while it works doesn't stop it, and the
  agent still holds your token when it reads that text.
- **Inside a cloud runner.** A `mu run` with `MUSTER_RUNNER` set takes its
  token held to channels as the runner's, already made for the run. It
  passes it on with no warning and doesn't look for outside text first.
  The runner sets it; don't set it yourself.
- **A board in a file.** A run there has no token to mark, so what its
  agent writes isn't held. An agent that isn't confined shares your
  principal and can write the board's file. No rule on the board binds it.
  A served board is the strong form.
- **Outside sync.** A runner that opens a pull request sends text outside
  sync. That isn't held.
- **Replies to a held thread.** A thread a run started on the board has no
  copy on the platform while it is held. Replies posted to it before it is
  released stay on the board.

## Files

Files on a message follow it where the platform allows. Experimental: file
sync has not yet been run against a live account.

| | Comes in | Goes back |
| --- | --- | --- |
| [Slack](./04-slack.md) | Files on a message | Uploaded, and shared into the thread after the text |
| [Linear](./03-linear.md) | Files uploaded to Linear and linked from the text | Uploaded to Linear, and linked from the text |
| [GitHub](./02-github.md) | No: a link to an attachment stays in the text | No: GitHub has no upload API. The text names each file |
| [Notion](./05-notion.md) | No | No: each file is named in the comment, and stays on the board |

The rules are the same for each platform:

- **A file comes only from the platform's own file host**: `files.slack.com`
  or `uploads.linear.app`, over https, with no redirect followed. A link to
  anywhere else stays text and is never fetched, so a message can't make the
  board fetch an address of its choosing. The platform's token goes only to
  that host.
- **The same limits as `--attach`**: up to 10 files of up to 25 MB each.
  The board stops reading a file as soon as it passes 25 MB.
- **A day's allowance per sync.** Anyone who can post in a synced place can
  send files, so each sync brings in at most 500 MB of them a day (UTC).
  Past that a file is named, not stored, and one with no size given is not
  even fetched. Bytes count when they are stored, so deleting the message
  gives none back. Set `filesPerDayMB` on the sync, `github({ ..., filesPerDayMB: 100 })`,
  to change it.
- **Any content type.** The board keeps the type as data and only ever hands
  a file out as bytes: it never shows one in a page.
- **Nothing is lost without a word.** A file that is too big, on another
  host, or that the platform would not hand over is named in a line at the
  end of the text: `[file not imported: core.dump: 26.0 MB, over 25 MB]`.
  Going out it reads `[file not sent: ...]`.
- **No credential is kept.** What the board stores is the file, its name,
  type and size. A file's platform URL leaves with the rest of the webhook
  once it is imported.
- **Once each way.** A file is fetched once, when its message is new: a
  message the board already has, or one it sent, fetches nothing, and the
  board knows the files it uploaded when they come back. Nothing is fetched
  for a place that isn't mapped.

A webhook is answered first and its files are fetched on the next tick of
`mu serve` or the daemon, so a message with files arrives a moment after the
rest. Replies after it in its thread wait for it. A tick fetches up to
50 MB, and leaves the rest for the next one. A file that fails is tried
again on five ticks, alone: the files that came are kept. Then the message
comes without it and says so.

Files added or removed by an edit don't follow it. Deleting a message on the
board doesn't remove the files it put in a Slack thread.

## When delivery fails

A delivery that fails is tried again on the next tick, and the messages after
it wait their turn. After five tries the board records a `sync.failed` event on
the thread, with a short code for the platform's answer (`platform_422`), and
the next message goes.

A platform that is down or busy uses none of those tries. That is a 5xx, a 429,
or no answer at all. The board stops asking that platform for 1 second, then 2,
4 and so on, up to 5 minutes, and sends as soon as it answers again. A message
still waiting after 24 hours gets its `sync.failed` and the next one goes.

The board keeps that pause in its own file, by the sync's name. A restart, or
another process syncing the same board, waits it out too, and the 24 hours
count across a restart. A pause nobody has tried again for 10 minutes means
the host was off: the next failure starts the count afresh, so a host that
comes back after a day gives nothing up for one failure. `mu daemon status`
shows a platform that is down on its `sync` line, and `mu doctor` reports it
as a problem.

A send that gets no answer may have reached the platform all the same: no
answer in time, a 5xx other than 503, or a connection that broke once made.
The board doesn't send it again blindly. Each message carries a marker that
nobody sees:

| Platform | Marker |
| --- | --- |
| GitHub | An HTML comment at the end of the issue or comment, `<!-- muster:<marker> -->` |
| Slack | Message metadata of type `muster_message` |
| Linear | The comment's or issue's own ID, which the board chooses |

Before the next try, the board looks for the marker on the platform, on posts
its own bot wrote: set `bot` in the sync (or use a GitHub App) for this to
work. If it finds the message, it records it as delivered. If it doesn't, it sends the
message. Notion has nowhere to put a marker, and a sync with no `bot` can't tell its
own posts from anyone's. There, a message whose send got no answer gets a
`sync.failed` with `unconfirmed` and is not sent again:
look at the page, and reply again if it isn't there. A sender that died
mid-send is treated the same way.

What comes in is held to the same rules. An event the board can't read or
import after ten tries, or after 24 hours of the platform being down, is given
up with a `sync.dropped` event on its thread, or in the channel its place
maps to. An event the filter drops, or one a platform read turns out empty,
leaves no event: it was never for the board.

```bash
mu tail web/ --type sync.failed --type sync.dropped
```

## A filter for what comes in

`filter` names a command of yours, `filter: ['/Users/ada/bin/scrub.sh']`, or is
a function `(text) => string | null`. Text on its way in is given to the
command on stdin; what it prints is kept, and a non-zero exit drops the event. Use it to
strip secrets, or text written to steer an agent.

```bash
#!/bin/sh
# Drop anything that carries a GitHub token; keep the rest as it is.
text=$(cat)
case "$text" in *ghp_*) exit 1 ;; esac
printf %s "$text"
```

It runs with `PATH` and `HOME` only. It sees a message's text, not the names
of a platform's labels or assignees, which come in as labels.

The filter sees the text, with the lines that name files not imported. It
never sees a file or a file's name. So it decides first: a message it drops
fetches nothing, and a message whose text it changes keeps none of its
files, and says so: `[files not imported: the filter changed this message]`.
Text it passes as it is, give or take a final newline, keeps its files.

## After downtime

Platforms resend what wasn't answered, for a while. Beyond that, the ticker
asks GitHub and Linear for the issues, pull requests and comments since the
last event it received, Slack for each mapped channel's messages and thread
replies, and Notion for the pages changed in each mapped database and their
comments, and imports what it missed.

- **Where it starts** is noted when `mu serve` or the daemon starts, before
  the first webhook, five minutes before the last event received, in case
  the clocks differ. What it reads again is known already.
- **Every tick** goes on with it until a read gets to the end. That includes
  one noted by a `mu serve` restarted while the daemon kept running.
- **A refusal**, such as a rate limit, waits five minutes, then the platform
  is asked again from the same point.
- **A read cut short** by its page cap goes on a minute later from the
  newest change it read.
- **A state the board changed after the platform's copy was read** is left
  as it is.
- **Notion** gives up to 1,000 changed pages a database. A comment on a page
  that didn't otherwise change while the board was down isn't found: see
  [Notion](./05-notion.md#catching-up).
- **More changes made at one moment than a read can take** are gone past.
  The daemon logs `skipped   sync <key>: changes made at <time> may not have
  been read`.

## Reaching the board

`mu serve` listens on 127.0.0.1. A platform needs a public HTTPS address that
forwards to it: a tunnel, or a proxy on a server. Pass its name with
`--allow-host`. Each platform also needs an app or a webhook of its own; the
platform pages say what.
