/**
 * How the page shows a mention in a message's text. The board stores one it settled as `@[actor-id]` and
 * keeps who the message mentions with it, so that list is the only authority: the token in the text is
 * how it is written, never proof of a mention. Text muster never settled (what sync brings in, say) can
 * spell the same token, and it reads as the ID it spells, not as the name a real mention would show.
 */

/** A run of a message's text: a mention the board settled carries the actor's ID. */
export type Piece = { text: string; mention?: string }

const TOKEN = /@\[([^\]\s]+)\]/g

/** The handle people type for an actor: a profile's name (`claude`), or the last part of a principal (`ada`). */
const handle = (id: string) => id.slice(Math.max(id.lastIndexOf('+'), id.lastIndexOf(':')) + 1)

/**
 * The text cut at each token: a settled mention reads `@claude`; a token the board didn't settle, or whose
 * ID has no handle to show, reads `@` and the whole ID, without the brackets. Anything else is left as written.
 */
export function pieces(text: string, settled: readonly string[] | undefined): Piece[] {
  const out: Piece[] = []
  let at = 0
  for (const match of text.matchAll(TOKEN)) {
    const id = match[1]!
    if (match.index > at) out.push({ text: text.slice(at, match.index) })
    const name = settled?.includes(id) ? handle(id) : ''
    out.push(name ? { text: `@${name}`, mention: id } : { text: `@${id}` })
    at = match.index + match[0].length
  }
  if (at < text.length) out.push({ text: text.slice(at) })
  return out
}

/** The text as people read it, for where only a string will do: a notification, the palette, a screen reader. */
export const readable = (text: string, settled: readonly string[] | undefined) =>
  pieces(text, settled)
    .map((piece) => piece.text)
    .join('')

/**
 * A message's text on the page. Every piece is a text node, so nothing in a name or a token is ever markup,
 * and a screen reader hears the name rather than the brackets.
 */
export function Said({ text, mentions }: { text: string; mentions: readonly string[] | undefined }) {
  return (
    <>
      {pieces(text, mentions).map((piece, n) =>
        piece.mention === undefined ? (
          piece.text
        ) : (
          <span key={n} className="mention">
            {piece.text}
          </span>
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
