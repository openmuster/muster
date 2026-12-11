import { Activity, Bell, Check, Copy, Hash, ListTodo, Menu, Paperclip, Plug, Search, Tag, UserPlus, X } from 'lucide-react'
import { useEffect, useReducer, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import { createRoot } from 'react-dom/client'
import type { FeedEvent, ThreadSummary } from '../../core/reads.ts'
import type { TaskListing } from '../../core/tasks.ts'
import type { Message } from '../../model.ts'
import type { Schedule } from '../../core/schedules.ts'
import type { Listed } from '../../core/source-state.ts'
import { held, left } from './lease.ts'
import type { JoinRecord } from '../../serve/joins.ts'
import { ACTIONS, actionsFor, announcements, FIRST_RUN, firstRun, GLYPH, initial, isProfile, link, missing, openCount, reduce, refusal, requestFor, shown, staleClaims, TABS, tasksFor, unchanged, who, type Kept, type Shown, type Tab, type TaskAction, type Viewer } from './store.ts'
import { MARK_PATH } from '../mark.ts'
import { useKeys, type Binding } from './keys.ts'
import { Author } from './author.tsx'
import { Connect } from './connect.tsx'
import { paletteItems, said as sayCount, SEARCH_MIN, searchItems, type Item } from './palette.ts'
import { notices, permission, show, type Permission } from './notify.ts'
import { eventText, names, Said, type Names } from './mentions.tsx'
import { ICON, ICON_SMALL, PLACEHOLDER_DELAY, STYLE } from './style.ts'
import { Link } from './nav-link.tsx'
import { Schedules } from './schedules.tsx'
import { Sources } from './sources.tsx'

/**
 * The page's token. It arrives in the link `mu inspect` printed, after the `#`: the one part of an
 * address a browser never sends anywhere. It is kept for this address alone (a port is part of it), so a
 * link to a view opens in a new tab too, and taken out of the address bar so it isn't copied with a link.
 */
const KEPT = 'muster.inspect'
function pageToken(): string | null {
  const given = /^#k=([A-Za-z0-9_-]+)$/.exec(window.location.hash)?.[1]
  if (given) {
    try {
      window.localStorage.setItem(KEPT, given)
    } catch {
      // No storage: the token lasts as long as this page does.
    }
    window.history.replaceState(null, '', window.location.pathname + window.location.search)
    return given
  }
  try {
    return window.localStorage.getItem(KEPT)
  } catch {
    return null
  }
}
const TOKEN = pageToken()
/** What the page says when it has no token, or one from an inspector that has since stopped. */
const NO_TOKEN = 'This page needs the link mu inspect printed: open that one. A link to a view works once it has been opened here.'

/** What the board said no with: its words, and the status the proxy answered with (403 for access, 409 for where a task stands). */
class Refused extends Error {
  status: number
  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

/** The page's data: every read and write goes through the board's own routes, by way of the proxy. */
async function call<T>(route: string, args: unknown[] = [], as: string | null = null): Promise<T> {
  if (TOKEN === null) throw new Refused(NO_TOKEN, 401)
  const response = await fetch(`/board/${route}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-muster-inspect': TOKEN }, body: JSON.stringify({ args, as }) })
  if (response.status === 401) throw new Refused(NO_TOKEN, 401)
  const body = (await response.json()) as { ok?: T; error?: { message: string } }
  if (body.error) throw new Refused(body.error.message, response.status)
  return body.ok as T
}

/**
 * The claims this page made, by task: the token the board answered each with, which is what settles it.
 * They are kept for this address, as the page's own token is, so a reload still holds them.
 */
const CLAIMS = 'muster.claims'
function keptClaims(): Record<string, Kept> {
  try {
    return JSON.parse(localStorage.getItem(CLAIMS) ?? '{}') as Record<string, Kept>
  } catch {
    return {}
  }
}
function keepClaims(claims: Record<string, Kept>) {
  try {
    localStorage.setItem(CLAIMS, JSON.stringify(claims))
  } catch {
    // No storage: the claims last as long as this page does.
  }
}

const ago = (at: string) => {
  const s = Math.max(0, Math.round((Date.now() - Date.parse(at)) / 1000))
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86_400 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86_400)}d`
}
/** The whole date: in the thread pane, and in the tooltip on a time said as "3m". */
const when = (at: string) => new Date(at).toLocaleString()
/** A time in a log: the clock today, the whole date before. */
const clock = (at: string) => (new Date(at).toDateString() === new Date().toDateString() ? new Date(at).toLocaleTimeString() : when(at))
/**
 * What makes a row something to open: a click, or Enter once the keyboard has reached it (by Tab, or by
 * J and K). `key` names the row, so the keyboard can come back to it when its thread is closed.
 */
/**
 * The mark on a message whose words came from outside the board, as text: where they came from, as `mu read`
 * says it. Nothing for words written on the board.
 */
const Untrusted = (props: { message: Message }) => {
  const mark = props.message.untrusted
  if (!mark) return null
  return <span className="untrusted"> · untrusted: {mark.via} {mark.source}{mark.author ? `, by ${mark.author}` : ''} </span>
}

/** A task's state: its glyph, then its name. The glyph is for the eye; a screen reader says the name. */
const State = (props: { state: Shown }) => (
  <>
    <span className="glyph" aria-hidden="true">{GLYPH[props.state]}</span>
    {props.state}
  </>
)

const opens = (key: string, open: () => void) => ({
  tabIndex: 0,
  'data-row': key,
  onClick: open,
  onKeyDown: (event: KeyboardEvent) => {
    if (event.key === 'Enter' && event.target === event.currentTarget) open()
  },
})

/**
 * Rows that stand in for a list until the board's first answer: a real row's classes, so each is a real
 * row's height, with dim dots where its words will be. They are hidden from a screen reader, which hears
 * the list is busy instead, and nothing moves when the real rows take their place.
 */
const SKELETON = [28, 40, 22]
function Skeleton(props: { kind: 'row' | 'event' | 'thread' }) {
  // Hidden, in its room, until the wait is long enough to notice: a board that answers at once flashes nothing.
  const [shown, setShown] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setShown(true), PLACEHOLDER_DELAY)
    return () => clearTimeout(timer)
  }, [])
  const later = shown ? '' : ' later'
  const dots = (n: number) => '·'.repeat(n)
  return (
    <>
      {SKELETON.map((width) =>
        props.kind === 'event' ? (
          // An event says who and when on a line of its own on a narrow screen, and so does this.
          <div key={width} className={`row event skeleton${later}`} aria-hidden="true">
            <span className="id">{dots(3)}</span>
            <span className="state">{dots(12)}</span>
            <span className="text">{dots(width)}</span>
            <span className="grow" />
            <span className="meta">{dots(16)}</span>
          </div>
        ) : props.kind === 'row' ? (
          <div key={width} className={`row skeleton${later}`} aria-hidden="true">
            <span className="state">{dots(7)}</span>
            <span className="id">{dots(3)}</span>
            <span className="text">{dots(width)}</span>
          </div>
        ) : (
          <div key={width} className={`thread skeleton${later}`} aria-hidden="true">
            <div className="by">{dots(12)}</div>
            <div className="text">{dots(width)}</div>
          </div>
        ),
      )}
    </>
  )
}

