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
- With Claude Code in a sandbox (`mu run --sandbox`, or a
  `--bypass-permissions` run that
  [outside text](./05-running-agents.md#text-from-outside) sandboxes), that
  last promise doesn't hold. On every system, muster's own sandbox plan
  gives an agent in a linked worktree the repository's whole `refs`, `logs`,
  `objects` and `reftable` folders, and the worktree's admin folder apart
  from what muster locks in it. So the agent can move or delete any branch.
  Seen on macOS with Claude Code 2.1.337: Claude Code's own sandbox also lets
  the agent write the rest of the repository's git folder, `packed-refs`
  included, apart from what muster locks there (its config, hooks and
  `info`). Inferred, not tested: it can also change another worktree's admin
  files, and so what a person's git does in that worktree. Read what the
  agent changed in the repository's git folder before you run git in
  another worktree.
- Keep the task worktrees out of the board's folder. A confined agent may
  write that folder, so with a board kept in the repository
  (`--dir ./.muster`), one task's agent could change another's worktree. A
  run that confines its agent refuses it with `worktree_root_writable`: put
  the worktrees elsewhere with `--worktree-root <dir>`.
- A sandboxed Claude Code run can't write the repository's other worktrees
  that lie in a folder it may write, such as those a `--bypass-permissions`
  run made in the board's folder, as long as git still lists them. Nor can
  it write the folders task worktrees go in, `.muster/worktrees` and the one
  `--worktree-root` names, unless it works in a worktree there. Codex is
  guarded only by the refusal before the claim, as muster can't lock files
  for it.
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
- **The branch has no commits.** The agent left its work uncommitted. The
  worktree is kept: commit there by hand, or tell the agent to commit.
