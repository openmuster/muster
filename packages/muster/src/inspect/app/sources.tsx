import { Calendar, ChevronDown, Folder, Globe, Puzzle, Radio, Rss, Terminal, Webhook, type LucideIcon } from 'lucide-react'
import { useState } from 'react'
import type { Listed } from '../../core/source-state.ts'
import { Link } from './nav-link.tsx'
import { ICON, ICON_SMALL } from './style.ts'

/** Where the page keeps whether the sidebar's sources are folded away, for this address. */
const FOLDED = 'muster.fold.sources'

/** Each kind's icon; one this page doesn't know is a puzzle piece, as a source of your own is. */
const ICONS: Record<string, LucideIcon> = { exec: Terminal, page: Globe, rss: Rss, folder: Folder, stream: Radio, calendar: Calendar, webhook: Webhook, custom: Puzzle }

/** What a source makes, in a few words: a message, or a task, held or ready, and for whom. */
export const makes = (source: Pick<Listed, 'creates' | 'ready' | 'for'>) => (source.creates === 'message' ? 'a message' : `${source.ready ? 'a ready task' : 'a held task'}${source.for ? ` for ${source.for}` : ''}`)

/** Where a source stands, for its tooltip: off, failing and since when, run by a host, or by none. */
export function stands(source: Pick<Listed, 'kind' | 'enabled' | 'running' | 'failing'>): string {
  if (source.kind === 'webhook') return 'taken by mu serve as deliveries come'
  if (!source.enabled) return 'disabled in the board module'
  if (source.failing) return `failing since ${new Date(source.failing.since).toLocaleString()}: ${source.failing.error}, ${source.failing.looks} ${source.failing.looks === 1 ? 'failure' : 'failures'} in a row`
  return source.running ? 'running' : 'not running: no host holds it'
}

/** Where a source's row goes: the channel it writes in. */
export const hrefOf = (source: Pick<Listed, 'channel'>) => `/c/${encodeURIComponent(source.channel)}`

/**
 * The sidebar's sources: each the board module declares, as its hosts told the board, by name, with the channel it
 * writes in, the profile its tasks are for, and a dot when it is failing. There is nothing here on a board with none,
 * or on one whose server doesn't list them. The heading folds the list away, and the page remembers that.
 */
export function Sources(props: { sources: readonly Listed[]; go: (href: string) => void }) {
  const [folded, setFolded] = useState(() => {
    try {
      return localStorage.getItem(FOLDED) === '1'
    } catch {
      return false
    }
  })
  if (props.sources.length === 0) return null
  const failing = props.sources.filter((source) => source.failing).length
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
        <button aria-expanded={!folded} aria-controls="sources" onClick={fold}>
          sources <ChevronDown size={ICON_SMALL} aria-hidden="true" />
        </button>
        {failing > 0 && <span className="failing-count" title={`${failing} failing`}>{failing} failing</span>}
      </h6>
      {!folded && (
        <div id="sources">
          {props.sources.map((source) => {
            const Icon = ICONS[source.kind] ?? Puzzle
            const leaf = source.channel.slice(source.channel.lastIndexOf('/') + 1)
            return (
              <Link key={source.name} href={hrefOf(source)} go={props.go} className={`source${source.enabled ? '' : ' disabled'}`} title={`${source.name} (${source.kind}) → #${source.channel}, ${makes(source)}\n${stands(source)}`}>
                <Icon size={ICON} />
                <span className="path">
                  <span className="leaf">{source.name}</span>
                  <span className="in">→ {leaf}</span>
                </span>
                {source.for && <span className="when">{source.for}</span>}
                {source.failing && <span className="failing" aria-label="failing" />}
              </Link>
            )
          })}
        </div>
      )}
    </>
  )
}
