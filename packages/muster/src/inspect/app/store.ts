import type { FeedEvent, ThreadSummary } from '../../core/reads.ts'
import type { TaskListing, TaskState } from '../../core/tasks.ts'
import type { By, Message } from '../../model.ts'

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
  threads: Record<string, ThreadSummary[]>
  open: { message: Message; replies: Message[] } | null
  activity: FeedEvent[]
  /** Your own writes, shown at once and dropped when the board confirms or refuses them. */
  pending: { key: string; thread: number | null; channel: string; text: string }[]
  error: string | null
}

export const initial: State = { cursor: 0, connected: false, loaded: false, heard: false, channels: [], tasks: [], threads: {}, open: null, activity: [], pending: [], error: null }

export const TABS = ['open', 'waiting', 'ready', 'claimed', 'blocked', 'completed', 'failed', 'canceled', 'all'] as const
export type Tab = (typeof TABS)[number]

const OPEN: readonly TaskState[] = ['waiting', 'ready', 'claimed', 'blocked']

/**
 * A glyph for each state, drawn before its name so a column of states can be read at a glance. Each is a
 * text character in the row's own ink, never an emoji, which a browser may paint in colour: the pages
 * have no colour of their own.
 */
export const GLYPH: Record<TaskState, string> = {
  waiting: '◌',
  ready: '○',
  claimed: '●',
  blocked: '‖',
  completed: '✓',
  failed: '✕',
  canceled: '–',
}

export const tasksFor = (state: State, tab: Tab): TaskListing[] => state.tasks.filter((task) => (tab === 'all' ? true : tab === 'open' ? OPEN.includes(task.state) : task.state === tab))

export const openCount = (state: State) => tasksFor(state, 'open').length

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

/** What is on the screen, as far as what to announce goes: a view, and the thread open over it. */
type Watching = { view: 'tasks' | 'activity' | 'joins' | 'channel'; channel: string | null; thread: number | null }

const firstLine = (text: string) => text.split('\n')[0]!.slice(0, 140)

/**
 * What a screen reader is told when the board changes under the view you are in, from one state to the
 * next: a task that changes state or is new (in the tasks and Activity), a new message in the channel
 * you are reading, and a new reply in the open thread. Nothing that came with the first answer, or with
 * opening a view, and nothing this tab wrote (`mine`): you know about those.
 */
export function announcements(before: State, after: State, watching: Watching, mine: ReadonlySet<number>): string[] {
  const said: string[] = []
  if ((watching.view === 'tasks' || watching.view === 'activity') && before.loaded) {
    const had = new Map(before.tasks.map((task) => [task.id, task.state]))
    for (const task of after.tasks) {
      const was = had.get(task.id)
      if (was === undefined && !mine.has(task.id)) said.push(`new task #${task.id}, ${task.state}: ${firstLine(task.text)}`)
      else if (was !== undefined && was !== task.state) said.push(`#${task.id} ${task.state}: ${firstLine(task.text)}`)
    }
  }
  const channel = watching.view === 'channel' ? watching.channel : null
  const old = channel === null ? undefined : before.threads[channel]
  if (channel !== null && old) {
    const known = new Set(old.map((item) => item.message.id))
    for (const item of after.threads[channel] ?? []) {
      if (!known.has(item.message.id) && !mine.has(item.message.id)) said.push(`${who(item.message.by)} in #${channel}: ${firstLine(item.message.text)}`)
    }
  }
  if (watching.thread !== null && before.open?.message.id === watching.thread && after.open?.message.id === watching.thread) {
    const known = new Set(before.open.replies.map((reply) => reply.id))
    for (const reply of after.open.replies) {
      if (!known.has(reply.id) && !mine.has(reply.id)) said.push(`${who(reply.by)} replied in #${watching.thread}: ${firstLine(reply.text)}`)
    }
  }
  return said
}

/** A message never replaces a newer revision of itself: an answer that arrives late doesn't undo a later one. */
export const newer = (have: Message | undefined, next: Message) => !have || next.revision >= have.revision

export type Action =
  | { type: 'snapshot'; channels: State['channels']; tasks: TaskListing[]; cursor: number }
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
      return { ...state, channels: action.channels, tasks: action.tasks, cursor: action.cursor, connected: true, loaded: true }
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