/**
 * A board with no tasks yet: what to run first, each command with a button that copies it. The button
 * keeps the width of its longer word, so saying "copied" moves nothing.
 */
function Welcome() {
  return (
    <section className="welcome" aria-label="get started">
      <p>No tasks on this board yet. Start one below, or from a terminal:</p>
      <ol>
        {FIRST_RUN.map((step) => (
          <Step key={step.command} does={step.does} command={step.command} />
        ))}
      </ol>
    </section>
  )
}

function Step(props: { does: string; command: string }) {
  const [said, setSaid] = useState<'copy' | 'copied' | 'selected'>('copy')
  const command = useRef<HTMLElement>(null)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  const say = (word: typeof said) => {
    setSaid(word)
    clearTimeout(timer.current)
    timer.current = setTimeout(() => setSaid('copy'), 2000)
  }
  // A browser that won't let the page write to the clipboard gets the command selected, to copy by hand.
  const copy = () =>
    navigator.clipboard.writeText(props.command).then(
      () => say('copied'),
      () => {
        if (command.current) window.getSelection()?.selectAllChildren(command.current)
        say('selected')
      },
    )
  return (
    <li>
      <span className="does">{props.does}</span>
      <code className="command" ref={command}>{props.command}</code>
      <button className="quiet copy" aria-label={`copy ${props.command}`} onClick={() => void copy()}>
        {said === 'copy' ? <Copy size={ICON_SMALL} aria-hidden="true" /> : <Check size={ICON_SMALL} aria-hidden="true" />}
        <span aria-live="polite">{said}</span>
      </button>
    </li>
  )
}

type View = { kind: 'activity' } | { kind: 'joins' } | { kind: 'tasks'; tab: Tab } | { kind: 'channel'; path: string }

function viewOf(location: Location): { view: View; thread: number | null } {
  const params = new URLSearchParams(location.search)
  const thread = Number(params.get('thread')) || null
  const path = location.pathname
  if (path.startsWith('/c/')) return { view: { kind: 'channel', path: decodeURIComponent(path.slice(3)) }, thread }
  if (path.startsWith('/activity')) return { view: { kind: 'activity' }, thread }
  if (path.startsWith('/joins')) return { view: { kind: 'joins' }, thread }
  const tab = (params.get('state') ?? 'open') as Tab
  return { view: { kind: 'tasks', tab: TABS.includes(tab) ? tab : 'open' }, thread }
}

