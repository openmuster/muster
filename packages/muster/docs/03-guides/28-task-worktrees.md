---
title: Give each task a worktree of its own
description: For anyone who runs agents on one repository with mu run. You end with each task worked in a clone of its own, on branch muster/<board>/<task>, the branch brought into your repository with its objects checked, its diff stat in the task's thread when it completes, and mu worktrees to list and prune what is left.
---

When agents work one repository, they get in each other's way if they all
edit the same checkout. With `--task-worktree`, [`mu run`](./05-running-agents.md)
gives each task a working copy of its own, a task worktree, and runs the
agent in it. A task worktree is a git clone of your repository, not a
linked `git worktree`: it shares no refs, config, hooks or object folder
with your repository, so an agent can't change what your repository holds.
Your own checkout is never changed.

## Run a task in its own worktree

From a folder in the repository, or with `--cwd`:

```bash
mu run 12 --agent claude --task-worktree --base main
mu run --ready work/ --loop --agent claude --task-worktree --base main
```

After it claims the task, `mu run`:

- makes the branch `muster/3fa2c1d0/12` in your repository, at `--base`
  (the commit checked out in `--cwd` when you leave it out). `3fa2c1d0`
  stands for the board: the start of a hash of where the board is (its
  file, or its address). Task IDs are a board's own, so two boards' task 12
  get a branch and a folder each
- records, in your repository's config, the board the branch is for, the
  commit it started from, the folder of its clone and the commit muster
  last set it to (`branch.<name>.musterBoard`, `musterBase`, `musterClone`,
  `musterTip`)
