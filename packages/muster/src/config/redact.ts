// The secrets this process has read, so the text muster writes itself (a run's log, a note that a delivery
// failed, a line in a host's log) never repeats one. Only values muster was handed are known: what an
// `env()` names, the token a board is reached with, a push token. Nothing here guesses what looks secret.

/** Shorter than this, a value is left alone: a short one is as likely a common word as a key. */
const SECRET_MIN = 8
const REDACTED = '[REDACTED]'

type Known = { values: Set<string>; text: RegExp | null; bytes: RegExp | null; longest: number }

const KNOWN = Symbol.for('muster.secrets')
// One set per process, even when the package is loaded twice (from source and from its build).
const known = (): Known => ((globalThis as Record<symbol, unknown>)[KNOWN] ??= { values: new Set(), text: null, bytes: null, longest: 0 }) as Known

const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** One pattern for every known value, longest first, so a secret that starts another is never cut out in part. */
const patternOf = (values: string[]) => new RegExp([...values].sort((a, b) => b.length - a.length).map(escape).join('|'), 'g')

/** Remembers a secret this process read, so `redact` cuts it out of what muster writes. Short or empty values are ignored. */
export function keepSecret(value: string | undefined): void {
  if (typeof value !== 'string' || value.length < SECRET_MIN) return
  const state = known()
  if (state.values.has(value)) return
  state.values.add(value)
  state.text = state.bytes = null
  state.longest = Math.max(state.longest, Buffer.byteLength(value))
}

/** The text with every known secret in it written as `[REDACTED]`. */
export function redact(text: string): string {
  const state = known()
  if (state.values.size === 0) return text
  state.text ??= patternOf([...state.values])
  return text.replace(state.text, REDACTED)
}

/**
 * A stream of bytes, as an agent writes them, passed on with every known secret cut out. A secret can be
 * split across two writes, so the tail that could still be the start of one is held back until the next
 * write or the end. Bytes are matched as they are, so output that isn't UTF-8 passes unchanged.
 */
export function redactor(write: (bytes: Buffer) => void): { write(chunk: Buffer): void; end(): void } {
  let held = ''
  const pass = (last: boolean) => {
    const state = known()
    if (state.values.size === 0) {
      if (held) write(Buffer.from(held, 'latin1'))
      held = ''
      return
    }
    // Each byte as one character: a secret's UTF-8 bytes match wherever they fall, and nothing is decoded.
    state.bytes ??= patternOf([...state.values].map((value) => Buffer.from(value, 'utf8').toString('latin1')))
    const pattern = state.bytes
    // The last (longest - 1) bytes may be the start of a secret still being written: they wait, unless a match
    // that starts before them runs into them, or this is the end.
    let cut = last ? held.length : Math.max(0, held.length - (state.longest - 1))
    pattern.lastIndex = 0
    for (let match = pattern.exec(held); match && match.index < cut; match = pattern.exec(held)) cut = Math.max(cut, match.index + match[0].length)
    const out = held.slice(0, cut).replace(pattern, REDACTED)
    held = held.slice(cut)
    if (out) write(Buffer.from(out, 'latin1'))
  }
  return {
    write(chunk) {
      held += chunk.toString('latin1')
      pass(false)
    },
    end() {
      pass(true)
    },
  }
}
