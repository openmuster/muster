import { Failure } from '../failure.ts'
import type { Board } from '../handle.ts'
import { untrustedOf, type BoardEvent } from '../model.ts'

/** The events that put text in a thread: a message posted, and a message changed. */
const WRITES = ['message.posted', 'message.edited']

/** How many of a thread's events one read takes. */
const PAGE = 500

/**
 * Who wrote an event's text, when it came from outside the board: the author's principal, as `untrustedOf` reads
 * the event's mark. A synced platform's is `<key>:user:<author>`, or `<key>` when the platform names no author,
 * an inbound webhook's is `inbound:<name>`, and an event source's is `source:<name>`. Undefined for words written on the board, and for an event that
 * puts no text in a thread.
 */
export function outsideAuthor(event: BoardEvent): string | undefined {
  const mark = untrustedOf(event)
  if (mark === null) return undefined
  if (mark.via === 'inbound') return `inbound:${mark.source}`
  if (mark.via === 'source') return `source:${mark.source}`
  return mark.author === undefined ? mark.source : `${mark.source}:user:${mark.author}`
}

/**
 * Who is named for the part of a thread `mu board compact` removed from the log: who wrote it can't be read any more, so
 * it counts as outside text. Fixed text, never a principal, as it is said in the thread when a run is held for it.
 */
export const COMPACTED = 'a part of the thread that was compacted'

/**
 * Everyone whose text sync brought into a thread, or an inbound webhook posted there, each once, in the order they
 * first wrote: its first message, the replies, and the edits sync applied to any of them, a message the board wrote
 * included. None for a thread only the board wrote in. A thread whose start compaction removed has `COMPACTED`
 * first, then the authors of what is left of it: it fails closed.
 */
export async function outsideAuthors(team: Board, thread: number): Promise<string[]> {
  const authors = new Set<string>()
  let compacted = false
  // A thread's first message is the event that made it: reading from just before it takes it in too.
  let after = thread - 1
  for (let first = true; ; first = false) {
    let page: Awaited<ReturnType<Board['events']>>
    try {
      page = await team.events({ after, filter: { re: thread, types: WRITES }, limit: PAGE })
    } catch (error) {
      // The board refuses a read from below its floor: events after the cursor are gone. Read on from the floor.
      const floor = error instanceof Failure && error.reason === 'cursor_compacted' ? (error.data as { floor?: unknown } | undefined)?.floor : undefined
      if (typeof floor !== 'number' || floor <= after) throw error
      compacted = true
      after = floor
      continue
    }
    // A read from 0 is never refused, and gets what is left: a thread that doesn't start with its own first message lost it.
    if (first && page.events[0]?.seq !== thread) compacted = true
    for (const event of page.events) {
      const author = outsideAuthor(event)
      if (author !== undefined) authors.add(author)
    }
    if (page.events.length < PAGE) return compacted ? [COMPACTED, ...authors] : [...authors]
    after = page.cursor
  }
}