function App() {
  const [state, dispatch] = useReducer(reduce, initial)
  const [route, setRoute] = useState(() => viewOf(window.location))
  const [me, setMe] = useState<string | null>(() => {
    try {
      return localStorage.getItem('muster.as')
    } catch {
      return null
    }
  })
  const cursor = useRef(0)
  // Notifications: who the page belongs to, whether the browser may show them, and what this tab wrote.
  const owner = useRef<string | null>(null)
  const [alerts, setAlerts] = useState<Permission>(permission)
  const alertsNow = useRef(alerts)
  alertsNow.current = alerts
  // Who a notification may name, as the last snapshot had it.
  const namesNow = useRef<Names>(state.names)
  namesNow.current = state.names
  const wrote = useRef(new Set<number>())
  const { view, thread } = route
  // On a phone the sidebar is a drawer: open while this is true, and shut by going anywhere.
  const [menu, setMenu] = useState(false)

  const go = (href: string) => {
    window.history.pushState(null, '', href)
    setRoute(viewOf(window.location))
    setMenu(false)
  }
  useEffect(() => {
    const onPop = () => setRoute(viewOf(window.location))
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  const refresh = async () => {
    // A name in the "as" box that the board wouldn't take, as one half typed can be, is no one: it isn't asked about.
    const [viewer, channels, tasks, head, known, schedules, sources] = await Promise.all([me === null || isProfile(me) ? call<Viewer>('caller', [], me).catch(() => null) : null,call<{ channels: { path: string; threads: number }[] }>('channels'), Promise.all([call<{ tasks: TaskListing[]; more?: boolean }>('taskList', [{ state: 'open', limit: 1000 }]), call<{ tasks: TaskListing[]; more?: boolean }>('taskList', [{ state: 'all', latest: true, limit: 1000 }])]).then(([open, latest]) => ({ more: { open: open.more === true, latest: latest.more === true }, tasks: [...new Map([...open.tasks, ...latest.tasks].map((task) => [task.id, task])).values()].sort((a, b) => a.id - b.id) })), call<number>('head'), call<{ actors: { id: string; handle: string }[] }>('actors').then((known) => names(known.actors), () => undefined), call<{ schedules: Schedule[] }>('scheduleList').then((listed) => listed.schedules, () => undefined), call<{ sources: Listed[] }>('sourceList').then((listed) => listed.sources, () => undefined)])
    dispatch({ type: 'snapshot', channels: channels.channels, tasks: tasks.tasks, more: tasks.more, cursor: head, viewer, names: known, schedules, sources })
    if (view.kind === 'channel') dispatch({ type: 'threads', channel: view.path, threads: (await call<{ threads: ThreadSummary[] }>('readChannel', [{ channel: view.path, limit: 100 }])).threads })
    if (thread) {
      const open = await call<{ message: Message; replies: Message[] }>('readThread', [{ id: thread }])
      dispatch({ type: 'thread', message: open.message, replies: open.replies })
    }
  }

  // The feed below runs from the first render on, so it reads what is on screen now through this, not
  // the view the page opened on: a channel you went to after is kept up to date too.
  const refreshNow = useRef(refresh)
  refreshNow.current = refresh

  // Follow the feed: read what happened since the last look, then bring what is on screen up to date.
  useEffect(() => {
    let stopped = false
    const loop = async () => {
      try {
        // Asked until known: until then the page shows no notifications.
        owner.current ??= await call<string>('whoami').catch(() => null)
        if (cursor.current === 0) {
          const recent = await call<{ events: FeedEvent[]; cursor: number }>('events', [{ after: 0, limit: 1000 }])
          cursor.current = recent.cursor
          dispatch({ type: 'events', events: recent.events.slice(-100), cursor: recent.cursor })
          await refreshNow.current()
        } else {
          const before = cursor.current
          const page = await call<{ events: FeedEvent[]; cursor: number }>('events', [{ after: before }])
          cursor.current = page.cursor
          if (page.events.length) {
            dispatch({ type: 'events', events: page.events, cursor: page.cursor })
            // Only what is new since the page opened, read again for its owner: the board marks each mention of them.
            if (alertsNow.current === 'granted' && owner.current !== null) {
              const mine = await call<{ events: FeedEvent[] }>('events', [{ after: before, through: page.cursor, filter: { for: owner.current, types: ['message.posted'] } }])
              show(notices(mine.events, wrote.current, namesNow.current), go)
            }
            await refreshNow.current()
          }
        }
        dispatch({ type: 'connected', connected: true })
      } catch {
        dispatch({ type: 'connected', connected: false })
      }
      if (!stopped) setTimeout(loop, 1000)
    }
    void loop()
    return () => {
      stopped = true
    }
  }, [])

  useEffect(() => {
    if (thread === null) dispatch({ type: 'close' })
    void refresh().catch((error: Error) => dispatch({ type: 'error', error: error.message }))
  }, [route.view.kind, view.kind === 'channel' ? view.path : '', thread, me])

  const write = async (key: string, pending: { thread: number | null; channel: string; text: string }, run: () => Promise<unknown>) => {
    dispatch({ type: 'sending', key, ...pending })
    try {
      // A post or reply answers with the message; a new task, with the task its thread is.
      const done = (await run()) as { id?: number; task?: { id: number } } | null
      // What this tab wrote never notifies it, whichever profile it wrote as.
      const id = done?.task?.id ?? done?.id
      if (id !== undefined) wrote.current.add(id)
      dispatch({ type: 'sent', key })
      await refresh()
    } catch (error) {
      dispatch({ type: 'refused', key, error: (error as Error).message })
    }
  }

  const here = (extra: string) => `${window.location.pathname}${extra}`
  const openThread = (id: number) => go(here(`?${new URLSearchParams({ ...(view.kind === 'tasks' ? { state: view.tab } : {}), thread: String(id) })}`))
  // The row a thread was opened from, by its `data-row`: Escape closes the thread and comes back to it.
  const from = useRef<string | null>(null)
  const back = useRef(false)
  const openRow = (key: string, id: number) => () => {
    from.current = key
    openThread(id)
  }
  /**
   * A row of a list worked through with the keys (the tasks, Activity): an option in a listbox, selected
   * while the keys are on it, or, when they are on nothing, if `on` says so: a task whose thread is open.
   * Activity passes false, since one thread can have many events.
   */
  const [keyed, setKeyed] = useState<string | null>(null)
  const option = (key: string, id: number, on: boolean) => ({
    ...opens(key, openRow(key, id)),
    role: 'option',
    'aria-selected': keyed === null ? on : keyed === key,
    onFocus: () => setKeyed(key),
    onBlur: () => setKeyed((now) => (now === key ? null : now)),
  })
  const closeHref = here(view.kind === 'tasks' ? `?state=${view.tab}` : '')
  useEffect(() => {
    if (thread !== null || !back.current) return
    back.current = false
    if (from.current) document.querySelector<HTMLElement>(`[data-row="${CSS.escape(from.current)}"]`)?.focus()
  }, [thread])

  // The list of every key, over the page while it is open. What had the focus gets it back.
  const [keys, setKeys] = useState(false)
  const before = useRef<HTMLElement | null>(null)
  // The list takes the focus once, as it opens, so Enter presses nothing under it and Tab stays in it.
  const keysBox = useRef<HTMLElement>(null)
  useEffect(() => {
    if (keys) keysBox.current?.focus()
  }, [keys])
  const showKeys = (show: boolean) => {
    if (show) before.current = document.activeElement as HTMLElement | null
    else before.current?.focus()
    setKeys(show)
  }
  /** J and K move down and up the rows that open, in the views that are lists to work through. */
  const move = (by: 1 | -1) => () => {
    if (keys || palette || asking || connecting !== null || (view.kind !== 'tasks' && view.kind !== 'activity')) return false
    const rows = Array.from(document.querySelectorAll<HTMLElement>('main .rows [data-row]'))
    if (rows.length === 0) return false
    const at = rows.indexOf(document.activeElement as HTMLElement)
    const on = at >= 0 ? at : rows.findIndex((row) => row.classList.contains('on'))
    rows[on < 0 ? (by > 0 ? 0 : rows.length - 1) : Math.min(rows.length - 1, Math.max(0, on + by))]!.focus()
    return true
  }
  // The task the open thread is, if it is one: the pane says who holds it, and offers what you may do to it.
  const task = state.open ? state.tasks.find((each) => each.id === state.open!.message.id) : undefined
  const [claims, setClaims] = useState(keptClaims)
  const claimsNow = useRef(claims)
  const saveClaims = (next: Record<string, Kept>) => {
    claimsNow.current = next
    keepClaims(next)
    setClaims(next)
  }
  // A claim that was settled, or made again since, settles nothing: forget its token.
  useEffect(() => {
    const stale = staleClaims(claimsNow.current, state.tasks)
    if (stale.length) saveClaims(Object.fromEntries(Object.entries(claimsNow.current).filter(([id]) => !stale.includes(id))))
  }, [state.tasks])
  const kept = task ? claims[task.id] : undefined
  const available = task ? actionsFor(task, state.viewer, kept) : []
  // Fail and cancel ask first, in the pane's row of actions, and Escape or "keep it" puts the focus back.
  const [asking, setAsking] = useState<TaskAction | null>(null)
  const askedFrom = useRef<HTMLElement | null>(null)
  // What the board said to the last action, over the top of the thread: a refusal, or that nothing changed.
  const [outcome, setOutcome] = useState<string | null>(null)
  const actionsBar = useRef<HTMLDivElement>(null)
  const replyBox = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    setAsking(null)
    setOutcome(null)
  }, [thread])
  const stopAsking = () => {
    setAsking(null)
    askedFrom.current?.focus()
  }
  // One action at a time: a second press while the board answers the first is swallowed, never sent twice.
  // An action is on its way until the page shows the task changed, or until the refresh after it is done:
  // once the page draws the actions the task offers now, their keys do what the buttons say.
  const acting = useRef<{ task: string } | null>(null)
  const busy = () => acting.current !== null && task !== undefined && acting.current.task === JSON.stringify(task)
  const act = async (action: TaskAction, text = '') => {
    if (!task || busy()) return
    const sent = { task: JSON.stringify(task) }
    acting.current = sent
    const id = task.id
    setAsking(null)
    setOutcome(null)
    const { route, args } = requestFor(action, task, claimsNow.current[id], text)
    try {
      const answer = await call<{ token?: string; task?: { claim: { epoch: number } | null }; answered?: { reply: { id: number } }[] }>(route, args, me)
      if (action === 'claim' && answer.token && answer.task?.claim) saveClaims({ ...claimsNow.current, [id]: { token: answer.token, epoch: answer.task.claim.epoch } })
      if (action === 'complete' || action === 'release' || action === 'fail' || (action === 'block' && task.state === 'claimed')) saveClaims(Object.fromEntries(Object.entries(claimsNow.current).filter(([each]) => Number(each) !== id)))
      // An answer is a reply this tab wrote: it neither notifies nor is announced to it.
      for (const each of answer.answered ?? []) wrote.current.add(each.reply.id)
      setOutcome(unchanged(action, id, answer))
    } catch (error) {
      setOutcome(refusal(action, id, error instanceof Refused ? error : { status: 0, message: (error as Error).message }))
    }
    await refresh().catch((error: Error) => dispatch({ type: 'error', error: error.message }))
    if (acting.current === sent) acting.current = null
    // A button that did what it said is gone once the task moves on: the row of actions keeps the focus.
    if (!document.activeElement || document.activeElement === document.body) actionsBar.current?.focus()
  }
  /** Does an action, asks first for one that asks, or for an answer, goes to the box it is typed in. */
  // The palette, over the page like the list of keys: what had the focus gets it back when it closes.
  const [palette, setPalette] = useState(false)
  const paletteFrom = useRef<HTMLElement | null>(null)
  const openPalette = () => {
    paletteFrom.current = document.activeElement as HTMLElement | null
    setMenu(false)
    setPalette(true)
  }
  const closePalette = () => {
    setPalette(false)
    paletteFrom.current?.focus()
  }
  // Connecting an agent to the channel you are in: a dialog over the page, as the palette is. The focus comes back.
  const [connecting, setConnecting] = useState<string | null>(null)
  const connectFrom = useRef<HTMLElement | null>(null)
  const closeConnect = () => {
    setConnecting(null)
    connectFrom.current?.focus()
  }
  /** Goes where a palette item points, or does its action on the open task. */
  const choose = (item: Item) => {
    closePalette()
    if (item.kind === 'action') return start(item.action)
    if (item.kind === 'channel') return go(`/c/${encodeURIComponent(item.path)}`)
    if (item.kind === 'task') {
      // In the tab you are on when it lists the task, else among them all; Escape comes back to its row.
      const tab = view.kind === 'tasks' && tasksFor(state, view.tab).some((each) => each.id === item.id) ? view.tab : 'all'
      from.current = `task-${item.id}`
      return go(`/?${new URLSearchParams({ state: tab, thread: String(item.id) })}`)
    }
    from.current = `thread-${item.kind === 'message' ? item.thread : item.id}`
    go(`/c/${encodeURIComponent(item.channel)}?thread=${item.kind === 'message' ? item.thread : item.id}`)
  }
  const start = (action: TaskAction) => {
    if (action === 'answer') replyBox.current?.focus()
    else if (ACTIONS.find((each) => each.action === action)!.asks) {
      askedFrom.current = document.activeElement as HTMLElement | null
      setAsking(action)
    } else void act(action)
  }
  // One key for each action, block and unblock sharing theirs: it does whichever the open task offers.
  const actionKeys: Binding[] = [...new Map(ACTIONS.map((each) => [each.key, each])).values()].map((first) => ({
    keys: [first.key],
    shown: first.key,
    does: first.does,
    run: () => {
      // A key pressed while an action is on its way does nothing, and nothing else either.
      if (busy() && !keys && !palette && connecting === null && available.some((each) => ACTIONS.find((item) => item.action === each)!.key === first.key)) return true
      const action = keys || palette || asking || connecting !== null ? undefined : ACTIONS.find((each) => each.key === first.key && available.includes(each.action))
      if (!action) return false
      start(action.action)
      return true
    },
  }))
  const bindings: Binding[] = [
    { keys: ['j', 'ArrowDown'], shown: 'j ↓', does: 'next task or event', run: move(1) },
    { keys: ['k', 'ArrowUp'], shown: 'k ↑', does: 'previous task or event', run: move(-1) },
    { keys: [], shown: 'enter', does: 'open its thread' },
    {
      keys: ['Escape'],
      shown: 'esc',
      does: 'close this list, the palette, connecting an agent, a question, the menu, or the thread, back on its row',
      run: () => {
        if (keys) showKeys(false)
        else if (palette) closePalette()
        else if (connecting !== null) closeConnect()
        else if (asking) stopAsking()
        else if (menu) setMenu(false)
        else if (thread !== null) {
          back.current = true
          go(closeHref)
        } else return false
        return true
      },
    },
    { keys: ['?'], shown: '?', does: 'show every key', run: () => (palette || connecting !== null ? false : (showKeys(!keys), true)) },
    { keys: ['/'], shown: '/', does: 'jump to a task, channel or thread, or search the board', run: () => (keys || palette || connecting !== null ? false : (openPalette(), true)) },
    ...actionKeys,
  ]
  useKeys(bindings)

  // What changed under the view you are in, said to a screen reader: never what came with opening it.
  const [said, setSaid] = useState('')
  const watching = { view: view.kind, channel: view.kind === 'channel' ? view.path : null, thread }
  const watched = `${watching.view} ${watching.channel ?? ''} ${watching.thread ?? ''}`
  const last = useRef<{ state: typeof state; watched: string } | null>(null)
  useEffect(() => {
    const before = last.current
    last.current = { state, watched }
    if (before?.watched !== watched) return
    const lines = announcements(before.state, state, watching, wrote.current)
    if (lines.length) setSaid(lines.join('. '))
  }, [state, watched])

  // A held task's lease counts down in the pane. When it runs out no event says so: the board is asked again, once.
  const [, tick] = useState(0)
  const until = task?.claim?.until
  useEffect(() => {
    if (!until) return
    const timer = setInterval(() => {
      tick((n) => n + 1)
      if (Date.parse(until) <= Date.now()) {
        clearInterval(timer)
        void refreshNow.current().catch(() => {})
      }
    }, 1000)
    return () => clearInterval(timer)
  }, [until])

  // Until the board's first answer a list draws placeholders, unless the board refused: then the error says why.
  const loading = !state.loaded && !state.error
  const loadingThreads = view.kind === 'channel' && state.threads[view.path] === undefined && !state.error
  const loadingActivity = !state.heard && !state.error
  const title = view.kind === 'tasks' ? 'tasks' : view.kind === 'activity' ? 'activity' : view.kind === 'joins' ? 'requests to join' : `#${view.path}`

  return (
    <div className={menu ? 'app menu' : 'app'}>
      <aside>
        <div className="board">
          <b><svg className="mark" width="14" height="14" viewBox="0 0 14 14" shapeRendering="crispEdges" aria-hidden="true"><path fill="currentColor" d={MARK_PATH} /></svg>muster</b>
          <span>{window.location.host}</span>
        </div>
        <nav>
          <Link href="/activity" go={go} on={view.kind === 'activity'}><Activity size={ICON} /> activity</Link>
          <Link href="/" go={go} on={view.kind === 'tasks'}><ListTodo size={ICON} /> tasks {state.loaded && <i className={openCount(state) === 0 ? 'none' : undefined}>{openCount(state).toLocaleString()}{state.more.open ? '+' : ''}</i>}</Link>
          <h6>channels</h6>
          {state.loaded && state.channels.length === 0 && <p className="hint">none yet. Post to start one:<br /><code>mu post &lt;channel&gt; &lt;text&gt;</code></p>}
          {state.channels.map((channel) => {
            // The last part is what tells two channels apart, so it is the part that is never cut short.
            const cut = channel.path.lastIndexOf('/') + 1
            return (
              <Link key={channel.path} href={`/c/${encodeURIComponent(channel.path)}`} go={go} on={view.kind === 'channel' && view.path === channel.path} title={channel.path}>
                <Hash size={ICON} />
                <span className="path">
                  {cut > 0 && <span className="in">{channel.path.slice(0, cut)}</span>}
                  <span className="leaf">{channel.path.slice(cut)}</span>
                </span>
              </Link>
            )
          })}
          <Sources sources={state.sources} go={go} />
          <Schedules schedules={state.schedules} go={go} now={Date.now()} />
        </nav>
        <nav>
          <Link href="/joins" go={go} on={view.kind === 'joins'}><UserPlus size={ICON} /> requests to join</Link>
          {/* The palette, for a screen with no keyboard to press / on. */}
          <button className="find" onClick={openPalette}>
            <Search size={ICON} /> jump to or search
          </button>
          {alerts === 'default' && (
            <button className="ask" onClick={() => void Notification.requestPermission().then(setAlerts, () => setAlerts(permission()))}>
              <Bell size={ICON} /> notify me of mentions
            </button>
          )}
        </nav>
        <label className="as">
          as
          <input
            value={me ?? ''}
            placeholder="yourself"
            onChange={(event) => {
              const next = event.target.value.trim() || null
              setMe(next)
              try {
                if (next) localStorage.setItem('muster.as', next)
                else localStorage.removeItem('muster.as')
              } catch {
                // Storage is a convenience.
              }
            }}
          />
        </label>
      </aside>
      <div className="scrim" onClick={() => setMenu(false)} />
      <main>
        <header>
          <button className="icon burger" aria-label="menu" aria-expanded={menu} onClick={() => setMenu(!menu)}><Menu size={ICON} /></button>
          <b>{title}</b>
          {view.kind === 'tasks' && <span>oldest first</span>}
          <em className={state.connected ? 'live' : 'down'}>{link(state)}</em>
          {view.kind === 'channel' && (
            <button className="quiet connect-open" aria-label={`connect an agent to #${view.path}`} aria-haspopup="dialog" onClick={(event) => ((connectFrom.current = event.currentTarget), setConnecting(view.path))}><Plug size={ICON} /> connect</button>
          )}
          {state.error && (
            <p className="error banner" role="alert" onClick={() => dispatch({ type: 'error', error: null })}>
              {state.error}
            </p>
          )}
        </header>
        {view.kind === 'tasks' && (
          <>
            <div className="tabs">
              {TABS.map((tab) => (
                <Link key={tab} href={`/?state=${tab}`} go={go} on={tab === view.tab}>
                  {tab}
                </Link>
              ))}
            </div>
            <div className="rows" aria-busy={loading}>
              {loading && <Skeleton kind="row" />}
              {tasksFor(state, view.tab).length > 0 && (
                <div role="listbox" aria-label={`${view.tab} tasks`}>
                  {tasksFor(state, view.tab).map((task) => (
                    <div key={task.id} className={`row ${task.state}${thread === task.id ? ' on' : ''}`} {...option(`task-${task.id}`, task.id, thread === task.id)}>
                      <span className="state"><State state={shown(task)} /></span>
                      <span className="id">#{task.id}</span>
                      <span className="text"><Said text={task.text.split('\n')[0]!} mentions={task.mentions} known={state.names} /></span>
                      {Object.entries(task.labels).map(([key, value]) => (
                        <code key={key} title={`${key}=${value}`}>{key}={value}</code>
                      ))}
                      <span className="grow" />
                      {task.claim && <span className="meta" title={who(task.claim.by)}>{task.claim.by.profile ?? who(task.claim.by)} · {held(task.claim)}</span>}
                      {task.state === 'waiting' && <span className="meta">needs {task.needs.map((id) => `#${id}`).join(' ')}</span>}
                      {task.hold && <span className="meta">{task.hold.kind}</span>}
                      <span className="meta where">#{task.channel}</span>
                      <span className="meta" title={when(task.at)}>{ago(task.at)}</span>
                    </div>
                  ))}
                </div>
              )}
              {firstRun(state) && <Welcome />}
              {state.loaded && !firstRun(state) && !missing(state, view.tab) && tasksFor(state, view.tab).length === 0 && <p className="empty">no {view.tab === 'all' ? '' : view.tab} tasks</p>}
              {/* Said under the list, so it grows downward and pushes nothing. */}
              {state.loaded && missing(state, view.tab) && <p className="empty">This page reads at most 1,000 open tasks and the 1,000 last active, so some {view.tab === 'all' ? '' : `${view.tab} `}tasks may be missing here. <code>mu tasks &lt;channel&gt; --state {view.tab}</code> lists one channel's.</p>}
            </div>
          </>
        )}
        {view.kind === 'channel' && (
          <div className="rows" aria-busy={loadingThreads}>
            {loadingThreads && <Skeleton kind="thread" />}
            {(state.threads[view.path] ?? []).map((item) => (
              <div key={item.message.id} className={thread === item.message.id ? 'thread on' : 'thread'} {...opens(`thread-${item.message.id}`, openRow(`thread-${item.message.id}`, item.message.id))}>
                <div className="by" title={when(item.message.at)}>#{item.message.id} <Author by={item.message.by} /> · {ago(item.message.at)} <Untrusted message={item.message} />{item.task && <code className="state"><State state={item.task.state} /></code>}</div>
                <div className="text"><Said text={item.message.text} mentions={item.message.mentions} known={state.names} /></div>
                {item.replies > 0 && <div className="meta">{item.replies} {item.replies === 1 ? 'reply' : 'replies'}</div>}
              </div>
            ))}
            {state.pending.filter((write) => write.thread === null && write.channel === view.path).map((write) => (
              <div key={write.key} className="thread pending"><div className="text">{write.text}</div></div>
            ))}
            {state.threads[view.path]?.length === 0 && !state.pending.some((write) => write.thread === null && write.channel === view.path) && <p className="empty">no messages in #{view.path} yet</p>}
          </div>
        )}
        {view.kind === 'activity' && (
          <div className="rows" aria-busy={loadingActivity}>
            {loadingActivity && <Skeleton kind="event" />}
            {state.activity.length > 0 && (
              <div role="listbox" aria-label="activity">
                {state.activity.map((event) => (
                  <div key={event.seq} className={event.thread && thread === event.thread ? 'row event on' : 'row event'} {...(event.thread ? option(`event-${event.seq}`, event.thread, false) : { role: 'option', 'aria-disabled': true, 'aria-selected': false })}>
                    <span className="id">{event.seq}</span>
                    <span className="state">{event.type}</span>
                    <span className="text"><Said {...eventText(event.data)} known={state.names} /></span>
                    <span className="grow" />
                    <span className="meta">{who(event.by)} · {clock(event.at)}</span>
                  </div>
                ))}
              </div>
            )}
            {state.heard && state.activity.length === 0 && <p className="empty">nothing has happened on this board yet</p>}
          </div>
        )}
        {view.kind === 'joins' && <Joins />}
        {view.kind !== 'activity' && view.kind !== 'joins' && (
          <Composer
            label={view.kind === 'tasks' ? 'new task' : `message #${view.path}`}
            placeholder={view.kind === 'tasks' ? 'start a task…' : `message #${view.path}`}
            needsChannel={view.kind === 'tasks'}
            button={view.kind === 'tasks' ? 'start task' : 'send'}
            onSend={(text, channel) => {
              const target = view.kind === 'channel' ? view.path : channel
              return write(`${Date.now()}`, { thread: null, channel: target, text }, () => (view.kind === 'tasks' ? call('taskCreate', [{ channel: target, text }], me) : call('post', [{ channel: target, text }], me)))
            }}
          />
        )}
      </main>
      {state.open && (
        <section className="pane">
          {/* What a row's tooltips say is here, whole: who holds the task, until when. */}
          <header>
            <b>#{state.open.message.id}</b>
            <span>#{state.open.message.channel}</span>
            <Link href={closeHref} go={go} className="icon" label="close"><X size={ICON} /></Link>
          </header>
          {task && (
            <div className="act">
              {/* One row high whatever it holds: the actions, a question, or nothing to do. */}
              <div className="actions" role="group" aria-label={`actions on #${task.id}`} tabIndex={-1} ref={actionsBar}>
                {asking ? (
                  <Asking action={asking} id={task.id} onYes={() => void act(asking)} onNo={stopAsking} />
                ) : available.length ? (
                  available.map((action) => {
                    const each = ACTIONS.find((item) => item.action === action)!
                    // Keyed by the whole set: a new set of actions is a new row, drawn in place, never the old buttons moved along.
                    return (
                      <button key={`${available.join(' ')} ${action}`} className="quiet" aria-keyshortcuts={each.key} onClick={() => start(action)}>
                        {each.label}
                      </button>
                    )
                  })
                ) : (
                  <span className="none">no actions</span>
                )}
              </div>
              {outcome && (
                <p className="error banner" role="alert" onClick={() => setOutcome(null)}>
                  {outcome}
                </p>
              )}
            </div>
          )}
          <div className="messages">
            {[state.open.message, ...state.open.replies].map((message) => (
              <article key={message.id}>
                <div className="by"><Author by={message.by} /> · {when(message.at)}<Untrusted message={message} /></div>
                {/* A task's two lines are there from the first paint, so a claim arriving fills them rather than pushing the text. */}
                {message.id === task?.id && (
                  <div className="by holder">
                    <div>{task.claim ? `held by ${who(task.claim.by)}` : 'not held'}</div>
                    <div>
                      <State state={shown(task)} />
                      {task.verifying && task.check && ` · check ${task.check.failed + 1} of ${task.check.attempts}`}
                      {task.claim && (task.claim.whileAlive ? ` · ${held(task.claim)}, until ${clock(task.claim.whileAlive.until)} at the latest` : ` · ${left(task.claim.until)}, until ${clock(task.claim.until)}`)}
                      {task.hold && ` · ${task.hold.kind}`}
                    </div>
                  </div>
                )}
                <div className="text">{message.deleted ? '(deleted)' : <Said text={message.text} mentions={message.mentions} known={state.names} />}</div>
                {Object.keys(message.labels).length > 0 && (
                  <div className="labels"><Tag size={ICON_SMALL} /> {Object.entries(message.labels).map(([key, value]) => <code key={key}>{key}={value}</code>)}</div>
                )}
                {message.attachments.length > 0 && <div className="labels"><Paperclip size={ICON_SMALL} /> {message.attachments.map((file) => file.name).join(' ')}</div>}
              </article>
            ))}
            {state.pending.filter((write) => write.thread === state.open!.message.id).map((write) => (
              <article key={write.key} className="pending"><div className="text">{write.text}</div></article>
            ))}
            {task && <Transcript id={task.id} state={task.state} as={me} />}
          </div>
          {(() => {
            const id = state.open.message.id
            const reply = (text: string) => write(`${Date.now()}`, { thread: id, channel: state.open!.message.channel, text }, () => call('reply', [{ to: id, text }], me))
            // A blocked task you may answer: the box answers it, a reply and an unblock in one write.
            return available.includes('answer') ? (
              <Composer key="answer" box={replyBox} label={`answer #${id}`} placeholder="answer…" button="answer" hint="enter to answer" other={{ button: 'reply only', onSend: reply }} onSend={(text) => act('answer', text)} />
            ) : (
              <Composer key="reply" box={replyBox} label={`reply in #${id}`} placeholder="reply…" button="reply" onSend={reply} />
            )
          })()}
        </section>
      )}
      {connecting !== null && <Connect channel={connecting} call={call} onClose={closeConnect} />}
      {palette && <Palette known={{ tasks: state.tasks, channels: state.channels, threads: state.threads, open: task, actions: available, names: state.names }} onChoose={choose} onClose={closePalette} />}
      {keys && (
        <>
          <div className="veil" onClick={() => showKeys(false)} />
          <section className="keys" role="dialog" aria-label="keys" tabIndex={-1} ref={keysBox}>
            <header>
              <b>keys</b>
              <button className="icon" aria-label="close" onClick={() => showKeys(false)}><X size={ICON} /></button>
            </header>
            <dl>
              {bindings.map((binding) => (
                <div key={binding.shown}>
                  <dt><kbd>{binding.shown}</kbd></dt>
                  <dd>{binding.does}</dd>
                </div>
              ))}
            </dl>
          </section>
        </>
      )}
      <p className="sr" role="status" aria-live="polite" aria-atomic="true">{said}</p>
      <style>{STYLE}</style>
    </div>
  )
}

/** The end of a task's latest run's log, as the inspector's server sends it: see `transcript` in server.ts. */
type RunTranscript = { task: number; started: string; agent: string | null; runs: number; bytes: number; limit: number; cut: boolean; models: string[]; stdout: string; stderr: string }

const kb = (bytes: number) => `${Math.ceil(bytes / 1024)} KB`

/**
 * What the agent printed in a task's latest run, when this machine ran it: collapsed under the thread, and read
 * only. It is the agent's output, so it is shown as text and never as markup, and only its end. Asked again when
 * the task changes state, as a run ending does. A task this machine has no log of shows nothing.
 */
function Transcript(props: { id: number; state: string; as: string | null }) {
  const [log, setLog] = useState<RunTranscript | null>(null)
  useEffect(() => {
    let current = true
    call<RunTranscript | null>('transcript', [{ id: props.id }], props.as).then(
      (found) => current && setLog(found),
      () => current && setLog(null),
    )
    return () => {
      current = false
    }
  }, [props.id, props.state, props.as])
  // An answer for the task open before is never shown under this one.
  if (!log || log.task !== props.id) return null
  return (
    <details className="transcript">
      <summary>
        transcript · {log.agent ?? 'agent'}
        {log.models.length > 0 && ` · ${log.models.join(', ')}`} · {clock(log.started)}
        {log.runs > 1 && ` · latest of ${log.runs} runs`}
      </summary>
      {log.cut && <p className="note">showing the last {kb(log.limit)}{log.bytes > log.limit && ` of ${kb(log.bytes)}`}</p>}
      <pre>{log.stdout}</pre>
      {log.stderr && (
        <>
          <p className="note">stderr</p>
          <pre>{log.stderr}</pre>
        </>
      )}
    </details>
  )
}

const PERMISSIONS = ['read', 'post', 'react', 'label'] as const
const TTLS = [['1h', 3600], ['1 day', 86_400], ['7 days', 7 * 86_400]] as const

/**
 * Requests to join: what agents asked for, and the owner's answer. Asking isn't an event on the board,
 * so the list is read again every few seconds while it is open. What a token may do is chosen here;
 * the request only names who is asking.
 */
function Joins() {
  const [joins, setJoins] = useState<JoinRecord[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const load = () =>
    call<{ joins: JoinRecord[] }>('joinList')
      .then((answer) => (setJoins(answer.joins), setError(null)))
      .catch((failure: Error) => setError(failure.message))
  useEffect(() => {
    void load()
    const timer = setInterval(() => void load(), 5000)
    return () => clearInterval(timer)
  }, [])
  if (error) return <p className="error">{error}</p>
  if (joins === null) return null
  if (joins.length === 0) return <p className="empty">no requests. An agent asks with mu join &lt;board url&gt; --as &lt;name&gt;, on a board served with --allow-joins.</p>
  return (
    <div className="rows">
      {joins.map((join) => (
        <JoinRow key={join.code} join={join} onAnswered={() => void load()} onError={setError} />
      ))}
    </div>
  )
}

/** When a request to join runs out: the time today, and the date as well on any other day. */
const until = (at: number) => (new Date(at).toDateString() === new Date().toDateString() ? new Date(at).toLocaleTimeString() : new Date(at).toLocaleString())

function JoinRow(props: { join: JoinRecord; onAnswered: () => void; onError: (message: string) => void }) {
  const { join } = props
  const [channel, setChannel] = useState('work/')
  const [allowed, setAllowed] = useState<string[]>(['read', 'post'])
  const [ttl, setTtl] = useState<number>(7 * 86_400)
  // One answer at a time: a second click while the first is on its way would answer twice.
  const [busy, setBusy] = useState(false)
  const answer = (route: 'joinApprove' | 'joinDeny', request: object) => {
    setBusy(true)
    return call(route, [{ code: join.code, ...request }])
      .then(props.onAnswered)
      .catch((failure: Error) => props.onError(failure.message))
      .finally(() => setBusy(false))
  }
  return (
    <div className="thread">
      <div className="by">
        <code>{join.code}</code> {join.profile} · {join.state} · <span className="until">until {until(join.expires * 1000)}</span>
      </div>
      {join.note && <div className="text">{join.note}</div>}
      {join.state === 'pending' && (
        <div className="bar wrap">
          <input aria-label="channel" value={channel} onChange={(event) => setChannel(event.target.value.trim())} />
          <span className="perms">
          {PERMISSIONS.map((permission) => (
            <label key={permission}>
              <input
                type="checkbox"
                checked={allowed.includes(permission)}
                onChange={(event) => setAllowed(event.target.checked ? [...allowed, permission] : allowed.filter((each) => each !== permission))}
              />{' '}
              {permission}
            </label>
          ))}
          </span>
          <select aria-label="for how long" value={ttl} onChange={(event) => setTtl(Number(event.target.value))}>
            {TTLS.map(([name, seconds]) => (
              <option key={seconds} value={seconds}>{name}</option>
            ))}
          </select>
          <button disabled={busy || !channel || allowed.length === 0} onClick={() => void answer('joinApprove', { can: { [channel]: allowed }, ttl })}>approve</button>
          <button className="quiet" disabled={busy} onClick={() => void answer('joinDeny', {})}>deny</button>
        </div>
      )}
    </div>
  )
}

/**
 * The palette: a box over the page that lists where to jump as you type, and then what the board's search
 * found. The keys stay in the box: ↓ and ↑ move through the list, Enter goes, Esc closes. A search is asked
 * a beat after you stop typing, and an answer to anything but what the box says now is dropped, so a slow
 * one never replaces a newer.
 */
function Palette(props: { known: Parameters<typeof paletteItems>[1]; onChoose: (item: Item) => void; onClose: () => void }) {
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const [found, setFound] = useState<{ query: string; messages: Message[] } | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  const asked = useRef(0)
  const typed = query.trim()
  const searching = typed.length >= SEARCH_MIN && found?.query !== typed && failed === null
  useEffect(() => {
    const ask = ++asked.current
    setFailed(null)
    if (typed.length < SEARCH_MIN) return
    const timer = setTimeout(() => {
      call<{ messages: Message[] }>('search', [{ text: typed, limit: 20 }]).then(
        (answer) => ask === asked.current && setFound({ query: typed, messages: answer.messages }),
        (error: Error) => ask === asked.current && setFailed(error.message),
      )
    }, 150)
    return () => clearTimeout(timer)
  }, [typed])
  const local = paletteItems(query, props.known)
  const items = [...local, ...(found && found.query === typed ? searchItems(found.messages, local, props.known.names) : [])]
  const at = Math.min(active, Math.max(0, items.length - 1))
  // In braces: a browser's scrollIntoView may answer with a promise, which an effect would take for its cleanup.
  useEffect(() => {
    document.getElementById(`palette-${items[at]?.key}`)?.scrollIntoView({ block: 'nearest' })
  }, [at, items[at]?.key])
  return (
    <>
      <div className="veil" onClick={props.onClose} />
      {/* The focus stays in the box: a press anywhere else on the palette doesn't take it, so the page under it hears nothing. */}
      <section className="palette" role="dialog" aria-label="jump to" onMouseDown={(event) => event.target instanceof HTMLInputElement || event.preventDefault()}>
        <input
          autoFocus
          role="combobox"
          aria-label="jump to or search"
          aria-expanded="true"
          aria-controls="palette-list"
          aria-autocomplete="list"
          aria-activedescendant={items[at] ? `palette-${items[at].key}` : undefined}
          value={query}
          placeholder="#id, a channel, a thread, or words to search"
          onChange={(event) => (setQuery(event.target.value), setActive(0))}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault()
              if (items.length) setActive((at + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length)
            } else if (event.key === 'Enter') {
              event.preventDefault()
              if (items[at]) props.onChoose(items[at])
            } else if (event.key === 'Escape') {
              event.preventDefault()
              props.onClose()
            } else if (event.key === 'Tab') event.preventDefault()
          }}
        />
        {/* One line, always there: how many it lists, and whether the board is still being searched. */}
        <p className="count" role="status" aria-live="polite">{failed ? `${sayCount(items.length, false)}; the search failed: ${failed}` : sayCount(items.length, searching)}</p>
        <div className="list" role="listbox" id="palette-list" aria-label="results">
          {items.map((item, n) => (
            <div key={item.key} id={`palette-${item.key}`} role="option" aria-selected={n === at} className={n === at ? 'on' : undefined} onClick={() => props.onChoose(item)}>
              <span className="text">{item.label}</span>
              <span className="meta">{item.kind === 'action' ? <kbd>{item.hint}</kbd> : item.hint}</span>
            </div>
          ))}
        </div>
      </section>
    </>
  )
}

/**
 * The question a destructive action asks first, in place of the row of actions, so it pushes nothing:
 * the focus goes to the button that does it, and Escape or "keep it" puts it back.
 */
function Asking(props: { action: TaskAction; id: number; onYes: () => void; onNo: () => void }) {
  const yes = useRef<HTMLButtonElement>(null)
  useEffect(() => yes.current?.focus(), [])
  const label = ACTIONS.find((each) => each.action === props.action)!.label
  return (
    <>
      <span className="ask" id="asking">{label} #{props.id}?</span>
      <button ref={yes} aria-describedby="asking" onClick={props.onYes}>{label} #{props.id}</button>
      <button className="quiet" onClick={props.onNo}>keep it</button>
    </>
  )
}

type Send = (text: string, channel: string) => Promise<void>

function Composer(props: { label: string; placeholder: string; button: string; hint?: string; needsChannel?: boolean; box?: RefObject<HTMLTextAreaElement | null>; other?: { button: string; onSend: Send }; onSend: Send }) {
  const [text, setText] = useState('')
  const [channel, setChannel] = useState('')
  const send = (onSend: Send = props.onSend) => {
    const body = text.trim()
    if (!body || (props.needsChannel && !channel.trim())) return
    setText('')
    void onSend(body, channel.trim().replace(/^#/, ''))
  }
  return (
    <div className="composer">
      {props.needsChannel && <input aria-label="channel" value={channel} placeholder="#channel" onChange={(event) => setChannel(event.target.value)} />}
      <textarea
        ref={props.box}
        aria-label={props.label}
        value={text}
        placeholder={props.placeholder}
        rows={2}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault()
            send()
          }
        }}
      />
      <div className="bar">
        <span className="hint">{props.hint ?? 'enter to send · shift+enter for a new line'}</span>
        <span className="grow" />
        {props.other && (
          <button className="quiet" onClick={() => send(props.other!.onSend)}>
            {props.other.button}
          </button>
        )}
        <button onClick={() => send()}>{props.button}</button>
      </div>
    </div>
  )
}

createRoot(document.getElementById('root')!).render(<App />)
