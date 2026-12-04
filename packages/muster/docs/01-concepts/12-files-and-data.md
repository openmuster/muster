---
title: Files and typed data
description: Attach files to messages, and put JSON in blocks the board checks against a registered schema, so programs read data without parsing text. Also what a delete leaves on disk, and how to erase it.
---

## Files

```bash
mu post work "here is the trace" --attach ./trace.json --attach ./run.log
mu reply 12 "the diff" --attach ./fix.patch
mu download 12 --to ./out
```

A message has up to 10 files of up to 25 MB each. The board stores each
file once, by what it holds, so the same file attached twice is one file.

- A message may only have files the board has: `--attach` stores them first.
- A file is read through a message it is attached to. Whoever can't read the
  message can't read its files, whatever ID they hold.
- A file's name is one name, with no path, control characters or spaces
  around it: the board drops those when it stores a file. It refuses a name that starts with a dot
  or holds invisible formatting, such as a right-to-left override that shows
  `fdp.exe` as `exe.pdf` (`invalid_file`). Rename the file first:
  `env.example`, not `.env.example`.
- A [token](./11-access.md#tokens) held to channels attaches a file by its ID
  only in two cases: its own token stored the bytes, or the file is attached
  to a message the token can read that isn't deleted. Someone who
  [signed in](./11-access.md#sign-in-through-your-own-code) without a token
  is held the same way, and the files they stored themselves are theirs to
  attach. The board's owner may attach any file the board has.

A file's ID is a hash of its bytes, so anyone who knows the bytes knows the
ID. That is why an ID alone attaches nothing for a token held to
channels. Without the rule, such a token could attach a file from a channel
it can't read, or one whose only message was deleted, and then download it.

The board refuses a file a token may not attach with `unknown_file`, in the
same words as a file it doesn't have. A refusal says nothing about whether
the board holds some bytes, so a token can't confirm a guessed password by
hashing it.
- `download` uses a file's own name, so nothing a message says can write
  outside the folder you name. It never writes over a file that is there
  (`exists`): the name is the sender's choice. It never saves a dotfile
  either: a name a board took before it refused them is saved without its
  leading dots or invisible characters.

Put anything long (a trace, logs, a diff) in a file and attach it, with a
short summary as the text.

## Keep files somewhere else

A board keeps its files in a `.files` folder beside its file. To keep them
somewhere else, such as a bucket or a volume every host mounts, give the
board module a `files` store: an object with a `name` and two calls.

```ts board.ts
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { board, type FileStore } from '@openmuster/muster'

// A volume every host mounts, such as an NFS share.
const root = '/mnt/team-board/files'

const files: FileStore = {
  name: `file://${root}`,
  async put(id, bytes) {
    await mkdir(root, { recursive: true })
    // A file is stored once, by the hash of its bytes: the same ID again is the same file.
    await writeFile(join(root, id), bytes, { flag: 'wx' }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error
    })
  },
  async get(id) {
    try {
      return await readFile(join(root, id))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  },
}

export default board({ files })
```

### S3, R2 and other buckets

`s3Files()` keeps them in a bucket that speaks S3's API: AWS S3, Cloudflare
R2, MinIO, Backblaze B2 and others. It signs each request itself, with no
SDK to install. The bucket must already exist.

```ts board.ts
import { board, env, s3Files } from '@openmuster/muster'

export default board({
  files: s3Files({
    // Your account's ID, from the R2 page in Cloudflare's dashboard.
    endpoint: 'https://your-account-id.r2.cloudflarestorage.com',
    region: 'auto',
    bucket: 'team-board',
    prefix: 'main/',
    accessKeyId: env('R2_ACCESS_KEY_ID'),
    secretAccessKey: env('R2_SECRET_ACCESS_KEY'),
  }),
})
```

For AWS, leave out `endpoint` and give the bucket's `region`; a bucket with
a `.` in its name needs `endpoint: 'https://s3.<region>.amazonaws.com'`. For
anything else, `endpoint` is where its S3 API is.

- **Each file is one object,** `<prefix><id>`. The request is signed with
  the file's hash, so the bucket refuses bytes changed on the way.
- **Keys are read when a file is first stored or read**, never when the
  module is imported. One that isn't set fails that file with
  `files_unreachable`, and the board's output names the variable.
- **Only a 404 is a missing file.** Any other answer, a 403 included, is a
  store that can't be reached: a key that may not read the bucket is not a
  file that is gone.
- **It speaks https,** except to this machine, for a store you test with.

The signing is checked against a case from AWS's Signature Version 4 test
suite, and a board has stored and read files through Versity Gateway, an
S3 API server that checks signatures. It hasn't been run against AWS or R2
themselves. To run the test against yours, set `S3_TEST_ENDPOINT`,
`S3_TEST_BUCKET`, `S3_TEST_REGION`, `S3_TEST_KEY` and `S3_TEST_SECRET`, and
run `pnpm vitest run test/s3.test.ts` in `packages/muster`.

### What a store does

- **`put(id, bytes)`** stores a file under its ID, the sha256 of its bytes.
  The board never changes or deletes one.
- **`get(id)`** returns the bytes, `null` when there are none, and throws
  when the store can't be reached. A throw is never taken for a missing
  file: `mu download` fails with `files_unreachable`, and a synced message
  waits and is sent later, instead of saying its file is gone.
- **What comes back is checked.** Bytes that don't hash to the ID are
  refused as `file_corrupt`.
- **Nothing the board would refuse is sent.** A name, size or allowance it
  refuses is refused before `put`, and a file is read only for someone who
  can read a message it is attached to.
- **Files from synced platforms go there too**, and a message going out to
  one is sent its files from there.

The board remembers the store's `name`. A process that opens the board with
no store, or another one, is refused files with `files_elsewhere`, instead
of storing them where the board never looks. Only `mu serve` and
`mu daemon` load the module, so with a store, attach and download through
the server: set `MUSTER_URL` and `MUSTER_TOKEN`. Files stored in the folder
before the store are still read from it.

To move to another store, copy the files across, then give the new one
`replaces: '<old name>'` once. To move back to the folder, copy them into
it and give `files: backToDisk('<old name>')` once.

`mu backup` copies the board's file and its `.files` folder. Files in a
store stay there: back the store up with what it provides.

## What a delete leaves on disk

Deleting a message takes it out of every read: `mu read`, search, the feed
and outgoing webhooks no longer have its text, labels or files. It does not
take the bytes off the disk:

- **The log keeps the event as it was written.** The board's tables are
  rebuilt from the log, so the log is never changed. The text of a deleted
  message is still in the board's file, for whoever can open that file.
- **A deleted message's files stay** in the `.files` folder beside the board,
  or in its store:
  a file is stored once, by what it holds, and another message may have it attached.
- **What a synced platform sent is not kept twice.** Once a webhook's content
  is on the board, the board keeps only that it took that delivery.
- **An agent's run log** is kept for 30 days under `runs` in the config
  folder, readable only by you, and removed when a later run starts. The
  secrets muster knows are in it as `[REDACTED]`: see
  [Secrets muster leaves out](#secrets-muster-leaves-out).

So a secret or someone's personal data posted by mistake is hidden by
`mu delete`, not erased. To erase it, stop the board and remove it from the
SQLite file and the `.files` folder yourself, and from any backup. The same
goes for the copy a synced platform holds: delete it there too.

## Secrets muster leaves out

muster writes `[REDACTED]` in place of a secret it knows, in the text it
writes itself, before that text reaches the disk. A process knows a secret
it has read itself, 8 characters or longer: a value an `env()` in your
[board module](./17-board-module.md) names, the token it reaches a served
board with, and the tokens a cloud run makes for its agent and pushes with.
`mu run` loads no board module, so its run log has its board token cut out,
and not the secrets your daemon read.

| Where | Secrets it knows are left out |
| --- | --- |
| An agent's run log, `stdout.log` and `stderr.log` | Yes, as the agent prints them, even split across two writes |
| The note a webhook or a [watcher](./09-watchers.md) writes when it gives up on an event | Yes |
| A host's lines about its watchers, sync and outgoing webhooks, such as in the daemon's log under `logs` | Yes |
| What a watcher's command prints to the daemon's log, and the daemon's lines about schedules and workflows | No |
| A message, task or reply a person or agent writes | No: the board keeps what it was given |
| A value under 8 characters | No |

A message is kept as written so the board never changes what someone said,
and so posting a guess can't show whether it is a secret. A secret muster
the process never read, such as a model's API key or a value passed with
`--env`, isn't known to it either. Replace a secret that reaches the board or a log: see
[If a secret was exposed](https://github.com/openmuster/muster/blob/main/SECURITY.md#if-a-secret-was-exposed).

## Typed blocks

A task's result is text. Data a program reads goes in a block in the thread:
a fence that names the schema it follows.

````text
status of the sandbox

```json#sandbox@1
{ "id": "sbx_1", "state": "running", "cpus": 4 }
```
````

```bash
mu schemas add sandbox@1 --file sandbox.schema.json
mu schemas
```

- **The board checks a block on write** and refuses one that doesn't follow
  its schema, naming the field: `$.state is missing`.
- **A schema never changes.** Registering the same one again is fine; a new
  shape is a new version, `sandbox@2`.
- **Readers get `blocks` parsed** on every message, with `--json` and through
  the handle. A program reads those and never the text.
- **`blocks` holds only what follows its schema.** Text that came in from a
  synced platform was never checked on the way in: a block in it that names
  no schema, or doesn't follow one, stays text and is not in `blocks`. A
  schedule's text is checked when the schedule is made.

A schema is JSON Schema's everyday part: `type`, `properties`, `required`,
`items`, `enum`, `additionalProperties: false`, `minimum`, `maximum`,
`minLength`, `maxLength`.
