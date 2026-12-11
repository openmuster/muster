import type { FeedEvent, ThreadSummary } from '../../core/reads.ts'
import type { Schedule } from '../../core/schedules.ts'
import type { Listed } from '../../core/source-state.ts'
import type { TaskListing, TaskState } from '../../core/tasks.ts'
import type { By, Message, Permission } from '../../model.ts'
import { readable, type Names } from './mentions.tsx'

/** What the page shows. Pure: every change is a function from one state to the next. */
export type State = {
  cursor: number
  connected: boolean
  /** Whether the board's first answer has come: until then a list has nothing to say, not "nothing". */
  loaded: boolean
  /** The same for Activity, whose rows come from the feed, which answers on its own. */
  heard: boolean
  channels: { path: string; threads: number }[]
  tasks: TaskListing[]
  /**
   * Whether the page's two reads left tasks out: `open` when the board has more than 1,000 open tasks, `latest` when
   * it has more than 1,000 tasks in all, so the ones least recently active are missing from the closed tabs.
   */
  more: { open: boolean; latest: boolean }
  threads: Record<string, ThreadSummary[]>
  open: { message: Message; replies: Message[] } | null
  activity: FeedEvent[]
  /** Your own writes, shown at once and dropped when the board confirms or refuses them. */
  pending: { key: string; thread: number | null; channel: string; text: string }[]
  error: string | null
  /** Who the page acts as, read with each snapshot: null until known, or when the board won't say. */
  viewer: Viewer | null
  /** The actors a mention may be shown by name, read with each snapshot: none until the board answers. */
  names: Names
  /** The schedules still to send that the page may see, read with each snapshot: none until the board answers. */
  schedules: Schedule[]
  /** The board module's sources, as its hosts told the board, read with each snapshot: none until the board answers, or on a server that doesn't list them. */
  sources: Listed[]
}

export const initial: State = { cursor: 0, connected: false, loaded: false, heard: false, channels: [], tasks: [], more: { open: false, latest: false }, threads: {}, open: null, activity: [], pending: [], error: null, viewer: null, names: new Map(), schedules: [], sources: [] }

export const TABS = ['open', 'waiting', 'ready', 'claimed', 'blocked', 'completed', 'failed', 'canceled', 'all'] as const
export type Tab = (typeof TABS)[number]

const OPEN: readonly TaskState[] = ['waiting', 'ready', 'claimed', 'blocked']

/**
 * A glyph for each state, drawn before its name so a column of states can be read at a glance. Each is a
 * text character in the row's own ink, never an emoji, which a browser may paint in colour: the pages
 * have no colour of their own.
 */
export const GLYPH: Record<Shown, string> = {
  waiting: '◌',
  ready: '○',
  claimed: '●',
  verifying: '◐',
  blocked: '‖',
  completed: '✓',
  failed: '✕',
  canceled: '–',
}

/** What a task's state reads as: a claimed task whose check is running reads `verifying`. It is still claimed. */
export type Shown = TaskState | 'verifying'
export const shown = (task: Pick<TaskListing, 'state' | 'verifying'>): Shown => (task.state === 'claimed' && task.verifying ? 'verifying' : task.state)

export const tasksFor = (state: State, tab: Tab): TaskListing[] => state.tasks.filter((task) => (tab === 'all' ? true : tab === 'open' ? OPEN.includes(task.state) : task.state === tab))

export const openCount = (state: State) => tasksFor(state, 'open').length

/** Whether a tab may be missing tasks the page didn't read. Every open task comes in when `open` is false; a closed one comes in only among the latest. */
export const missing = (state: State, tab: Tab) => (tab === 'open' || OPEN.includes(tab as never) ? state.more.open : state.more.latest)

/**
 * What a board with no tasks yet shows in place of an empty list: three commands to start with, each
 * one a reader can copy and run as written.
 */
export const FIRST_RUN = [
  { does: 'create a task', command: 'mu tasks create work "fix the login redirect"' },
  { does: 'have an agent do it', command: 'mu run --ready work --agent claude --as claude' },
  { does: 'read the docs', command: 'mu docs' },
] as const

/** Whether the board has no task at all, as far as the page knows: never before its first answer. */
export const firstRun = (state: State) => state.loaded && state.tasks.length === 0

/**
 * What the header says of the page's link to the board: `live`, `connecting` until the board first answers, and
 * `reconnecting` only once it has lost a connection it had. A board not reachable from the start was never connected.
 */
export const link = (state: State): 'live' | 'connecting' | 'reconnecting' => (state.connected ? 'live' : state.loaded || state.heard ? 'reconnecting' : 'connecting')

