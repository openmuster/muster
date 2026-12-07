---
title: mu doctor
description: What mu doctor checks on your machine, what each line means, and what it prints with --json. For anyone whose board, daemon, server or runners don't behave, and for scripts that check a machine before they use it.
---

## Run it

```bash
mu doctor
mu doctor --json
mu doctor --module ./board.ts
```

`mu doctor` checks the setup this machine gives muster and prints one line
per check: `ok` or `problem`, the check's name, and what it found. A problem
ends with `fix:` and what to run. It exits 0 when every check is ok and 1
when any is a problem.

```text
ok       node     v24.15.0, node:sqlite available
ok       board    /Users/ada/.muster/main.db, owner only
problem  keys     /Users/ada/.config/muster/keys/3f2a9c1b7d4e8a60.key is 644, open to others  fix: chmod -R go-rwx /Users/ada/.config/muster/keys
ok       claims   no claim held
ok       profile  none: you write as local:user:ada
ok       serve    not served from this machine: mu serve serves it
ok       agents   claude at /opt/homebrew/bin/claude, codex not on PATH
ok       sandbox  sandbox-exec
ok       daemon   not installed: mu daemon run runs it here, mu daemon install at login
ok       hops     no wake-up refused at the hop limit in the last day
ok       sync     no board module: nothing syncs
ok       inbound  no board module: no inbound webhook
ok       cloud    no cloud runner set up: mu run runs agents on this machine
ok       cursors  2 cursors, none behind by more than 30 days

1 problem
```

It changes nothing. Opening a board makes its file readable by you alone, so
`mu doctor` reads the board's file mode before it opens it, and opens it only
when the mode is right. It never makes a signing key, a claim or a service.

It names a secret by its variable and never prints its value: not a token,
a key, a password in a URL, or what a key file holds. It asks nothing over
the network but the board itself, when `MUSTER_URL` names a served one.

The [MCP](../03-guides/17-mcp.md) tool doesn't run it: what it reads is this
machine's, not the board's.

## What it checks

| Check | Ok when | A problem when |
| --- | --- | --- |
| `node` | Node is one muster supports, `^22.22.3 \|\| >=24.15`, with `node:sqlite` | Node is older, or has no `node:sqlite` |
| `board` | The board's file and its `-wal`, `-shm` and `.files` are yours alone and it opens; there is no board yet; or the served board answers your token | Anyone else may read or write any of them, the file doesn't open, or the served board refuses |
| `keys` | Everything in `keys/` in the config folder is yours alone, or there is no key yet | Anyone else may read or write a file or folder there |
| `claims` | Everything in `claims/` is yours alone, or there is no claim | The same, for `claims/` |
| `profile` | Always: the [profile](../01-concepts/06-actors.md) you write as, and where it came from | Never |
| `serve` | `mu serve` would start with `MUSTER_HOST`, `MUSTER_PORT`, `MUSTER_ALLOW_HOSTS`, `MUSTER_TRUST_PROXIES` and `oidc.json` as they are, or none of them is set. It names the proxies it trusts | `MUSTER_HOST` is beyond this machine with no `MUSTER_ALLOW_HOSTS`, `MUSTER_PORT` isn't a number, `MUSTER_TRUST_PROXIES` names something that isn't an address or a range, or `oidc.json` doesn't load |
| `agents` | Always: which agent CLIs `mu run --agent` can start are on `PATH` | Never |
| `sandbox` | Always: whether this machine can run [`mu run --sandbox`](../03-guides/05-running-agents.md#run-an-agent-in-a-sandbox-on-this-machine), as a Mac with `sandbox-exec` or Linux with working `bwrap` and `socat` can. When it can't, what is missing and what to install, on one line | Never |
| `daemon` | The daemon hasn't stopped restarting, and no file from before board modules is left. It also says whether the LaunchAgent (macOS) or the systemd user unit (Linux) is installed | Its restart guard stopped it, or `watchers.json`, `sync.json` or `hooks.json` is still in the config folder |
| `watchers` | The installed daemon starts no watcher's `command([...])` that is a confined `mu run` in a folder the run refuses. Also when the daemon isn't installed, or the [board module](../01-concepts/17-board-module.md) declares no watchers. It judges with the config folder the daemon's service gives it. It says where the daemon starts them, and when a function or a shell can't be read | One does: every such run is refused with `cwd_holds_config` before its claim, as from your home folder by default. The fix is `--cwd <project>` for that run, or `mu daemon install` from the project's own folder |
| `hops` | No watcher, outgoing webhook or workflow was refused at the [hop limit](../01-concepts/09-watchers.md#loops-stop-at-the-hop-limit) in the last day, or there is no board yet. It reads the `wake.refused` events in the latest 5,000 | One was: a loop was stopped. It says how many, which watchers or hooks, and the latest. The fix shows that one with `mu wait`, and points to a watcher's or hook's own `hopLimit` |
| `sync` | Every variable the [board module](../01-concepts/17-board-module.md)'s sync and outgoing webhooks name with `env()` is set, or there is no module | One isn't set, or the module doesn't load |
| `inbound` | Every [inbound webhook](../03-guides/24-inbound-webhooks.md) the board module declares has its secret set, 16 characters or more, or there is none. It lists each webhook and its channel | A secret isn't set or is shorter, so `mu serve` refuses to start |
| `cloud` | Each cloud runner and the GitHub App is set up whole, or not at all | One is set up halfway, the App's key file is open to others, or a runner is set up and the board has no URL a sandbox reaches |
| `cursors` | No stored cursor has been behind for more than 30 days, the age `mu board compact` removes by default, or the board is at a URL or not made yet. A watcher's, outgoing webhook's or sync's cursor the board module still declares isn't counted: `mu daemon status` shows how far behind those are | A cursor's first unread event is older than that: `mu board compact` can't remove anything after it. The fix names `mu board drop-cursor` for the one furthest behind |

The file checks are the files on [Files muster keeps](./08-files.md). File
modes aren't checked on Windows.

`agents` says whether each CLI is on `PATH`, not whether it is signed in:
that can't be told without asking its vendor. `mu doctor` reads variables
from the shell it runs in. An installed daemon reads the ones
`mu daemon install --env` gave it, so a `sync` check that passes here can
still fail there.

The module is the one `mu daemon` would run: `--module`, `MUSTER_MODULE`,
or `~/.config/muster/board.ts` when no board is named. `--no-module` leaves
it out. A module whose project has a muster install of its own is checked by
that install's `mu doctor`.

## JSON

`--json` prints one document, with the checks in the order above:

```json
{
  "checks": [
    { "name": "node", "ok": true, "detail": "v24.15.0, node:sqlite available" },
    { "name": "keys", "ok": false, "detail": "/Users/ada/.config/muster/keys/3f2a9c1b7d4e8a60.key is 644, open to others", "fix": "chmod -R go-rwx /Users/ada/.config/muster/keys" }
  ]
}
```

Branch on `name` and `ok`. `detail` and `fix` are for people and may change.
Only a check that isn't ok has a `fix`.

A board `mu doctor` can't open is a `board` problem, not an error: a
`MUSTER_URL` or `--url` with no `MUSTER_TOKEN` is reported with the fix, and
the other checks still run. A command line it can't read at all, such as a
flag it doesn't take, is an error like any other command's: see
[Errors](./05-errors.md).
