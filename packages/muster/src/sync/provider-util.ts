import { createHmac, timingSafeEqual } from 'node:crypto'
import { Failure } from '../failure.ts'
import { SEND_MS } from './types.ts'

export const hmac = (secret: string, body: string) => createHmac('sha256', secret).update(body).digest('hex')
export const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))
export const bad = () => new Failure('unauthorized', 'bad signature')
export const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'run'

// eslint-disable-next-line no-control-regex
export const CONTROL = /[\u0000-\u001f\u007f]+/g
/** The most labels and assignees a thread is filed under: a message holds 64 labels, and its own come too. */
const MOST_FILED = 40

/**
 * A platform's names (its labels, an item's assignees) as board labels under a prefix:
 * `tag.needs-review=needs review`. The key is the name cut down to what a label key may hold, the prefix
 * included; the value is the name in lowercase, so a filter written once matches however it was typed
 * there. A name with nothing a key can hold makes no label. Two names that make one key are one label,
 * the one that sorts first, so what a thread carries doesn't turn on the order a platform listed them in.
 */
function filed(prefix: string, names: unknown[]): [string, string][] {
  const out = new Map<string, string>()
  for (const name of names.filter((each): each is string => typeof each === 'string').sort()) {
    const key = name.toLowerCase().replace(/[^a-z0-9_.]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64 - prefix.length)
    const value = name.replace(CONTROL, ' ').trim().toLowerCase().slice(0, 256)
    if (key && value && !out.has(prefix + key)) out.set(prefix + key, value)
  }
  return [...out]
}

/** What an item is filed under, tags before assignees, up to the most a thread takes. */
export const filedUnder = (tags: unknown[], assignees: unknown[]) => Object.fromEntries([...filed('tag.', tags), ...filed('assignee.', assignees)].slice(0, MOST_FILED))

export async function send(fetcher: typeof fetch, url: string, init: RequestInit): Promise<any> {
  const response = await fetcher(url, { signal: AbortSignal.timeout(SEND_MS), ...init })
  const body = (await response.json().catch(() => ({}))) as any
  if (!response.ok) throw new Failure(`platform_${response.status}`, `The platform answered ${response.status}.`)
  return body
}

/** Past a catch-up's page cap, how many more pages it reads while all of it changed at one time. */
export const CATCHUP_EXTRA_PAGES = 5

/** Of several lists cut short, the next catch-up starts where the one read least far got to. */
export const soonest = (cuts: { resume: string; skipped?: string }[]) => {
  const first = [...cuts].sort((a, b) => Date.parse(a.resume) - Date.parse(b.resume))[0]!
  const skipped = cuts.flatMap((cut) => (cut.skipped ? [cut.skipped] : []))
  return { resume: first.resume, ...(skipped.length ? { skipped: skipped.sort()[0]! } : {}) }
}

export const newestOf = (times: number[]) => Math.max(...times.filter((time) => !Number.isNaN(time)))

/**
 * Where the next catch-up starts after one cut short, given when the changes it read were made. It goes back to
 * the newest of them, so others made at that same time are read again, not skipped. Unless that is no later than
 * where this one started: then so many changed at one time that reading them again would never move on, so it
 * goes past that time and says so (`skipped`). A platform whose `since` takes what changed at that time
 * (`inclusive`) has times to the second (`step`).
 */
export function cutShort(times: number[], since: string, inclusive: boolean, step: number): { resume: string; skipped?: string } {
  const newest = newestOf(times)
  const again = inclusive ? newest : newest - 1
  if (again > Date.parse(since)) return { resume: new Date(again).toISOString() }
  return { resume: new Date(newest + (inclusive ? step : 0)).toISOString(), skipped: new Date(newest).toISOString() }
}

/** How long before an App's token runs out a new one is made: no request goes out with one about to end. */
export const APP_TOKEN_MARGIN_MS = 5 * 60_000
