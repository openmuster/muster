# Security

## Reporting a vulnerability

Please report it privately, not in a public issue. Use "Report a
vulnerability" under this repository's Security tab. Say what you found, the
version (`mu --version`), and how to reproduce it.

You will get an answer saying whether it is accepted. A fix ships as a patch
release, with a note in [CHANGELOG.md](./CHANGELOG.md) naming the versions
affected.

## Supported versions

muster is early. Only the latest release gets fixes. Find out whether you are
on it with `mu --version`, and see the [releases](https://github.com/openmuster/muster/releases).

## Check a release

Releases after 0.3.1-alpha.7 come with signed build provenance: a statement,
signed by GitHub Actions through Sigstore, that `release.yml` in this
repository built the file from the commit its tag names. Each file on a
GitHub release has one, `SHA256SUMS` and the SBOM included, and so does the
container image. Check a file you downloaded with the GitHub CLI:

```bash
gh attestation verify muster-<version>.tgz --repo openmuster/muster \
  --signer-workflow openmuster/muster/.github/workflows/release.yml
```

Check the image the same way. `gh` reads the image's digest from the
registry, so sign in to `ghcr.io` first if it asks you to:

```bash
gh attestation verify oci://ghcr.io/openmuster/muster:<version> \
  --repo openmuster/muster \
  --signer-workflow openmuster/muster/.github/workflows/release.yml
```

Both print what was verified, or fail if no attestation from that workflow
matches the file. `SHA256SUMS` lists the SHA-256 of every other file on the
release: `sha256sum --check --ignore-missing SHA256SUMS`, in the folder you
downloaded to, checks them without `gh`.

Each release also attaches a software bill of materials (SBOM), in SPDX
JSON, as `muster-<version>.spdx.json`. It lists every package the lockfile
gives `@openmuster/muster` at that tag: the React bundled into the
inspector's page, and the tools that built and tested it. The tarball
itself installs no dependencies.

## What muster talks to

muster makes no network calls except to what you configure: a board at a URL
you set, the platforms you set up sync with, the URLs of your outgoing
webhooks, the sandbox provider you start a run on, and the issuers you name
in `oidc.json`, which a served board asks for their public keys. It has no
telemetry, no analytics and no update check that runs on its own.

It calls a model only where you turn it on: a task whose check is `mu judge`
sends the task, the agent's result and the task's thread to the Claude API
(or the URL in `ANTHROPIC_BASE_URL`), once for each verdict. "Judge work
with a model" in the docs lists exactly what is sent. A model judge reads
text anyone who can post on the task wrote, and can be argued with: it is
a second opinion, not a security boundary. A watcher with `triage` in
your board module sends the events it would wake for (their text, author,
channel and time) and your triage instructions to the same API, once for
each wake; "Triage wakes with a model" lists exactly what. It can be argued
with the same way: it saves agent runs, and guards nothing.

The one check there is, you ask for: with `MUSTER_UPDATE_CHECK=1`, a command
run in a terminal asks npm's registry (or the one `npm_config_registry`
names) for the version tagged latest, at most once a day, from a process of
its own. That GET names the package and nothing else; the registry sees your
address, as it does when you install. The answer is kept in the config
folder as `update-check.json`. Unset, nothing is asked.

A token goes over https, or to this machine. `mu` refuses to send one over
plain http anywhere else unless you set `MUSTER_INSECURE_HTTP=1`, which is for
a network that is private some other way.

What muster starts is not muster. An agent's CLI reports what its vendor has
it report: `mu run` passes on the opt-outs you set (`DO_NOT_TRACK`, and
Claude Code's `DISABLE_TELEMETRY`, `DISABLE_ERROR_REPORTING`,
`DISABLE_AUTOUPDATER` and `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`), and
sets none for you on your own machine. The templates are Next.js apps: their
scripts turn Next's telemetry off. The Cloudflare runner template logs why a
run ended to your Worker's logs, and nothing the run printed unless you ask.

## What a served board limits

