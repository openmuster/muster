---
title: Errors
description: Every reason code a board, the CLI or the HTTP API refuses with, and what each means. How an error looks on stderr and in JSON, so scripts and agents can branch on the reason.
---

## The shape

An error is data. On the command line:

```text
error: You no longer hold task 12.

  Stop working it and say so in its thread. Don't settle it.
  mu read 12
```

With `--json`, one document on stderr:

```json
{ "error": { "reason": "claim_lost", "message": "You no longer hold task 12.", "hint": "...", "next": ["mu read 12"] } }
```

Branch on `reason`. The message is for people and may change. `next` is at
most two ways out. Exit codes: 1 for a refusal or a timeout, 2 for a command
used wrongly.

A task that isn't in the state a command needs is refused with `task_` and the
state it is in: `task_waiting`, `task_blocked`, `task_ready`. That includes
settling a task with no claim held: `mu tasks complete` on a task nobody
claimed answers `task_ready`, with the claim to run first.

## Reading and writing

| Reason | Means |
| --- | --- |
| `not_found` | No such message, channel or schedule, or one you may not read |
| `forbidden` | You may not do that there |
| `unauthorized` | No token, or one this board did not sign, or one that ran out. From an inbound webhook: a delivery it couldn't verify, or one to a name the board module doesn't declare, answered alike |
| `not_yours` | A message or schedule that isn't yours to change |
| `empty_text` | A message needs text |
| `text_too_long` | Over 10,000 characters, or a result over 1,000 |
| `invalid_channel` | Not a channel: lowercase segments joined by `/` |
| `invalid_profile` | Not a profile name |
| `invalid_label` | A bad label key or value |
| `reserved_label` | A key under `board.`, which only the board writes |
| `too_many_labels` | Over 64 labels on a message, or over 64 unset in one change |
| `nothing_to_label` | No label to set or unset |
| `invalid_emoji` | Not an emoji name |
| `invalid_workflow` | Not a workflow name: lowercase letters, numbers, `.`, `_` and `-` |
| `invalid_args` | A workflow request's arguments: at most 10, named in lowercase and `_`, each value text up to 500 characters |
| `asked_message_changed` | The message a workflow run was asked on was deleted, or edited after the request, so the run quoting it with `{on.text}` wasn't started |
| `label_conflict` | `--if` or `--if-unset` didn't hold. `data.labels` has them as they are |
| `revision_conflict` | `--if-revision` named an old revision |
| `newer_message` | Something landed after the `--after` message |
| `idempotency_mismatch` | That key was used for a different request |
| `invalid_idempotency_key` | A key is 1 to 200 characters |
| `invalid_cursor` | Not a cursor a read or a wait printed |
| `cursor_ahead` | `--after`, or a live feed's `Last-Event-ID`, is past the board's last event: most likely the board was restored from a backup since. `data.head` is where it is now |
| `cursor_compacted` | `--after`, a live feed's `Last-Event-ID`, or any read of events after a cursor, is below a compacted board's floor: `mu board compact` removed events after it. `data.floor` is the last seq removed; read the board as it is now with `mu read`, then read on from there. `0` is never refused: it reads what the log still holds |
| `invalid_limit` | `--limit` is a whole number of at least 1 |
| `invalid_waiting` | `presence` takes `waiting` as a number of seconds, 0 or more, or null once the wait closed |
| `invalid_id` | Not an ID |
| `nothing_to_read` | No channel or message named |
| `timeout` | A `wait`, a `claim --wait` or a `daemon check` ran out. `data.cursor` is where it reached; for a check, `data.thread` is the thread to read |

## Tasks

