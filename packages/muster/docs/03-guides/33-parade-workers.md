---
title: Run work on a paired machine
description: Send a task from Parade to a worker, check the result and review the changes on the original machine.
---

If you run [task worktrees](./28-task-worktrees.md) on one machine, you
can keep using `mu run`. For a second machine, Parade handles pairing and
starts the worker shipped in the Muster package as `dist/worker.mjs`.

## Choose what leaves the machine

In Parade, open **Settings → Machines**. Pair a machine you trust and
check which providers it can run. Sign in to the provider on the worker.
Assign the machine to a task in the swarm plan.

A checkout sends the tracked contents of the selected commit. It leaves
out local edits, untracked files and earlier history. Check for secrets
in tracked files first. The model receives selected text and the task
brief. A checkout gives the worker access to more than that text.

## Run checks

Choose project commands before starting work. The worker runs
`git diff --cached --check` with Git. For `node --test`, `node --check file.js`,
`npm test` or `npm run build`, it needs Docker with the
`node:24-bookworm-slim` image already present. The container runs offline
without host mounts. Checks that need a network download can fail.

## Review the result

Open **Changes** in Parade to inspect each task and the combined diff.
Approving an agent's request lets that task proceed. Merging into the
original repository is a separate decision.

### When multiple workers edit the same file

Each worker returns its own checked tree. Successful checks can
still leave conflicting edits. On a coordinator with conflict review,
open **Changes → Combined diff** before merging any branch. Parade
combines clean edits and shows the original and each competing version
where they disagree. Choose which lines to keep or ask Claude for an
editable suggestion. Check the task numbers beside each version. With three or more writers,
select a task or use **Keep all** to combine distinct edits in task order.

Applying a resolution changes the preview only. Review the combined
patch and approve the new result before merging. Integration checks
cover conflicts, whitespace and file contents. The individual project
commands ran on the worker branches. Run project tests on the final
result as well if the edits interact.
