/**
 * How the page shows a mention in a message's text. The board stores one it settled as `@[actor-id]` and
 * keeps who the message mentions with it, so that list is the only authority: the token in the text is
 * how it is written, never proof of a mention. Text muster never settled (what sync brings in, say) can
 * spell the same token, and it reads as the ID it spells, not as the name a real mention would show. A
 * settled mention reads as a name only when the board knows that actor by a handle no one else has.
 */

/**
 * A run of a message's text. `mention` is a mention the board settled, shown by its actor's name; `id` is a
 * token shown by the whole ID it spells, because the board didn't settle it or the page can't name it.
 */
export type Piece = { text: string; mention?: string; id?: string }

/** The actors the page may show by a short name: actor ID to handle, for each handle exactly one known actor has. */
export type Names = ReadonlyMap<string, string>

const TOKEN = /@\[([^\]\s]+)\]/g

/**
 * The board's actors that a handle names alone. A handle two actors share names neither: `@ada` for
 * `local:user:ada` could otherwise be `evil:user:ada`, since a person can settle any `@[id]` by typing it.
 */
export function names(actors: readonly { id: string; handle: string }[]): Names {
  const count = new Map<string, number>()
  for (const actor of actors) count.set(actor.handle, (count.get(actor.handle) ?? 0) + 1)
  return new Map(actors.filter((actor) => actor.handle !== '' && count.get(actor.handle) === 1).map((actor) => [actor.id, actor.handle]))
}

/**
 * The text cut at each token. A mention the board settled, of an actor the board knows by a handle no one
 * else has, reads `@claude`. Any other token, settled or not, reads `@` and the whole ID it spells, without
 * the brackets. Anything else is left as written.
 */
export function pieces(text: string, settled: readonly string[] | undefined, known: Names): Piece[] {
  const out: Piece[] = []
  let at = 0
  for (const match of text.matchAll(TOKEN)) {
    const id = match[1]!
    if (match.index > at) out.push({ text: text.slice(at, match.index) })
    const name = settled?.includes(id) ? known.get(id) : undefined
    out.push(name ? { text: `@${name}`, mention: id } : { text: `@${id}`, id })
    at = match.index + match[0].length
  }
  if (at < text.length) out.push({ text: text.slice(at) })
  return out
}

/** The text as people read it, for where only a string will do: a notification, the palette, a screen reader. */
export const readable = (text: string, settled: readonly string[] | undefined, known: Names) =>
  pieces(text, settled, known)
    .map((piece) => piece.text)
    .join('')

/**
 * A message's text on the page. Every piece is a text node, so nothing in a name or a token is ever markup,
 * and a screen reader hears what is shown: the name, or the whole ID, never the brackets. A whole ID is in
 * the dim ink, as an ID is everywhere on the page.
 */
export function Said({ text, mentions, known }: { text: string; mentions: readonly string[] | undefined; known: Names }) {
  return (
    <>
      {pieces(text, mentions, known).map((piece, n) =>
        piece.mention !== undefined ? (
          <span key={n} className="mention">
            {piece.text}
          </span>
        ) : piece.id !== undefined ? (
          <span key={n} className="actor-id">
            {piece.text}
          </span>
        ) : (
          piece.text
        ),
      )}
    </>
  )
}

/**
 * What an Activity row says of an event: the first line of a message, with the mentions its event says the
 * board settled, or a task's result or reason, which settle none.
 */
export function eventText(data: unknown): { text: string; mentions: string[] } {
  const said = (data ?? {}) as { text?: unknown; result?: unknown; reason?: unknown; mentions?: unknown }
  const text = said.text ?? said.result ?? said.reason ?? ''
  const mentions = said.text !== undefined && Array.isArray(said.mentions) ? said.mentions.filter((id): id is string => typeof id === 'string') : []
  return { text: String(text).split('\n')[0]!, mentions }
}
