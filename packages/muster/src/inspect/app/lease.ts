/** How long a lease has left, as `m:ss left`. */
export const left = (until: string, now = Date.now()) => {
  const s = Math.max(0, Math.round((Date.parse(until) - now) / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')} left`
}

/** A claim's time left: a while-alive claim runs to its cap, not its lease, as `mu tasks` says. */
export const held = (claim: { until: string; whileAlive?: { until: string } }, now = Date.now()) => {
  if (!claim.whileAlive) return left(claim.until, now)
  const h = Math.max(0, Math.round((Date.parse(claim.whileAlive.until) - now) / 3_600_000))
  return `while its process runs, up to ${h}h`
}
