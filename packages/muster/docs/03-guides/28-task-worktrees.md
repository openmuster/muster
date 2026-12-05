---
title: Give each task a worktree of its own
description: For anyone who runs agents on one repository with mu run. You end with each task worked in a git worktree of its own, on branch muster/<board>/<task>, the branch and its diff stat in the task's thread when it completes, and mu worktrees to list and prune what is left.
---

When agents work one repository, they get in each other's way if they all
edit the same checkout. With `--task-worktree`, [`mu run`](./05-running-agents.md)
gives each task a git worktree of its own and runs the agent in it. Your
own checkout is never changed.

## Run a task in its own worktree

From a folder in the repository, or with `--cwd`:

```bash
mu run 12 --agent claude --task-worktree --base main
mu run --ready work/ --loop --agent claude --task-worktree --base main
```

After it claims the task, `mu run`:

- makes `.muster/worktrees/3fa2c1d0/12` in the repository, a worktree on a
  new branch `muster/3fa2c1d0/12` from `--base` (the commit checked out in
  `--cwd` when you leave it out). `3fa2c1d0` stands for the board: the start
  of a hash of where the board is (its file, or its address). Task IDs are a
  board's own, so two boards' task 12 get a branch and a folder each. In a
  bare clone with worktrees, the folder goes beside the bare folder
- marks the worktree with the board it was made for, in a file in its admin
  folder, and records the branch's board and the commit it started from in
  the repository's config (`branch.<name>.musterBoard`, `musterBase`)
- adds `/.muster/worktrees/` to the repository's `.git/info/exclude`, so the
  folder doesn't show in `git status`. No tracked file changes
- runs the agent there, and tells it to commit its work on that branch
- runs the task's [check](./26-verify-until-done.md), if it has one, there
  too

A second run on the same task, after a fail or a release, picks up the
worktree and the branch as they were left. Once the worktree is gone, a run
takes the branch up again only if muster made it for this board's task, and
it still starts from the commit it was made from, or from `--base` when you
name one. Any other branch of that name is refused (`worktree_taken`): muster
never works on a branch it didn't make.

`--worktree-root <dir>` (or `MUSTER_WORKTREE_ROOT`) puts them somewhere
else: a path relative to the repository, or an absolute one.

When the board's own folder would hold `.muster/worktrees`, as with a board
kept in the repository (`--dir ./.muster`), the default is
`.muster-worktrees` beside it instead. A sandboxed agent is given the
board's folder to write the board, and one task's agent must not reach
another task's worktree. For the same reason, a run whose agent is confined
(no `--bypass-permissions`) is refused with `worktree_root_writable`, before
it claims anything, when the root you name is inside a folder its agent is
given: the board's folder or muster's config folder.

## What muster checks after the run

Before the agent starts, `mu run` notes every ref in the repository
(branches, tags, remotes, notes, replace refs) and what your checkout has
out. It compares them after each run of the agent, and before each run of
the check and each verdict. If anything but the task's own branch was made,
moved or deleted, it holds the task with kind `refs_changed`, before the
check runs and with no verdict written, and names the refs in the hold's
reason, never a folder. It puts nothing back: look at what moved, then
`mu tasks unblock` it. A task the run already completed stays completed,
and its thread gets the same names.

This holds whatever the agent's own sandbox allowed. Another task's branch
counts too, unless that task is claimed when the change is seen, as its own
run moves it then.

## When the task ends

| The task | Its branch | Its worktree | Its thread |
| --- | --- | --- | --- |
| Completes | Kept | Removed | The branch, and `git diff --stat` from the base |
| Completes, with changes it didn't commit | Kept | Kept, so nothing is lost | The same, and that the worktree was kept |
| Fails, is released or canceled | Kept | Kept, for a look | That the worktree is kept |

A branch is never deleted. The thread is told the branch name and the paths
of changed files in the repository, never a folder on your machine. When git
won't remove a worktree, the thread gets a fixed reason, such as "it is
locked", and what git said goes to `mu run`'s stderr, with known secrets cut
out. Removing a worktree deletes the files in it that git ignores, such as
`node_modules`.

## List and prune them

```bash
mu worktrees
```

```text
#12  completed  muster/3fa2c1d0/12  1 uncommitted  /Users/ada/code/web/.muster/worktrees/3fa2c1d0/12
#14  failed  muster/3fa2c1d0/14  2 uncommitted  3 unpushed  /Users/ada/code/web/.muster/worktrees/3fa2c1d0/14
#14  other board  muster/90be77e1/14  /Users/ada/code/web/.muster/worktrees/90be77e1/14
```

`unpushed` counts the commits that are on that branch alone, on no remote
and no other branch. Remove the worktrees of tasks that are over:

