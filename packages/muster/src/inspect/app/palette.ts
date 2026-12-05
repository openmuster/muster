import type { ThreadSummary } from '../../core/reads.ts'
import type { TaskListing } from '../../core/tasks.ts'
import type { Message } from '../../model.ts'
import { readable, type Names } from './mentions.tsx'
import { ACTIONS, type TaskAction } from './store.ts'

/**
 * The palette, `/`: one box that jumps to a task by its ID, a channel or a thread by a few of its letters,
 * runs an action on the open task, and searches every message on the board through the board's own search
 * (what `mu search` asks). Pure: what it lists is a function of what the page knows and what was typed.
 */

/** Something the palette lists: where Enter goes, or what it does. */
export type Item =
  | { kind: 'action'; key: string; action: TaskAction; task: number; label: string; hint: string }
  | { kind: 'task'; key: string; id: number; label: string; hint: string }
  | { kind: 'channel'; key: string; path: string; label: string; hint: string }
  | { kind: 'thread'; key: string; id: number; channel: string; label: string; hint: string }
  | { kind: 'message'; key: string; id: number; thread: number; channel: string; label: string; hint: string }

/** How many of each the palette lists before the board's search. */
export const PER_KIND = 8
/** The fewest characters the board is searched for: fewer match nearly everything. */
export const SEARCH_MIN = 2

/**
 * How well `query` matches `text`, or null when it doesn't: each character of the query in order, in any
 * case. A match at the start, after a separator, or in a run scores higher, so `api` finds `work/api`
 * before `rapid`.
 */
export function fuzzy(query: string, text: string): number | null {
  const q = query.toLowerCase()
  const t = text.toLowerCase()
  if (q.length === 0) return 0
  let score = 0
  let at = 0
  let run = 0
  for (const char of q) {
    const found = t.indexOf(char, at)
    if (found < 0) return null
    const boundary = found === 0 || /[\s/#._-]/.test(t[found - 1]!)
    run = found === at && at > 0 ? run + 1 : 0
    score += 1 + (boundary ? 3 : 0) + run * 2 - Math.min(found - at, 5) * 0.1
    at = found + 1
  }
  // A shorter text that matches as well is the likelier one.
  return score - t.length * 0.01
}

/** What a message or a task says, with its mentions as people read them: what is shown is what is matched. */
type Said = { text: string; mentions?: readonly string[] }
const words = ({ text, mentions }: Said, known: Names = new Map()) => readable(text, mentions, known)
const firstLine = (item: Said, known?: Names) => words(item, known).split('\n')[0]!.slice(0, 140)

const best = <T>(items: { item: T; score: number | null }[]) =>
  items
    .filter((each): each is { item: T; score: number } => each.score !== null)
    .sort((a, b) => b.score - a.score)
    .slice(0, PER_KIND)
    .map((each) => each.item)

/**
 * What the palette lists for `query`, before the board's search answers: the open task's actions, a task
 * by its ID, then tasks, channels and the threads the page has read, each by how well it matches.
 */
export function paletteItems(query: string, known: { tasks: readonly TaskListing[]; channels: readonly { path: string }[]; threads: Record<string, ThreadSummary[]>; open: TaskListing | undefined; actions: readonly TaskAction[]; names?: Names }): Item[] {
  const typed = query.trim()
  const out: Item[] = []
  if (known.open) {
    const id = known.open.id
    out.push(
      ...best(
        known.actions.map((action) => {
          const label = `${ACTIONS.find((each) => each.action === action)!.label} #${id}`
          return { item: { kind: 'action', key: `action-${action}`, action, task: id, label, hint: ACTIONS.find((each) => each.action === action)!.key } as Item, score: fuzzy(typed, label) }
        }),
      ),
    )
  }
  // `#12` or `12`: that task, or that thread, straight away.
  const number = /^#?(\d+)$/.exec(typed)?.[1]
  const exact = number === undefined ? undefined : known.tasks.find((task) => task.id === Number(number))
  if (exact) out.push({ kind: 'task', key: `task-${exact.id}`, id: exact.id, label: `#${exact.id} ${firstLine(exact, known.names)}`, hint: exact.state })
  out.push(
    ...best(
      known.tasks
        .filter((task) => task !== exact)
        .map((task) => ({ item: { kind: 'task', key: `task-${task.id}`, id: task.id, label: `#${task.id} ${firstLine(task, known.names)}`, hint: task.state } as Item, score: typed ? fuzzy(typed, `#${task.id} ${words(task, known.names)}`) : null })),
    ),
  )
  out.push(...best(known.channels.map((channel) => ({ item: { kind: 'channel', key: `channel-${channel.path}`, path: channel.path, label: `#${channel.path}`, hint: 'channel' } as Item, score: fuzzy(typed, channel.path) }))))
  const tasks = new Set(known.tasks.map((task) => task.id))
  const threads = Object.values(known.threads)
    .flat()
    .filter((summary) => !tasks.has(summary.message.id))
  out.push(
    ...best(
      threads.map((summary) => ({
        item: { kind: 'thread', key: `thread-${summary.message.id}`, id: summary.message.id, channel: summary.message.channel, label: `#${summary.message.id} ${firstLine(summary.message, known.names)}`, hint: `#${summary.message.channel}` } as Item,
        score: typed ? fuzzy(typed, words(summary.message, known.names)) : null,
      })),
    ),
  )
  return out
}

/** The board's search results, as palette items: each message once, and none the palette already lists by its thread. */
export function searchItems(messages: readonly Message[], listed: readonly Item[], known?: Names): Item[] {
  // A task or a thread is listed by its first message's ID: that message found again is the same place.
  const seen = new Set(listed.flatMap((item) => (item.kind === 'task' || item.kind === 'thread' ? [item.id] : [])))
  const out: Item[] = []
  for (const message of messages) {
    if (seen.has(message.id)) continue
    seen.add(message.id)
    out.push({ kind: 'message', key: `message-${message.id}`, id: message.id, thread: message.thread, channel: message.channel, label: firstLine(message, known), hint: `#${message.channel}` })
  }
  return out
}

/** What a screen reader hears of the list: how many there are, and whether the board is still being searched. */
export function said(count: number, searching: boolean): string {
  const how = count === 0 ? 'no results' : count === 1 ? '1 result' : `${count} results`
  return searching ? `${how}, searching the board` : how
}
