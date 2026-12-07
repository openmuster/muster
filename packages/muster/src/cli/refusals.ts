// The note a `mu run` refused before its claim leaves on the board. Its error goes to whoever started it: a person's terminal, or
// the daemon's log when a watcher or workflow started it. The note is for the task's people, who see neither: it says which
// refusal and what to do about it, in fixed words, never a path, as the refusals' own messages name this machine's folders.
import { existsSync } from 'node:fs'
import { bounded } from '../backend/http.ts'
import type { Board } from '../handle.ts'
import { Failure } from '../failure.ts'
import { channelScope } from '../model.ts'

/**
 * The refusals a run makes before it claims anything, and what each note says. `check_needs_trust` isn't one: a run asks it only
 * after the claim, and holds the task, so the task says why already.
 */
const NOTES: Record<string, string> = {
  path_relative: "PATH has a relative or empty entry, which names a folder a confined agent may write. Take those entries out of the PATH the run starts with, or run it with --bypass-permissions, which runs the agent unconfined.",
  board_folder_unsafe: "the board's folder holds what muster runs or trusts outside a confined agent's sandbox. Keep the board in a folder of its own: --dir <dir> or MUSTER_DIR.",
  program_in_tree: 'the only copy of a program muster runs is in a folder a confined agent may write. Install it elsewhere on PATH.',
  cwd_holds_config: "the folder it works in holds muster's config folder, as a home folder does by default. Start it from the project's own folder, or give it --cwd <project>.",
  sandbox_unavailable: "this machine can't sandbox the agent as asked. Run the same mu run by hand there to see why, or run it without --sandbox.",
}

/** How long a note stands for its reason, on its task or channel: a watcher that wakes the run again meanwhile adds none. */
export const TRACE_WINDOW = 24 * 60 * 60 * 1000

/** The states a task waits for a run in: one that is completed, failed or canceled takes no note. */
const OPEN = new Set(['waiting', 'ready', 'claimed', 'blocked'])

/** The label a note carries, by which the next one finds it. */
const LABEL = 'refused'

/** How long a note may take: past this, its requests are ended and the refusal goes on without it. */
export const TRACE_WAIT = 5000

/** Where a run's note goes: the task it names, or the channel `--ready` names. */
export type TraceTarget = { task?: string | undefined; ready?: string | undefined }

/**
 * Notes a refusal before the claim on the board, once a window per reason and task or channel. The writer is the run's own board,
 * which needs no claim: on a board in a file, you; over HTTP, the run's token. It never throws and prints nothing, so the refusal
 * reaches whoever started the run as it would have. A board in a file that isn't there yet isn't made for it; a window that can't
 * be read posts nothing, as a note the run can't see would let a watcher it wakes add one each time.
 */
export async function traceRefusal(team: Board, now: number, target: TraceTarget, error: unknown, stop?: AbortSignal): Promise<void> {
  if (!(error instanceof Failure) || !Object.hasOwn(NOTES, error.reason)) return
  if (team.backend.kind === 'file' && team.backend.where !== ':memory:' && !existsSync(team.backend.where)) return
  // Ended at the bound, or when the run is told to stop: the request itself, so a board that never answers keeps nothing open.
  const signal = stop ? AbortSignal.any([stop, AbortSignal.timeout(TRACE_WAIT)]) : AbortSignal.timeout(TRACE_WAIT)
  try {
    await bounded(signal, () => note(team, now, target, error.reason))
  } catch {
    // The refusal is what the run reports; a note that couldn't be posted changes nothing of it.
  }
}

async function note(team: Board, now: number, target: TraceTarget, reason: string): Promise<void> {
  const labels = [`${LABEL}=${reason}`]
  const recent = (at: string) => now - Date.parse(at) < TRACE_WINDOW
  if (target.task !== undefined) {
    if (!/^#?[0-9]+$/.test(target.task)) return
    const task = Number(target.task.replace(/^#/, ''))
    // A task that is over, or a message that is no task, takes no note: no run is waiting on it.
    if (!OPEN.has((await team.task(task))?.state ?? '')) return
    if ((await team.readThread({ id: task, labels })).replies.some((reply) => recent(reply.at))) return
    await team.reply({ to: task, text: `mu run didn't start on this task (${reason}): ${NOTES[reason]}`, labels: { [LABEL]: reason } })
    return
  }
  if (target.ready === undefined) return
  const channel = channelScope(target.ready).path
  // A channel that isn't there is most likely a mistyped --ready: a note would make it.
  if (!(await team.channels()).channels.some((each) => each.path === channel)) return
  if ((await team.readChannel({ channel, labels })).threads.some((thread) => thread.message.channel === channel && recent(thread.message.at))) return
  await team.post({ channel, text: `mu run --ready didn't take a task from this channel (${reason}): ${NOTES[reason]}`, labels: { [LABEL]: reason } })
}