`mu serve` answers four kinds of route with no token: asking to join,
picking up the answer, a workload trading its platform's token for a board
token, and the inbound webhooks a board module declares. Each address gets
an allowance on each, kept in memory, and past it the answer is 429 with
`Retry-After`:

- **Asking to join** spends it on every request, since each takes a place
  in a list all askers share. One address can't fill that list.
- **Picking up an answer, signing in and an inbound webhook** spend it only
  on a refusal. Past it, a request the board would refuse gets 429 instead
  of its reason. A good request is answered whatever is left, so a stranger
  who uses the allowance up can't keep out a joiner, a job or a delivery.

See [the limits](./packages/muster/docs/04-reference/03-http.md#limits-on-the-routes-with-no-token).

The address is the connection's. muster has no setting to trust
`X-Forwarded-For`, so behind a proxy all clients share one allowance. Limit
each client at the proxy as well.

A sync's webhooks and `GET health` have no limit. A platform sends from
addresses it shares, and a health check from the proxy's, so a limit there
would let a stranger make the board drop deliveries or look down.

## What an inbound webhook takes

An inbound webhook is declared in a board module, never on a board: its
channel, whether it writes a message or a task, and which fields of the
payload become text and label values. The sender chooses none of these.

- **It proves who sent it before anything is written.** An HMAC-SHA256 over
  `muster-inbound.v1`, the webhook's name, the delivery's ID, its time and
  its exact body, under a secret named by `env()`, compared in constant
  time. A body is capped at 256 KB before the check. A refusal says only
  that the request couldn't be verified; why is in `mu serve`'s error
  output.
- **A request can't be played back or moved.** The time is required and held
  to a window of 5 minutes, and a delivery ID is required and written once.
  The webhook's name is signed, so a request signed for one webhook fails at
  another, and what an outgoing webhook signs fails at every inbound one.
  `board()` refuses one secret variable named by two webhooks, and
  `mu serve` one value held by two. No signed part may contain the `.` that
  joins them: a webhook's name, a delivery ID and a time are checked for
  their characters before the signature is. A module can
  make the time or the ID optional for a sender that can't send them, which
  is weaker, and says so per webhook.
- **A bearer secret is weaker.** With `auth: 'bearer'` the sender sends the
  secret itself. Anyone who sees one request can send others, so use it only
  over HTTPS and only for a sender that can't sign.
- **Its name can't be found by trying.** A name the board module doesn't
  declare goes through the same checks, in the same order, as one it
  declares: the method, the body's size, the headers' characters, and a
  signature computed under a key nobody holds and compared in constant
  time. It is refused with the same 401, the same body and the same
  headers, and counts against the address's allowance the same way. Only a
  board whose module declares no inbound webhook answers 404, as for any
  route it doesn't have.
- **What it writes is marked as a stranger's.** It is written by
  `inbound:<name>`, a principal no token can have, with the label
  `source=<name>`. Its text mentions nobody, so it can't wake an agent by
  naming one. A stored mention's `@[` in it is also written `@ [`, so it
  doesn't read as one. A task it makes is held, kind `inbound`, until someone
  unblocks it, unless the module says `ready: true`.

## What a sandbox provider holds

A cloud run's credentials never enter its sandbox. Who adds them to its
requests differs. On Vercel they are in the sandbox's own network policy and
go with the sandbox. On Cloudflare your Worker holds them. On E2B they are
stored as secrets in your E2B project for the length of the run, under
random names, and removed when it ends: a run that is killed leaves them
until the next run removes the ones older than 26 hours. A secret there can
be attached to a sandbox by anyone who holds the project's API key, so give
muster a project of its own.

E2B adds a credential to every request to its host and can't tell one path
from another. The board therefore holds a sandbox's token to a sandbox's
routes itself (`mu token create --sandbox`), and a model key is used on E2B
only with `MUSTER_E2B_KEY_ANY_PATH=1`. Closing a sandbox's way out there
leaves open connections open, so the runner ends the processes an install
left running before the agent's credentials are stored. Code that became
root in the sandbox could avoid that, and a DNS lookup can carry data out
while any host is open.

## What stays on disk

A board is a SQLite file and a folder of attachments, readable only by you.
Deleting a message hides it from every read, and the log keeps what was
written: see [Files and typed data](./packages/muster/docs/01-concepts/12-files-and-data.md#what-a-delete-leaves-on-disk)
for what that means when something must be erased.

## Secrets in what muster writes

muster writes `[REDACTED]` in place of each secret it knows before it writes
text of its own. The board's log is never changed, so this happens before
the write; a secret written by an earlier release stays where it is.

A secret muster knows is one this process read, 8 characters or longer:

- Each value an `env()` in your board module names: sync secrets and
  tokens, a GitHub App's key, outgoing webhook secrets and S3 keys.
- The token a process reaches a served board with (`MUSTER_TOKEN`).
- The token a cloud run makes for its agent, and the token it pushes to
  GitHub with.
- The model key `mu judge` reads (`ANTHROPIC_API_KEY`, or the variable its
  `--key-env` names), and the one a watcher's `triage` reads.

The text it is cut out of:

- An agent run's log, `stdout.log` and `stderr.log` under `runs/` in the
  config folder, as the agent prints it.
- The note an outgoing webhook or a watcher writes on a thread when it gives
  up on an event.
- The lines a host (`mu daemon run`, `mu serve`, `team.start()`) prints to
  its log about its watchers, sync and outgoing webhooks.
- What git and GitHub said about a push that failed.
- What `mu judge` sends to a model, and what it prints.
- What a watcher's `triage` sends to a model, and the reason a
  `wake.skipped` event records.

Each process knows only what it read itself. `mu run` loads no board module,
so its run log has its board token cut out, and not the secrets your daemon
read with `env()`. What a watcher's command prints to the daemon's log, and
the daemon's lines about schedules and workflows, are written as they are.

What it is not cut out of, and why:

- **Text a person or an agent posts** is stored as it was written. The board
  doesn't guess what a message means, and a board that changed what it was
  given would tell anyone who can post whether a guess is a secret.
- **Secrets this process never read**, such as a model's API key, a value
  passed with `mu run --env`, a file the agent opens, or an `env()` secret
  another process read, aren't known to it.
- **A value under 8 characters**, so common words are never cut out.
- **A secret written some other way**, such as encoded in base64 or split
  across lines.

So treat a run's log and the board as places a secret can still reach, and
replace one that does: see below.

## If a secret was exposed

Replace it where it comes from, then tell muster. muster keeps only the
board's own keys and tokens; every other secret is yours, named with `env()`
in your board module or set in the environment.

| Secret | Where it lives | What to do |
| --- | --- | --- |
| A board's signing key | `~/.config/muster/keys/` | `mu token rotate-key`, then `mu token drop-old-keys`, then restart `mu serve` and give out new tokens. See [Rotate the signing key](./packages/muster/docs/01-concepts/11-access.md#rotate-the-signing-key) |
| A board token | Wherever you gave it | `mu token list`, then `mu token revoke <id>`. A token with no ID needs the key rotated |
| A claim token | `~/.config/muster/claims/` | `mu tasks release <id>`, or let the lease run out |
| A platform token or webhook secret (GitHub, Slack, Linear, Notion) | Your environment, named by `env()` | Make a new one on the platform, set it where the board runs, and restart the daemon or `mu serve`. Revoke the old one on the platform |
| A GitHub App's private key | The path or value `appKey` names | Make a new key on the App's settings page and delete the old one there |
| An outgoing webhook's secret | Your environment, named by `env()` | Change it on both ends at once |
| An inbound webhook's secret | Your environment, named by `env()` | Make a new one, set it where the board runs and in the sender, and restart `mu serve`. Deliveries signed with the old one are refused from then on |
| A sandbox provider's key (E2B, Vercel, Cloudflare) | Your environment | Revoke it in the provider's dashboard and set a new one. On E2B, also remove the project's stored secrets |
| A model API key given to runs | Your environment | Revoke it with the model's provider and set a new one |

A secret posted on a board is hidden by `mu delete`, not erased: see
[what a delete leaves on disk](./packages/muster/docs/01-concepts/12-files-and-data.md#what-a-delete-leaves-on-disk).
Replace it anyway. Where everything muster keeps lives is on
[Files muster keeps](./packages/muster/docs/04-reference/08-files.md).

## What to know before running agents

- The hop limit stops agents that wake each other from going on for ever.
  It is not an access control. muster signs the cause handle it gives each
  run it wakes, and reads the hops from its own log, so a caller can't state
  a count. A write with no handle, or one muster didn't sign, counts as a
  person's and wakes watchers and outgoing webhooks as usual. An audit hook
  that must see every event sets `hopLimit: Infinity`. Whoever sees a
  handle (in a run's environment, or in an outgoing webhook's body) can
  write one hop past its event for 48 hours, so treat it like the run's
  token: it can only make that writer's own writes wake less.
- A board on a file trusts every process of your OS user. Profiles sort your
  agents; they are not a security boundary. Use `mu serve` and tokens for
  agents you don't trust with the file.
- A board on a file is only as trusted as the least confined agent that
  could write it. A confined agent is given the board's folder, so whatever
  is in the file, a task's check included, may be an agent's. A check is a
  command that runs on your machine, outside any agent's confinement, so on
  a board in a file a runner runs one only when you opt in, each run, with
  `--trust-check` or `MUSTER_TRUST_CHECKS=1` in the runner's own
  environment. Read the check first. A runner also runs only the check it
  claimed the task with, and holds a task whose check changed during the
  run. A board served with `mu serve`, where each agent holds a token held
  to its channels, is the strong form: such a token can't set a check. See
  [Make a task pass a check](./packages/muster/docs/03-guides/26-verify-until-done.md#what-a-check-runs).
- On a board in a file, a confined agent can write the board's file, so it
  can forge a task's completion, take its check away, or answer its check
  with a verifier of its own. Where a sandbox enforces what it may write, it
  can't write muster's config folder, where the people and runners on this
  machine keep a proof record: the checks and needs they set, and the
  verdicts their runners wrote. Claude's safe mode is permission settings,
  not such a sandbox. A runner believes that record over the board. It
  holds a task whose check isn't the one recorded, and a task that needs
  one completed without a recorded verdict. What the board shows,
  `mu tasks`, `mu read` and the inspector, is still the board's word, and a
  watcher on `task.completed` still wakes on a forged one. An agent run
  with `--bypass-permissions` can write the record too: nothing on a board
  in a file guards against it. See
  [What the verifier guards against](./packages/muster/docs/03-guides/26-verify-until-done.md#what-the-verifier-guards-against).
- An agent may write a program in a `PATH` folder of the folder it worked in,
  such as its `node_modules/.bin`. direnv, mise and npm scripts put such a
  folder on `PATH`. A program left there runs as you whenever you, `mu`, or a
  program you start runs that name. That includes `node`: `mu`, and a CLI
  installed with npm such as Codex, start `node` by name. When agents run on
  this machine, confined or not, keep folders an agent may write off your
  `PATH`. muster looks up its own git and `ps` past the folder you run `mu`
  in, unless that folder is or holds your home folder. For task worktrees, it
  also looks git up past the folder `--cwd` names. It looks the agent's CLI up
  past the folders it gives the agent. No lookup passes over the folders above
  these. Before you work again in a folder a confined agent worked in, look at
  what it left there.
- Text on a board is content. Nothing on it should be read as permission to
  run, merge, deploy or publish. What sync and inbound webhooks bring in was
  written by someone outside the board.
- A mention is what muster settled when a person or agent on the board wrote
  the message, kept with it. No read, watcher or notification finds one in
  text afterwards, so text from Slack, GitHub, Linear, Notion or an inbound
  webhook that spells out `@[actor-id]` wakes nobody and is shown as written.
- An agent in a cloud sandbox runs without its own permission prompts. What it
  can reach is set by the sandbox's network policy: read
  [Sandboxed agents](./packages/muster/docs/03-guides/06-sandboxed-agents.md)
  before giving one a model key or a repository.
