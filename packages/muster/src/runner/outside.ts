import type { Board } from '../handle.ts'
import type { BoardEvent } from '../model.ts'

/** The events that put text in a thread: a message posted, and a message changed. */
const WRITES = ['message.posted', 'message.edited']

/** How many of a thread's events one read takes. */
const PAGE = 500

/**
 * Who wrote an event's text, when sync brought it in from another platform: the author's principal. Only a
 * message posted or edited counts, and only when the event says which sync it came through (`data.origin.key`)
 * and its author is that sync's own principal, `<key>` or `<key>:user:<author>`, with no profile. A message
 * posted on the board can't carry where it came from, and a principal alone could be anyone's.
 */
export function fromSync(event: BoardEvent): string | undefined {
  if (!WRITES.includes(event.type)) return undefined
  const key = (event.data as { origin?: { key?: unknown } }).origin?.key
  if (typeof key !== 'string' || event.by.profile !== null) return undefined
  const principal = event.by.principal
  return principal === key || principal.startsWith(`${key}:user:`) ? principal : undefined
}

/**
 * Everyone whose text sync brought into a thread, each once, in the order they first wrote: its first message,
 * the replies, and the edits sync applied to any of them, a message the board wrote included. None for a thread
 * only the board wrote in.
 */
export async function outsideAuthors(team: Board, thread: number): Promise<string[]> {
  const authors = new Set<string>()
  // A thread's first message is the event that made it: reading from just before it takes it in too.
  let after = thread - 1
  for (;;) {
    const page = await team.events({ after, filter: { re: thread, types: WRITES }, limit: PAGE })
    for (const event of page.events) {
      const author = fromSync(event)
      if (author !== undefined) authors.add(author)
    }
    if (page.events.length < PAGE) return [...authors]
    after = page.cursor
  }
}
