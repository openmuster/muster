/**
 * A source's `perMinute`: how many items it may write in any 60 seconds, counted as they are emitted, and how many
 * were dropped since the last one written. In memory, one per source in this process: a host that takes a source
 * over starts with a full minute.
 */
export type Rate = {
  /** A slot for one write, and how many were dropped before it; null when the minute is full, which counts one dropped. */
  take(): { dropped: number; undo(): void } | null
  /** On a drop: whether to say so in the log, at most once a minute however long the overload lasts. */
  logNow(): boolean
  /**
   * After a write that carried `count` dropped: what a `source.dropped` event says now, the drops since the last
   * one, or null while one was written in the last minute. At most one event a minute, and no drop uncounted.
   */
  report(count: number): number | null
  /** Every drop not yet in an event, carried by an item or not, when the source stops: said then, so none goes uncounted. */
  flush(): number
}

const MINUTE = 60_000

export function rate(perMinute: number, now: () => number = Date.now): Rate {
  // When each write in the last minute was let through, oldest first.
  const times: number[] = []
  let dropped = 0
  let logged = -Infinity
  let reported = -Infinity
  let owed = 0
  return {
    logNow() {
      const at = now()
      if (at - logged < MINUTE) return false
      logged = at
      return true
    },
    report(count) {
      owed += count
      const at = now()
      if (owed === 0 || at - reported < MINUTE) return null
      reported = at
      const said = owed
      owed = 0
      return said
    },
    flush() {
      // What was owed to an event, and what no written item carried yet: all of it, once.
      const said = owed + dropped
      owed = 0
      dropped = 0
      return said
    },
    take() {
      const at = now()
      while (times.length > 0 && times[0]! <= at - MINUTE) times.shift()
      if (times.length >= perMinute) {
        dropped += 1
        return null
      }
      times.push(at)
      const before = dropped
      dropped = 0
      // A write that failed was no write: its slot is free again, and the count it was to carry waits for the next.
      return {
        dropped: before,
        undo() {
          const index = times.lastIndexOf(at)
          if (index >= 0) times.splice(index, 1)
          dropped += before
        },
      }
    },
  }
}

/** A pause, give or take a tenth, so hosts and sources that failed together don't all come back together. */
export const jittered = (ms: number, random: () => number = Math.random) => Math.round(ms * (0.9 + 0.2 * random()))