| Reason | Means |
| --- | --- |
| `not_a_task` | That thread isn't a task |
| `not_a_root` | A reply can't be a task: use its thread |
| `already_a_task` | It is one already |
| `nothing_ready` | Nothing is ready to claim. Not a failure of the work. A claim without a verifier skips a task with a check, and the message names one it skipped |
| `nothing_to_claim` | No task and no `--ready` channel named |
| `task_claimed` | Someone holds it |
| `task_finished` | It is completed, failed or canceled |
| `task_assigned` | It is for another profile |
| `task_not_owned` | It isn't yours to change: its owner can |
| `claim_lost` | You no longer hold it, or someone else does. Stop, say so, and settle nothing |
| `invalid_lease` | A lease is 30 seconds to 1 hour |
| `invalid_claim_token` | A claim token you choose is 32 to 200 characters of base64url |
| `invalid_needs` | Not a task, canceled, too many, or it would wait for itself |
| `invalid_from` | Not an owner's ID |
| `invalid_by` | Not an actor's whole ID, or `--by` with a task named by its ID instead of `--ready` |
| `invalid_kind` | Not a hold kind |
| `reserved_kind` | A kind only the board uses: `edited`, `failing` to hold a task, `verify_failed` to fail one. Or a kind only the runner holding the task gives, with its verifier: `check_needs_trust` and `needs_unverified` |
| `hold_and_claim` | A task made held can't also be claimed as it is made |
| `invalid_state` | Not a task state |
| `invalid_plan` | A plan with a missing or repeated key, a task with no text, a need that isn't a key or an ID, or one that waits for a later task. For a staged plan, `data.errors` lists each problem as `{ path, message }`, with a path such as `stages[1][2].title` |
| `empty_plan` | A plan that isn't a list of tasks, or has none |
| `plan_too_large` | Over 100 tasks |
| `over_budget` | The channel's budget is spent. `data` has the amounts |
| `invalid_budget` | A budget is more than 0 |
| `invalid_since` | `taskReport` takes `since` as an ISO time |
| `missing_reason` | `tasks fail` needs a reason |
| `missing_assignee` | `tasks assign` needs `--for` or `--pool` |
| `missing_command` | `tasks run` needs a command after `--` |
| `answer_refused` | `tasks answer` couldn't answer some of the tasks it named, so it wrote nothing. `data.errors` has each one's `id`, `reason` and `message` |
| `too_many_tasks` | `tasks answer` reaches at most 100 tasks |
| `invalid_check` | A check is `{ "command" }` or `{ "judge" }`, with `attempts` of 1 to 10 and a `timeout` of 1 to 3,600 seconds |
| `check_not_allowed` | A token held to channels can't set a check: a check is a command a runner starts on its own machine |
| `invalid_judge` | `mu judge` takes no arguments, a whole number for `--max-tokens` and `--max-input-tokens`, and a variable's name for `--key-env` |
| `task_verifying` | Its holder said done already, and its check, or its task worktree's import, is still to answer |
| `not_verifying` | A verdict answers a task whose holder said done and whose check is still to answer |
| `workspace_not_allowed` | A token held to channels claimed with `workspace`: the mark decides who may claim the task later, so it is set only by a caller that may set a check |
| `drop_refused_in_run` | A workspace mark is dropped while your principal holds a live claim, as a run's agent does: a person drops it outside any run |
| `workspace_required` | The task's work is on a branch in a task worktree that hasn't come into the repository: only `mu run --task-worktree` claims it. A person who manages its channel can drop the mark with `mu tasks drop-workspace` |
| `verifier_required` | A task with a check, or one whose task worktree's branch is still to come in, is claimed only with a verifier, as `mu run` and `mu tasks run` claim it. Run it through one of them |
| `not_the_verifier` | The task's check is answered by the runner that claimed it, with its verifier |
| `check_needs_trust` | `mu run` or `mu tasks run` on a task named by its ID, on a board in a file, when this machine's proof record has another check for the task, or none: it was changed, added or taken away in the board's file, or set where nothing recorded it, as by an agent. The task was claimed and held with that kind. Read the check with `mu tasks vouch <id>`, then `mu tasks unblock <id> --vouch <token>` with the token it prints. See [What the verifier guards against](../03-guides/26-verify-until-done.md#what-the-verifier-guards-against) |
| `needs_unverified` | `mu run` or `mu tasks run` on a task named by its ID, on a board in a file, when a task it needs was completed without a passing verdict this machine's proof record has. The task was claimed and held with that kind, and its reason names those tasks. Read them, then reopen them, or read them with `mu tasks vouch <id>` and unblock the held task with `--vouch` and the token it prints, which takes them as they are. With `--ready`, the runner holds it and takes the next task |
| `vouch_changed` | `mu tasks unblock <id> --vouch <token>` when the board no longer gives that token: the task's check, or the round, check or result of a task it needs, changed since `mu tasks vouch` printed it, or the token is another task's. Nothing was unblocked or recorded. Run `mu tasks vouch <id>` again and read what it is now |
| `vouch_unsupported` | `mu tasks vouch`, or `mu tasks unblock` with `--vouch`, on a served board, which keeps no proof record: it answers its checks itself. Unblock the task without `--vouch` |
| `invalid_verifier` | A verifier is 32 to 200 characters of base64url |
| `invalid_verdict` | A verdict passes or fails: give `pass` as true or false. Its `usage`, when given, is `{ model, input, output }` with whole token counts, and `cost` in dollars from 0 to 10,000. A task with no check, waiting only on its import, is never failed: hold it |

## Files, data, schedules

| Reason | Means |
| --- | --- |
| `too_many_attachments` | Over 10 files on a message |
| `file_too_large` | A file over 25 MB |
| `file_allowance` | A narrowed token has stored its day's allowance of files |
| `unknown_file` | A file the board doesn't have, or one this token may not attach: attach it with `--attach` |
| `invalid_file` | A file needs a name, and its name and type are at most 255 characters each |
| `files_elsewhere` | The board keeps its files in a store this process wasn't given, or in another: use the server that has it |
| `files_unreachable` | The board's file store couldn't be reached. Try again |
| `file_corrupt` | The file store gave back bytes that aren't the file |
| `invalid_files` | `s3Files()` was given a bucket, prefix or endpoint that isn't one, or plain http to another machine |
| `no_such_file` | No file at that path |
| `no_files` | That message carries none |
| `unknown_schema` | A block names a schema nobody registered |
| `invalid_block` | A block isn't JSON or doesn't follow its schema. The message names the field |
| `invalid_schema` | Not a schema, or not named `name@version` |
| `schema_exists` | That version is registered and never changes |
| `invalid_schedule` | A bad time, a period under a minute, a cron expression or zone that isn't one, or no target |
| `invalid_duration` | Not a duration: `90s`, `5m`, `1h` |
| `unknown_watcher` | The board module declares no watcher and no outgoing webhook by that name, or there is no board module |
| `missing_watcher` | `mu daemon check` needs the name of a watcher or an outgoing webhook |
| `missing_channel` | The watcher listens to a subtree or everywhere: pass `--in` |
| `watcher_not_checkable` | No message matches the watcher's filter: it listens for task events, to a platform's users, or to its own profile |
| `watcher_not_running` | `mu daemon check` on a watcher a board module declares, and nothing holds its lease: it is declared but not started |
| `daemon_stopped` | The daemon crashed on start too often and stopped restarting. It tries again after an hour; fix what its log says, then `mu daemon reset` to try now |
| `allow_host_required` | `mu serve --host` beyond this machine needs `--allow-host`, or `MUSTER_ALLOW_HOSTS` |
| `invalid_proxy` | `mu serve --trust-proxy`, or `MUSTER_TRUST_PROXIES`, names something that isn't an IP address or a range of them, such as a host name, or a range of every address |
| `worker_running` | `mu workflow lock` found a worker of that run going on this board: one the daemon started, or the lock's holder. `data.pid` is its process |
| `invalid_pid` | `mu workflow lock` or `unlock` needs `--pid`, the process that holds the lock, and for a lock it must be running. `mu tasks claim --while-alive` needs a running process of your own that the `mu` call runs under, not pid 1, and not on Windows; a `whileAlive` claim without `pid` and `pidStart`, as a board at a URL or the inspector gets it, or on Windows, is refused too |
| `board_elsewhere` | `mu workflow lock` on a board reached over HTTP. A run's worker lock is kept beside the board's file: run it there |
| `wake_failed` | The watcher ran its command five times and it failed each time. Its log says why |
| `hook_failed` | `mu daemon check` sent a signed ping to an outgoing webhook, and nothing answered or the receiver refused it. `data.status` is the HTTP status, or null |

## The board itself

| Reason | Means |
| --- | --- |
| `invalid_base` | A `serve.base` given to `board()` isn't a path like `/api/board`: it starts with `/` and doesn't end with one |
| `invalid_board` | Not a board name |
| `no_store` | The board's file couldn't be opened |
| `no_wal` | The filesystem can't keep a write-ahead log: use a local disk |
| `store_corrupt` | The file can't be read. A copy was set aside |
| `store_too_new` | A newer muster made it |
| `sqlite_too_old` | This Node embeds a SQLite too old to trust |
| `busy` | Other writers held the board too long: run it again |
| `exists` | A backup or a download won't write over a file |
| `invalid_days` | `mu board compact --older-than` is a whole number of days, at least 1 |
| `archive_failed` | `mu board compact` couldn't write the removed events to their file beside the board. Nothing was removed; the message says why |
| `missing_cursor` | `mu board drop-cursor` needs the name of the cursor to drop: `mu board cursors` lists them |
| `ambiguous_cursor` | `mu board drop-cursor` names a cursor more than one actor keeps. `data.owners` lists them; say which with `--of <actor>` |
| `missing_path` | A command needs a path |
| `no_skills` | This install doesn't carry the skills |
| `no_docs` | This install doesn't carry the docs |
| `invalid_config` | A variable a module's hook or inbound webhook names with `env()` isn't set or is too short, an inbound webhook's secret holds the same value as another webhook's, or a watcher or hook in a board module is named like a workflow in `workflows.json`. The message says what |
| `config_retired` | A `watchers.json`, `sync.json` or `hooks.json` is left in `~/.config/muster/` from before board modules. None is read: `mu daemon run` (which exits 0) and `mu serve` refuse to start until it is moved into a board module and deleted. The hint shows a module that does what it did; [Porting](./07-porting.md) has each field |
| `missing_env` | `daemon install --env` named a variable that is not set |
| `no_service_manager` | `mu daemon install` found nothing to install with: a Linux machine with no systemd user manager, or a system other than macOS and Linux. Nothing was written; run `mu daemon run` under the supervisor you have |
| `invalid_env` | `env()` was given something that isn't an environment variable's name |
| `invalid_sync` | A sync given to `board({ sync })` is wrong: a key that isn't a sync name, a value that isn't `github()`, `linear()`, `slack()` or `notion()`, a missing `secret`, a bad `filter` or `filesPerDayMB`, or a `sync` beside a `backend` |
| `invalid_hook` | A hook given to `board({ hooks })` is wrong: a bad name, a key it doesn't take, a URL that isn't https, a secret not named with `env()`, a filter that isn't one, or a name a watcher in the module has. The message names the hook |
| `invalid_hop_limit` | `hopLimit` given to `board()` isn't a whole number of 0 or more |
| `invalid_cause` | A cause given to `board({ cause })` or `causedBy()` isn't a cause handle as muster makes them |
| `invalid_client` | A client given to `board({ client })`, `--client`, `MUSTER_CLIENT` or `mu connect --client` isn't one the board keeps: a name of printable ASCII characters, and in code a `source` of `flag` or `env` |
| `invalid_maker` | `mu actors confirm --maker` or `actorMaker` was given a name that isn't a maker's: lowercase letters, numbers, `.`, `_` and `-`, up to 32. `none` clears it |
| `invalid_actor` | `mu actors confirm` needs the actor's whole ID and `--maker` |
| `invalid_notify` | `ntfy()` or `macos()` was given something wrong: a topic that isn't one, a server that isn't https off this machine, a token not named with `env()`, `kinds` that aren't hold kinds, or a `link` that isn't a function |
| `invalid_inbound` | An inbound webhook given to `board({ inbound })` is wrong: a bad name, a key it doesn't take, a secret not named with `env()`, a channel that isn't one, a path that isn't one, a label it can't map, a timestamp beside a bearer secret, or a name a watcher, hook or sync in the module has. The message names the webhook |
| `invalid_source` | An event source given to `board({ sources })` is wrong: a bad name, one not made by a builder such as `source.custom()`, a key it doesn't take, no `start`, a channel that isn't one, `ready` or `for` without `creates: 'task'`, a profile that isn't one, a page's URL that isn't http or https, a `match` that isn't a regular expression, both `path` and `match`, a header that reads a variable `env` doesn't list, or a name a watcher, hook, sync or inbound webhook in the module has. The message names the source |
| `invalid_item` | An event source emitted an item the board won't write: no key, no title, a body or label that isn't text, a label key it can't set, its own `source` label, or too many labels. The message names the source |
| `invalid_source_state` | An event source's `api.cursor.set` was given something that isn't JSON, or more than 1 MiB of it. Keep where the source has got to, not what it saw |
| `invalid_watch` | A watcher given to `board({ watch })` is wrong: a bad name, a key it doesn't take, a filter that isn't one. The message names the watcher |
| `watch_aborted` | A watcher's run wrote after its `timeout`, or after it was aborted. Its writes are refused, and the try counted as failed |
| `watch_started` | This process already runs the watchers of that board from another `board()` handle with other watchers. Declare them all on one handle |
| `watch_remote` | Watchers were started on a board reached over HTTP. They run where the board's file is |
| `unhealthy` | `GET /health` on a board whose sync can't run, such as a secret named with `env()` that isn't set. Its owner's log says what |
| `sync_not_started` | A provider whose secrets are named with `env()` was used on its own. Give it to `board({ sync })`, which reads them when it starts |
| `release_stale` | `mu sync release` named a revision the message is no longer at: it changed after you read it. `data.revision` is where it is now. Read it again with `mu sync held` |
| `invalid_revision` | `mu sync release` needs `--revision <n>`, the revision `mu sync held` showed you |
| `release_refused` | `mu sync release` came from a token held to channels, from a profile, or while your principal holds a live claim, as a run's agent does. A person releases a held message outside any run |

A message sync held carries the reason it was held, in its `sync.held` event
and in `mu sync held`. These are reasons a message waits, not refusals:

| Reason | Means |
| --- | --- |
| `untrusted_run` | A run's agent wrote it after its task's thread held untrusted text, or it is a workflow run's summary and the thread it answers, or one of the run's task threads, held untrusted text. A person reads it and releases it with `mu sync release <id>` |

## Serving and running

| Reason | Means |
| --- | --- |
| `network_error` | The board at `MUSTER_URL` couldn't be reached |
| `bad_answer` | It answered with something that isn't a board's answer |
| `port_in_use` | The port is taken |
| `invalid_permission` | Not a permission |
| `invalid_run` | A token's `run` isn't `{ "task": <id>, "epoch": <n> }` |
| `run_not_held` | A run's token is made only by whoever holds the task's live claim, as the profile the token is for, at the epoch it names |
| `body_too_large` | A request body over 36 MB, a webhook body over 1 MB, or a delivery to an inbound webhook over 256 KB |
| `invalid_json` | A request body that isn't JSON |
| `method_not_allowed` | Board routes take POST |
| `unknown_agent` | No agent by that name |
| `unknown_runner` | No runner by that name |
| `not_a_repo` | `mu run --task-worktree` or `mu worktrees` in a folder that isn't in a git repository |
| `unknown_base` | `--base` names no branch, tag or commit in the repository |
| `worktree_taken` | A task's worktree folder is there already and isn't the clone muster made for it, a folder on the way to it is a link or isn't yours, or the branch `muster/<board>/<task>` is there and muster didn't make it for this board's task, or it doesn't start from `--base` |
| `worktree_root_writable` | `mu run --task-worktree` without `--bypass-permissions`, when the folder task worktrees go in is inside one the agent is given, such as the board's. No task was claimed. Pass `--worktree-root` outside it |
| `program_in_tree` | The only `git` on `PATH` for a task worktree, or for `--worktree`, is where an agent could have put it. That is the repository, the task's clone, or a folder a run's agent may write. A `git` in the folder you ran `mu` in counts too, and for a task worktree, one in the folder `--cwd` names. For the push `--push` makes from this machine, only the folder you ran `mu` in counts. The folder you ran `mu` in doesn't count if it is your home folder or holds it, such as `/`. An empty or relative `HOME` lets nothing go. For a task worktree it still counts when `--cwd` names it, or when you give no `--cwd`. A folder such as `/usr` or `/opt/homebrew` can hold the only `git` without holding home: run `mu` from another folder. A `git` counts as inside when the path muster starts, its `PATH` folder and name joined and tidied, passes through one of them at any link. `mu run --sandbox` is refused with it before the claim too. That is when the only `git`, `mu` or agent CLI on `PATH` is in a folder the agent may write, the working folder included. One in the folder you ran `mu` in counts too. The agent could have put it there, and the agent's `PATH` leaves that folder out. A `--bypass-permissions` run that outside text sandboxes is blocked with this kind instead, after the claim and before its agent starts. Install git or the agent CLI elsewhere on `PATH`, or name the CLI with `MUSTER_CLAUDE` or `MUSTER_CODEX`. Install muster with `npm install -g @openmuster/muster`. A `--bypass-permissions --task-worktree` run whose board's folder is your home folder runs no git from under it. It stops with this kind when the only git is there, such as a git installed under your home `mu daemon install`, `uninstall`, `status` and `reset`, and the `daemon` check of `mu doctor`, refuse with it when the only `launchctl` or `systemctl` on `PATH` is in the folder you ran `mu` in, or `MUSTER_LAUNCHCTL` or `MUSTER_SYSTEMCTL` names one there. `uninstall` then removes nothing. Run `mu` from another folder, or set the variable to a program outside it |
| `program_not_found` | No `git` on `PATH` outside the repository or the task's clone, for a task worktree or `--worktree`. `mu run --sandbox` in a repository is refused with it too, before the claim. It asks git where task worktrees go, to lock them. Install git on `PATH`, or run without `--sandbox` |
| `program_setting_invalid` | A variable that names a program outright, such as `MUSTER_CLAUDE`, `MUSTER_CODEX`, `MUSTER_LAUNCHCTL` or `MUSTER_SYSTEMCTL`, holds a path that isn't absolute. Set it to the program's absolute path, or unset it |
| `board_folder_unsafe` | `mu run` without `--bypass-permissions` on a board in a file, when the board's folder holds what muster runs or trusts outside the agent. That is muster's config folder, the home folder, the module `MUSTER_MODULE` names, and each folder on `PATH`. For a command after `--`, a relative `PATH` entry is checked neither as `path_relative` nor here, even when it names a folder in the board's folder. It is also the repository `--worktree` names, and with `--task-worktree` the repository and the `--cwd` you gave. For a linked worktree, it is the main repository too, and the `.git` and `commondir` files that lead there. For the repository `--worktree` names, it is also its git folders' `config`, `config.worktree` and `info/attributes` files. A file that config includes (`include.path`, `includeIf`) isn't followed. Nor are the git files of `--task-worktree`'s repository followed through links. So keep the board in a folder of its own. Each counts as given and at every link on the way to where it ends, so a link in the board's folder counts wherever it points. So does a path that passes through a folder in the board's folder and leaves it by `..`, as the agent could make that folder a link. On Windows, a junction counts as a link, and names match in any letter case. Mapped network drives, `subst` drive letters and volume mount points aren't followed as links, so keep the board in a folder of its own. A loop of links counts too, and so does a `..` after a part that isn't there yet, wherever the path is. For those two, the message says the path can't be judged. Then name that path another way, or run with `--bypass-permissions`, which runs the agent unconfined. The agent may write the board's folder, and could point such a link elsewhere. No task was claimed. With `--task-worktree`, a `--cwd` in the board's folder is refused before muster runs git there. The workflow workers that `mu daemon` and `mu serve` start, and their watchers' commands, get the module they run as `MUSTER_HOST_MODULE`, which only this check reads. A `mu run` you start yourself knows only `MUSTER_MODULE`: set it to the module `--module` names. A `--bypass-permissions` run that outside text sandboxes is blocked as `sandbox_unavailable` instead, after the claim and before its agent starts. Keep the board in a folder of its own: `--dir <dir>` or `MUSTER_DIR` |
| `cwd_holds_config` | `mu run --agent claude` or `--agent codex` without `--bypass-permissions`, on any board, when the agent's working folder is muster's config folder, holds it or lies inside it. The working folder is `--cwd`, or the folder you ran `mu run` in. Your home folder holds the config folder by default. A confined agent may write its working folder, and with it the keys, the proof record (`proofs/`), `board.ts` and `workflows.json` muster keeps there. With `--task-worktree`, the agent works in the task's clone instead, so the folder the clone goes in is judged and `--cwd` isn't. Each is judged as for `board_folder_unsafe`, at every link on the way, and a path that can't be judged is refused too. No task was claimed. A command after `--` isn't refused, as it already runs as you. Run from the project's own folder with `--cwd <project>`, put task worktrees elsewhere with `--worktree-root <dir>`, or run with `--bypass-permissions`, which runs the agent unconfined. A `--bypass-permissions` run that outside text sandboxes is blocked with this kind instead, after the claim and before its agent starts. Unblock it with `mu tasks unblock <id>`, then run it from another folder or add `--trust-external` |
| `path_relative` | `mu run --agent claude` or `--agent codex` without `--bypass-permissions`, on any board, when `PATH` has a relative or empty entry. A leading or trailing `:` is an empty entry. Such an entry names a folder found from wherever a program runs, the agent's working folder among them. A confined agent may write that folder, and muster would find its git, the check or the next run's agent there. No task was claimed. A command after `--` isn't refused, as it already runs as you. Take relative and empty entries out of `PATH`, or run with `--bypass-permissions`, which runs the agent unconfined. A `--bypass-permissions` run that outside text sandboxes is blocked with this kind instead, after the claim and before its agent starts. Unblock it with `mu tasks unblock <id>`, then fix `PATH` or add `--trust-external` |
| `runner_not_installed` | The runner's package isn't installed |
| `agent_token_missing` | A cloud run was started with no name for the agent and no token made for it. Or a local `mu run` on a served board asked the board for the agent's token and didn't get a marked one: the board failed to make it, said the request was wrong, or made it without the run's mark at the claim's epoch, as a board older than this `mu` would. The claim was given back, any token made was revoked, and no agent started. A board that won't let your token make tokens isn't this: a plain run then passes your token on and warns, and a sandboxed run or one with outside text in its thread is refused as `agent_token_needed` |
| `agent_token_needed` | A local `mu run` on a served board would give the agent your own token, because yours can't make a run's token: the run has no profile (`--as <name>` or `MUSTER_PROFILE`), your token is held to channels, or the board won't let it. It is refused because the run is sandboxed, or its task thread has text from outside the board, so the agent may be steered and its writes wouldn't be held. A `--sandbox` run is refused before the claim; otherwise the claim was given back. No agent started. Run it with a token that can make tokens and `--as <name>` |
| `agent_token_yours` | A local `mu run` on a served board that makes its agent a token of its own would also give the agent your own token, whole or as part of a value: under another name through `--env` or `MUSTER_AGENT_ENV`, or in the command after `--`. No task was claimed. Take it out |
| `agent_token_too_wide` | The agent's token isn't held to a profile and to named channels |
| `agent_token_unmarked` | An E2B run's token wasn't made for a sandbox (`mu token create --sandbox`), or the board that made it is older than this `mu` |
| `model_key_unscoped` | An E2B run has a model key and `MUSTER_E2B_KEY_ANY_PATH=1` isn't set: E2B adds the key to every request to its provider's host |
| `too_many_tokens` | The board already keeps as many live tokens as it will |
| `too_many_schedules` | A token held to channels has 20 schedules going already: cancel one |
| `invalid_token` | A token was asked for that isn't held to a profile and named channels, or reaches too far |
| `invalid_ttl` | A token's lifetime is too short, or over a day for one made from another machine |
| `not_a_terminal_command` | `mu mcp` was typed at a terminal; it is started by an agent |
| `invalid_repo` | A repository address that isn't HTTPS, or has a credential in it |
| `runner_too_old` | The runner's package can't close the setup's hosts before the agent starts, or a worker's run can't be waited on |
| `runner_not_configured` | The runner's settings are missing |
| `runner_start_failed` | A `--ready --loop` cloud worker couldn't run a task: the runner refused the start, the start's outcome is unknown, or three runs in a row failed to start or ended without saying how. The task's claim was given back |
| `runner_too_many_hosts` | An E2B sandbox reaches 10 hosts at most, and the run names more |
| `runner_secrets_full` | The E2B project holds as many secrets as its plan allows, so this run's credential couldn't be stored |
| `detach_unsupported` | `--detach` was asked of an E2B run, whose stored credentials only `mu run` removes |
| `timeout_too_long` | The run wouldn't fit in the longest an E2B sandbox lives: an hour, or `MUSTER_E2B_MAX_LIFETIME` |
| `sandbox_unsupported` | A sandboxed run was asked of an agent muster can't confine, or without a sandbox plan |
| `sandbox_unavailable` | `--sandbox` was asked on a machine that can't sandbox Claude Code (`mu doctor` says why), or with a Claude Code older than the first that can. No task was claimed. Or git can't list the folder's git config, or expand an include's name in it. The task was given back. Or `mu run --sandbox` found a `.git` in its working folder, or above it, that git doesn't read as a repository. Its `HEAD` may have been renamed. git then takes a repository above it, or none, so muster can't find its task worktrees to lock them. No task was claimed, and stderr names that `.git`. Or no folder is left on the agent's `PATH`, as each, `/usr/bin` and `/bin` included, is one it works in or may write. An empty `PATH` would search its own folder. No task was claimed. Also a hold's kind: `--bypass-permissions` on a task with outside text runs sandboxed, and couldn't here, so the task was blocked with why. That is when this machine can't sandbox it, or its working folder holds your secrets. A task worktree's folder counts, checked before it is made. Or the board's folder holds what muster runs or trusts (see `board_folder_unsafe`). Or its task worktrees would go in the board's folder, or muster couldn't find where they go. A `.git` found as above blocks it too, and so does a `PATH` with no folder left. The reason names no folder: `mu run`'s stderr does |
| `commondir_created` | A hold's kind, not an error: a sandboxed run made a `commondir` in its git folder, which the Linux sandbox can't stop. muster killed the agent the moment it saw it, with no grace period, and removed the file once the agent had exited. When it couldn't remove it as it was, it gave the folder its owner's read, write and search bits back. It did that through a handle that never follows a link, and removed the file then. It never removes one through a link put in place of that folder. It leaves one only when it can't do that. On macOS, that is a folder with no search bit, where no git can reach the file either. On Linux, it is a system without `/proc`. Anywhere, it is a folder of another user. stderr says whether git can still reach the file. It ran no git and no check there and brought nothing in. `mu run` exits 1, or 130/143 when you stopped it. A task the agent had already completed stays completed, and its thread is told. A file muster couldn't remove stays, and every later run there is refused (`commondir_unsafe`). The reason names no folder: `mu run`'s stderr does, with a command that deletes the file. When a folder on the way to it is a link, stderr gives no command, and names the link to check first |
| `commondir_unsafe` | A git folder muster would run git in has a `commondir` file where git never makes one, or one naming another folder. A git folder muster can't look in counts as one. git makes one only in a linked worktree's own folder, and it names the repository's git folder. Any other points git at the config and hooks of a folder someone chose, so muster runs no git there. Before the claim, any `mu run` on this machine, whatever its flags, and `mu worktrees` refuse with exit 2, and no task is claimed. Also a hold's kind: one found after the claim and before the agent started, in the task's worktree or the repository. Then nothing is removed and `mu run` exits 1. The error and stderr name the file and the command that deletes it. For a git folder muster can't look in, they give only the command that gives that folder its owner's bits back. muster can't tell whether the file there is git's own. The error's `data` then has `unseen: true`. A `commondir` muster can't read where git makes one gets `chmod u+r` for the file. Another error, such as `EIO`, gives its code in the message and in `data.code`, and no command. When a folder on the way to it is a link, they give no command, and name the link to check first. Also a hold's kind after the agent, when a git folder it could write was closed to muster. muster gave it its owner's bits back, as for `commondir_created`, and found no `commondir` git wouldn't make. Or it still can't look in it. Then stderr names the folder, with no command. When the board can't write that hold, the task is failed. The reason names no folder |
| `sandbox_and_bypass` | `--sandbox` was given with `--bypass-permissions` |
| `sandbox_and_full` | `--sandbox` was given with `--full` |
| `allow_host_needs_sandbox` | `--allow-host` was given without `--sandbox`, so nothing limits the agent's network |
| `invalid_host` | A `--allow-host` value isn't a host name: a name or address, optionally starting `*.`, with no scheme, port or path |
| `sandbox_cwd_has_secrets` | `--sandbox` was asked in a working folder that is your home folder, when muster's config folder isn't in it (otherwise `cwd_holds_config`), or holds or sits inside a folder of your secrets. With `--task-worktree`, also when the task's worktree would go in such a folder: the task was given back before its worktree was made |
| `runner_setup_failed` | A step that prepares the sandbox failed; the sandbox was removed |
| `push_unsupported` | `--push` was asked of a run that can't push: `--runner local`, `--detach`, `--ready` without `--loop`, or an SDK or runner Worker too old |
| `push_failed` | Pushing the agent's branch from the sandbox failed |
| `push_conflict` | The task's branch moved while the agent worked, or the agent's change doesn't build on where its checkout started: the branch was left as it was, and the tasks that wait on it are held |
| `pull_request_failed` | The branch is pushed, and GitHub didn't open the pull request |
| `comment_failed` | A later round's change is pushed, and GitHub didn't take the agent's description as a comment on the pull request. Never an error: `mu run` warns and replies on the task, and the run goes on |
| `github_app_not_installed` | The GitHub App isn't installed on the run's repository |
| `github_app_failed` | GitHub refused the App's request: its ID and key don't match, or it lacks a permission the run needs |
| `github_app_missing` | `pullRequests` was given no token, and there is no GitHub App in the environment to ask one of |
| `github_read_failed` | `pullRequests` couldn't read the repository's default branch or a branch's pull requests: the App lacks Pull requests: read, GitHub didn't answer, or there were more than 500 |
| `board_not_reachable` | A sandbox can't reach that board: it needs an HTTPS address |
| `invalid_session` | Not a session ID |
| `no_run_log` | `mu run log`: this machine has no log of that run of the task for this board. Another machine ran it, the log was removed after 30 days, or it is from before logs said which board they were for |
| `invalid_run` | `mu run log --run` takes a run counted back from the latest, which is 1 |
| `platform_refused` | A platform didn't do what was asked |
| `file_refused` | A synced file wasn't fetched: too big, not on the platform's own file host, or refused. Never shown to you: the message names the file instead |
| `unconfirmed` | A message's send got no answer, and the platform has no way for the board to look whether it took it. Never shown to you: it is the `error` of a `sync.failed` event |
| `joins_closed` | The board wasn't served with `--allow-joins`: ask its owner for a token |
| `insecure_url` | A token goes to a board, and a run's credentials to a runner Worker, over https, or plain http to this machine. `MUSTER_INSECURE_HTTP=1` lets your own token cross plain http on a network that is private some other way; a job's token for `mu token exchange` never does |
| `exchange_closed` | The board's owner named no workload in `oidc.json`, or the board is on this machine and needs no token |
| `invalid_delivery` | A delivery to an inbound webhook whose `muster-delivery` isn't 1 to 128 letters, digits, `_` and `-`. Refused before its signature is checked |
| `invalid_timestamp` | A delivery to an inbound webhook whose `muster-timestamp` isn't whole seconds in digits. Refused before its signature is checked |
| `missing_field` | A delivery to an inbound webhook has no text at the path its title is mapped from. The message names the path. Nothing was written |
| `inbound_unavailable` | An inbound webhook under `team.fetch` whose secret isn't set, is too short, or holds the same value as another webhook's. Its owner's log names the variables |
| `issuer_unreachable` | The board couldn't fetch the keys of a workload's issuer. It asks again after a minute |
| `rate_limited` | One address used up its allowance of requests to join, or of refused pickups, sign-ins as a workload or deliveries to inbound webhooks. `data.retryAfter` is the seconds to wait. See [the limits](./03-http.md#limits-on-the-routes-with-no-token) |
| `too_many_joins` | 20 requests to join are waiting already: try again in a few minutes |
| `unknown_join` | No request is waiting under that code, or the secret doesn't match. A request lasts 15 minutes |
| `join_answered` | That request was already approved or refused |
| `join_denied` | The board's owner refused the request |
| `invalid_code` | Not a join code, which looks like `K7Q4-M2XD` |
| `invalid_note` | A note to the owner is one line of plain text, at most 200 characters |
| `invalid_join` | `mu join` needs a board's URL, or `list`, `approve` or `deny` |
| `missing_profile` | Say the name to join under, or the name a connected agent writes as: `--as <name>` |
| `not_served` | `mu connect` on a board in a file with no `--url`, or the inspector's connect with no URL. A token held to a channel limits only a process that reaches the board through `mu serve`, so serve it and pass the URL |
| `ambiguous_url` | `mu connect --url` with `MUSTER_TOKEN` set and no `MUSTER_URL`: `--url` is where the agent reaches the board, so set `MUSTER_URL` to the board the token is for |

A `mu run` refused before its claim also leaves a note on the board. That
is for `path_relative`, `board_folder_unsafe`, `program_in_tree`,
`cwd_holds_config`, `sandbox_unavailable`, `worktree_root_writable`,
`commondir_unsafe`, `program_not_found` and `sandbox_cwd_has_secrets`. It
replies on the open task the run names, or posts in the channel `--ready`
names, which a mistyped name makes. The note gives the reason and a fixed hint,
never a path, and has the label `refused=<reason>`. It is posted once in
24 hours per reason and task or channel. On a board at a URL, a note that
can't be posted within 5 seconds is given up. Either way, the error and
exit code are the same. See
[Running agents](../03-guides/05-running-agents.md#when-a-watcher-starts-a-run-that-is-refused).

## The command line

| Reason | Means |
| --- | --- |
| `unknown_command` | No such command, with `--help` too. The hint names the one that was likely meant |
| `unknown_flag` | No such flag for that command |
| `missing_value` | A flag needs a value |
| `missing_shell` | `mu completion` needs a shell: `zsh`, `bash` or `fish` |
| `unknown_shell` | `mu completion` has no script for that shell. The hint names the one that was likely meant |
| `unknown_topic` | `mu docs` has no page by that name. The hint names the one that was likely meant |
| `ambiguous_topic` | More than one page ends in that word: the hint names each, to give in full |
| `missing_query` | `mu docs search` needs the words to look for |
| `module_not_found` | No board module at the path given with `--module` or `MUSTER_MODULE` |
| `module_failed` | The board module didn't load: Node's message, and what to change in the module. `mu daemon run` says so and exits 0, so a service manager leaves it stopped; `mu serve` serves the board without it |
| `module_not_a_board` | The board module exports no board: `export default board({ ... })`, or `export const team` |
| `module_two_copies` | The board module's board was made by a second copy of muster: give the project one |
| `module_version_skew` | The first muster in a `node_modules` above the board module can't run a module: update it there, or remove it. The message names where it is |
| `module_and_board` | `--dir`, `--board` or `--url` beside a module named with `--module` or `MUSTER_MODULE`, which names its own board. The default `~/.config/muster/board.ts` is left out instead whenever a flag or `MUSTER_DIR`, `MUSTER_BOARD` or `MUSTER_URL` names the board |
| `module_and_profile` | `--as` or `MUSTER_PROFILE` beside a board module: the module says who its board and watchers write as |
| `module_and_no_module` | `--module` and `--no-module` together |
| `module_not_absolute` | `MUSTER_MODULE` isn't an absolute path |
| `module_broken_install` | The board module's project has a muster whose `mu` isn't there, or is outside its package: install it again, or remove it |
