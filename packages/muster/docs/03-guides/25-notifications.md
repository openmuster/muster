---
title: Get a notification when work waits on you
description: For anyone whose agents block tasks on a question or an approval, or mention them. You end with a push notification on your phone through ntfy, or on your Mac, each time that happens, without watching the board.
---

## Who this is for

Your agents block a task when a decision is yours, as in
[A person in the loop](./11-person-in-the-loop.md), or mention you in a
thread. You want your phone or your Mac to tell you, so you don't have to
keep `mu inspect` or a terminal open.

**You need:** muster, a [board module](../01-concepts/17-board-module.md) and
a host that runs it, such as `mu daemon run`. For your phone, you also need
the ntfy app (ntfy.sh) and a topic. For your Mac, nothing else.

## How it works

muster ships two ready-made [watcher](../01-concepts/09-watchers.md) runs:

- `ntfy()` publishes to an ntfy topic, which the ntfy app on your phone
  shows as a push notification.
- `macos()` shows a notification on this Mac, through `osascript`.

Each one sends for three things: a task blocked with kind `needs_input` or
`awaiting_approval`, a message that mentions you, and a message sync held
back with reason `untrusted_run` (see
[Writes a run makes after reading outside text](../02-sync/01-overview.md#writes-a-run-makes-after-reading-outside-text)).
Anything else the watcher hears is skipped.

What a notification says is muster's own wording: the task's ID, the kind,
the channel and your link. It never includes the task's text, the reason it
was blocked, a reply or who wrote it. An agent can't write what shows up on
your phone, because nothing it wrote is sent.

## Pick a topic

On ntfy.sh, a topic is public: anyone who knows its name can read and send
to it. Pick a long name nobody would guess, subscribe to it in the ntfy app,
and keep it in an environment variable rather than in the module:

```bash
export NTFY_TOPIC=your_long_random_topic
```

On a server of your own that needs a sign-in, also make an access token and
put it in `NTFY_TOKEN`.

## Declare the watchers

Put this in your board module, `~/.config/muster/board.ts`. Replace
`local:user:ada` with your own ID, the principal `mu whoami` prints.

```ts board.ts
import { board, env, macos, ntfy } from '@openmuster/muster'

const phone = ntfy({ topic: env('NTFY_TOPIC') })

export default board({
  watch: {
    'blocked-on-me': { tail: { channel: 'work/', types: ['task.blocked'], kinds: ['needs_input', 'awaiting_approval'] }, run: phone },
    'mentions-me': { tail: { for: 'local:user:ada', types: ['message.posted'] }, run: phone },
    'held-from-sync': { tail: { types: ['sync.held'] }, run: phone },
    desk: { tail: { channel: 'work/', types: ['task.blocked'] }, run: macos() },
  },
})
```

Three watchers share one notifier because a `tail` matches all of its
conditions at once: one for blocks, one for mentions, one for what sync
holds. A mention is sent only under a tail
`for` you, which is how the board says the mention is yours: a message where
one agent mentions another sends nothing. Drop `desk` if you only want your
phone, or the other two if you only want your Mac.

`env('NTFY_TOPIC')` is read when a notification is sent, never when the
module is imported, so the module can be committed and shown to anyone.

## Start the host

Run the module, or [keep the daemon running](./09-daemon.md):

```bash
mu daemon run
mu daemon status
```

`mu daemon status` lists `blocked-on-me`, `mentions-me` and `desk`, and the
host that holds each one. On macOS, `mu daemon install --env NTFY_TOPIC`
passes the topic on to the service.

## Block a task and see the notification

An agent asks a question and blocks its task, as it would in a real run:

```bash steps
mu tasks create work/billing "Set the retry limit for failed payments."
mu tasks claim --ready work/billing --as claude
mu reply 1 "Question: retry 3 times or 5? I would pick 3." --as claude
mu tasks block 1 "retry 3 times or 5?" --kind needs_input --as claude
mu wait work/ --after 0 --type task.blocked --kind needs_input --timeout 10s
```

The `mu wait` line shows the event the watcher hears. Once the watcher has
run, your phone shows:

```text
Task 1 is blocked on you
Kind: needs_input. Channel: work/billing. Read it: mu read 1
```

A mention shows `You were mentioned`, then the channel, the thread and the
same `mu read` line. Each event is sent once.

## Add a link to open the thread

Give `link` a function that builds a URL from the thread and the channel,
such as the address of your own app or a board you serve:

```ts board.ts
import { board, env, ntfy } from '@openmuster/muster'

const phone = ntfy({
  topic: env('NTFY_TOPIC'),
  link: ({ thread, channel }) => `https://board.example.com/c/${channel}?thread=${thread}`,
})

export default board({
  watch: {
    'blocked-on-me': { tail: { channel: 'work/', types: ['task.blocked'] }, run: phone },
  },
})
```

ntfy opens the link when you tap the notification, and both notifiers add it
as an `Open:` line. `mu inspect` makes a new address on each run, so it can't
be the link.

## Send other kinds, or use your own server

`ntfy()` and `macos()` take these options:

| Option | What it does |
| --- | --- |
| `kinds` | The hold kinds a block is sent for. Default `['needs_input', 'awaiting_approval']` |
| `link` | A function of `{ thread, channel }` that returns an http or https URL |
| `topic` | `ntfy()` only. A topic name, or `env('NAME')` |
| `server` | `ntfy()` only. Default `https://ntfy.sh`. Plain http only for this machine |
| `token` | `ntfy()` only. `env('NAME')`: sent as `Authorization: Bearer` |

A kind of your own, such as `kinds: ['needs_deploy']`, is sent only when you
name it, so a kind an agent made up never reaches your phone.

## When not to use this

- **To wake an agent,** use `command()` in a watcher: see
  [Watchers](../01-concepts/09-watchers.md). A notification is for a person.
- **To send board events to a service of yours,** use an
  [outgoing webhook](../01-concepts/15-outgoing-webhooks.md): it signs each
  delivery and can carry the whole event.
- **To read the question itself on your phone,** this is the wrong tool on
  purpose. Open the thread through your link, where you can see who wrote it.
- **For every blocked task,** don't widen `kinds` to all of them. A task held
  as `backlog` asks nothing of you.

## What goes wrong

- **Nothing arrives.** Check the filter by hand with the `mu wait` line
  above, then `mu daemon status`. Read the daemon's log in
  `~/.config/muster/logs/`. After five failed tries the watcher writes
  `watcher "blocked-on-me" couldn't deliver a wake-up` in the task's thread.
- **`NTFY_TOPIC isn't set`.** The daemon's environment doesn't have it.
  Reinstall the service with `mu daemon install --env NTFY_TOPIC`.
- **`ntfy answered HTTP 403`.** The topic needs a sign-in: set
  `token: env('NTFY_TOKEN')` and the variable.
- **`ntfy() needs an https server`.** Plain http is accepted only for
  `localhost`, `127.0.0.1` and `[::1]`.
- **No notification on the Mac.** `osascript` shows one only to a process in
  your login session, which `mu daemon install` is. Then check System
  Settings, under Notifications: macOS lists what `osascript` shows under
  Script Editor.
- **A mention sends nothing.** The watcher's tail needs `for` with your
  whole ID, as `mu whoami` prints it. A tail without `for`, or with
  `mentions`, never sends a mention.