/** Who wrote something, as the page says it: the profile and the person it is via, or the person. */
export const who = (by: By) => {
  const person = by.principal.slice(by.principal.lastIndexOf(':') + 1)
  return by.profile ? `${by.profile} via ${person}` : person
}

/**
 * Who the page acts as, as the board sees them: the principal, the profile in the "as" box, and what their
 * token lets them do by channel (null: everything, as on a board on a file). The page offers an action only
 * when the board would take it from them, by the board's own rules.
 */
export type Viewer = { principal: string; profile: string | null; can: Record<string, readonly Permission[]> | null }

/**
 * Whether the board would take `name` as a profile: lowercase letters, numbers, ".", "_" and "-", as
 * `profileName` has it. The "as" box holds a name half typed, and the page asks the board only about one it
 * would take; the board refuses anything else with a 400.
 */
export const isProfile = (name: string) => /^[a-z0-9][a-z0-9_.-]{0,63}$/.test(name)

/** A claim this page made: the token the board answered it with, which only its holder settles a task with. */
export type Kept = { token: string; epoch: number }

export type TaskAction = 'claim' | 'complete' | 'renew' | 'release' | 'block' | 'unblock' | 'answer' | 'reopen' | 'fail' | 'cancel'

/**
 * What can be done to a task from its thread, in the order the pane shows it: its key, the word on its
 * button, and whether it asks first. Fail and cancel ask: one stops the work its holder did, the other
 * ends a task nobody can take again.
 */
export const ACTIONS: readonly { action: TaskAction; key: string; label: string; does: string; asks?: true }[] = [
  { action: 'claim', key: 'c', label: 'claim', does: 'claim the open task' },
  { action: 'complete', key: 'd', label: 'complete', does: 'complete the task you hold' },
  { action: 'renew', key: 'e', label: 'renew', does: 'renew the lease on it' },
  { action: 'release', key: 'u', label: 'release', does: 'release it for someone else' },
  { action: 'block', key: 'b', label: 'block', does: 'block or unblock it' },
  { action: 'unblock', key: 'b', label: 'unblock', does: 'block or unblock it' },
  { action: 'answer', key: 'a', label: 'answer', does: 'answer a blocked task: type, then enter' },
  { action: 'reopen', key: 'o', label: 'reopen', does: 'reopen a failed task, or send a completed one back' },
  { action: 'fail', key: '!', label: 'fail', does: 'fail the task you hold, once you confirm', asks: true },
  { action: 'cancel', key: '#', label: 'cancel', does: 'cancel it, once you confirm', asks: true },
]

/**
 * Whether the viewer may do `permission` in `channel`: the board's own rule (`allowed` in `core/context.ts`),
 * which the page can't import, so it is written again here and a test holds the two to the same answers. A
 * private channel is the exception: the board says which those are only to itself, so the page offers what a
 * pattern allows there, and the board's refusal says otherwise.
 */
export function may(viewer: Viewer, channel: string, permission: Permission): boolean {
  if (!viewer.can) return true
  for (const [pattern, permissions] of Object.entries(viewer.can)) {
    const tree = pattern.endsWith('/')
    const path = tree ? pattern.slice(0, -1) : pattern
    const matches = pattern === '*' || channel === path || (tree && channel.startsWith(`${path}/`))
    if (matches && (permissions.includes(permission) || permissions.includes('manage'))) return true
  }
  return false
}

/** Whether this page holds the task's claim: it made the claim, as the profile the claim is by, and the claim is still that one. */
export const heldHere = (task: TaskListing, viewer: Viewer, kept: Kept | undefined) =>
  kept !== undefined && task.claim !== null && task.claim.epoch === kept.epoch && task.claim.by.principal === viewer.principal && task.claim.by.profile === viewer.profile

/**
 * The kept claims to forget: a task the board shows claimed again since, or settled. A task that shows no
 * claim isn't enough: a read that started before the claim can answer after it.
 */
export function staleClaims(kept: Record<string, Kept>, tasks: readonly TaskListing[]): string[] {
  return Object.keys(kept).filter((id) => {
    const listed = tasks.find((each) => each.id === Number(id))
    if (!listed) return false
    return (listed.claim !== null && listed.claim.epoch > kept[id]!.epoch) || listed.state === 'completed' || listed.state === 'failed' || listed.state === 'canceled'
  })
}

/**
 * The actions the board would take on `task` from `viewer`, by its rules: claiming takes `label` on the
 * channel and a task that is ready and for nobody else; settling a claim takes the claim's token, so only
 * a claim this page made; changing a task otherwise takes `manage`, or being its owner with `post`.
 */
