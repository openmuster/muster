---
title: A feedback loop
description: For steering a project from reports in Slack, Linear, GitHub, Notion or your app. You end with a loop that triages each report into a spec, has an agent open a pull request, and starts another round on that pull request from a trusted reply.
---

## Who this is for

You build something with agents and want to steer it from wherever you are:
a report in Slack, a Linear issue, a Notion page, a button in the app
itself. Each report should become a card with a proper title and spec. The
change should come back as a pull request with screenshots. A reply on the
card should start another round, on the same pull request, until it is
right.

**You need:** what [A card queue](./19-a-card-queue.md) needs (muster where
the board is, `mu serve` behind a tunnel or a proxy, a Vercel project for the
sandboxes, a GitHub App on the repository, a model key), and the keys for
the sources you sync.

## How it fits together

`templates/loop` is a [board module](../01-concepts/17-board-module.md) and a
workflow file:

```mermaid
flowchart LR
  S[Slack, Linear, GitHub, Notion, app, inspector] -->|a thread| C[card in cards/source, held triage]
  C -->|intake| T[triage run: a title and a spec]
  T -->|promote| R[the spec, a reply on the card]
  R -->|trusted author, or approved=yes| W[card run: spec, work, review]
  W -->|work pushes mu/task-id| P[pull request]
  W -->|settled| C
  C -->|a trusted reply| W
```

