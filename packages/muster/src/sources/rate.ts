/**
 * A source's `perMinute`: how many items it may write in any 60 seconds, counted as they are emitted, and how many
 * were dropped since the last one written. In memory, one per source in this process: a host that takes a source
 * over starts with a full minute.
 */
export type Rate = {
  /** A slot for one write, and how many were dropped before it; null when the minute is full, which counts one dropped. */
  take(): { dropped: number; undo(): void } | null
}

const MINUTE = 60_000

export function rate(perMinute: number, now: () => number = Date.now): Rate {
  // When each write in the last minute was let through, oldest first.
  const times: number[] = []
  let dropped = 0
  return {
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