export function actionsFor(task: TaskListing, viewer: Viewer | null, kept: Kept | undefined): TaskAction[] {
  if (viewer === null) return []
  const owns = viewer.principal === task.owner.principal && (viewer.profile === null || viewer.profile === task.owner.profile)
  const changes = (viewer.can !== null && may(viewer, task.channel, 'manage')) || (owns && may(viewer, task.channel, 'post'))
  const holds = task.state === 'claimed' && heldHere(task, viewer, kept)
  const can: Record<TaskAction, boolean> = {
    // A task with a check, or a task workspace's branch to bring in, is a runner's to claim: it claims with a verifier the page doesn't have.
    claim: task.state === 'ready' && task.check === null && !task.workspace && may(viewer, task.channel, 'label') && (task.for === null || task.for === viewer.profile),
    // Said done already: its runner's check answers it now.
    complete: holds && !task.verifying,
    renew: holds,
    release: holds,
    block: holds || ((task.state === 'ready' || task.state === 'waiting') && changes),
    unblock: task.state === 'blocked' && changes,
    answer: task.state === 'blocked' && changes,
    reopen: (task.state === 'failed' || task.state === 'completed') && changes,
    fail: holds,
    cancel: (task.state === 'waiting' || task.state === 'ready' || task.state === 'claimed' || task.state === 'blocked') && changes,
  }
  return ACTIONS.map((each) => each.action).filter((action) => can[action])
}

/** The board route and arguments for an action, as the page sends it. A completed task is reopened for another round. */
export function requestFor(action: TaskAction, task: TaskListing, kept: Kept | undefined, text = ''): { route: string; args: unknown[] } {
  const id = task.id
  const token = kept?.token
  switch (action) {
    case 'claim':
      return { route: 'taskClaim', args: [{ id }] }
    case 'complete':
      return { route: 'taskComplete', args: [{ id, token }] }
    case 'renew':
      return { route: 'taskRenew', args: [{ id, token }] }
    case 'release':
      return { route: 'taskRelease', args: [{ id, token }] }
    case 'fail':
      return { route: 'taskFail', args: [{ id, token }] }
    case 'block':
      return { route: 'taskBlock', args: [task.state === 'claimed' ? { id, token } : { id }] }
    case 'unblock':
      return { route: 'taskUnblock', args: [{ id }] }
    case 'answer':
      return { route: 'taskAnswer', args: [{ ids: [id], kind: task.hold?.kind ?? 'needs_input', text }] }
    case 'reopen':
      return { route: 'taskReopen', args: [task.state === 'completed' ? { id, round: true } : { id }] }
    case 'cancel':
      return { route: 'taskCancel', args: [{ id }] }
  }
}

/**
 * What the pane says when the board took an action and changed nothing, or null when it changed what was
 * asked: an answer the board skipped, or an unblock or reopen of a task already past it.
 */
export function unchanged(action: TaskAction, id: number, answer: unknown): string | null {
  const said = answer as { changed?: boolean; skipped?: { message: string }[]; task?: { state: string } } | null
  if (said?.skipped?.length) return `#${id} wasn't answered: ${said.skipped[0]!.message}`
  if (said?.changed === false) return `#${id} is already ${said.task?.state ?? 'there'}: nothing changed.`
  return null
}

/** A refusal, as the pane says it: what was asked, and the board's own reason, in its words. */
export function refusal(action: TaskAction, id: number, error: { status: number; message: string }): string {
  const label = ACTIONS.find((each) => each.action === action)!.label
  if (error.status === 403 || error.status === 401) return `You can't ${label} #${id} with this page's access: ${error.message}`
  return `Couldn't ${label} #${id}: ${error.message}`
}

/** What is on the screen, as far as what to announce goes: a view, and the thread open over it. */
type Watching = { view: 'tasks' | 'activity' | 'joins' | 'channel'; channel: string | null; thread: number | null }

/** The first line of what a message says, with its mentions as people read them. */
const firstLine = ({ text, mentions }: { text: string; mentions?: readonly string[] }, known: Names) => readable(text.split('\n')[0]!, mentions, known).slice(0, 140)

/**
 * What a screen reader is told when the board changes under the view you are in, from one state to the
 * next: a task that changes state or is new (in the tasks and Activity), a new message in the channel
 * you are reading, and a new reply in the open thread. Nothing that came with the first answer, or with
 * opening a view, and nothing this tab wrote (`mine`): you know about those. A task changing state is
 * said wherever you are watching it, from the list or from its open thread, whoever changed it.
 */
