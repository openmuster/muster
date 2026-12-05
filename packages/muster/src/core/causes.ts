import { createHmac, timingSafeEqual } from 'node:crypto'
import { CAUSE_HANDLE } from '../model.ts'

/**
 * A cause handle: what muster gives a run it wakes, so what the run writes is stamped as caused by the event
 * that woke it. `v1.<seq>.<expires>.<mac>`, the mac an HMAC-SHA256 under a key only the board's host holds.
 * A caller can pass one on but can't make one, so it can't say its writes are further from a person than
 * they are: the hops are always read from the log, for the event the handle names.
 */
const HANDLE = CAUSE_HANDLE

/** How long a handle is good for: a run longer than this writes as a person from then on. */
export const CAUSE_TTL = 48 * 3_600_000

/** The key handles are made with, from the board's signing key: its own purpose, so neither key's output passes as the other's. */
export const causeKeyFrom = (signing: Buffer): Buffer => createHmac('sha256', signing).update('muster-cause-key.v1').digest()

const macOf = (key: Buffer, seq: number, expires: number) => createHmac('sha256', key).update(`muster-cause.v1.${seq}.${expires}`).digest('base64url')

/** A handle for a run woken by event `seq`, good until `now` plus `CAUSE_TTL`. */
export function mintCause(key: Buffer, seq: number, now: number): string {
  const expires = now + CAUSE_TTL
  return `v1.${seq}.${expires}.${macOf(key, seq, expires)}`
}

/** The event a handle names, when muster made it and it hasn't run out; null for anything else. */
export function readCause(key: Buffer, handle: string, now: number): number | null {
  const match = HANDLE.exec(handle)
  if (!match) return null
  const seq = Number(match[1])
  const expires = Number(match[2])
  const given = Buffer.from(match[3]!)
  const wanted = Buffer.from(macOf(key, seq, expires))
  if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) return null
  return expires > now && Number.isSafeInteger(seq) && seq > 0 ? seq : null
}