```bash
mu worktrees prune
mu worktrees prune --force
mu worktrees prune --include-gone
```

`prune` removes the worktree of a task of this board that is completed,
failed or canceled. It fails closed. It keeps, even with `--force`:

- a worktree made for another board, or with no board marker: `mu worktrees`
  lists it as `other board`
- an open task's worktree: an agent may be working in it
- a worktree whose task it couldn't read, because the board didn't answer
- a folder git doesn't know as a worktree of this repository

It keeps, unless you pass `--force`:

- a worktree with uncommitted changes
- one whose branch has commits on no remote and no other branch
- one on no branch

A task this board doesn't have is kept unless you pass `--include-gone`.
Run `prune` with the board the worktrees were made for: `--board` or
`--url`, as for `mu run`.

It never deletes a branch. Delete one yourself once it is merged:
`git branch -d muster/3fa2c1d0/14`.

## Know the limits

- It is for runs on this machine. A cloud run (`--runner`) clones the
  repository in its sandbox, so `--task-worktree` is refused there.
- `--worktree <repo> --branch <name>` is the older, plainer option: it makes
  `--cwd` a worktree and does nothing when the run ends. Use one or the
  other.
- An agent can write its worktree, and with Codex, what a commit needs in
  the repository's git folder: its objects, its own branch and that
  branch's reflog, and in the worktree's admin folder only its index, `HEAD`, the
  commit message, its reflog and their lock files. Never the admin folder's
  `gitdir`, `commondir` or `config.worktree`, which say where git looks and
  what it reads, nor the repository's config, hooks, `info` or
  `packed-refs`. A task's agent can add objects to the repository, but can't
  move or delete any other branch, another task's included.
- Those grants hold only for an agent whose own sandbox honours them. One
  whose sandbox lets it write the repository's git folder anyway can move
  any ref, which the check after the run catches, and write the shared
  `objects` folder, which it doesn't: git doesn't check a loose object's
  bytes against its name when it reads one, so such an agent could change
  what another branch holds. Even under Codex's grants, `objects` is shared
  and writable. Run agents you don't trust with task worktrees on a copy of
  the repository.
- A ref you change yourself while a task runs, such as a commit on `main`
  in your checkout or a `git fetch` that moves a remote branch, holds that
  task too: unblock it after a look. In a bare clone with worktrees, the
  `HEAD` noted is the bare folder's, not any checkout's.
- muster's own git calls honour no replace ref (`GIT_NO_REPLACE_OBJECTS`),
  which an agent could write to swap one object for another.
- muster's own git calls on a task worktree name its git folder outright,
  found from the repository's side, so a `.git` file the agent rewrote is
  never read. They read no config but the repository's own, and run no
  hooks, fsmonitor, ssh command, external diff or pager. A worktree whose
  admin folder no longer points at this repository, or has a
  `config.worktree`, is left alone: `prune` keeps it and a run refuses it.
  A person's git in the worktree does run what it finds there: read what
  the agent left before you run git in it.
- Codex can't run `git gc` in a task worktree, as that writes
  `packed-refs`. A commit doesn't need it.
- Whether Codex itself lets its agent commit in a task worktree is
  untested. A macOS sandbox profile with exactly these paths allows a
  commit, but Codex guards the git folder of the folder it runs in, and may
  refuse it anyway. Then the commit fails, and the worktree is kept with the
  agent's changes uncommitted, for you to commit.

## What goes wrong

- **`not_a_repo`.** The folder isn't in a git repository. Give `--cwd` a
  folder in it.
- **`unknown_base`.** `--base` names no branch, tag or commit there. Fetch it
  first, or name one that exists.
- **`worktree_taken`.** The task's folder is there already and isn't its
  worktree, its admin folder was changed, or the branch `muster/<board>/<task>`
  is there and muster didn't make it for this board's task, or it doesn't
  start from `--base`. Met after the claim, the task is held with kind
  `worktree_taken` and a fixed reason; what git said, which names folders,
  goes only to `mu run`'s stderr. A `--loop` worker goes on to the next
  task. Run `mu worktrees` to see what is there, then move the folder away,
  or rename the branch, then `mu tasks unblock` it.
- **`worktree_root_writable`.** The folder task worktrees go in is inside
  one the agent is given. Pass `--worktree-root <dir>` outside the board's
  folder.
- **`refs_changed`.** The run made, moved or deleted a ref other than its
  own branch. Look at the refs the hold names, put back what you want with
  `git update-ref`, then `mu tasks unblock` the task.
- **The branch has no commits.** The agent left its work uncommitted. The
  worktree is kept: commit there by hand, or tell the agent to commit.
