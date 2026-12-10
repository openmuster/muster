import { ChevronDown, Clock } from 'lucide-react'
import { useState } from 'react'
import type { Schedule } from '../../core/schedules.ts'
import { Link } from './nav-link.tsx'
import { ICON, ICON_SMALL } from './style.ts'

/** Where the page keeps whether the sidebar's schedules are folded away, for this address. */
const FOLDED = 'muster.fold.schedules'

/** How long until a time, as the sidebar says it: "in 5m", "in 3h", "in 29d", or "due" once it has come. */
export function until(at: string, now: number): string {
  const s = Math.round((Date.parse(at) - now) / 1000)
  if (!(s > 0)) return 'due'
  // Minutes round up, so a send 20 seconds away is "in 1m", never "in 0m"; 59m and some seconds is "in 1h", never "in 60m".
  const minutes = Math.ceil(s / 60)
  if (minutes < 60) return `in ${minutes}m`
  if (s < 86_400) return `in ${Math.max(1, Math.floor(s / 3600))}h`
  return `in ${Math.floor(s / 86_400)}d`
}

/** A period in seconds, in the largest whole unit it is: 90 is "90s", 3600 "1h", 172800 "2d". */
const period = (s: number) => (s % 86_400 === 0 ? `${s / 86_400}d` : s % 3600 === 0 ? `${s / 3600}h` : s % 60 === 0 ? `${s / 60}m` : `${s}s`)

/** How a schedule repeats, for its tooltip: its cron line and zone, its period, or once. */
export function repeats(schedule: Pick<Schedule, 'every' | 'cron' | 'tz' | 'times' | 'fired'>): string {
  const how = schedule.cron ? `${schedule.cron}${schedule.tz ? ` (${schedule.tz})` : ''}` : schedule.every ? `every ${period(schedule.every)}` : 'once'
  return schedule.times && (schedule.cron || schedule.every) ? `${how}, ${schedule.fired} of ${schedule.times} sent` : how
}

/** What a schedule's row says: the first line of what it sends, its spaces run together. */
export const label = (schedule: Pick<Schedule, 'text'>) => (schedule.text.split('\n').find((line) => line.trim()) ?? '').replace(/\s+/g, ' ').trim()

/** Where a schedule's row goes: its thread when it replies in one, else its channel. */
export const hrefOf = (schedule: Pick<Schedule, 'channel' | 'thread'>) => `/c/${encodeURIComponent(schedule.channel)}${schedule.thread ? `?thread=${schedule.thread}` : ''}`

/** The schedules still to send, soonest first; one with no next send (it is done) is left out. */
export const upcoming = (schedules: readonly Schedule[]) => schedules.filter((schedule) => schedule.next && !schedule.canceled).sort((a, b) => Date.parse(a.next!) - Date.parse(b.next!))

/**
 * The sidebar's schedules: each one as what it sends and when next, soonest first, with where it sends and how it
 * repeats in its tooltip: the sidebar is too narrow for a channel beside the text. There is nothing here on a board
 * with none. The heading folds the list away, and the page remembers that.
 */
export function Schedules(props: { schedules: readonly Schedule[]; go: (href: string) => void; now: number }) {
  const [folded, setFolded] = useState(() => {
    try {
      return localStorage.getItem(FOLDED) === '1'
    } catch {
      return false
    }
  })
  const rows = upcoming(props.schedules)
  if (rows.length === 0) return null
  const fold = () => {
    setFolded(!folded)
    try {
      if (folded) localStorage.removeItem(FOLDED)
      else localStorage.setItem(FOLDED, '1')
    } catch {
      // Storage is a convenience.
    }
  }
  return (
    <>
      <h6 className="fold">
        <button aria-expanded={!folded} aria-controls="schedules" onClick={fold}>
          schedules <ChevronDown size={ICON_SMALL} aria-hidden="true" />
        </button>
      </h6>
      {!folded && (
        <div id="schedules">
          {rows.map((schedule) => (
            <Link key={schedule.id} href={hrefOf(schedule)} go={props.go} className="schedule" title={`${label(schedule)}\n#${schedule.channel} · ${repeats(schedule)}\nnext ${new Date(schedule.next!).toLocaleString()}`}>
              <Clock size={ICON} />
              <span className="path">
                <span className="leaf">{label(schedule)}</span>
              </span>
              <span className="when">{until(schedule.next!, props.now)}</span>
            </Link>
          ))}
        </div>
      )}
    </>
  )
}