export function announcements(before: State, after: State, watching: Watching, mine: ReadonlySet<number>): string[] {
  const said: string[] = []
  if ((watching.view === 'tasks' || watching.view === 'activity') && before.loaded) {
    const had = new Map(before.tasks.map((task) => [task.id, task.state]))
    for (const task of after.tasks) {
      const was = had.get(task.id)
      if (was === undefined && !mine.has(task.id)) said.push(`new task #${task.id}, ${task.state}: ${firstLine(task, after.names)}`)
      else if (was !== undefined && was !== task.state) said.push(`#${task.id} ${task.state}: ${firstLine(task, after.names)}`)
    }
  }
  const channel = watching.view === 'channel' ? watching.channel : null
  const old = channel === null ? undefined : before.threads[channel]
  if (channel !== null && old) {
    const known = new Set(old.map((item) => item.message.id))
    for (const item of after.threads[channel] ?? []) {
      if (!known.has(item.message.id) && !mine.has(item.message.id)) said.push(`${who(item.message.by)} in #${channel}: ${firstLine(item.message, after.names)}`)
    }
  }
  // The open thread's task changing state, where the list under it doesn't already say so: a channel's.
  if (watching.thread !== null && watching.view !== 'tasks' && watching.view !== 'activity' && before.loaded) {
    const was = before.tasks.find((task) => task.id === watching.thread)
    const now = after.tasks.find((task) => task.id === watching.thread)
    if (was && now && was.state !== now.state) said.push(`#${now.id} ${now.state}: ${firstLine(now, after.names)}`)
  }
  if (watching.thread !== null && before.open?.message.id === watching.thread && after.open?.message.id === watching.thread) {
    const known = new Set(before.open.replies.map((reply) => reply.id))
    for (const reply of after.open.replies) {
      if (!known.has(reply.id) && !mine.has(reply.id)) said.push(`${who(reply.by)} replied in #${watching.thread}: ${firstLine(reply, after.names)}`)
    }
  }
  return said
}

/** A message never replaces a newer revision of itself: an answer that arrives late doesn't undo a later one. */
export const newer = (have: Message | undefined, next: Message) => !have || next.revision >= have.revision

export type Action =
  | { type: 'snapshot'; channels: State['channels']; tasks: TaskListing[]; more?: State['more']; cursor: number; viewer?: Viewer | null; names?: Names; schedules?: Schedule[]; sources?: Listed[] }
  | { type: 'threads'; channel: string; threads: ThreadSummary[] }
  | { type: 'thread'; message: Message; replies: Message[] }
  | { type: 'close' }
  | { type: 'events'; events: FeedEvent[]; cursor: number }
  | { type: 'connected'; connected: boolean }
  | { type: 'sending'; key: string; thread: number | null; channel: string; text: string }
  | { type: 'sent'; key: string }
  | { type: 'refused'; key: string; error: string }
  | { type: 'error'; error: string | null }

export function reduce(state: State, action: Action): State {
  switch (action.type) {
    case 'snapshot':
      // An older snapshot never replaces a newer one.
      if (action.cursor < state.cursor) return state
      return { ...state, channels: action.channels, tasks: action.tasks, more: action.more ?? { open: false, latest: false }, cursor: action.cursor, connected: true, loaded: true, viewer: action.viewer === undefined ? state.viewer : action.viewer, names: action.names ?? state.names, schedules: action.schedules ?? state.schedules, sources: action.sources ?? state.sources }
    case 'threads':
      return { ...state, threads: { ...state.threads, [action.channel]: action.threads } }
    case 'thread': {
      if (state.open && state.open.message.id === action.message.id && !newer(state.open.message, action.message)) return state
      return { ...state, open: { message: action.message, replies: action.replies } }
    }
    case 'close':
      return { ...state, open: null }
    case 'events': {
      // The first answer is heard even when it is empty: a new board has nothing in its feed.
      if (action.cursor <= state.cursor && action.events.length === 0) return state.heard ? state : { ...state, heard: true }
      const seen = new Set(state.activity.map((event) => event.seq))
      const fresh = action.events.filter((event) => !seen.has(event.seq))
      return { ...state, heard: true, cursor: Math.max(state.cursor, action.cursor), activity: [...fresh.reverse(), ...state.activity].slice(0, 200) }
    }
    case 'connected':
      return { ...state, connected: action.connected }
    case 'sending':
      return { ...state, pending: [...state.pending, { key: action.key, thread: action.thread, channel: action.channel, text: action.text }], error: null }
    case 'sent':
      return { ...state, pending: state.pending.filter((write) => write.key !== action.key) }
    case 'refused':
      return { ...state, pending: state.pending.filter((write) => write.key !== action.key), error: action.error }
    case 'error':
      return { ...state, error: action.error }
  }
}