- makes `.muster/worktrees/3fa2c1d0/12`, a clone with that branch checked
  out. The clone copies no objects: its `objects/info/alternates` names your
  repository's objects, which it reads and never writes. It has its own
  refs, config and objects folder, no remote, no hooks (`core.hooksPath` is
  an empty folder of its own, so your global hooks don't run in it either),
  no fsmonitor, and `transfer.fsckObjects` on. It takes `user.name`,
  `user.email` and `commit.gpgsign` from your repository's own config. In a
  bare clone with worktrees, the folder goes beside the bare folder
- adds `/.muster/worktrees/` to the repository's `.git/info/exclude`, so the
  folder doesn't show in `git status`. No tracked file changes
- runs the agent there, gives a sandboxed agent that clone's folder to
  write, `.git` included, and your repository's objects to read, and
  nothing else in your repository's git folder, and tells it to commit its
  work on that branch
- runs the task's [check](./26-verify-until-done.md), if it has one, there
  too

A second run on the same task, after a fail or a release, picks up the
clone as it was left. Once the clone is gone, a run takes the branch up
again only if muster made it for this board's task, and it still starts
from the commit it was made from, or from `--base` when you name one. Any
other branch of that name is refused (`worktree_taken`): muster never works
on a branch it didn't make.

`--worktree-root <dir>` (or `MUSTER_WORKTREE_ROOT`) puts them somewhere
else: a path relative to the repository, or an absolute one.

When the board's own folder would hold `.muster/worktrees`, as with a board
kept in the repository (`--dir ./.muster`), the default is
`.muster-worktrees` beside it instead. A sandboxed agent is given the
board's folder to write the board, and one task's agent must not reach
another task's clone. For the same reason, a run whose agent is confined
(no `--bypass-permissions`) is refused with `worktree_root_writable`, before
it claims anything, when the root you name is inside a folder its agent is
given: the board's folder or the folder muster keeps its claims for that
board in.

muster makes the root and each board's folder in it readable by you alone
(mode 0700), one folder at a time. It refuses a root, board or task folder
that is a link or isn't yours, and makes nothing through it.

## What muster checks after the run

Before the agent starts, `mu run` notes every ref in your repository
(branches, tags, remotes, notes, replace refs) and what your checkout has
out. After each run of the agent, and before each run of the check and each
verdict, it does two things:

1. It compares the refs. No agent may make, move or delete any ref in your
   repository, the task's own branch included: if one did, it holds the
   task with kind `refs_changed`, and names the refs in the hold's reason,
   never a folder. It puts nothing back.
2. It brings the task's branch in from the clone: a `git fetch` of that one
   ref into `refs/heads/muster/<board>/<task>`, with no tags and with every
   object checked (`transfer.fsckObjects`). Git names each object it
   receives by its bytes, so an object the agent changed or swapped in its
   clone fails, and nothing is taken in. Then it holds the task with kind
   `import_refused`, and the clone is kept.

Either hold comes before the check runs and with no verdict written, and
the task is never completed.

A sandboxed run checks one thing first. On Linux, the sandbox can't stop
the agent from creating `.git/commondir` in its clone. That file would point
git there at the config and hooks of a folder the agent chose. muster
watches for one until the run ends, and looks again before each step. If
the agent made one, muster kills the agent at once, and removes the file
once the agent has exited. Then it holds the task with kind
`commondir_created`. It
runs no git and no check in the clone, brings nothing in, and keeps the
clone. `mu run` names the file on stderr alone. A file muster can't remove
holds every later run of the task, as `commondir_unsafe`, until you delete
it.

muster is the one writer of a task branch in your repository, and records
each commit it sets one to. So a branch another task's run brought in while
this one ran, whichever board it is for, is not taken for this agent's
doing. muster compares and brings branches in under a lock in your
repository's git folder (`.git/muster/lock`), so parallel workers don't
trip on each other.

muster never runs git with the clone's own `.git` as the git folder, as the
agent wrote all of it. It fetches from, and reads status through, a folder
it makes for the call in your repository's git folder, with its own config,
the clone's branch, and the clone's objects to read. Your global and system
config, hooks, fsmonitor, filters, textconv, replace refs and lazy fetches
are all off in the clone and in the folders muster makes for its calls.

## When the task counts as done

Bringing the branch in is part of finishing. The agent's
`mu tasks complete` doesn't complete the task: it leaves it claimed and
verifying, as a [check](./26-verify-until-done.md) does, so nothing that
needs it is ready yet. With no check, `mu tasks` and `mu read` show it as
`importing`. Once the agent ends, `mu run` checks the refs and brings the
branch in, then answers for the task with the verifier it keeps from the
agent, and the task is completed. The agent's own token can't answer it.

A task with a check goes in this order:

1. The branch is brought in.
2. The check runs in the clone, on the commit now on the branch in your
   repository.
3. The refs are compared and the branch is brought in again, for anything
   the check committed.
4. The check's verdict is written: a pass completes the task.

The import goes first because a refused import is for you to look at, not
the agent's mistake to retry: it uses none of the check's attempts, and
runs none of the agent's code. The import after the check means a check
that changes the branch can't complete a task whose branch didn't come in.

When the branch can't come in, the task is held with kind
`import_refused`, with no attempt counted, and the agent isn't run again.

Until it completes, a task worked in a task worktree is claimed again only
by `mu run --task-worktree`. `mu tasks claim` is refused with
`verifier_required`, a runner without `--task-worktree` (`mu run`,
`mu tasks run`) with `workspace_required`, and `--ready` passes it by. So
an agent that lets go of its task can't claim it back and complete it
without the import, and neither can a runner that has no clone to bring in. When a runner dies after its agent
said done, the task stays `importing` under its claim until the
[lease](../01-concepts/08-tasks.md#claims) runs out, then goes back to
`ready`. The next `mu run --task-worktree` picks up the clone and its
branch, runs the agent again, and brings the branch in.

To complete such a task without its branch, look at the branch, then drop
the mark and run it through any runner:

```bash
mu tasks drop-workspace 12
mu tasks run 12 -- true
```

Dropping the mark takes `manage` on the task's channel, and no one may hold
the task. It is refused with `drop_refused_in_run` while any claim of your
principal's is live, as during a run, so run it when none of your runs is
working. A token held to channels can neither drop the mark nor set it.

On a board in a file the agent can write, the agent shares your principal.
This stops its mistakes and casual self-approval, not an agent that sets
out to act outside its claim: forging its runner's verifier, or dropping
the mark once no claim of yours is live. A served board, where the agent
holds only a claim-scoped token held to channels, is the strong form.

An agent that writes the board's file can also set its task to `completed`
itself, past the import. The runner takes a task as done only once it has
passed the task itself. Otherwise the run brings nothing in, keeps the
clone, says so in the thread, reports `completed_unverified` and exits 1.
The task stays completed on the board, since nothing on a file the agent
can write undoes it: reopen it, or bring its branch in by hand. No runner
starts a task that needs it, though: the runner's claim for the workspace
is in this machine's proof record, with no verdict after it, so the next
runner holds that task as `needs_unverified`. See
[What the verifier guards against](./26-verify-until-done.md#what-the-verifier-guards-against).

## When the task ends

| The task | Its branch | Its clone | Its thread |
| --- | --- | --- | --- |
| Completes | Kept, with the clone's commits | Removed | The branch, and `git diff --stat` from the base |
| Completes, with changes it didn't commit | Kept | Kept, so nothing is lost | The same, and that the clone was kept |
| Fails, is released or canceled | Kept, with the clone's commits | Kept, for a look | That the clone is kept |
| Is held as `refs_changed`, `import_refused` or `commondir_created` | As muster last set it | Kept, for a look | Why it was held |

A branch is never deleted. The thread is told the branch name and the paths
of changed files in the repository, never a folder on your machine. The
diff stat is taken in your repository, after the branch is brought in.
Removing a clone deletes the files in it that git ignores, such as
`node_modules`.

## List and prune them

```bash
mu worktrees
```

```text
#12  completed  muster/3fa2c1d0/12  1 uncommitted  /Users/ada/code/web/.muster/worktrees/3fa2c1d0/12
#14  failed  muster/3fa2c1d0/14  2 uncommitted  1 unimported  3 unpushed  /Users/ada/code/web/.muster/worktrees/3fa2c1d0/14
#14  other board  muster/90be77e1/14  /Users/ada/code/web/.muster/worktrees/90be77e1/14
```

`unimported` counts the commits on the clone's branch that your repository
doesn't have yet. `unpushed` counts the commits that are on the branch in
your repository alone, on no remote and no other branch. Remove the clones
of tasks that are over:

```bash
mu worktrees prune
mu worktrees prune --force
mu worktrees prune --include-gone
```

`prune` removes the clone of a task of this board that is completed, failed
or canceled. It fails closed. It keeps, even with `--force`:

- a clone made for another board, or with no board recorded: `mu worktrees`
  lists it as `other board`
- an open task's clone: an agent may be working in it
- a clone whose task it couldn't read, because the board didn't answer
- a folder muster has no record of making in this repository
- a folder reached through a link, or one whose `.git` isn't a folder any
  more, or whose changes or branch it can't read

It keeps, unless you pass `--force`:

- a clone with uncommitted changes
- a clone with commits your repository doesn't have yet
- one whose branch has commits on no remote and no other branch
- one on no branch, or not on its task's branch

A task this board doesn't have is kept unless you pass `--include-gone`.
Run `prune` with the board the clones were made for: `--board` or `--url`,
as for `mu run`.

It never deletes a branch. Delete one yourself once it is merged:
`git branch -d muster/3fa2c1d0/14`.

## What this protects and what it doesn't

| A task's agent that | Is stopped by |
| --- | --- |
| Writes or replaces an object in your repository's `objects` | Its grant: it is given nothing in your repository's git folder |
| Moves, makes or deletes a ref in your repository, another task's branch or its own | Its grant, and the refs check, which holds the task as `refs_changed` |
| Changes or swaps an object in its own clone | The import, which checks every object and holds the task as `import_refused` |
| Plants an object under a name your repository already has | Git, which keeps reading your repository's copy of that object |
| Sets hooks, filters or fsmonitor in its clone's config | muster, which never reads that config |
| Moves another task's branch or worktree from inside its own clone | Its grant: its clone is the one folder it may write |
| Pushes to your repository | Its grant: `git push` writes your repository's git folder |
| Plants a link where a later task's folder will go | The folder check, which refuses it with `worktree_taken` |

What it doesn't protect:

- **An agent whose own sandbox ignores muster's grants.** Such an agent can
  write anything you can, your repository included. The refs check still
  catches a moved ref, but nothing catches a changed loose object in your
  repository's `objects`. Run agents you don't trust in a sandbox that
  honours the grants, or on a copy of the repository.
- **What the branch holds.** muster checks that the objects are whole, not
  that the code is good. Review a branch before you merge it.
- **Your own git in a clone.** Your git reads the clone's config, hooks and
  attributes, which the agent wrote. Read what it left before you run git
  in it.
- **A ref you change yourself during a run.** A commit on `main` in your
  checkout, or a `git fetch` that moves a remote branch, holds that task as
  `refs_changed` too: unblock it after a look.

## Know the limits

- It is for runs on this machine. A cloud run (`--runner`) clones the
  repository in its sandbox, so `--task-worktree` is refused there.
- `--worktree <repo> --branch <name>` is the older, plainer option: it makes
  `--cwd` a linked git worktree and does nothing when the run ends. It
  shares your repository's refs and objects. Use one or the other.
- The board-folder check (`board_folder_unsafe`) doesn't follow a file
  that git config includes (`include.path`, `includeIf`).
- A clone borrows your repository's objects. `git gc` in your repository
  keeps every object a task branch reaches, and the branch is made at the
  base before the clone, so the clone's base is safe. `git gc --prune` can
  remove an object no ref reaches, and a clone that used one, such as a
  commit the agent cherry-picked from a branch you deleted, then can't read
  it. Your `git fetch`, `pull`, `log --all` and `gc` keep working while a
  task runs: your repository's refs only ever name commits it has.
- The clone doesn't run Git LFS: muster reads no global config, where LFS
  sets itself up, so LFS files in it are their pointer files.
- Commits made in a clone reach your repository only when muster brings the
  branch in, after each run of the agent. One whose run was lost, or that
  was held, keeps them in the clone: `mu worktrees` counts them as
  `unimported`, and `prune` keeps it unless you pass `--force`.
- A task branch you change yourself between runs isn't overwritten: muster
  refuses to bring the clone's branch in (`import_refused`) when the branch
  in your repository isn't where muster last set it. Prune that task's
  clone, so its next run starts from your branch.
- In a bare clone with worktrees, the `HEAD` noted is the bare folder's, not
  any checkout's.
- Whether Codex itself lets its agent commit in a task's clone is untested.
  muster gives it the clone's folder and the clone's `.git`, as Codex
  guards a `.git` inside what it grants. If Codex refuses anyway, the commit
  fails, and the clone is kept with the agent's changes uncommitted, for
  you to commit.
- A sandboxed Claude Code run is `mu run --sandbox`, or a
  `--bypass-permissions` run that
  [outside text](./05-running-agents.md#text-from-outside) sandboxes. It
  is given its clone to write and your repository's objects to read, and
  nothing else of your repository. In a folder it may write, it can't
  change any of these:
  - the folders task worktrees go in: `.muster/worktrees`,
    `.muster-worktrees` and the one `--worktree-root` names
  - muster's state in `.git/muster`
  - another task's clone
  - a worktree of your repository that `git worktree add` made

  muster finds the clones from what it records in your repository's
  config, wherever their root is. On Linux, the agent can create
  `.git/commondir` in its own clone: see
  [What muster checks after the run](#what-muster-checks-after-the-run).
  Until muster removes it, git you run in the clone could follow it. Don't
  run git there until the run ends.
- Codex gets no locks, as muster can't lock files for it. It may write all
  of its working folder and, on a board that is a file, all of the board's
  folder. A Codex run whose working folder is your repository can write the
  folders task clones go in there (`.muster/worktrees` and
  `.muster-worktrees`), and every clone in them. The refusal before the
  claim covers only a run with `--task-worktree`.
- A sandboxed run with `--cwd` set to a task's clone, instead of
  `--task-worktree`, isn't given your repository's objects, so git in the
  clone can fail. muster still locks the other clones once it finds the
  repository the clone came from: through the folder that holds the clone,
  or the objects the clone borrows. A sandboxed Claude Code run can't
  change which objects a clone borrows, but you, a `--bypass-permissions`
  run or Codex can. Once one has, muster can't tell where a clone whose
  folder isn't inside your repository came from, and other clones in the
  board's folder aren't locked then. Run the task with `--task-worktree`
  from your repository instead.

## What goes wrong

- **`not_a_repo`.** The folder isn't in a git repository. Give `--cwd` a
  folder in it.
- **`unknown_base`.** `--base` names no branch, tag or commit there. Fetch it
  first, or name one that exists.
- **`worktree_taken`.** The task's folder is there already and isn't a clone
  muster made for it, it is on another branch, a folder on the way to it is
  a link or isn't yours, or the branch `muster/<board>/<task>` is there and
  muster didn't make it for this board's task, or it doesn't start from
  `--base`. Met after the claim, the task is held with kind `worktree_taken`
  and a fixed reason; what git said, which names folders, goes only to
  `mu run`'s stderr. A `--loop` worker goes on to the next task. Run
  `mu worktrees` to see what is there, then move the folder away, or rename
  the branch, then `mu tasks unblock` it.
- **`worktree_root_writable`.** The folder task worktrees go in is inside
  one the agent is given. Pass `--worktree-root <dir>` outside the board's
  folder.
- **`refs_changed`.** The run made, moved or deleted a ref in your
  repository. Look at the refs the hold names, put back what you want with
  `git update-ref`, then `mu tasks unblock` the task.
- **`import_refused`.** muster didn't bring the task's branch in: its
  objects failed git's checks, the clone has no such branch, the branch in
  your repository moved since muster last set it, or you have it checked
  out, which muster never moves under you. What git said is on
  `mu run`'s stderr. Look at the clone, then prune it with `--force` or fix
  it, and `mu tasks unblock` the task. Its next `mu run --task-worktree`
  brings the branch in again.
- **`commondir_created`.** On Linux, the sandboxed agent created
  `.git/commondir` in its clone. muster killed the agent, removed the file,
  ran no git and no check there, and brought nothing in. `mu run`'s stderr
  names the file. If muster couldn't remove it, the stderr also gives the
  command that deletes it, or names a link to check first. Delete the file
  before any git there. Then look at the clone, and `mu tasks unblock` the
  task.
- **`commondir_unsafe`.** Before the agent started, a git folder in the
  task's clone or your repository had a `commondir` file git never makes,
  or muster couldn't look in it. muster ran no agent and no git there, and
  removed nothing. Run the command on `mu run`'s stderr: it deletes the
  file, or, for a folder or file muster couldn't read, gives the owner's
  bits back. Then `mu tasks unblock` the task.
- **The branch has no commits.** The agent left its work uncommitted. The
  clone is kept: commit there by hand, or tell the agent to commit.
