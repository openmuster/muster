import { createHash, randomBytes } from 'node:crypto'

/**
 * The MCP Tasks extension (`io.modelcontextprotocol/tasks`, SEP-2663) for the calls that wait.
 *
 * A `wait`, or a claim or inbox with `--wait`, would hold a tool call open until something happens. To a client
 * that declares the extension, the call answers at once with a task handle instead, and the command runs on
 * with the whole wait it asked for. The client follows the task with `tasks/get`, or has its changes pushed
 * with `subscriptions/listen`, and gives up with `tasks/cancel`.
 *
 * These are MCP tasks, handles on one tool call, kept in this process's memory. A board task is a different
 * thing; the two share only a name. A restart forgets every MCP task, which the extension allows: a lost one
 * is answered like one that never was.
 *
 * A claim must not end up held for a client that has stopped listening. So when a task that claimed a board
 * task is cancelled, or expires before anyone read its result, or the server stops first, the claim is
 * released.
 */

export const EXT_TASKS = 'io.modelcontextprotocol/tasks'

/** How long a task's handle lasts, from its creation. Longer than the longest wait a call may ask for. */
const TTL_MS = 24 * 60 * 60 * 1000
const POLL_INTERVAL_MS = 2000
/** Tasks one token may have running at once. Past it, a call waits inside itself, as without the extension. */
const RUNNING_PER_CALLER = 16

type Status = 'working' | 'input_required' | 'completed' | 'cancelled' | 'failed'
type ToolResult = { resultType: 'complete'; content: { type: 'text'; text: string }[]; isError: boolean }

type Entry = {
  taskId: string
  owner: string
  /** The token it came with: what the cap on running tasks counts by. */
  caller: string
  status: Status
  statusMessage: string
  createdAt: string
  lastUpdatedAt: string
  expires: number
  result?: ToolResult
  error?: { code: number; message: string }
  /** The board task this call claimed, while the claim may still be one nobody collected. */
  claimed?: { id: number; release: () => Promise<void> }
  /** Whether the client has the result, so a claim in it is the client's. Only a completed task has one. */
  delivered: boolean
  stop: AbortController
  /** Settles once the call has ended and what it claimed is either the client's or given back. */
  finished: Promise<void>
  watchers: Set<(task: Record<string, unknown>) => void>
}

const tasks = new Map<string, Entry>()

/** Who a request comes from, as far as owning a task goes: the token it brought and the profile it writes as. */
export function ownerOf(env: NodeJS.ProcessEnv): string {
  return createHash('sha256').update(`${env.MUSTER_TOKEN ?? ''}\n${env.MUSTER_PROFILE ?? ''}`).digest('base64url')
}

/** The token alone. A token that may write as any profile is still one caller to the cap on running tasks. */
export function callerOf(env: NodeJS.ProcessEnv): string {
  return createHash('sha256').update(env.MUSTER_TOKEN ?? '').digest('base64url')
}

const terminal = (status: Status) => status === 'completed' || status === 'failed' || status === 'cancelled'

/** A task as the extension shows it, with what its status carries: a result, or an error. */
function detailed(entry: Entry): Record<string, unknown> {
  return {
    taskId: entry.taskId,
    status: entry.status,
    statusMessage: entry.statusMessage,
    createdAt: entry.createdAt,
    lastUpdatedAt: entry.lastUpdatedAt,
    ttlMs: TTL_MS,
    pollIntervalMs: POLL_INTERVAL_MS,
    ...(entry.status === 'completed' && entry.result ? { result: entry.result } : {}),
    ...(entry.status === 'failed' && entry.error ? { error: entry.error } : {}),
  }
}

function changed(entry: Entry, to: Partial<Pick<Entry, 'status' | 'statusMessage' | 'result' | 'error'>>) {
  Object.assign(entry, to, { lastUpdatedAt: new Date().toISOString() })
  const shown = detailed(entry)
  // Counted before they are told: a listener lets go of a task once it has seen it end.
  if (entry.status === 'completed' && entry.watchers.size) entry.delivered = true
  for (const watcher of [...entry.watchers]) watcher(shown)
}

/** Lets go of a claim nobody collected. Once: after that the claim is the board's business again. */
async function letGo(entry: Entry) {
  const claim = entry.claimed
  if (!claim || entry.delivered) return
  entry.claimed = undefined
  await claim.release().catch(() => {})
}

/** Ends a task nobody will collect: stops it, waits for it to stop, and gives back what it claimed. */
async function end(entry: Entry) {
  if (!terminal(entry.status)) changed(entry, { status: 'cancelled', statusMessage: 'Cancelled.' })
  entry.stop.abort()
  await entry.finished
  await letGo(entry)
}

/** Forgets tasks past their time, letting go of any claim whose result nobody read. */
async function sweep(now = Date.now()) {
  for (const [id, entry] of tasks) {
    if (entry.expires > now) continue
    tasks.delete(id)
    await end(entry)
  }
}

/** The board task a claim's output names, if it claimed one: `#12  yours for 15m`, or the --json document. */
export function claimedIn(text: string): number | null {
  const line = /^#([1-9][0-9]*) {2}yours for /m.exec(text)
  if (line) return Number(line[1])
  try {
    const parsed = JSON.parse(text) as { outcome?: unknown; task?: { id?: unknown } }
    if (parsed.outcome === 'claimed' && typeof parsed.task?.id === 'number') return parsed.task.id
  } catch {
    // Not a document: nothing claimed that this can name.
  }
  return null
}

