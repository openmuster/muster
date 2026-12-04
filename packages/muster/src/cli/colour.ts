import { randomBytes } from 'node:crypto'

/**
 * How a line is coloured: the task state word, and the IDs and times that are dimmed so the words stand out.
 * `PLAIN` leaves text as it is, so what is printed without colour is what was printed before there was any.
 */
export type Paint = { state: (word: string) => string; dim: (text: string) => string }

export const PLAIN: Paint = { state: (word) => word, dim: (text) => text }

/** A state's colour, as an SGR number. A state not named here (waiting, canceled) is left plain. */
const STATES: Record<string, number> = { ready: 32, claimed: 36, blocked: 33, failed: 31, completed: 34 }
const DIM = 2

/**
 * Whether what is printed to stdout is coloured, decided as Node decides it: a non-empty NO_COLOR turns it
 * off whatever else is set; FORCE_COLOR turns it on (empty, 1, 2, 3 or true) or off (anything else), at a
 * terminal or not; otherwise it is on at a terminal that isn't TERM=dumb.
 */
export function colourWanted(env: NodeJS.ProcessEnv, tty: boolean): boolean {
  if (env.NO_COLOR) return false
  if (env.FORCE_COLOR !== undefined) return ['', '1', '2', '3', 'true'].includes(env.FORCE_COLOR)
  return tty && env.TERM !== 'dumb'
}

/**
 * Colour for one command's output. What a board says can't be trusted to hold no escapes, so every line is
 * made safe for a terminal first (`terminalText`) and coloured after. The colour is written meanwhile as
 * a mark only this run knows, and `finish` turns those marks into SGR sequences (`strip`, for stderr, drops
 * them): text on the board can't write a mark it doesn't know, so it can't colour itself.
 */
export function painter(): { paint: Paint; finish: (text: string) => string; strip: (text: string) => string } {
  const mark = `\ue000${randomBytes(6).toString('hex')}`
  const wrap = (code: number, text: string) => `${mark}${code};${text}${mark}0;`
  const marks = new RegExp(`${mark}([0-9]+);`, 'g')
  return {
    paint: {
      state: (word) => (Object.hasOwn(STATES, word) ? wrap(STATES[word]!, word) : word),
      dim: (text) => wrap(DIM, text),
    },
    finish: (text) => text.replace(marks, (_, code: string) => `\u001b[${code}m`),
    strip: (text) => text.replace(marks, ''),
  }
}
