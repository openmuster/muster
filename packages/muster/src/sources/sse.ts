/**
 * A parser for `text/event-stream`, as the HTML standard's EventSource reads it: lines end with CRLF, LF or CR,
 * a blank line ends an event, `data:` lines join with a newline, `event:`, `id:` and `retry:` are kept, a line
 * starting with `:` is a comment, and any other field is ignored. Node has no EventSource, and one that read only
 * what it is sent, with every buffer capped, is small enough to own.
 */

/** One event as the stream gave it. */
export type SseEvent = {
  /** Its data, its `data:` lines joined with newlines. Empty when it was over the cap. */
  data: string
  /** Its `event:` type, `message` when it gave none. */
  type: string
  /** The `id:` this event gave itself, or null when it gave none: the stream's last ID carries over, this doesn't. */
  id: string | null
  /** The stream's last event ID as of this event: what a reconnect sends as `Last-Event-ID`. */
  lastEventId: string
  /** Whether its data, or one of its lines, was over the cap: its data is dropped, and it is still an event. */
  oversized: boolean
}

export class SseParser {
  /** The last `retry:` the stream gave, in milliseconds, or null until it gives one. */
  retry: number | null = null
  /** The stream's last event ID as of the last event that ended, carried across events, and across connections when given to the next parser. */
  lastEventId: string
  private readonly max: number
  private readonly decoder = new TextDecoder('utf-8')
  private partial = ''
  // A line that came in CR, whose LF may be the first thing in the next chunk.
  private afterCr = false
  // The rest of a line already dropped for its length: the next line end ends it, and is no blank line.
  private inLongLine = false
  private data: string[] = []
  private bytes = 0
  private type = ''
  private id: string | null = null
  private oversized = false
  private any = false

  /** `max` caps an event's data, and any one line, in bytes. `lastEventId` is where a reconnect carries on from. */
  constructor(max: number, lastEventId = '') {
    this.max = max
    this.lastEventId = lastEventId
  }

  /** Reads a piece of the stream, as it came, and answers with the events it completed. */
  push(chunk: Uint8Array | string): SseEvent[] {
    let text = typeof chunk === 'string' ? chunk : this.decoder.decode(chunk, { stream: true })
    if (this.afterCr && text !== '') {
      if (text.startsWith('\n')) text = text.slice(1)
      this.afterCr = false
    }
    const events: SseEvent[] = []
    let at = 0
    for (;;) {
      const lf = text.indexOf('\n', at)
      const cr = text.indexOf('\r', at)
      const end = lf === -1 ? cr : cr === -1 ? lf : Math.min(lf, cr)
      if (end === -1) break
      const line = this.partial + text.slice(at, end)
      this.partial = ''
      if (text[end] === '\r') {
        if (end + 1 === text.length) this.afterCr = true
        at = text[end + 1] === '\n' ? end + 2 : end + 1
      } else at = end + 1
      if (this.inLongLine) {
        this.inLongLine = false
        continue
      }
      const event = this.line(line)
      if (event) events.push(event)
    }
    this.partial += text.slice(at)
    // A line with no end yet that is already too long: dropped as it comes, never held whole.
    if (this.partial.length > this.max + 16) {
      this.partial = ''
      this.inLongLine = true
      this.overflow()
    }
    return events
  }

  private overflow() {
    this.oversized = true
    this.any = true
    this.data = []
    this.bytes = 0
  }

  private line(line: string): SseEvent | null {
    if (line === '') return this.dispatch()
    if (line.startsWith(':')) return null
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'data') {
      if (this.oversized) return null
      this.bytes += Buffer.byteLength(value) + 1
      if (this.bytes > this.max + 1) this.overflow()
      else {
        this.data.push(value)
        this.any = true
      }
    } else if (field === 'event') this.type = value
    else if (field === 'id') {
      // An ID with a NUL in it is ignored, as the standard says. It is the stream's last ID only once its event ends.
      if (!value.includes('\0')) this.id = value
    } else if (field === 'retry') {
      if (/^[0-9]+$/.test(value)) this.retry = Number(value)
    }
    return null
  }

  private dispatch(): SseEvent | null {
    // An event that ends moves the stream on, with data or without: one cut off by a drop doesn't.
    if (this.id !== null) this.lastEventId = this.id
    const event: SseEvent | null = this.any ? { data: this.oversized ? '' : this.data.join('\n'), type: this.type || 'message', id: this.id, lastEventId: this.lastEventId, oversized: this.oversized } : null
    this.data = []
    this.bytes = 0
    this.type = ''
    this.id = null
    this.oversized = false
    this.any = false
    return event
  }
}