export type Work = {
  owner: string
  caller: string
  describe: string
  /** Runs the call to its end. The signal stops it. */
  run: (signal: AbortSignal) => Promise<ToolResult>
  /** For a claim: how to give back the board task it took. */
  release?: (id: number) => Promise<void>
}

/** Starts a call as a task and answers with its handle, or null when the caller already has as many as it may. */
export async function start(work: Work): Promise<Record<string, unknown> | null> {
  await sweep()
  const running = [...tasks.values()].filter((entry) => entry.caller === work.caller && !terminal(entry.status)).length
  if (running >= RUNNING_PER_CALLER) return null
  const at = new Date()
  const entry: Entry = {
    taskId: randomBytes(24).toString('base64url'),
    owner: work.owner,
    caller: work.caller,
    status: 'working',
    statusMessage: `Waiting: mu ${work.describe}`,
    createdAt: at.toISOString(),
    lastUpdatedAt: at.toISOString(),
    expires: at.getTime() + TTL_MS,
    delivered: false,
    stop: new AbortController(),
    finished: Promise.resolve(),
    watchers: new Set(),
  }
  tasks.set(entry.taskId, entry)
  entry.finished = work.run(entry.stop.signal).then(
    async (result) => {
      const id = work.release ? claimedIn(result.content.map((part) => part.text).join('\n')) : null
      if (id !== null) entry.claimed = { id, release: () => work.release!(id) }
      // Cancelled while it ran: what it took goes back, since nobody is waiting for it.
      if (entry.status === 'cancelled') return letGo(entry)
      changed(entry, { status: 'completed', statusMessage: result.isError ? 'Ended with an error.' : 'Done.', result })
    },
    (failure: unknown) => {
      if (entry.status === 'cancelled') return
      changed(entry, { status: 'failed', statusMessage: 'The call failed.', error: { code: -32603, message: failure instanceof Error ? failure.message : String(failure) } })
    },
  )
  return detailed(entry)
}

/** The extension's refusals: an ID that names no task of this caller's is one that doesn't exist. */
export class TaskRefusal extends Error {
  readonly code = -32602
}

async function mine(owner: string, taskId: unknown): Promise<Entry> {
  await sweep()
  const entry = typeof taskId === 'string' ? tasks.get(taskId) : undefined
  // Someone else's task is answered as one that doesn't exist, so an ID can't be tried to see whose it is.
  if (!entry || entry.owner !== owner) throw new TaskRefusal('Failed to retrieve task: Task not found')
  return entry
}

export async function get(owner: string, taskId: unknown): Promise<Record<string, unknown>> {
  const entry = await mine(owner, taskId)
  // A result read is a result delivered: the claim in it is the client's now. A cancelled task has no
  // result to read, so what it claimed is never the client's.
  if (entry.status === 'completed') entry.delivered = true
  return detailed(entry)
}

export async function cancel(owner: string, taskId: unknown): Promise<void> {
  const entry = await mine(owner, taskId)
  if (terminal(entry.status)) {
    // Finished but never read: a claim in it goes back, as the client says it no longer wants it.
    if (!entry.delivered) await letGo(entry)
    return
  }
  changed(entry, { status: 'cancelled', statusMessage: 'Cancelled.' })
  entry.stop.abort()
}

/** `tasks/update` answers input a task asked for. These tasks never ask, so there is nothing to answer. */
export async function update(owner: string, taskId: unknown): Promise<void> {
  await mine(owner, taskId)
}

/**
 * Follows tasks for `subscriptions/listen`: each change is sent as it happens, and the listening ends once
 * every task it follows has finished and been sent, or the client gives up. Which IDs it follows is acknowledged
 * before anything is sent.
 */
export async function listen(owner: string, taskIds: unknown, acknowledge: (taskIds: string[]) => void, send: (task: Record<string, unknown>) => void, signal: AbortSignal): Promise<void> {
  await sweep()
  const asked = Array.isArray(taskIds) ? taskIds.filter((id): id is string => typeof id === 'string') : []
  const followed = asked.map((id) => tasks.get(id)).filter((entry): entry is Entry => entry !== undefined && entry.owner === owner)
  acknowledge(followed.map((entry) => entry.taskId))
  await new Promise<void>((resolve) => {
    const open = new Set(followed.filter((entry) => !terminal(entry.status)))
    const finish = () => {
      for (const entry of followed) entry.watchers.delete(watch.get(entry)!)
      resolve()
    }
    const watch = new Map<Entry, (task: Record<string, unknown>) => void>()
    for (const entry of followed) {
      const watcher = (task: Record<string, unknown>) => {
        send(task)
        if (terminal(entry.status)) {
          open.delete(entry)
          if (open.size === 0) finish()
        }
      }
      watch.set(entry, watcher)
      entry.watchers.add(watcher)
    }
    // A task already finished is sent as it ended, once.
    for (const entry of followed) {
      if (terminal(entry.status)) {
        send(detailed(entry))
        if (entry.status === 'completed') entry.delivered = true
      }
    }
    if (open.size === 0) return finish()
    signal.addEventListener('abort', finish, { once: true })
  })
}

/** Stops every task and lets go of what they claimed: the server is going, and nobody can collect them. */
export async function stopAll(): Promise<void> {
  const entries = [...tasks.values()]
  tasks.clear()
  await Promise.allSettled(entries.map((entry) => end(entry)))
}
