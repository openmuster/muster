/** How often, in milliseconds, the open feeds look for events another process wrote. */
export const FEED_POLL = 2000
/** How often, in milliseconds, each open feed checks its token, or its sign-in, again. */
export const FEED_RECHECK = 4000

/** Runs `fn` once, `ms` from now. Returns how to cancel it. Injected by tests, which run it by hand. */
export type FeedTimer = (fn: () => Promise<void>, ms: number) => () => void

/** One open feed, as the server's feeds see it. */
export type Feed = {
  /** The seq it has read up to. */
  after: number
  /** The ID of the token it reads with, if it has one, so revoking that token here ends it at once. */
  readonly token: string | null
  /** Something may have been appended past `after`: it reads the log. */
  data: boolean
  /** Its caller is due to be checked again. */
  check: boolean
  /** It ends: its token was revoked here, or its client left. */
  done: boolean
  wake: (() => void) | null
}

const realTimer: FeedTimer = (fn, ms) => {
  const handle = setTimeout(() => void fn(), ms)
  return () => clearTimeout(handle)
}

/**
 * The open live feeds of one server, and what wakes them. A feed reads the log only when something was appended
 * past where it is: at once for a write this process made, which the backend reports, and otherwise when one look
 * at the board's head, shared by every feed, finds it moved. That look, every `interval`, is how writes from other
 * processes are found. Every `recheck` each feed is woken to check its caller again. So idle feeds cost one query
 * per interval between them, and one token check each per recheck, however many there are.
 */
export function feedHub(options: {
  head: () => Promise<number>
  onAppend?: ((listener: (seq: number) => void) => () => void) | undefined
  onRevoke?: ((listener: (id: string) => void) => () => void) | undefined
  interval?: number | undefined
  recheck?: number | undefined
  timer?: FeedTimer | undefined
}) {
  const interval = options.interval ?? FEED_POLL
  // Checks fall on looks at the head, so a recheck is a whole number of them.
  const every = Math.max(1, Math.round((options.recheck ?? FEED_RECHECK) / interval))
  const timer = options.timer ?? realTimer
  const feeds = new Set<Feed>()
  let ticks = 0
  let cancel: (() => void) | null = null
  let unsubscribe: (() => void)[] = []

  const poke = (feed: Feed) => {
    const wake = feed.wake
    feed.wake = null
    wake?.()
  }
  // Wakes only the feeds behind `seq`. A feed in the middle of a read is marked, and reads again when it is done.
  const moved = (seq: number) => {
    for (const feed of feeds) {
      if (feed.after >= seq || feed.data) continue
      feed.data = true
      poke(feed)
    }
  }
  // Ends at once every feed that reads with this token: it was revoked in this process.
  const revoked = (token: string) => {
    for (const feed of feeds) {
      if (feed.token !== token) continue
      feed.done = true
      poke(feed)
    }
  }
  const tick = async () => {
    cancel = null
    ticks++
    try {
      moved(await options.head())
    } catch {
      // The next look tries again: a feed that can't read the board finds out from its own read.
    }
    if (ticks % every === 0) {
      for (const feed of feeds) {
        feed.check = true
        poke(feed)
      }
    }
    if (feeds.size > 0 && cancel === null) cancel = timer(tick, interval)
  }

  return {
    /** A feed that reads from `after`. It reads once at once. */
    open(token: string | null, after: number): Feed {
      const feed: Feed = { after, token, data: true, check: false, done: false, wake: null }
      feeds.add(feed)
      if (feeds.size === 1) {
        ticks = 0
        unsubscribe = [options.onAppend?.(moved), options.onRevoke?.(revoked)].filter((stop) => stop !== undefined)
        if (cancel === null) cancel = timer(tick, interval)
      }
      return feed
    },
    /** Resolves once the feed has something to do: read, check its caller, or end. */
    wait(feed: Feed): Promise<void> {
      if (feed.data || feed.check || feed.done) return Promise.resolve()
      return new Promise((resolve) => (feed.wake = resolve))
    },
    /** Ends the feed. Once none is open, nothing is looked at and nothing is timed. */
    close(feed: Feed) {
      feed.done = true
      poke(feed)
      if (!feeds.delete(feed) || feeds.size > 0) return
      cancel?.()
      cancel = null
      for (const stop of unsubscribe) stop()
      unsubscribe = []
    },
    /** Ends at once every feed that reads with this token: it was revoked through this server. */
    revoked,
  }
}
