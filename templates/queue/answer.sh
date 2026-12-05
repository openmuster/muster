#!/bin/sh
# Answers a blocked task of a card's run: the task unblocked, your answer as a reply on it, and, unless one
# is still going, a worker that takes the run's ready tasks one after another until none is left, as the
# card workflow's own workers do. Those stop after ten idle minutes, so a run blocked longer has none.
#
# Run it as yourself, where `mu serve` runs and with its settings, and with no --as and no MUSTER_PROFILE:
# the run's tasks belong to the daemon, and only the board's owner, with no profile, may unblock them.
# It stays until the worker ends, since a --push run's change is pushed from here.
set -euf
if [ $# -ne 2 ]; then
  echo 'usage: answer.sh <task> "<your answer>"' >&2
  exit 2
fi
task="$1"
answer="$2"
case "$task" in '' | *[!0-9]*) echo "answer.sh: not a task ID: $task" >&2; exit 2 ;; esac

# Read before anything is written: the task's run, checked to be one the daemon made for the card
# workflow, and the card workflow's workers from this machine's workflows.json. What a task's author or
# labels say is not taken on trust: the run must be written by the board's owner as `workflows`, a
# profile only the board itself writes as, in cards/card-<n>, where n is a request for `card` on the board.
owner=$(mu whoami --json | node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0, "utf8")).principal)')
run=$(mu read "$task" --json | node -e '
const t = JSON.parse(require("fs").readFileSync(0, "utf8"))
const m = t.message
const at = /^cards\/card-([0-9]+)$/.exec(m.channel)
const ok = t.task && m.by.principal === process.argv[1] && m.by.profile === "workflows" && at && m.labels.workflow === "card" && m.labels.request === at[1]
if (!ok) { console.error("answer.sh: #" + m.id + " is not a task of a card run"); process.exit(1) }
// Only a question an agent asked is answered here. A task held for anything else, such as its text being
// edited by someone other than the daemon, is for you to read first, and to unblock yourself if it is safe.
if (t.task.state === "blocked" && t.task.hold && t.task.hold.kind !== "needs_input") {
  console.error("answer.sh: #" + m.id + " is held as " + t.task.hold.kind + ", not waiting on an answer. Read it first: mu read " + m.id + ". If it is safe to go on: mu tasks unblock " + m.id)
  process.exit(1)
}
process.stdout.write(m.channel + " " + at[1])' "$owner")
set -- $run
channel="$1"
request="$2"
mu wait cards --type workflow.requested --after "$((request - 1))" --timeout 1s --json 2>/dev/null | node -e '
let e = null
try { e = JSON.parse(require("fs").readFileSync(0, "utf8")).event } catch {}
if (!e || e.seq !== Number(process.argv[1]) || e.data.name !== "card") { console.error("answer.sh: " + process.argv[2] + " is not a run the board asked for"); process.exit(1) }' "$request" "$channel"
worker=$(mu workflow list --json | node -e '
const w = JSON.parse(require("fs").readFileSync(0, "utf8")).workflows.find((each) => each.name === "card")
if (!w) { console.error("answer.sh: no card workflow in workflows.json"); process.exit(1) }
const k = w.workers
const cloud = k.runner === "vercel" || k.runner === "cloudflare" || k.runner === "e2b"
const out = [...(cloud ? ["--runner", k.runner] : ["--cwd", k.cwd]), "--agent", k.agent, "--as", k.as + "-answer"]
if (k.repo) out.push("--repo", k.repo)
if (k.push || w.steps.some((step) => step.push === true)) out.push("--push")
if (k.timeout) out.push("--timeout", k.timeout)
if (out.some((each) => /\s/.test(each))) { console.error("answer.sh: a worker setting in workflows.json has a space in it"); process.exit(1) }
process.stdout.write(out.join(" "))')

# The gate: of any number of answers to one task, only the one whose unblock changed it goes on.
unblocked=$(mu tasks unblock "$task" --json | node -e '
const d = JSON.parse(require("fs").readFileSync(0, "utf8"))
process.stdout.write(d.outcome === "unblocked" ? "yes" : d.task.state)')
if [ "$unblocked" != yes ]; then
  echo "task $task is $unblocked, not blocked: nothing done" >&2
  exit 1
fi

# The answer, read from stdin so nothing in it is taken for a flag. A worker starts a task in a sandbox
# that takes far longer to come up than this reply takes to land, and reads the thread there.
if ! printf '%s' "$answer" | mu reply "$task" --file - >/dev/null; then
  mu tasks block "$task" "answer.sh couldn't post the answer: run it again" --kind needs_input >/dev/null || true
  echo "answer.sh: your answer wasn't posted, so #$task is blocked again" >&2
  exit 1
fi

set -- $worker
set -- run --ready "$channel" --loop --wait 2m "$@" --by "$owner+workflows" --label workflow=card --label "request=$request"

# One worker per run: none while a worker of the run is still going, the daemon's or another answer's. The
# lock is this board's run's alone, held for this script ($$) while it stays: another board on this machine
# with a run of the same name neither holds it nor waits on it, and a holder that died holds nothing.
if ! said=$(mu workflow lock "$channel" --pid $$ --json 2>&1); then
  case "$said" in
    *'"worker_running"'*)
      echo "answered #$task; a worker of $channel is still going and takes it"
      exit 0
      ;;
  esac
  printf '%s\n' "$said" >&2
  echo "answer.sh: #$task is answered, but no worker was started. To run what is left of $channel: mu $*" >&2
  exit 1
fi
trap 'mu workflow unlock "$channel" --pid $$ >/dev/null 2>&1 || true' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

echo "answered #$task; starting a worker on $channel"
if ! mu "$@"; then
  echo "answer.sh: #$task is answered, but the worker didn't finish cleanly. To run what is left of $channel: mu $*" >&2
  exit 1
fi