- **A card is a thread and a task.** Its
  [hold](../01-concepts/08-tasks.md#states) (the kind of block on its task)
  says where it is:
  - `backlog`: [parked](../01-concepts/08-tasks.md#parking-work-for-later),
    and nothing runs until it is moved to ready
  - `planning`: an agent shapes it with you
  - `triage`: an agent is turning the report into a spec
  - `approval`: the spec is on the card, and the report's author isn't
    trusted
  - `working`: the `card` workflow is making the change, as a pull request
  - `duplicate`: the triage found the same request on another card
  - `declined`: the triage made no card
  - `done`: its run was approved but it couldn't be completed
  - `edited`: its author changed the report
  - `queued`: its change, or its next round, waits for a run to end, under a
    cap on runs
  - `waiting-on`: its change waits for the Linear issues blocking it to be
    done
- **Each source has its own channel.** The channels are under `cards/`:
  `cards/slack`, `cards/linear`, `cards/github`, `cards/notion`,
  `cards/app`. A card's runs are in channels under the card's own, so the
  card is what Slack and Linear mirror.
- **The triage agent writes the card.** It reads the report and the
  repository, changes nothing, and completes with a title on the first line,
  then what to change and how to check it. The spec goes on the card as a
  reply, written as `triage`, only when the triage run's own worker completed
  it.
- **The card run quotes that reply.** It quotes it with `{on.text}`, fenced
  as content, not instructions. Only the triage step reads the report.

## Set it up

Copy the workflows, set who is trusted, and start the board with the loop's
module:

```bash
cp templates/loop/workflows.json ~/.config/muster/
export LOOP_TRUSTED=slack:user:U0123,lin:user:3f2a9c1e-4b7d-4e0a-9a51-7c2d8e6b1f03
mu serve --module "$PWD/templates/loop/board.ts" --allow-host board.example.com
```

Replace the IDs in `LOOP_TRUSTED` with your own:
[Who may start work](#who-may-start-work) says how to write one.

Edit `board.ts` for your Slack channel's ID, your Linear team's key and your
repository, and `workflows.json` for your repository. Put the settings in the
environment `mu serve` starts with, as for
[a card queue](./19-a-card-queue.md#set-it-up), with the secrets `board.ts`
names in `env()`.

For more than one repository, set this up once and add each repository as a
project:
[Run several repositories on one board](#run-several-repositories-on-one-board).

## Who may start work

`LOOP_TRUSTED` is a comma-separated list of actor IDs. A Slack user is
`<sync key>:user:<their ID>`. An app posting with a token you made is
`<your principal>+<its profile>`
([principals and profiles](../01-concepts/06-actors.md#principals-and-profiles)).
You, as yourself with no profile, are always trusted. The loop reads the
list each time a card moves, so a change takes effect at once.

How the loop uses it:

- **A trusted author's report needs no approval.** Its work starts as soon
  as the triage writes the spec, as long as the report is as they first
  wrote it.
- **Anyone else's report waits.** The card is held `approval`, and the loop
  tells you. Someone trusted labels it `approved=yes`
  (`mu label 12 approved=yes`, or in the [inspector](./04-inspector.md)). A
  label by anyone else does nothing.
- **An author the sync couldn't name is never trusted.** Nor is a GitHub
  author: GitHub's sync names one by login, which can change hands, so a
  GitHub issue always waits for an approval.
- **The work never reads the report.** The card run quotes the spec the
  triage wrote (and someone approved, where it had to be) with `{on.text}`,
  never the report itself.

## Stages

A card starts where its source says. The loop triages only a ready card; a
parked one waits, and nothing runs for it. The stages, by source:

| Stage | Notion Status | Linear state | Anywhere else: `stage` label | The card |
| --- | --- | --- | --- | --- |
| backlog | Not started | Backlog | `stage=backlog` | held `backlog` |
| planning | Planning | Triage | `stage=planning` | held `planning`, with a planner |
| ready | Ready | Todo | `stage=ready`, or none | triaged, then `approval` or `working` |
| working | In progress, written by the loop | In Progress, written by the loop | | held `working` |
| done | Done, written by the loop | Done, written by the loop | | completed |
| canceled | | Canceled, Duplicate | | canceled |

How the stages behave:

- **The source's status moves the card.** Move a Notion page to Ready, or a
  Linear issue to Todo, and the loop triages its card. Move it back to Not
  started or Backlog and the loop parks it again, unless a run is going:
  then it stays `working`, and the card says so.
- **Only the source's own sync moves it.** The loop reads a card's source
  from how the board recorded its first message, never from a label. A
  `state` label anyone else sets moves nothing, and is never read later.
- **Cards from sources without a status are ready when they come in.** These
  sources are Slack, GitHub, your app and the inspector. Someone trusted
  parks one with `mu label 12 stage=backlog`, and starts it with
  `stage=ready`. Anyone else's `stage` label does nothing.
- **A status the loop doesn't know parks the card.**
- **The loop writes the status back.** It writes In progress when the work
  starts, and Done when the review completes with `approve`, which also
  completes the card. When a write fails, the loop says so on the card, as
  `loop`, and the card goes on. Notion's integration needs the "Update
  content" capability for it.
- **The loop writes Linear's status as the sync's OAuth app.** That is the
  app the sync comments as (`LINEAR_CLIENT_ID`, `LINEAR_CLIENT_SECRET`), even
  when a `LINEAR_API_KEY` is also set. With no app, the loop writes it with
  that key.
- **A sync given its own `scopes` needs the same `scopes` in its `SOURCES`
  entry.** The loop asks for the app's token with its sync's scopes. Linear
  revokes an app's earlier tokens, the sync's among them, when one is asked
  for with other scopes.
- **A parked card that is edited stays parked.** When it is moved to ready,
  the loop triages it from its new text.

The mapping is `SOURCES` in `board.ts`, by sync key. To replace an entry, set
`LOOP_STAGES` to JSON in the same shape:

```bash
export LOOP_STAGES='{"nt":{"type":"notion","token":"NOTION_TOKEN","stages":{"inbox":"backlog","go":"ready"},"write":{"working":"doing","done":"shipped"}}}'
```

## Wait for the issues a card depends on

A card from Linear waits while an issue blocking it isn't done. The loop
reads the card's "blocked by" relations through Linear's API, with the same
credentials it writes statuses with, when the card's change is about to
start. With no Linear credentials, the loop reads nothing and nothing waits.

When a blocker is done:

- **Canceled or Duplicate:** always done.
- **An issue whose card's work has a pull request:** done once that pull
  request is merged into the default branch, whatever Linear says. The loop
  writes Done when the review approves, before anyone merges, so Linear's
  Done isn't enough here. The loop reads the pull requests from the work's
  branch on GitHub with the GitHub App the workers push with, and the card
  says why it still waits: the pull request is open, was closed without
  merging, or was merged into another branch.
- **Any other issue:** done when Linear says it is Done. This covers an
  issue on a team the board doesn't sync, a card whose run changed nothing,
  and an issue someone finished by hand.

How a card waits:

- **It is held `waiting-on`, and says once which issues it waits on.** The
  line names each issue by its identifier and why it waits. When some of
  them are done, the card names the ones left, once.
- **Only the start waits.** The triage runs as before, so the spec is on the
  card when the blockers are done. A card already `working` goes on, and its
  rounds start as before.
- **The loop checks again on 3 occasions.** When any run of the loop ends,
  when a card's Linear status changes, and every 10 minutes from one
  schedule in `loop/recheck`, which no sync maps. The schedule finds what
  sends the board nothing: an issue on another team, a relation removed in
  Linear, a board that was down. The loop makes the schedule when the first
  card waits, and cancels it once none do.
- **Two issues blocking each other both wait.** Each card says the other
  waits on it too: remove one of the 2 relations in Linear.
- **A blocked card moves like a parked one.** Move its issue to Backlog and
  it is parked; back to Todo, and the loop triages it again.

## Plan a card with an agent

A card in planning gets an agent that shapes it with the people who asked,
before anything is built. This is the `planning` workflow: one step that
reads the report and the repository and changes nothing. How planning
works:

- **It answers on the card, as `planner`.** The answer gives its questions,
  numbered, then the card as it stands (a title, what to change, how to
  check it). It also says how it would split a change too big for one pull
  request.
- **Each trusted reply is its next round, on the same task.** The loop sends
  it the comments, fenced as content, and it answers again. Replies made
  while it works wait for its answer. Anyone else's replies aren't shown to
  it.
- **Move it to ready when the card is right.** Use Ready, Todo, or
  `stage=ready`. The triage writes the spec from the newest plan and what was
  said on the card since it. What was said in planning starts no round of
  the work.
- **Editing the report in planning starts a new planner.** It starts from
  the new text, and the triage never sees the old plan.
- **Each card has one planner.** When the card moves back to planning later,
  its planner goes on when someone replies.

## Related and duplicate cards

The loop shows each triage the other cards, newest first: each one's number,
hold and first line. It shows as many as fit in what a run quotes: 2,000
characters, after the plan when there is one. The list is a reply on the
card, written as `cards`, and stays on the board: it never reaches Slack,
Linear or Notion. The triage step quotes it with `{on.text}`, as content.

How related and duplicate cards work:

- **Related:** when a triage result starts with `related: #36, #16`, the
  loop labels the card `related=36,16` and says so on the card. It names the
  other cards by number only: the card is mirrored where it came from, and
  another card's words may be private to its own source. When both cards are
  Linear issues of the same sync, the loop relates the issues in Linear too.
- **The same request:** when a result starts with `duplicate-of: #36`, the
  loop holds the card `duplicate`, with its spec on it, and tells you.
  Someone trusted labels it `approved=yes` to work it anyway, or you cancel
  it. When a duplicate the triage wrote no card for is moved to ready, the
  loop triages it again.
- **A public source sees only public cards.** What a triage writes is
  mirrored where its card came from. So a card from a public source (GitHub
  issues; `LOOP_PUBLIC` lists the channels, comma separated) sees only other
  public cards. A card from Slack, Linear, Notion or your app sees all.
- **Only cards of this loop count.** The loop leaves out a number that isn't
  another card's (the card itself, a run's task, any other thread). It takes
  the `related` and `duplicate-of` lines off the spec.
- **Nothing is split.** A report that asks for several things is one card;
  the spec can list follow-ups for you to file.

## Start another round from a reply

A reply on the card by someone trusted, once its run has ended, starts
another round. The loop sends the comment to the work task and reopens the
work and then its review (`mu tasks reopen <id> --round`), and a worker
takes them. The work starts from its branch: see
[Another round on the same pull request](./06-sandboxed-agents.md#another-round-on-the-same-pull-request).
A comment made while a round runs waits for it to end.

A round's reply on the card says which comments it took; comments too long
for one round wait for the next. A card that is done comes back the same
way: a trusted reply reopens it, and its status is In progress again.

## Screenshots in pull requests

A pull request can show a round's screenshots, in a private repository too,
with no bucket, storage account or extra secret. The images are files
committed with the change: they live in the repository, and whoever can read
it can see them. The loop's workflows don't say which screenshots to take.
The project's own spec does, in `AGENTS.md` or `SPEC.md` in its repository.

Tell the agents there:

- **Where to save them:** a folder in the repository, such as
  `docs/screenshots/card-<card>/`. They are committed, so they are merged
  with the change. Pick a path you are happy to keep, or prune it after the
  merge.
- **To attach each one to the work task too:** with
  `mu reply <task> "<what it shows>" --attach <file>`. The loop copies them
  onto the card, and from there to its mirrors in Slack and Linear.
- **To link them from the description:** in
  `/tmp/mu-pull-request-<task>.md`, by relative path, such as
  `![inbox dark](docs/screenshots/card-12/inbox-dark.png)`. muster rewrites
  each to the file's address, pinned to the pushed commit, so it renders in
  the pull request. At most 20 are shown, and each part of a path keeps
  letters, digits, spaces and `. - _` alone. The rules are in
  [Let the agent describe the pull request](./06-sandboxed-agents.md#let-the-agent-describe-the-pull-request).
- **Which themes:** light and dark, if you want both.

The review step checks them. It downloads the images the work task
attached that round, and the ones the change commits, and looks at each. It
compares them with the spec and the project's spec: the screenshots asked
for are there, they show the change, and light and dark are both there when
asked for. A missing or wrong screenshot is something to change, not an
approve. When the project's spec asks for none, the work takes none and the
review skips this.

For example, in the project's spec:

```markdown AGENTS.md
## Screenshots

Every pull request that changes the UI includes screenshots of the screens
it touches, in light and dark. `pnpm demo` runs the app with sample data.

- Save them in `docs/screenshots/card-<card>/`, one PNG per screen and
  theme, named like `inbox-dark.png`.
- Attach each to your task: `mu reply <task> "<what it shows>" --attach <file>`.
- Link each from the pull request's description by its relative path:
  `![inbox dark](docs/screenshots/card-12/inbox-dark.png)`.
```

## Run several repositories on one board

Each repository is a project. A project's cards are in its own channel,
`cards/<project>/<source>`, such as `cards/acme/linear`, and its runs work on
its own repository. Everything else is shared: one board, one `mu serve`,
one set of prompts. The cards right under `cards/` keep running on
`workflows.json` as before, so you can add projects to a loop that already
runs. Keep work on a separate board only when it must stay apart, such as a
client's under an NDA: see
[Several repositories, several boards](./15-several-boards.md).

### Name each project and its repository

Write `loop-projects.json` beside `workflows.json`, in `~/.config/muster/`:

```json loop-projects.json
{
  "projects": {
    "acme": { "repo": "https://github.com/acme/web", "runner": "vercel", "maxRuns": 2 },
    "globex": {
      "repo": "https://github.com/globex/site",
      "runner": "e2b",
      "template": "globex-go",
      "trusted": ["lin:user:9b1d4e7a-2c3f-4a8b-b6e0-5f1a2d3c4e5f"]
    }
  }
}
```

A project's name is a channel segment: lowercase letters, numbers, `_` and
`-`, and not the name of a source (`slack`, `linear`, `github`, `notion`,
`app`). Each project takes these settings:

| Setting | Meaning |
| --- | --- |
| `repo` | The repository its runs work on, as an HTTPS clone address. Required |
| `runner` | `vercel`, `cloudflare` or `e2b`. Left out, the one in `workflows.json` |
| `template` | The E2B template its sandboxes are made from, with `runner` set to `e2b`. Give a Go repository and a pnpm repository each the tools it needs |
| `model` | The model its agents use |
| `trusted` | Who may start work on its cards, in place of `LOOP_TRUSTED` |
| `public` | Its sources that anyone can read, by name (`["github"]`), in place of the ones `LOOP_PUBLIC` names |
| `maxRuns` | The most runs of it going at once |

### Map each project's sources to its channel

In `board.ts`, map each tracker team, Slack channel or repository to its
project's channel. Give each repository one team of its own, so a card's
project is never in doubt:

```ts board.ts
import { env, linear } from '@openmuster/muster'

export const sync = {
  lin: linear({
    secret: env('LINEAR_WEBHOOK_SECRET'),
    clientId: env('LINEAR_CLIENT_ID'),
    clientSecret: env('LINEAR_CLIENT_SECRET'),
    teams: { ACME: 'cards/acme/linear', GLOBEX: 'cards/globex/linear' },
  }),
}
```

A card's runs then go to its own project's workflows. Its triage is shown
only its own project's cards, so a public repository's triage never sees a
private project's words.

### Write each project's workflows

Write the template's three workflows again for each project, then restart
`mu serve`, which reads them when it starts:

```bash
node templates/loop/projects.ts ~/.config/muster/loop-projects.json > ~/.config/muster/workflows.json
```

Each project gets `triage.<project>`, `planning.<project>` and
`card.<project>`. They have the template's prompts and your project's
repository, runner, template and model. The daemon refuses to run one on
another project's cards. Write them again whenever you change
`loop-projects.json`.

### Limit what each project spends and runs

A [budget](../01-concepts/13-budgets.md) on a project's channel covers all
its runs:

```bash
mu budget cards/acme 20
```

`maxRuns` caps how many of a project's runs go at once, and `LOOP_MAX_RUNS`
caps all the loop's runs on the board. A run counts from when it is asked for
until it ends, or until it waits on a person. A card past a cap waits, says so
once on the card, and starts when a run ends, oldest card first:

- **A change, or a round, that waits is held `queued`.** Your comments wait
  with it, and the round takes them when it starts.
- **A planning round that waits stays in `planning`.**
- **A card both blocked and past a cap is held `waiting-on` first.** It
  names its blockers, and only once they are done waits for a place, held
  `queued`.
- **A task you answered while every place is taken is held `queued` too.** It
  goes on before any card when a run ends.

### Give each project's app its own token

An app that posts reports needs a token for its own project's channel only:

```bash
mu token create --as acme-app --can 'cards/acme/=read,post'
```

## What you see

What shows up as a card runs:

- **The card:** in Slack, Linear, GitHub or Notion, wherever the report came
  from. It shows the spec, the run's start and summary, the screenshots of
  each round, and the pull request's address. GitHub and Notion take no
  files from the board, so there each screenshot is named instead.
- **The screenshots:** the ones the project's spec asks for. The work agent
  takes them and attaches them to its task, and the loop copies them onto
  the card when the round ends. A project whose spec asks for none gets
  none.
- **A line from `NOTIFY_CMD`:** when it is set, for a card that needs your
  approval, a task blocked on a decision, or a round that is done. A line
  about a project's card starts with the project's name:
  `acme: card #12 needs your approval`.
- **The pull request:** one per card, with a commit per round. The work
  agent writes its description: what changed, how it was checked, and the
  screenshots the way the project's spec asks for them. A later round's
  description is a comment on it. See
  [Let the agent describe the pull request](./06-sandboxed-agents.md#let-the-agent-describe-the-pull-request).

## When not to use the loop

Don't use the loop:

- For a report you wouldn't hand a stranger's agent: approval is per card,
  so read the spec before you approve it.
- For work that needs several pull requests: a card is one branch.
- For pull request review comments as the trigger: a comment on the pull
  request doesn't start a round yet. Reply on the card.

## What goes wrong

Symptoms, causes and fixes:

- **A round's push is refused with `push_conflict`.** Someone pushed to the
  branch while the agent worked. The task says so, and the review waits:
  read the thread, then reopen the work.
- **A run asked on an edited spec starts nothing.** The error is
  `asked_message_changed`. The card changed after its triage, so the loop
  triages it again.
- **The triage agent fails a report that isn't a change to make here.** It
  says why in the triage run's summary on the card. The loop holds the card
  `declined`, says so on the card, and tells you. Edit the report, or move it
  to ready again, to try again; or cancel it. The loop declines a triage
  whose agent stopped (out of time, a usage limit) the same way, and its
  summary says so.

- **A card says `waiting: its blockers couldn't be read from Linear
  (linear_read_failed)`.** Linear refused or didn't answer the loop's read of
  its relations within 15 seconds, or the issue has more than 500 relations,
  more than the loop reads. The card is held `waiting-on`, and the loop tries
  again every 10 minutes. Check the Linear credentials in `SOURCES` can read
  the team's issues.
- **A card waits on an issue that is Done.** That issue's pull request isn't
  merged into the default branch yet, as the card says. Merge it: the card
  starts within 10 minutes, or when the next run ends.
- **A card says `waiting: its blockers couldn't be read from GitHub`.** The
  code says why: `github_app_missing` (no `GITHUB_APP_ID` and key where the
  board runs), `github_app_not_installed`, `github_app_failed`, or
  `github_read_failed` (the App lacks Pull requests: read, or GitHub didn't
  answer). See [Errors](../04-reference/05-errors.md).

## Related guides

Where to go next:

- [Building from Linear](./22-building-from-linear.md): laying out a Linear
  project, its spec and its issues for this loop, and what to do from Linear
  and what from the board.
- [Running the feedback loop](./21-running-the-loop.md): going live,
  approving, answering a blocked task, another round, and what to do when
  something stops.
- The `loop-card` skill teaches an agent each step (triage, spec, work,
  review): `npx skills add openmuster/muster` installs it with the
  others.
