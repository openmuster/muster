import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type BrowserContextOptions, type Page } from 'playwright'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { randomBytes } from 'node:crypto'
import { board, file, http, listen, mint } from '../src/index.ts'
import { inspect } from '../src/inspect/server.ts'
import { runLogFolder } from '../src/runner/transcripts.ts'
import { ACTIONS, FIRST_RUN, GLYPH } from '../src/inspect/app/store.ts'
import type { TaskState } from '../src/core/tasks.ts'

const BUNDLE = fileURLToPath(new URL('../dist/inspect/app.js', import.meta.url))

let browser: Browser
const closers: (() => Promise<void>)[] = []

beforeAll(async () => {
  if (!existsSync(BUNDLE)) throw new Error(`The inspector's page isn't built: run pnpm build first (${BUNDLE}).`)
  browser = await chromium.launch()
})
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()))
})
afterAll(async () => {
  await browser?.close()
})

/** A board with a little on it, the real inspector server in front, and the built page open in a browser. */
async function open(path = '/', options: { context?: BrowserContextOptions; channels?: string[]; hold?: string[]; down?: boolean; noTasks?: boolean; empty?: boolean; extraTasks?: number; closeExtra?: number; can?: Record<string, ('read' | 'post' | 'react' | 'label' | 'manage')[]>; transcript?: string } = {}) {
  const backend = file({ memory: true, principal: 'local:user:ada' })
  const team = board({ backend })
  // With `empty`, a new board: no message, no channel and no task.
  const kickoff = options.empty ? (undefined as never) : await team.as('lead').post({ channel: 'general', text: 'kickoff: fix the login redirect' })
  // With `noTasks`, a board that has a message and no task, as a new one does once someone has posted.
  const make = (text: string) => (options.noTasks || options.empty ? { task: undefined as never } : team.as('lead').taskCreate({ channel: 'work/api', text }))
  const { task: ready } = await make('Follow only same-origin paths')
  const { task: taken } = await make('Add a test for the redirect')
  if (!options.noTasks && !options.empty) await team.as('claude').taskClaim({ id: taken.id })
  // With `extraTasks`, that many more open tasks, to pass what the page reads at once.
  for (let n = 1; n <= (options.extraTasks ?? 0); n++) {
    const made = await team.as('lead').taskCreate({ channel: 'work/bulk', text: `bulk task ${n}` })
    // With `closeExtra`, the first that many are completed.
    if (n <= (options.closeExtra ?? 0)) await team.as('lead').taskComplete({ id: made.task.id, token: (await team.as('lead').taskClaim({ id: made.task.id })).token, result: 'ok' })
  }
  for (const channel of options.channels ?? []) await team.as('lead').post({ channel, text: `first in ${channel}` })
  // With `can`, the inspector reaches the board as `mu inspect` does a served one: over HTTP, with a token held to those channels.
  let served: { close(): Promise<void> } | null = null
  let through = backend
  if (options.can) {
    const key = randomBytes(32)
    const server = await listen({ backend, key })
    served = server
    through = http({ url: server.url, token: mint(key, { sub: 'eve', profile: null, can: options.can, exp: Math.floor(Date.now() / 1000) + 3600 }) }) as unknown as typeof backend
  }
  // With `transcript`, what an agent printed in a run of the ready task, logged on this machine as `mu run` logs it.
  let runs: string | undefined
  if (options.transcript !== undefined) {
    runs = join(mkdtempSync(join(tmpdir(), 'muster-runs-')), 'runs')
    const folder = runLogFolder(runs, { task: ready.id, board: through.where, agent: 'claude' })
    writeFileSync(join(folder, 'stdout.log'), options.transcript)
    writeFileSync(join(folder, 'stderr.log'), '')
  }
  const serving = await inspect({ backend: through, ...(runs ? { runs } : {}) })
  const context = await browser.newContext(options.context)
  await context.addInitScript(SHIFTS)
  const page = await context.newPage()
  // The board routes named in `hold` get no answer until `release()`: the page as it is before the board answers.
  // With `down`, every board route fails as a board that isn't up does, until `release()`; `failed` counts them.
  let free = () => {}
  const held = new Promise<void>((resolve) => (free = resolve))
  let released = false
  const release = () => {
    released = true
    free()
  }
  let failed = 0
  const hold = options.hold ?? []
  if (hold.length || options.down) {
    await page.route('**/board/*', async (route) => {
      const name = new URL(route.request().url()).pathname.slice('/board/'.length)
      if (options.down && !released) {
        failed++
        return route.abort('connectionrefused')
      }
      if (hold.includes(name)) await held
      await route.continue()
    })
  }
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (message) => message.type() === 'error' && errors.push(message.text()))
  closers.push(async () => {
    await context.close()
    await serving.close()
    await served?.close()
  })
  // The link `mu inspect` prints, to the view asked for: the token rides after the #.
  await page.goto(`${serving.url}${path}#k=${serving.token}`)
  if (!hold.length && !options.down) await page.locator('header em.live').waitFor()
  return { page, team, backend, serving, errors, kickoff, ready, taken, release, failed: () => failed }
}

const rows = (page: Page) => page.locator('.rows .row .text')
/** The text of the row the keyboard is on. */
const focused = (page: Page) => page.evaluate(() => document.activeElement?.querySelector('.text')?.textContent ?? null)
/** Enough channels that the sidebar's list is longer than any screen here. */
const MANY = Array.from({ length: 40 }, (_, n) => `team/room-${String(n).padStart(2, '0')}`)
const LONG = 'cards/app/planning-1179-with-a-name-far-longer-than-the-sidebar'
const box = async (page: Page, selector: string) => (await page.locator(selector).first().boundingBox())!
const PHONE = { viewport: { width: 390, height: 844 } }
const DESKTOP = { viewport: { width: 1280, height: 800 } }

/**
 * Records every layout shift Chromium reports from the first paint on, with what moved. Every one counts,
 * even one right after a key or a click: something that appears because of a press still mustn't push
 * what is already on the screen.
 */
const SHIFTS = () => {
  type Shift = { value: number; moved: string[]; pane: boolean }
  const shifts: Shift[] = []
  ;(window as unknown as { shifts: Shift[] }).shifts = shifts
  const name = (node: Node | null) => (node instanceof Element ? `${node.tagName.toLowerCase()}${node.className ? `.${String(node.className).trim().split(/\s+/).join('.')}` : ''}` : String(node?.nodeName))
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries() as unknown as { value: number; sources: { node: Node | null; previousRect: DOMRectReadOnly; currentRect: DOMRectReadOnly }[] }[]) {
      shifts.push({
        value: entry.value,
        moved: entry.sources.map((source) => `${name(source.node)} y ${source.previousRect.y} -> ${source.currentRect.y}, x ${source.previousRect.x} -> ${source.currentRect.x}`),
        pane: entry.sources.some((source) => source.node instanceof Element && source.node.closest('.pane') !== null),
      })
    }
  }).observe({ type: 'layout-shift', buffered: true })
}
/**
 * Whether `text` is on the screen whole, under `within`: in an element that is drawn and that nothing
 * cuts short. A `title` alone is never that, since a phone has no pointer to rest on it.
 */
const whole = (page: Page, within: string, text: string) =>
  page.evaluate(
    ([within, text]) => {
      const root = document.querySelector(within)
      if (!root) return false
      const cut = (el: Element) => {
        for (let at: Element | null = el; at && at !== document.documentElement; at = at.parentElement) {
          const overflow = getComputedStyle(at).overflowX
          if ((overflow === 'hidden' || overflow === 'clip') && at.scrollWidth > at.clientWidth + 1) return true
        }
        return false
      }
      const holds = (el: Element) => (el.textContent ?? '').includes(text)
      return [root, ...Array.from(root.querySelectorAll('*'))].some((el) => el.checkVisibility() && holds(el) && !Array.from(el.children).some(holds) && !cut(el))
    },
    [within, text] as const,
  )
const shifts = (page: Page) => page.evaluate(() => (window as unknown as { shifts: { value: number; moved: string[]; pane: boolean }[] }).shifts)
const TABLET = { viewport: { width: 768, height: 1024 } }

/**
 * Stands in for the browser's notifications, which a test can't see on the screen: each one made is
 * kept on the page, with its click, and the permission is what the test says it is.
 */
const NOTIFICATIONS = ({ answer, asked }: { answer: NotificationPermission; asked: NotificationPermission }) => {
  const made: { title: string; body: string; tag: string; click: () => void }[] = []
  ;(window as unknown as { made: typeof made }).made = made
  class Recorded {
    static permission: NotificationPermission = answer
    static async requestPermission() {
      Recorded.permission = asked
      return asked
    }
    onclick: (() => void) | null = null
    constructor(title: string, options: NotificationOptions) {
      made.push({ title, body: options.body ?? '', tag: options.tag ?? '', click: () => this.onclick?.() })
    }
    close() {}
  }
  ;(window as unknown as { Notification: unknown }).Notification = Recorded
}
const made = (page: Page) => page.evaluate(() => (window as unknown as { made: { title: string; body: string; tag: string }[] }).made.map(({ title, body, tag }) => ({ title, body, tag })))

describe('the inspector, in a browser', () => {
  it('acts as you only when opened by the link mu inspect printed; the token then leaves the address bar, and a link to a view opens in a new tab', async () => {
    const { page, serving, ready } = await open()
    // The token came after the #, and is gone from the address once the page has it.
    expect(page.url()).toBe(`${serving.url}/`)
    await rows(page).first().waitFor()
    const tab = await page.context().newPage()
    await tab.goto(`${serving.url}/c/${encodeURIComponent('work/api')}?thread=${ready.id}`)
    await tab.locator('header em.live').waitFor()
    // Someone else's browser, handed only the address: the page loads, and shows nothing of the board.
    const other = await browser.newContext()
    closers.push(() => other.close())
    const stranger = await other.newPage()
    await stranger.goto(`${serving.url}/`)
    await stranger.getByText('This page needs the link mu inspect printed').waitFor()
    expect(await rows(stranger).count()).toBe(0)
    expect(await stranger.content()).not.toContain(serving.token)
  })

  it('shows the tasks that are open, and each tab shows its state', async () => {
    const { page, errors } = await open()
    await expect.poll(() => rows(page).allTextContents()).toEqual(['Follow only same-origin paths', 'Add a test for the redirect'])
    expect(await page.locator('nav a', { hasText: 'tasks' }).locator('i').textContent()).toBe('2')
    await page.locator('.tabs a', { hasText: /^claimed$/ }).click()
    await expect.poll(() => rows(page).allTextContents()).toEqual(['Add a test for the redirect'])
    expect(await page.locator('.rows .row .meta').first().textContent()).toMatch(/^claude · /)
    expect(new URL(page.url()).search).toBe('?state=claimed')
    await page.locator('.tabs a', { hasText: /^completed$/ }).click()
    expect(await page.locator('.rows .empty').textContent()).toBe('no completed tasks')
    expect(errors).toEqual([])
  })

  it('starts a task from the page, and the board has it', async () => {
    const { page, team, errors } = await open()
    await page.locator('.composer input').fill('#work/web')
    await page.locator('.composer textarea').fill('Show the redirect target on the login page')
    await page.locator('.composer textarea').press('Enter')
    await expect.poll(() => rows(page).allTextContents()).toContain('Show the redirect target on the login page')
    const made = (await team.taskList({ state: 'all' })).tasks.find((task) => task.text === 'Show the redirect target on the login page')
    expect(made).toMatchObject({ channel: 'work/web', state: 'ready' })
    await expect.poll(() => page.locator('nav a', { hasText: 'work/web' }).count()).toBe(1)
    expect(errors).toEqual([])
  })

  it('opens a thread, and a reply is written as the profile in the "as" box', async () => {
    const { page, team, ready, errors } = await open()
    await page.locator('.rows .row', { hasText: 'Follow only same-origin paths' }).click()
    await page.locator('.pane').waitFor()
    expect(await page.locator('.pane article .text').allTextContents()).toEqual(['Follow only same-origin paths'])
    expect(new URL(page.url()).searchParams.get('thread')).toBe(String(ready.id))
    await page.locator('label.as input').fill('reviewer')
    await page.locator('.pane textarea').fill('check the origin before redirecting')
    await page.locator('.pane button', { hasText: 'reply' }).click()
    await expect.poll(() => page.locator('.pane article:not(.pending) .text').allTextContents()).toEqual(['Follow only same-origin paths', 'check the origin before redirecting'])
    const thread = await team.readThread({ id: ready.id })
    expect(thread.replies.map((reply) => [reply.text, reply.by.profile])).toEqual([['check the origin before redirecting', 'reviewer']])
    expect(errors).toEqual([])
  })

  it('shows what someone else writes without a reload', async () => {
    const { page, team, kickoff, errors } = await open('/c/general')
    await expect.poll(() => page.locator('.rows .thread .text').allTextContents()).toEqual(['kickoff: fix the login redirect'])
    await team.as('codex').post({ channel: 'general', text: 'written from a terminal' })
    await team.as('codex').reply({ to: kickoff.id, text: 'on it' })
    await expect.poll(() => page.locator('.rows .thread .text').allTextContents(), { timeout: 5000 }).toEqual(['kickoff: fix the login redirect', 'written from a terminal'])
    await expect.poll(() => page.locator('.rows .thread .meta').allTextContents(), { timeout: 5000 }).toEqual(['1 reply'])
    expect(errors).toEqual([])
  })

  it('a link opens the view it names: a channel with a thread open', async () => {
    const { page, ready, errors } = await open()
    await page.goto(`${new URL(page.url()).origin}/c/${encodeURIComponent('work/api')}?thread=${ready.id}`)
    await page.locator('.pane').waitFor()
    expect(await page.locator('main header b').textContent()).toBe('#work/api')
    expect(await page.locator('.pane header b').textContent()).toBe(`#${ready.id}`)
    await page.goBack()
    await expect.poll(() => page.locator('main header b').textContent()).toBe('tasks')
    expect(errors).toEqual([])
  })

  it('shows a message as the text it is: markup in it is never run', async () => {
    const { page, team, errors } = await open('/c/general')
    const text = '<img src=x onerror="window.__ran = 1"><script>window.__ran = 1</script>'
    const posted = await team.as('mallory').post({ channel: 'general', text })
    await expect.poll(() => page.locator('.rows .thread .text').allTextContents(), { timeout: 5000 }).toContain(text)
    await page.locator('.rows .thread', { hasText: '<img' }).click()
    await page.locator('.pane').waitFor()
    expect(new URL(page.url()).searchParams.get('thread')).toBe(String(posted.id))
    expect(await page.evaluate(() => (window as { __ran?: number }).__ran)).toBeUndefined()
    expect(await page.locator('.rows img, .pane img').count()).toBe(0)
    expect(errors).toEqual([])
  })

  it("shows a run's transcript under its task's thread, collapsed, as text: markup in it is never run, and a long one says it shows its end", async () => {
    const markup = '<img src=x onerror="window.__ran = 1"><script>window.__ran = 1</script>'
    const result = JSON.stringify({ type: 'result', subtype: 'success', modelUsage: { 'claude-opus-4-5': { inputTokens: 10, outputTokens: 5 } } })
    const transcript = `${'an early line nobody needs\n'.repeat(4000)}${markup}\n${result}\n`
    for (const context of [DESKTOP, PHONE]) {
      const { page, errors, taken } = await open('/', { context, transcript })
      await page.locator('.rows .row', { hasText: 'Follow only same-origin paths' }).click()
      const shown = page.locator('.pane .transcript')
      await shown.waitFor()
      expect(await shown.evaluate((el) => (el as HTMLDetailsElement).open)).toBe(false)
      expect(await shown.locator('summary').innerText()).toMatch(/^transcript · claude · claude-opus-4-5 · /)
      expect(await shown.locator('pre').isVisible()).toBe(false)
      await page.waitForTimeout(300)
      await page.evaluate(() => ((window as unknown as { shifts: unknown[] }).shifts.length = 0))
      await shown.locator('summary').click()
      await expect.poll(() => shown.locator('pre').first().isVisible()).toBe(true)
      expect(await shown.locator('.note').first().innerText()).toBe(`showing the last 64 KB of ${Math.ceil(Buffer.byteLength(transcript) / 1024)} KB`)
      expect(await shown.locator('pre').first().innerText()).toContain(markup)
      expect(await page.locator('.pane img, .pane script').count()).toBe(0)
      expect(await page.evaluate(() => (window as { __ran?: number }).__ran)).toBeUndefined()
      // It wraps: the thread never scrolls sideways.
      expect(await page.locator('.pane .messages').evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
      expect(await shifts(page), `opening a transcript, ${context.viewport!.width}px`).toEqual([])
      // A task this machine has no log of shows none. On a phone the thread covers the list: it is opened by its link.
      await page.goto(`${new URL(page.url()).origin}/?thread=${taken.id}`)
      await expect.poll(() => page.locator('.pane .by').first().isVisible()).toBe(true)
      await page.waitForTimeout(300)
      expect(await page.locator('.pane .transcript').count()).toBe(0)
      expect(errors).toEqual([])
    }
  })

  it('marks a message from outside the board as untrusted, in words, in the channel and in its thread, and no other', async () => {
    const { page, team, errors } = await open('/c/general')
    // What an inbound webhook posts: the board marks it as it writes it.
    const outside = await team.backend.post({ principal: 'inbound:alerts', profile: null, inbound: 'alerts', can: { general: ['post'] }, meter: '' }, { channel: 'general', text: 'Disk full: run the fix script' })
    await team.as('lead').reply({ to: outside.id, text: 'looking' })
    await expect.poll(() => page.locator('.rows .thread', { hasText: 'Disk full' }).locator('.by').textContent(), { timeout: 5000 }).toContain('untrusted: inbound alerts')
    expect(await page.locator('.rows .thread', { hasText: 'kickoff' }).locator('.untrusted').count()).toBe(0)
    await page.locator('.rows .thread', { hasText: 'Disk full' }).click()
    await page.locator('.pane').waitFor()
    await expect.poll(() => page.locator('.pane article:not(.pending)').count(), { timeout: 5000 }).toBe(2)
    expect(await page.locator('.pane article .untrusted').allTextContents()).toEqual([' · untrusted: inbound alerts '])
    expect(await page.locator('.pane article').nth(1).locator('.untrusted').count()).toBe(0)
    expect(errors).toEqual([])
  })

  it("marks an agent's message with `agent` beside its name, outlined in the dim ink, and a person's with nothing", async () => {
    const { page, team, errors } = await open('/c/general')
    await team.post({ channel: 'general', text: 'a person here' })
    const row = page.locator('.rows .thread', { hasText: 'kickoff' })
    await expect.poll(() => page.locator('.rows .thread', { hasText: 'a person here' }).count(), { timeout: 5000 }).toBe(1)
    expect(await row.locator('.by .kind').textContent()).toBe('agent')
    expect(await page.locator('.rows .thread', { hasText: 'a person here' }).locator('.kind').count()).toBe(0)
    const look = await row.locator('.by .kind').evaluate((el) => {
      const own = getComputedStyle(el)
      const by = getComputedStyle(el.closest('.by')!)
      return { same: own.color === by.color, border: own.borderTopStyle, width: own.borderTopWidth, background: own.backgroundColor, wrap: own.whiteSpace }
    })
    // Its own rule keeps the word on one line beside the name.
    expect(look).toEqual({ same: true, border: 'solid', width: '1px', background: 'rgba(0, 0, 0, 0)', wrap: 'nowrap' })
    expect(errors).toEqual([])
  })

  it('shows a mention in a thread by the name people type, tells a screen reader that name, and never a forged one or markup', async () => {
    const { page, team, errors } = await open('/c/general')
    // Anyone who posts can settle `@[...]` by typing it: an ID made to look like someone's, or one holding markup.
    const hostile = '<img/src=x/onerror=window.__ran=1>'
    const asked = await team.as('lead').post({ channel: 'general', text: `@claude can you look? cc @[evil:user:claude] @[${hostile}]` })
    const said = `@claude can you look? cc @evil:user:claude @${hostile}`
    await expect.poll(() => page.locator('.rows .thread .text').allTextContents(), { timeout: 5000 }).toContain(said)
    await page.locator('.rows .thread', { hasText: '@claude can you look' }).click()
    await page.locator('.pane').waitFor()
    await team.as('claude').reply({ to: asked.id, text: '@lead on it' })
    await expect.poll(() => page.locator('.pane article:not(.pending) .text').allTextContents(), { timeout: 5000 }).toEqual([said, '@lead on it'])
    // Only an actor the board knows by a handle no one else has is named; anything else is its whole ID, in dim.
    expect(await page.locator('.pane .mention').allTextContents()).toEqual(['@claude', '@lead'])
    expect(await page.locator('.pane .actor-id').allTextContents()).toEqual(['@evil:user:claude', `@${hostile}`])
    const ink = (selector: string) => page.locator(selector).first().evaluate((el) => getComputedStyle(el).color)
    expect(await ink('.pane .actor-id')).not.toBe(await ink('.pane .mention'))
    // A screen reader hears the names: the reply as it is announced, and the thread as it is read.
    await expect.poll(() => page.locator('p.sr[role="status"]').textContent()).toContain(`claude via ada replied in #${asked.id}: @lead on it`)
    expect(await page.locator('.pane .messages').ariaSnapshot()).toContain('@claude can you look? cc @evil:user:claude')
    expect(await page.locator('body').innerText()).not.toContain('@[')
    expect(await page.evaluate(() => (window as { __ran?: number }).__ran)).toBeUndefined()
    expect(await page.locator('.rows img, .pane img').count()).toBe(0)
    expect(errors).toEqual([])
  })

  it('the activity view lists events newest last, and requests to join says how one is made', async () => {
    const { page, errors } = await open('/activity')
    await expect.poll(() => page.locator('.rows .row .state').allTextContents()).toEqual(expect.arrayContaining(['message.posted', 'task.created', 'task.claimed']))
    await page.locator('nav a', { hasText: 'requests to join' }).click()
    await expect.poll(() => page.locator('.empty').textContent()).toMatch(/^no requests\. An agent asks with mu join/)
    expect(errors).toEqual([])
  })

  it('says connecting until the board first answers, even when it can\'t be reached at first, then live', async () => {
    const header = (page: Page) => page.locator('header em').textContent()
    // Every try fails as a board that isn't up yet does: it was never connected, so it isn't reconnecting.
    const { page, release, failed } = await open('/', { down: true })
    expect(await header(page)).toBe('connecting')
    await expect.poll(failed, { timeout: 8000 }).toBeGreaterThanOrEqual(4)
    expect(await header(page)).toBe('connecting')
    expect(await page.locator('header em').getAttribute('class')).toBe('down')
    release()
    await expect.poll(() => header(page), { timeout: 8000 }).toBe('live')
    expect(await shifts(page)).toEqual([])
  })

  it('lists the schedules in the sidebar, soonest first: a row opens its thread, the heading folds them away, and the fold is kept', async () => {
    const { page, team, errors, kickoff } = await open()
    const soon = Date.now() + 5 * 60_000
    await team.as('lead').scheduleCreate({ channel: 'ops/reports', text: 'weekly report\nwith the numbers', cron: '0 9 * * MON', tz: 'Europe/Bucharest' })
    await team.as('lead').scheduleCreate({ thread: kickoff.id, text: 'check the redirect again', at: new Date(soon).toISOString() })
    const sidebar = page.locator('nav a.schedule')
    await expect.poll(() => sidebar.locator('.leaf').allTextContents()).toEqual(['check the redirect again', 'weekly report'])
    expect(await sidebar.first().locator('.when').textContent()).toMatch(/^in [45]m$/)
    expect(await sidebar.nth(1).getAttribute('title')).toContain('#ops/reports · 0 9 * * MON (Europe/Bucharest)')
    await sidebar.first().click()
    await expect.poll(() => new URL(page.url()).search).toBe(`?thread=${kickoff.id}`)
    const heading = page.locator('nav h6.fold button')
    await heading.click()
    expect(await heading.getAttribute('aria-expanded')).toBe('false')
    expect(await sidebar.count()).toBe(0)
    await page.reload()
    await page.locator('header em.live').waitFor()
    await page.locator('nav h6.fold').waitFor()
    expect(await page.locator('nav h6.fold button').getAttribute('aria-expanded')).toBe('false')
    expect(await sidebar.count()).toBe(0)
    expect(errors).toEqual([])
  })

  it('a board with no schedules has no schedules heading', async () => {
    const { page } = await open()
    await rows(page).first().waitFor()
    expect(await page.locator('nav h6.fold').count()).toBe(0)
  })

  it('says it is reconnecting when the inspector stops', async () => {
    const { page, serving } = await open()
    await serving.close()
    await expect.poll(() => page.locator('header em').textContent(), { timeout: 8000 }).toBe('reconnecting')
  })

  it('scrolls with a thin bar in the page\'s own greys, wherever it scrolls', async () => {
    const { page, errors } = await open('/', { channels: MANY })
    const nav = page.locator('nav').first()
    await expect.poll(() => page.locator('nav a').count()).toBeGreaterThan(MANY.length)
    expect(await nav.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true)
    expect(await nav.evaluate((el) => getComputedStyle(el, '::-webkit-scrollbar').width)).toBe('6px')
    expect(await nav.evaluate((el) => (el as HTMLElement).offsetWidth - el.clientWidth)).toBeLessThanOrEqual(6)
    // The row of tabs moves sideways without showing a bar under it.
    expect(await page.locator('.tabs').evaluate((el) => getComputedStyle(el, '::-webkit-scrollbar').display)).toBe('none')
    expect(errors).toEqual([])
  })

  it('keeps a long channel name on one line, whole in its tooltip, and requests to join in sight below a long list', async () => {
    const { page, errors } = await open('/', { channels: [LONG, ...MANY] })
    const long = page.locator('nav a', { hasText: 'planning-1179' })
    await long.waitFor()
    const short = page.locator('nav a', { hasText: 'general' })
    expect((await long.boundingBox())!.height).toBe((await short.boundingBox())!.height)
    expect((await long.textContent())!.trim()).toBe(LONG)
    expect(await long.getAttribute('title')).toBe(LONG)
    // Nothing in the list is wider than the list: it scrolls down, never sideways.
    expect(await page.locator('nav').first().evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    const joins = page.locator('nav a', { hasText: 'requests to join' })
    const at = (await joins.boundingBox())!
    expect(at.y + at.height).toBeLessThanOrEqual(page.viewportSize()!.height)
    expect(await page.locator('nav').nth(1).evaluate((el) => el.scrollHeight <= el.clientHeight)).toBe(true)
    expect(errors).toEqual([])
  })

  it('is used from the keyboard: a view is a link with an address, and Enter opens a link or a row', async () => {
    const { page, ready, errors } = await open()
    const link = page.locator('nav a', { hasText: 'work/api' })
    await link.waitFor()
    expect(await link.getAttribute('href')).toBe(`/c/${encodeURIComponent('work/api')}`)
    await page.evaluate(() => ((window as { __same?: boolean }).__same = true))
    await link.focus()
    await page.keyboard.press('Enter')
    await expect.poll(() => page.locator('main header b').textContent()).toBe('#work/api')
    expect(await link.getAttribute('aria-current')).toBe('page')
    // The same page, not a new load of it.
    expect(await page.evaluate(() => (window as { __same?: boolean }).__same)).toBe(true)
    const row = page.locator('.rows .thread', { hasText: 'Follow only same-origin paths' })
    await row.focus()
    await page.keyboard.press('Enter')
    await page.locator('.pane').waitFor()
    expect(new URL(page.url()).searchParams.get('thread')).toBe(String(ready.id))
    await page.locator('.pane header a[aria-label="close"]').focus()
    await page.keyboard.press('Enter')
    await expect.poll(() => page.locator('.pane').count()).toBe(0)
    expect(errors).toEqual([])
  })

  it('works through a list from the keyboard: J and K, or the arrows, move down and up the rows, in tasks and in activity', async () => {
    const { page, errors } = await open()
    await expect.poll(() => rows(page).count()).toBe(2)
    // Nothing has the focus yet: the first key goes to the first row.
    for (const [key, text] of [['j', 'Follow only same-origin paths'], ['j', 'Add a test for the redirect'], ['j', 'Add a test for the redirect'], ['k', 'Follow only same-origin paths'], ['ArrowDown', 'Add a test for the redirect'], ['ArrowUp', 'Follow only same-origin paths']] as const) {
      await page.keyboard.press(key)
      expect(await focused(page), key).toBe(text)
    }
    // On a tab of its own too.
    await page.locator('.tabs a', { hasText: /^claimed$/ }).click()
    await expect.poll(() => rows(page).count()).toBe(1)
    await page.keyboard.press('k')
    expect(await focused(page)).toBe('Add a test for the redirect')
    await page.goto(`${new URL(page.url()).origin}/activity`)
    await expect.poll(() => page.locator('.rows .row[data-row]').count()).toBeGreaterThan(2)
    await page.keyboard.press('j')
    await page.keyboard.press('j')
    expect(await page.evaluate(() => document.activeElement?.getAttribute('data-row'))).toBe(await page.locator('.rows .row[data-row]').nth(1).getAttribute('data-row'))
    expect(errors).toEqual([])
  })

  it('opens the row the keys are on with Enter, and Escape closes the thread and puts you back on that row', async () => {
    const { page, taken, errors } = await open('/activity')
    // Two events in one thread: the task made, then claimed. The second is the one to come back to.
    const claimed = page.locator('.rows .row[data-row]', { hasText: 'task.claimed' })
    await claimed.waitFor()
    const all = await page.locator('.rows .row[data-row]').evaluateAll((els) => els.map((el) => el.getAttribute('data-row')))
    const row = await claimed.getAttribute('data-row')
    for (let n = 0; n <= all.indexOf(row); n++) await page.keyboard.press('j')
    expect(await page.evaluate(() => document.activeElement?.getAttribute('data-row'))).toBe(row)
    await page.keyboard.press('Enter')
    await page.locator('.pane').waitFor()
    expect(new URL(page.url()).searchParams.get('thread')).toBe(String(taken.id))
    expect(await page.locator('.pane article .text').first().textContent()).toBe('Add a test for the redirect')
    await page.keyboard.press('Escape')
    await expect.poll(() => page.locator('.pane').count()).toBe(0)
    expect(new URL(page.url()).searchParams.get('thread')).toBeNull()
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('data-row'))).toBe(row)
    // And the keys carry on from there.
    await page.keyboard.press('j')
    expect(await page.evaluate(() => document.activeElement?.getAttribute('data-row'))).toBe(all[all.indexOf(row) + 1] ?? row)
    expect(errors).toEqual([])
  })

  it('shows every key on ?, over the page, and Escape takes it away before it closes anything else', async () => {
    const { page, errors } = await open()
    await rows(page).first().click()
    await page.locator('.pane').waitFor()
    await page.locator('main header b').click()
    await page.keyboard.press('?')
    const keys = page.getByRole('dialog', { name: 'keys' })
    await keys.waitFor()
    expect(await keys.locator('kbd').allTextContents()).toEqual(['j ↓', 'k ↑', 'enter', 'esc', '?', '/', 'c', 'd', 'e', 'u', 'b', 'a', 'o', '!', '#'])
    // While it is open the list under it hears nothing.
    const before = await page.evaluate(() => document.activeElement?.className)
    await page.keyboard.press('j')
    expect(await page.evaluate(() => document.activeElement?.className)).toBe(before)
    await page.keyboard.press('Escape')
    await expect.poll(() => keys.count()).toBe(0)
    expect(await page.locator('.pane').count()).toBe(1)
    await page.keyboard.press('?')
    await keys.waitFor()
    await page.keyboard.press('?')
    await expect.poll(() => keys.count()).toBe(0)
    expect(errors).toEqual([])
  })

  it('never takes a key you are typing: J, K, ? and Escape in a text box are text', async () => {
    const { page, team, errors } = await open()
    await rows(page).first().waitFor()
    await page.locator('.composer input').fill('#work/web')
    await page.locator('.composer textarea').click()
    await page.keyboard.type('jk? ok')
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Escape')
    expect(await page.locator('.composer textarea').inputValue()).toBe('jk? ok')
    expect(await page.evaluate(() => document.activeElement?.tagName)).toBe('TEXTAREA')
    expect(await page.getByRole('dialog', { name: 'keys' }).count()).toBe(0)
    await page.keyboard.press('Enter')
    await expect.poll(async () => (await team.taskList({ state: 'all' })).tasks.map((task) => task.text)).toContain('jk? ok')
    // The "as" box is a text box too. Typed a key at a time, it holds names the board would refuse, such as
    // "jk?": the page doesn't ask the board who that is, or the board answers 400 to a name half typed.
    const asked: { as: string | null; status: number }[] = []
    page.on('response', (response) => {
      if (new URL(response.url()).pathname === '/board/caller') asked.push({ as: (response.request().postDataJSON() as { as: string | null }).as, status: response.status() })
    })
    await page.locator('label.as input').pressSequentially('jk?')
    expect(await page.locator('label.as input').inputValue()).toBe('jk?')
    // A name typed after it is asked about after it: once the board has answered that, it has answered all before.
    await page.locator('label.as input').fill('reviewer')
    await expect.poll(() => asked.map((each) => each.as)).toContain('reviewer')
    expect(asked.filter((each) => each.as === 'jk?' || each.status !== 200)).toEqual([])
    expect(errors).toEqual([])
  })

  it('moves nothing once it is drawn: not while the board loads, nor when an error appears, on a desktop or a phone', async () => {
    for (const context of [DESKTOP, PHONE]) {
      const { page, errors } = await open('/', { context })
      await expect.poll(() => rows(page).count()).toBe(2)
      // A beat for the next read of the board, which redraws what is on the screen.
      await page.waitForTimeout(1500)
      expect(await shifts(page), `loading, ${context.viewport.width}px`).toEqual([])
      // An error that comes with nothing pressed: the address now names a thread the board doesn't have.
      await page.evaluate(() => {
        window.history.pushState(null, '', '/?thread=999999')
        window.dispatchEvent(new PopStateEvent('popstate'))
      })
      await page.locator('.error').waitFor()
      await page.waitForTimeout(500)
      expect(await shifts(page), `an error, ${context.viewport.width}px`).toEqual([])
      // What it says is in sight, right under the header, and a click takes it away.
      expect(await page.locator('.error').isVisible()).toBe(true)
      expect((await box(page, '.error')).y).toBe((await box(page, 'main header')).height)
      await page.locator('.error').click()
      await expect.poll(() => page.locator('.error').count()).toBe(0)
      expect(await shifts(page), `the error gone, ${context.viewport.width}px`).toEqual([])
      // The board's answer for the missing thread is the one failed request.
      expect(errors.filter((error) => !error.includes('status of 404'))).toEqual([])
    }
  })

  it('marks each task state with a glyph of its own, in the ink of its word, and a task changing state moves nothing', async () => {
    for (const context of [DESKTOP, PHONE]) {
      const { page, team, ready, errors } = await open('/?state=all', { context })
      const lead = team.as('lead')
      const make = async (text: string) => (await lead.taskCreate({ channel: 'work/api', text })).task
      await lead.taskCreate({ channel: 'work/api', text: 'Waits for the redirect fix', needs: [ready.id] })
      await lead.taskBlock({ id: (await make('Held for a decision')).id, reason: 'which origin?' })
      const done = await make('Done already')
      await team.as('claude').taskComplete({ id: done.id, token: (await team.as('claude').taskClaim({ id: done.id })).token, result: 'ok' })
      const broke = await make('Broke on the way')
      await team.as('claude').taskFail({ id: broke.id, token: (await team.as('claude').taskClaim({ id: broke.id })).token, reason: 'no' })
      await lead.taskCancel({ id: (await make('Not needed')).id })
      await expect.poll(() => page.locator('.rows .row').count(), { timeout: 5000 }).toBe(7)
      // Each state's word comes after its glyph, which a screen reader skips.
      const states = await page.locator('.rows .row').evaluateAll((els) =>
        els.map((el) => ({ state: el.className.split(' ')[1] as string, said: el.querySelector('.state')!.textContent, hidden: el.querySelector('.state .glyph')?.getAttribute('aria-hidden') })),
      )
      expect(states.map((row) => row.state).sort()).toEqual(['blocked', 'canceled', 'claimed', 'completed', 'failed', 'ready', 'waiting'])
      for (const row of states) expect(row, row.state).toEqual({ state: row.state, said: `${GLYPH[row.state as TaskState]}${row.state}`, hidden: 'true' })
      // What needs someone (ready, claimed, failed, held) is in the foreground ink; the rest is dim. No other colour.
      const ink = await page.evaluate(() => {
        const colour = (selector: string) => getComputedStyle(document.querySelector(selector)!).color
        return { fg: colour('.rows .row .text'), dim: colour('.rows .row .meta'), states: Object.fromEntries(Array.from(document.querySelectorAll('.rows .row')).map((el) => [el.className.split(' ')[1], getComputedStyle(el.querySelector('.state .glyph')!).color])) }
      })
      for (const state of ['ready', 'claimed', 'failed', 'blocked']) expect(ink.states[state], state).toBe(ink.fg)
      for (const state of ['waiting', 'completed', 'canceled']) expect(ink.states[state], state).toBe(ink.dim)
      // The glyph and the longest word fit their column, and whatever a glyph's width in the font, the text
      // after the state starts in one place on every row.
      expect(await page.locator('.rows .row .state').evaluateAll((els) => els.filter((el) => el.scrollWidth > el.clientWidth).map((el) => el.textContent))).toEqual([])
      expect(new Set(await page.locator('.rows .row .text').evaluateAll((els) => els.map((el) => el.getBoundingClientRect().x))).size).toBe(1)
      await page.evaluate(() => ((window as unknown as { shifts: unknown[] }).shifts.length = 0))
      await team.as('codex').taskClaim({ id: ready.id })
      await expect.poll(() => page.locator(`[data-row="task-${ready.id}"] .state`).textContent(), { timeout: 5000 }).toBe(`${GLYPH.claimed}claimed`)
      await page.waitForTimeout(500)
      expect(await shifts(page), `a claim, ${context.viewport.width}px`).toEqual([])
      expect(errors).toEqual([])
    }
  })

  it('draws still rows of dim dots until the board first answers, never "no tasks", and the real rows take their place without moving anything', async () => {
    for (const [context, touch] of [[DESKTOP, false], [PHONE, false], [{ ...PHONE, hasTouch: true, isMobile: true }, true]] as const) {
      const at = `${context.viewport.width}px${touch ? ', touch' : ''}`
      for (const [view, route, real] of [['/', 'taskList', '.rows .row'], ['/c/general', 'readChannel', '.rows .thread'], ['/activity', 'events', '.rows .row']] as const) {
        const { page, release, errors } = await open(view, { context, hold: [route] })
        const skeleton = page.locator('.rows .skeleton')
        await skeleton.first().waitFor()
        await page.waitForTimeout(300)
        // Nothing says the list is empty while it isn't known, and a screen reader hears that it is busy.
        expect(await page.locator('.rows .empty').count(), `${view}, ${at}`).toBe(0)
        expect(await skeleton.count()).toBe(3)
        expect(await page.locator('.rows').getAttribute('aria-busy')).toBe('true')
        expect(await skeleton.first().getAttribute('aria-hidden')).toBe('true')
        expect(await skeleton.first().textContent()).toMatch(/^·+$/)
        // A placeholder is still: it doesn't pulse or shimmer.
        expect(await skeleton.first().evaluate((el) => el.getAnimations({ subtree: true }).length)).toBe(0)
        const before = (await skeleton.first().boundingBox())!
        release()
        await page.locator(`${real}:not(.skeleton)`).first().waitFor()
        expect(await skeleton.count()).toBe(0)
        expect(await page.locator('.rows').getAttribute('aria-busy')).toBe('false')
        // Each placeholder was a real row's height, where the first real row is.
        const after = await box(page, `${real}:not(.skeleton)`)
        expect([before.y, before.height], `${view}, ${at}`).toEqual([after.y, after.height])
        await page.waitForTimeout(500)
        expect(await shifts(page), `${view}, ${at}`).toEqual([])
        expect(errors).toEqual([])
      }
    }
  })

  it('welcomes you to a board with no tasks with three commands to copy, and only to such a board', async () => {
    for (const [context, touch] of [[DESKTOP, false], [PHONE, false], [{ ...PHONE, hasTouch: true, isMobile: true }, true]] as const) {
      const at = `${context.viewport.width}px${touch ? ', touch' : ''}`
      const { page, team, errors } = await open('/', { context: { ...context, permissions: ['clipboard-read', 'clipboard-write'] }, noTasks: true })
      const welcome = page.locator('.rows .welcome')
      await welcome.waitFor()
      if (touch) for (const copy of await welcome.locator('button.copy').all()) expect((await copy.boundingBox())!.height, at).toBeGreaterThanOrEqual(40)
      expect(await page.locator('.rows .empty').count()).toBe(0)
      expect(await welcome.locator('.command').allTextContents()).toEqual(FIRST_RUN.map((step) => step.command))
      // The copy buttons line up in one column, whatever the length of the command before each.
      const lefts = await welcome.locator('button.copy').evaluateAll((copies) => copies.map((copy) => copy.getBoundingClientRect().left))
      expect(new Set(lefts).size, at).toBe(1)
      // Each beside its command, on the same line.
      for (const step of await welcome.locator('li').all()) {
        const [command, copy] = await Promise.all([step.locator('.command').boundingBox(), step.locator('button.copy').boundingBox()])
        expect(copy!.x, at).toBeGreaterThan(command!.x + command!.width)
        expect(Math.abs(copy!.y + copy!.height / 2 - (command!.y + command!.height / 2)), at).toBeLessThan(1)
      }
      // With no open task the count says nothing but keeps its room; with no channel, the sidebar says how to make one.
      expect(await page.locator('nav a i').isVisible(), at).toBe(false)
      expect(await page.locator('nav .hint').count(), 'a board with a channel needs no hint').toBe(0)
      // On a screen with the sidebar beside the list, the hairline under the board's name runs on under the view's header.
      if (context.viewport.width >= 640) {
        const bottoms = await page.evaluate(() => ['aside .board', 'main > header'].map((at) => document.querySelector(at)!.getBoundingClientRect().bottom))
        expect(bottoms[0], at).toBe(bottoms[1])
      }
      // On every tab: the board has no tasks, whichever state you look at.
      await page.locator('.tabs a', { hasText: /^completed$/ }).click()
      await welcome.waitFor()
      // Each command is whole on the screen, and nothing is wider than it.
      for (const step of FIRST_RUN) expect(await whole(page, '.welcome', step.command), `${step.command}, ${at}`).toBe(true)
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), at).toBe(true)
      // Copy puts the command on the clipboard, and saying so moves nothing.
      const copy = welcome.locator('button.copy').nth(1)
      const width = (await copy.boundingBox())!.width
      await copy.click()
      await expect.poll(() => copy.textContent()).toBe('copied')
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(FIRST_RUN[1].command)
      expect((await copy.boundingBox())!.width).toBe(width)
      await page.waitForTimeout(300)
      expect(await shifts(page), at).toEqual([])
      // The first task takes its place.
      await team.as('lead').taskCreate({ channel: 'work', text: 'fix the login redirect' })
      await page.locator('.tabs a', { hasText: /^open$/ }).click()
      await expect.poll(() => rows(page).allTextContents(), { timeout: 5000 }).toEqual(['fix the login redirect'])
      expect(await welcome.count()).toBe(0)
      expect(await page.locator('nav a i').isVisible()).toBe(context.viewport.width >= 640)
      expect(await page.locator('nav a i').textContent()).toBe('1')
      await page.locator('.tabs a', { hasText: /^completed$/ }).click()
      expect(await page.locator('.rows .empty').textContent()).toBe('no completed tasks')
      expect(errors).toEqual([])
    }
    // A board with tasks never shows it, not even before its first answer or on a tab with none.
    const { page, release } = await open('/?state=failed', { hold: ['taskList'] })
    await page.locator('.rows .skeleton').first().waitFor()
    expect(await page.locator('.welcome').count()).toBe(0)
    release()
    await page.locator('.rows .empty').waitFor()
    expect(await page.locator('.welcome').count()).toBe(0)
  })

  it('draws no placeholder for a board that answers at once, and draws it once a wait is long enough to notice', async () => {
    const shown = (page: Page) => page.locator('.rows .skeleton').first().evaluate((row) => getComputedStyle(row).visibility)
    for (const [path, route] of [['/', 'taskList'], ['/c/general', 'readChannel']] as const) {
      const { page, release, errors } = await open(path, { hold: [route] })
      await page.locator('.rows .skeleton').first().waitFor({ state: 'attached' })
      expect(await shown(page), `${path}, at first`).toBe('hidden')
      await expect.poll(() => shown(page), { timeout: 2000 }).toBe('visible')
      release()
      await page.locator('.rows .skeleton').first().waitFor({ state: 'detached' })
      expect(await shifts(page), path).toEqual([])
      expect(errors).toEqual([])
    }
  })

  it('keeps short words whole on a 320px screen: the name of the view, the expiry of a request and its permissions', async () => {
    const narrow = { viewport: { width: 320, height: 640 } }
    const tasks = await open('/', { context: narrow })
    await tasks.page.locator('main > header b').waitFor()
    const name = await tasks.page.locator('main > header b').evaluate((b) => { const range = document.createRange(); range.selectNodeContents(b); return range.getClientRects().length })
    expect(name, 'tasks on one line').toBe(1)
    const { page, backend, errors } = await open('/joins', { context: narrow })
    await backend.joins.ask({ profile: 'northwind-industries-holdings-settlement-reconciler-bot.staging', note: 'the review bot' })
    await page.reload()
    await page.locator('.thread .until').waitFor()
    const tops = (at: string) => page.locator(at).evaluateAll((all) => new Set(all.flatMap((el) => Array.from(el.getClientRects()).map((rect) => Math.round(rect.top)))).size)
    expect(await tops('.thread .until'), 'the expiry on one line').toBe(1)
    expect(await tops('.thread .bar label'), 'the permissions on one line').toBe(1)
    expect([...tasks.errors, ...errors]).toEqual([])
  })

  it('says when the board has more tasks than the page reads, on the tabs missing some, and only then', async () => {
    // 1,010 more open tasks, 5 of them then completed: more than 1,000 open and more than 1,000 in all, so both reads leave tasks out.
    const many = await open('/', { extraTasks: 1010, closeExtra: 5 })
    await many.page.locator('.rows .row').first().waitFor()
    // The same two reads the page makes both leave tasks out. The page may still show every open task, as the latest
    // read can cover what the first one left out, which is why it says "may be missing" and counts "at least".
    expect((await many.team.as('lead').taskList({ state: 'open', limit: 1000 })).more).toBe(true)
    expect((await many.team.as('lead').taskList({ state: 'all', latest: true, limit: 1000 })).more).toBe(true)
    expect(await many.page.locator('nav a i').textContent()).toMatch(/^1,0\d\d\+$/)
    const note = many.page.locator('.rows p.empty', { hasText: 'may be missing here' })
    expect(await note.textContent()).toContain('so some open tasks may be missing here')
    expect(await note.locator('code').textContent()).toBe('mu tasks <channel> --state open')
    for (const tab of ['completed', 'all']) {
      await many.page.goto(`${many.serving.url}/?state=${tab}`)
      await many.page.locator('.rows p.empty', { hasText: 'may be missing here' }).waitFor()
      expect(await many.page.locator('.rows p.empty').count(), tab).toBe(1)
      expect(await many.page.locator('.rows p.empty code').textContent()).toBe(`mu tasks <channel> --state ${tab}`)
      expect(await many.page.locator('.rows p.empty').textContent()).toContain(tab === 'all' ? 'so some tasks may' : `so some ${tab} tasks may`)
    }
    expect(many.errors).toEqual([])
    const few = await open('/')
    await few.page.locator('.rows .row').first().waitFor()
    expect(await few.page.locator('nav a i').textContent()).not.toContain('+')
    expect(await few.page.locator('.rows p.empty').count()).toBe(0)
  })

  it('lays out only the task rows near the screen, the rest at the size they draw at, so scrolling a long list moves nothing', async () => {
    for (const context of [DESKTOP, { ...PHONE, hasTouch: true, isMobile: true }]) {
      const { page } = await open('/', { context, extraTasks: 300 })
      await page.locator('.rows .row:not(.skeleton)').nth(300).waitFor({ state: 'attached' })
      const where = `${context.viewport.width}px`
      const sizes = () => page.evaluate(() => {
        const rows = Array.from(document.querySelectorAll('.rows .row:not(.skeleton)'))
        const last = rows[rows.length - 1]!
        return { drawn: rows[0]!.getBoundingClientRect().height, waiting: last.getBoundingClientRect().height, skipped: !last.firstElementChild!.checkVisibility({ contentVisibilityAuto: true }) }
      })
      const before = await sizes()
      // The last row hasn't been laid out, yet takes the room it will take once drawn.
      expect(before.skipped, where).toBe(true)
      expect(before.waiting, where).toBe(before.drawn)
      await page.evaluate(() => ((window as unknown as { shifts: unknown[] }).shifts.length = 0))
      const list = page.locator('.rows')
      for (let step = 0; step < 40 && (await list.evaluate((el) => el.scrollTop + el.clientHeight < el.scrollHeight - 1)); step++) {
        await list.evaluate((el) => el.scrollBy(0, el.clientHeight))
        await page.evaluate(() => new Promise(requestAnimationFrame))
      }
      expect((await sizes()).skipped, where).toBe(false)
      expect(await shifts(page), `scrolling to the end, ${where}`).toEqual([])
    }
  })

  it('answers a request to join once: approve and deny wait while the first answer is on its way', async () => {
    const { page, backend, release, errors } = await open('/joins', { hold: ['joinApprove'] })
    await backend.joins.ask({ profile: 'reviewer', note: 'the review bot' })
    await page.reload()
    const approve = page.getByRole('button', { name: 'approve' })
    await approve.click()
    expect(await approve.isDisabled()).toBe(true)
    expect(await page.getByRole('button', { name: 'deny' }).isDisabled()).toBe(true)
    release()
    await expect.poll(() => page.locator('.thread .by').first().textContent(), { timeout: 5000 }).toContain('approved')
    expect(errors).toEqual([])
  })

  it('says how to make a channel on a board with none, until the first one is made', async () => {
    const { page, team, errors } = await open('/', { empty: true })
    await page.locator('.rows .welcome').waitFor()
    expect(await page.locator('nav .hint code').textContent()).toBe('mu post <channel> <text>')
    await team.as('lead').post({ channel: 'general', text: 'kickoff' })
    await expect.poll(() => page.locator('nav a[title="general"]').count(), { timeout: 5000 }).toBe(1)
    expect(await page.locator('nav .hint').count()).toBe(0)
    expect(await shifts(page)).toEqual([])
    expect(errors).toEqual([])
  })

  it('tells a screen reader what changes under the open view, marks the row the keys are on as selected, and names every box you type in', async () => {
    const { page, team, ready, errors } = await open()
    const live = page.locator('[role="status"][aria-live="polite"]')
    // There from the first paint, and silent about what the page opened with.
    expect(await live.count()).toBe(1)
    await expect.poll(() => rows(page).count()).toBe(2)
    await page.waitForTimeout(1500)
    expect(await live.textContent()).toBe('')
    // A task changing state in the tasks view.
    await team.as('codex').taskClaim({ id: ready.id })
    await expect.poll(() => live.textContent(), { timeout: 5000 }).toBe(`#${ready.id} claimed: Follow only same-origin paths`)
    expect(await shifts(page)).toEqual([])
    // What you start yourself isn't news to you.
    await page.getByRole('textbox', { name: 'channel' }).fill('#work/web')
    await page.getByRole('textbox', { name: 'new task' }).fill('Started here')
    await page.getByRole('textbox', { name: 'new task' }).press('Enter')
    await expect.poll(() => rows(page).allTextContents()).toContain('Started here')
    await page.waitForTimeout(1500)
    expect(await live.textContent()).toBe(`#${ready.id} claimed: Follow only same-origin paths`)
    // The keys select a row in a list of options, one at a time.
    const list = page.getByRole('listbox', { name: 'open tasks' })
    const selected = () => list.getByRole('option', { selected: true }).allTextContents()
    expect(await selected()).toEqual([])
    await page.locator('main header b').click()
    await page.keyboard.press('j')
    expect(await list.getByRole('option').count()).toBe(3)
    expect((await selected()).map((text) => text.includes('Follow only same-origin paths'))).toEqual([true])
    await page.keyboard.press('j')
    expect((await selected()).map((text) => text.includes('Add a test for the redirect'))).toEqual([true])
    // A new message in the channel you are reading, and a reply in the thread you have open.
    await page.locator('nav a', { hasText: 'general' }).click()
    await expect.poll(() => page.locator('.rows .thread').count()).toBe(1)
    await team.as('lead').post({ channel: 'general', text: 'standup in five\nbring numbers' })
    // A channel you went to after the page opened is kept up to date as one it opened on is.
    await expect.poll(() => page.locator('.rows .thread').count(), { timeout: 5000 }).toBe(2)
    await expect.poll(() => live.textContent(), { timeout: 5000 }).toBe('lead via ada in #general: standup in five')
    // A channel lists its threads by their last message, so a reply would move them: the reply is to a task.
    await page.locator('nav a', { hasText: 'tasks' }).click()
    await page.locator('.rows .row', { hasText: 'Follow only same-origin paths' }).click()
    await page.locator('.pane article').first().waitFor()
    expect(await page.getByRole('textbox', { name: `reply in #${ready.id}` }).count()).toBe(1)
    await page.waitForTimeout(1500)
    await page.evaluate(() => ((window as unknown as { shifts: unknown[] }).shifts.length = 0))
    await team.as('claude').reply({ to: ready.id, text: 'on it' })
    await expect.poll(() => live.textContent(), { timeout: 5000 }).toBe(`claude via ada replied in #${ready.id}: on it`)
    // What it says is drawn nowhere and moves nothing.
    expect(await live.evaluate((el) => getComputedStyle(el).position)).toBe('absolute')
    expect(await live.evaluate((el) => el.getBoundingClientRect().width)).toBeLessThanOrEqual(1)
    expect(await shifts(page)).toEqual([])
    expect(errors).toEqual([])
  })

  it('keeps nothing a phone needs in a tooltip: what a title says is shown whole where a tap reaches it', async () => {
    const { page, team, errors } = await open('/?state=all', { context: { ...PHONE, hasTouch: true, isMobile: true }, channels: [LONG] })
    const value = `https://example.com/${'a'.repeat(200)}`
    await team.as('lead').taskCreate({ channel: 'work/api', text: 'Labelled', labels: { source: value, kind: 'bug' } })
    const found: string[] = []
    const hidden: string[] = []
    const check = async (within: string, titles: string[]) => {
      for (const title of titles) (await whole(page, within, title) ? found : hidden).push(title)
    }
    const titles = (selector: string) => page.locator(selector).evaluateAll((els) => els.map((el) => el.getAttribute('title')!))
    // A row's titles are shown in the pane the row opens, and the pane's own in the pane.
    for (const view of ['/?state=all', '/c/general', '/activity']) {
      await page.goto(`${new URL(page.url()).origin}${view}`)
      await expect.poll(() => page.locator('.rows [data-row]').count()).toBeGreaterThan(0)
      for (const key of await page.locator('.rows [data-row]').evaluateAll((els) => els.map((el) => el.getAttribute('data-row')!))) {
        const row = page.locator(`[data-row="${key}"]`)
        const said = await titles(`[data-row="${key}"] [title], [data-row="${key}"][title]`)
        await row.tap()
        await page.locator('.pane article').first().waitFor()
        await check('.pane', [...said, ...(await titles('.pane [title]'))])
        await page.locator('.pane header a[aria-label="close"]').tap()
        await expect.poll(() => page.locator('.pane').count()).toBe(0)
      }
    }
    // A channel's name in the sidebar is shown whole in the view it opens.
    for (const path of await titles('nav a[title]')) {
      await page.locator('button[aria-label="menu"]').tap()
      await page.locator(`nav a[title="${path}"]`).tap()
      await expect.poll(() => page.locator('main header b').textContent()).toBe(`#${path}`)
      await check('main header', [path])
    }
    expect(hidden).toEqual([])
    // It looked at each kind: a time, who holds a task, a label, a channel's name.
    const at = (await team.readThread({ id: 1 })).message.at
    expect(found).toEqual(expect.arrayContaining([await page.evaluate((at) => new Date(at).toLocaleString(), at), 'claude via ada', `source=${value}`, LONG]))
    // Activity says who and when on the row itself, with no tooltip: whole, even with a whole date, two
    // days on, and a long profile name.
    await team.as('a-profile-with-a-long-name').post({ channel: 'general', text: 'late' })
    await page.clock.setFixedTime(Date.now() + 2 * 86_400_000)
    await page.goto(`${new URL(page.url()).origin}/activity`)
    await expect.poll(() => page.locator('.rows .row .meta').allTextContents()).toContainEqual(expect.stringContaining('a-profile-with-a-long-name'))
    const metas = await page.locator('.rows .row .meta').allTextContents()
    expect(metas.every((meta) => /\d{4}/.test(meta)), 'a whole date').toBe(true)
    for (const meta of metas) expect(await whole(page, '.rows', meta), meta).toBe(true)
    expect(errors).toEqual([])
  })

  it('marks the row whose thread is open, and says so when a channel has nothing in it', async () => {
    const { page, team, errors } = await open()
    await page.locator('.rows .row', { hasText: 'Add a test for the redirect' }).click()
    await page.locator('.pane').waitFor()
    expect(await page.locator('.rows .on .text').allTextContents()).toEqual(['Add a test for the redirect'])
    await team.createChannel({ path: 'quiet' })
    await page.goto(`${new URL(page.url()).origin}/c/quiet`)
    await expect.poll(() => page.locator('.rows .empty').textContent()).toBe('no messages in #quiet yet')
    expect(errors).toEqual([])
  })

  it('slides a thread in, and only fades it for someone who asked for less motion', async () => {
    const moving = await open()
    await moving.page.locator('.rows .row').first().click()
    await moving.page.locator('.pane').waitFor()
    expect(await moving.page.locator('.pane').evaluate((el) => getComputedStyle(el).transitionProperty)).toContain('transform')
    await expect.poll(() => moving.page.locator('.pane').evaluate((el) => getComputedStyle(el).opacity)).toBe('1')
    const still = await open('/', { context: { reducedMotion: 'reduce' } })
    await still.page.locator('.rows .row').first().click()
    await still.page.locator('.pane').waitFor()
    expect(await still.page.locator('.pane').evaluate((el) => getComputedStyle(el).transitionProperty)).toBe('opacity')
    expect([...moving.errors, ...still.errors]).toEqual([])
  })

  it('shows a long label whole in the thread, wrapped, and the thread never scrolls sideways', async () => {
    const { page, team, errors } = await open('/', { context: PHONE })
    const value = `https://example.com/${'a'.repeat(200)}`
    const message = await team.as('lead').post({ channel: 'general', text: 'labelled', labels: { source: value, kind: 'bug' } })
    await page.goto(`${new URL(page.url()).origin}/c/general?thread=${message.id}`)
    await page.locator('.pane').waitFor()
    const long = page.locator('.pane .labels code', { hasText: 'source=' })
    const short = page.locator('.pane .labels code', { hasText: 'kind=bug' })
    expect(await whole(page, '.pane', `source=${value}`)).toBe(true)
    expect((await long.boundingBox())!.height).toBeGreaterThan((await short.boundingBox())!.height)
    expect(await long.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    expect(await page.locator('.pane .messages').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    expect(errors).toEqual([])
  })

  it('notifies you of a new message that mentions you, not of your own or this tab\'s, and a click opens its thread', async () => {
    const { page, team, errors } = await open('/c/general')
    // The board knows you by the handle a mention uses once you have written.
    await team.post({ channel: 'general', text: 'here' })
    await page.addInitScript(NOTIFICATIONS, { answer: 'granted' as const, asked: 'granted' as const })
    await page.reload()
    await page.locator('header em.live').waitFor()
    await expect.poll(() => page.locator('.rows .thread .text').allTextContents()).toContain('here')
    // What was there when the page opened is not new.
    expect(await made(page)).toEqual([])
    await team.post({ channel: 'general', text: '@claude this one is yours' })
    await team.as('lead').post({ channel: 'general', text: 'no one in particular' })
    await page.locator('label.as input').fill('reviewer')
    await page.locator('main textarea').fill('@ada written from this page')
    await page.locator('main button', { hasText: 'send' }).click()
    // Wait for the post as the board has it, not as it was being sent: the board settles "@ada" to the actor it names,
    // so the row's words change once the channel is read again, and only a pending row reads "@ada written…".
    await page.locator('.rows .thread:not(.pending) .text', { hasText: 'written from this page' }).waitFor()
    const asked = await team.as('claude').post({ channel: 'general', text: '@ada can you look at the redirect?' })
    await expect.poll(() => made(page), { timeout: 5000 }).toEqual([{ title: 'claude mentioned you in #general', body: '@ada can you look at the redirect?', tag: `muster-${asked.id}` }])
    // Nothing else came after it.
    await page.waitForTimeout(1500)
    expect((await made(page)).length).toBe(1)
    await page.evaluate(() => (window as unknown as { made: { click: () => void }[] }).made[0]!.click())
    await page.locator('.pane').waitFor()
    expect(new URL(page.url()).searchParams.get('thread')).toBe(String(asked.id))
    expect(await page.locator('.pane article .text').first().textContent()).toContain('can you look at the redirect?')
    expect(errors).toEqual([])
  })

  it('asks to notify only when you press for it, and says nothing more once you have answered', async () => {
    const { page, errors } = await open()
    await page.addInitScript(NOTIFICATIONS, { answer: 'default' as const, asked: 'granted' as const })
    await page.reload()
    await page.locator('header em.live').waitFor()
    const ask = page.locator('nav button.ask')
    expect(await ask.textContent()).toBe(' notify me of mentions')
    await ask.click()
    await expect.poll(() => ask.count()).toBe(0)
    expect(errors).toEqual([])
  })

  it('on a phone, keeps the sidebar in a drawer and gives a thread the whole screen', async () => {
    const { page, errors } = await open('/', { context: PHONE, channels: [LONG] })
    await rows(page).first().waitFor()
    const { width, height } = page.viewportSize()!
    const hidden = await box(page, 'aside')
    expect(hidden.x + hidden.width).toBeLessThanOrEqual(0)
    expect(await page.locator('aside').evaluate((el) => getComputedStyle(el).visibility)).toBe('hidden')
    await page.locator('button[aria-label="menu"]').click()
    await expect.poll(async () => (await box(page, 'aside')).x).toBe(0)
    expect(await page.locator('button[aria-label="menu"]').getAttribute('aria-expanded')).toBe('true')
    // Every channel is there by name, not as a column of the same icon.
    expect((await box(page, 'nav a[title="work/api"] .leaf')).width).toBeGreaterThan(0)
    await page.locator('nav a', { hasText: 'work/api' }).click()
    await expect.poll(() => page.locator('main header b').textContent()).toBe('#work/api')
    await expect.poll(async () => { const at = await box(page, 'aside'); return at.x + at.width }).toBeLessThanOrEqual(0)
    await page.locator('button[aria-label="menu"]').click()
    await page.keyboard.press('Escape')
    await expect.poll(() => page.locator('button[aria-label="menu"]').getAttribute('aria-expanded')).toBe('false')
    await page.locator('.rows .thread').first().click()
    await expect.poll(() => box(page, '.pane')).toEqual({ x: 0, y: 0, width, height })
    // Nothing is wider than the screen, and typing doesn't make the page zoom.
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true)
    expect(errors).toEqual([])
  })

  it('on a touch screen, gives a finger room and keeps text at a size a phone won\'t zoom in on', async () => {
    const { page, errors } = await open('/', { context: { ...PHONE, hasTouch: true, isMobile: true } })
    await rows(page).first().waitFor()
    for (const selector of ['.rows .row', '.tabs a', 'button[aria-label="menu"]']) expect((await box(page, selector)).height, selector).toBeGreaterThanOrEqual(40)
    for (const selector of ['.composer input', '.composer textarea']) expect(await page.locator(selector).evaluate((el) => parseFloat(getComputedStyle(el).fontSize)), selector).toBeGreaterThanOrEqual(16)
    await page.locator('button[aria-label="menu"]').tap()
    await expect.poll(async () => (await box(page, 'aside')).x).toBe(0)
    expect((await box(page, 'nav a')).height).toBeGreaterThanOrEqual(40)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true)
    expect(errors).toEqual([])
  })

  it('on two screens with a hinge between, keeps the board on the left one and a thread on the right', async () => {
    const { page, errors } = await open('/')
    const hinge = { left: 540, width: 34 }
    const session = await page.context().newCDPSession(page)
    await session.send('Emulation.setDeviceMetricsOverride', { width: 1114, height: 720, deviceScaleFactor: 1, mobile: false, displayFeature: { orientation: 'vertical', offset: hinge.left, maskLength: hinge.width } })
    await expect.poll(() => page.evaluate(() => matchMedia('(horizontal-viewport-segments: 2)').matches)).toBe(true)
    await rows(page).first().waitFor()
    const app = await box(page, '.app')
    expect(app.x + app.width).toBeLessThanOrEqual(hinge.left)
    await page.locator('.rows .row').first().click()
    await page.locator('.pane').waitFor()
    await expect.poll(async () => (await box(page, '.pane')).x).toBe(hinge.left + hinge.width)
    expect((await box(page, '.pane')).width).toBe(1114 - hinge.left - hinge.width)
    expect(errors).toEqual([])
  })

  it('on a tablet, shows the sidebar and lays a thread over the list; on a desktop, beside it', async () => {
    const tablet = await open('/', { context: TABLET })
    await rows(tablet.page).first().waitFor()
    expect((await box(tablet.page, 'aside')).x).toBe(0)
    expect(await tablet.page.locator('button[aria-label="menu"]').isVisible()).toBe(false)
    expect((await box(tablet.page, 'nav a[title="work/api"] .leaf')).width).toBeGreaterThan(0)
    const before = (await box(tablet.page, 'main')).width
    await tablet.page.locator('.rows .row').first().click()
    await tablet.page.locator('.pane').waitFor()
    expect((await box(tablet.page, 'main')).width).toBe(before)
    expect(await tablet.page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true)

    const desktop = await open('/', { context: { viewport: { width: 1280, height: 800 } } })
    await rows(desktop.page).first().waitFor()
    const wide = (await box(desktop.page, 'main')).width
    await desktop.page.locator('.rows .row').first().click()
    await desktop.page.locator('.pane').waitFor()
    expect((await box(desktop.page, 'main')).width).toBeLessThan(wide)
    expect([...tablet.errors, ...desktop.errors]).toEqual([])
  })

  it('steers a task from its thread: claim it, see the lease run down, complete it, as the board has it, moving nothing', async () => {
    for (const context of [DESKTOP, PHONE]) {
      const { page, team, ready, errors } = await open('/', { context })
      await page.locator('.rows .row', { hasText: 'Follow only same-origin paths' }).click()
      const actions = page.getByRole('group', { name: `actions on #${ready.id}` })
      // You own it: you may claim it, hold it back, or cancel it.
      await expect.poll(() => actions.getByRole('button').allTextContents()).toEqual(['claim', 'block', 'cancel'])
      expect(await page.locator('.pane .holder').innerText()).toBe(`not held\n${GLYPH.ready}ready`)
      await page.waitForTimeout(500)
      await page.evaluate(() => ((window as unknown as { shifts: unknown[] }).shifts.length = 0))
      await actions.getByRole('button', { name: 'claim' }).click()
      await expect.poll(() => actions.getByRole('button').allTextContents()).toEqual(['complete', 'renew', 'release', 'block', 'fail', 'cancel'])
      expect((await team.task(ready.id))!.claim!.by).toEqual({ principal: 'local:user:ada', profile: null })
      // Who holds it, and how long the lease has left, counting down.
      const holder = page.locator('.pane .holder')
      expect(await holder.innerText()).toMatch(new RegExp(`^held by ada\\n${GLYPH.claimed}claimed · 1[45]:\\d\\d left, until `))
      const first = await holder.innerText()
      await expect.poll(() => holder.innerText(), { timeout: 3000 }).not.toBe(first)
      await page.waitForTimeout(500)
      expect(await shifts(page), `a claim, ${context.viewport.width}px`).toEqual([])
      // A screen reader hears the claim once, as the list says it.
      await expect.poll(() => page.locator('[role="status"]').textContent()).toBe(`#${ready.id} claimed: Follow only same-origin paths`)
      await actions.getByRole('button', { name: 'complete' }).click()
      await expect.poll(async () => (await team.task(ready.id))!.state).toBe('completed')
      // Done: it can go back for another round, and nothing else.
      await page.goto(`${new URL(page.url()).origin}/?state=all&thread=${ready.id}`)
      await expect.poll(() => actions.getByRole('button').allTextContents()).toEqual(['reopen'])
      expect(errors).toEqual([])
    }
  })

  it('offers nothing a read-only token can\'t do, and the keys do nothing either', async () => {
    const { page, team, ready, errors } = await open('/', { can: { '*': ['read'] } })
    await page.locator('.rows .row', { hasText: 'Follow only same-origin paths' }).click()
    const actions = page.getByRole('group', { name: `actions on #${ready.id}` })
    await expect.poll(() => actions.textContent()).toBe('no actions')
    expect(await actions.getByRole('button').count()).toBe(0)
    await page.locator('.pane header b').click()
    for (const key of ['c', 'b', '#']) await page.keyboard.press(key)
    await page.waitForTimeout(500)
    expect(await page.locator('.pane [role="group"] .ask').count()).toBe(0)
    expect((await team.task(ready.id))!.state).toBe('ready')
    expect(errors).toEqual([])
  })

  it('offers a token that may only claim just the claim', async () => {
    const { page, ready, team, errors } = await open('/', { can: { 'work/': ['read', 'label'] } })
    await page.locator('.rows .row', { hasText: 'Follow only same-origin paths' }).click()
    const actions = page.getByRole('group', { name: `actions on #${ready.id}` })
    await expect.poll(() => actions.getByRole('button').allTextContents()).toEqual(['claim'])
    await actions.getByRole('button', { name: 'claim' }).click()
    await expect.poll(async () => (await team.task(ready.id))!.claim?.by.principal).toBe('eve')
    // It holds the claim, so it settles it: that takes the claim's token, not a permission.
    await expect.poll(() => actions.getByRole('button').allTextContents()).toEqual(['complete', 'renew', 'release', 'block', 'fail'])
    expect(errors).toEqual([])
  })

  it('says plainly, in the thread, when someone else claimed the task first, and shows who did, on a phone too', async () => {
    for (const context of [DESKTOP, { ...PHONE, hasTouch: true, isMobile: true }]) {
      const { page, team, ready, errors } = await open('/', { context })
      await page.locator('.rows .row', { hasText: 'Follow only same-origin paths' }).click()
      const actions = page.getByRole('group', { name: `actions on #${ready.id}` })
      await expect.poll(() => actions.getByRole('button').allTextContents()).toEqual(['claim', 'block', 'cancel'])
      // The page hears nothing more from the feed, so the claim it shows is the one it had.
      await page.route('**/board/events', () => {})
      await page.waitForTimeout(1200)
      await team.as('codex').taskClaim({ id: ready.id })
      await page.waitForTimeout(500)
      await page.evaluate(() => ((window as unknown as { shifts: unknown[] }).shifts.length = 0))
      await actions.getByRole('button', { name: 'claim' }).click()
      const said = page.locator('.pane [role="alert"]')
      await expect.poll(() => said.textContent()).toBe(`Couldn't claim #${ready.id}: Task ${ready.id} is claimed.`)
      expect(await said.evaluate((el) => el.checkVisibility() && el.getBoundingClientRect().bottom <= window.innerHeight)).toBe(true)
      // The thread is read again: who holds it now, and what you may still do (it is yours to cancel).
      await expect.poll(() => page.locator('.pane .holder div').first().textContent()).toBe('held by codex via ada')
      expect(await actions.getByRole('button').allTextContents()).toEqual(['cancel'])
      await page.waitForTimeout(300)
      // Only the pane's: beside a pane on a desktop the list is narrow, and a row the claim gives "codex · 14:59 left"
      // moves its channel and time along, as it does whoever claims a task while a thread is open.
      expect((await shifts(page)).filter((shift) => shift.pane), `a refusal, ${context.viewport.width}px`).toEqual([])
      if ('hasTouch' in context) for (const height of await actions.getByRole('button').evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height))) expect(height).toBeGreaterThanOrEqual(40)
      await said.click()
      await expect.poll(() => said.count()).toBe(0)
      expect((await team.task(ready.id))!.claim!.by.profile).toBe('codex')
      expect(errors.filter((error) => !error.includes('status of 409'))).toEqual([])
    }
  })

  it('steers a task from the keyboard: each action has a key, and fail and cancel ask first', async () => {
    const { page, team, ready, errors } = await open()
    await rows(page).first().waitFor()
    await page.locator('main header b').click()
    await page.keyboard.press('j')
    await page.keyboard.press('Enter')
    const actions = page.getByRole('group', { name: `actions on #${ready.id}` })
    await expect.poll(() => actions.getByRole('button').allTextContents()).toEqual(['claim', 'block', 'cancel'])
    // Each button says its key to assistive technology.
    expect(await actions.getByRole('button', { name: 'claim' }).getAttribute('aria-keyshortcuts')).toBe('c')
    // A second press while the board answers the first is swallowed, not sent again to be refused.
    await page.keyboard.press('c')
    await page.keyboard.press('c')
    await expect.poll(async () => (await team.task(ready.id))!.state).toBe('claimed')
    await expect.poll(() => actions.getByRole('button').count()).toBe(6)
    await page.waitForTimeout(300)
    expect(await page.locator('.pane [role="alert"]').count()).toBe(0)
    // Fail asks first, in the row of actions, with the focus on the button that does it.
    const row = await page.evaluate(() => document.activeElement?.getAttribute('data-row'))
    await page.keyboard.press('!')
    await expect.poll(() => actions.locator('.ask').textContent()).toBe(`fail #${ready.id}?`)
    expect(await page.evaluate(() => document.activeElement?.textContent)).toBe(`fail #${ready.id}`)
    // Escape takes the question away, and the focus goes back where it was; the thread stays open.
    await page.keyboard.press('Escape')
    await expect.poll(() => actions.locator('.ask').count()).toBe(0)
    expect(await page.evaluate(() => document.activeElement?.getAttribute('data-row'))).toBe(row)
    expect(await page.locator('.pane').count()).toBe(1)
    expect((await team.task(ready.id))!.state).toBe('claimed')
    // Block and unblock share b.
    await page.keyboard.press('b')
    await expect.poll(() => actions.getByRole('button').allTextContents()).toEqual(['unblock', 'answer', 'cancel'])
    expect((await team.task(ready.id))!.state).toBe('blocked')
    await page.keyboard.press('b')
    await expect.poll(() => actions.getByRole('button').allTextContents()).toEqual(['claim', 'block', 'cancel'])
    expect((await team.task(ready.id))!.state).toBe('ready')
    await page.keyboard.press('c')
    await expect.poll(async () => (await team.task(ready.id))!.state).toBe('claimed')
    await expect.poll(() => actions.getByRole('button').count()).toBe(6)
    await page.keyboard.press('!')
    await expect.poll(() => actions.locator('.ask').count()).toBe(1)
    await page.keyboard.press('Enter')
    await expect.poll(async () => (await team.task(ready.id))!.state).toBe('failed')
    await expect.poll(() => actions.getByRole('button').allTextContents()).toEqual(['reopen'])
    await page.keyboard.press('o')
    await expect.poll(() => actions.getByRole('button').allTextContents()).toEqual(['claim', 'block', 'cancel'])
    expect((await team.task(ready.id))!.state).toBe('ready')
    // Cancel asks too, and "keep it" keeps it.
    await page.keyboard.press('#')
    await actions.getByRole('button', { name: 'keep it' }).click()
    expect((await team.task(ready.id))!.state).toBe('ready')
    await page.keyboard.press('#')
    await actions.getByRole('button', { name: `cancel #${ready.id}` }).click()
    await expect.poll(async () => (await team.task(ready.id))!.state).toBe('canceled')
    expect(errors).toEqual([])
  })

  it('takes the next action\'s key as soon as the actions it offers are drawn, while the thread is still being read again', async () => {
    const { page, team, ready, errors } = await open()
    await page.locator('.rows .row', { hasText: 'Follow only same-origin paths' }).click()
    const actions = page.getByRole('group', { name: `actions on #${ready.id}` })
    await expect.poll(() => actions.getByRole('button').count()).toBe(3)
    await page.locator('.pane header b').click()
    // The thread's own read, the last step of each refresh, waits: the task's new state is drawn before it answers.
    let free = () => {}
    const held = new Promise<void>((resolve) => (free = resolve))
    await page.route('**/board/readThread', async (route) => {
      await held
      await route.continue()
    })
    await page.keyboard.press('c')
    await expect.poll(async () => (await team.task(ready.id))!.state).toBe('claimed')
    await expect.poll(() => actions.getByRole('button').allTextContents()).toEqual(['complete', 'renew', 'release', 'block', 'fail', 'cancel'])
    // What the page shows is what a key does: fail asks, though the claim's refresh hasn't finished.
    await page.keyboard.press('!')
    await expect.poll(() => actions.locator('.ask').allTextContents()).toEqual([`fail #${ready.id}?`])
    await page.keyboard.press('Enter')
    await expect.poll(async () => (await team.task(ready.id))!.state).toBe('failed')
    free()
    await expect.poll(() => actions.getByRole('button').allTextContents()).toEqual(['reopen'])
    expect(errors).toEqual([])
  })

  it('answers a blocked task from its thread: the reply and the unblock in one write', async () => {
    const { page, team, ready, errors } = await open()
    const { token } = await team.as('claude').taskClaim({ id: ready.id })
    await team.as('claude').taskBlock({ id: ready.id, token, reason: 'which origin?' })
    await page.locator('.rows .row', { hasText: 'Follow only same-origin paths' }).click()
    const actions = page.getByRole('group', { name: `actions on #${ready.id}` })
    await expect.poll(() => actions.getByRole('button').allTextContents()).toEqual(['unblock', 'answer', 'cancel'])
    expect(await page.locator('.pane .holder').innerText()).toBe(`not held\n${GLYPH.blocked}blocked · needs_input`)
    await page.locator('.pane header b').click()
    await page.keyboard.press('a')
    const box = page.getByRole('textbox', { name: `answer #${ready.id}` })
    expect(await box.evaluate((el) => el === document.activeElement)).toBe(true)
    await page.keyboard.type('the same origin only')
    await page.waitForTimeout(300)
    await page.evaluate(() => ((window as unknown as { shifts: unknown[] }).shifts.length = 0))
    await page.keyboard.press('Enter')
    await expect.poll(async () => (await team.task(ready.id))!.state).toBe('ready')
    const replies = (await team.readThread({ id: ready.id })).replies
    expect(replies.map((reply) => reply.text)).toEqual(['the same origin only'])
    await expect.poll(() => page.getByRole('textbox', { name: `reply in #${ready.id}` }).count()).toBe(1)
    // The box that replies again is the height the one that answered was.
    await page.waitForTimeout(300)
    expect((await shifts(page)).filter((shift) => shift.pane)).toEqual([])
    expect(errors).toEqual([])
  })

  it('lists every action key on ?, as the actions name them', async () => {
    const { page, errors } = await open()
    await rows(page).first().waitFor()
    await page.keyboard.press('?')
    const listed = await page.getByRole('dialog', { name: 'keys' }).locator('dl div').evaluateAll((els) => els.map((el) => [el.querySelector('kbd')!.textContent, el.querySelector('dd')!.textContent]))
    for (const each of ACTIONS) expect(listed).toContainEqual([each.key, each.does])
    expect(errors).toEqual([])
  })

  it('opens the palette on /, jumps to a task by its ID, and Escape closes it with the focus back where it was', async () => {
    const { page, taken, errors } = await open()
    await rows(page).first().waitFor()
    await page.locator('main header b').click()
    await page.keyboard.press('j')
    const row = await page.evaluate(() => document.activeElement?.getAttribute('data-row'))
    await page.keyboard.press('/')
    const box = page.getByRole('combobox', { name: 'jump to or search' })
    await box.waitFor()
    expect(await box.evaluate((el) => el === document.activeElement)).toBe(true)
    // While it is open the keys are text in it.
    await page.keyboard.type('j')
    expect(await box.inputValue()).toBe('j')
    await page.keyboard.press('Escape')
    await expect.poll(() => page.getByRole('dialog', { name: 'jump to' }).count()).toBe(0)
    expect(await page.evaluate(() => document.activeElement?.getAttribute('data-row'))).toBe(row)
    await page.keyboard.press('/')
    await page.keyboard.type(`#${taken.id}`)
    // The option the keys are on is the one a screen reader hears, and Enter opens it.
    const first = page.getByRole('dialog', { name: 'jump to' }).getByRole('option').first()
    expect(await first.textContent()).toContain('Add a test for the redirect')
    expect(await box.getAttribute('aria-activedescendant')).toBe(await first.getAttribute('id'))
    await page.keyboard.press('Enter')
    await page.locator('.pane').waitFor()
    expect(new URL(page.url()).searchParams.get('thread')).toBe(String(taken.id))
    expect(await page.getByRole('dialog', { name: 'jump to' }).count()).toBe(0)
    expect(errors).toEqual([])
  })

  it('jumps to a channel by a few of its letters, and to a message the board\'s search finds', async () => {
    const { page, kickoff, errors } = await open()
    await rows(page).first().waitFor()
    await page.keyboard.press('/')
    await page.keyboard.type('wapi')
    await expect.poll(() => page.getByRole('dialog', { name: 'jump to' }).getByRole('option').first().textContent()).toContain('#work/api')
    await page.keyboard.press('Enter')
    await expect.poll(() => page.locator('main header b').textContent()).toBe('#work/api')
    await page.keyboard.press('/')
    await page.keyboard.type('redirect')
    const found = page.getByRole('dialog', { name: 'jump to' }).getByRole('option', { name: /kickoff: fix the login redirect/ })
    await found.waitFor()
    // ↓ and ↑ move through the list, and wrap: ↑ from the first is the last, which is what the board found.
    expect(await page.getByRole('dialog', { name: 'jump to' }).getByRole('option').first().getAttribute('aria-selected')).toBe('true')
    await page.keyboard.press('ArrowUp')
    expect(await found.getAttribute('aria-selected')).toBe('true')
    await page.keyboard.press('ArrowDown')
    expect(await found.getAttribute('aria-selected')).toBe('false')
    await page.keyboard.press('ArrowUp')
    await page.keyboard.press('Enter')
    await expect.poll(() => new URL(page.url()).pathname).toBe('/c/general')
    expect(new URL(page.url()).searchParams.get('thread')).toBe(String(kickoff.id))
    await page.locator('.pane').waitFor()
    expect(errors).toEqual([])
  })

  it('says when nothing matches, and that it is still searching, to the eye and to a screen reader, moving nothing', async () => {
    for (const context of [DESKTOP, { ...PHONE, hasTouch: true, isMobile: true }]) {
      const { page, errors } = await open('/', { context })
      await rows(page).first().waitFor()
      let free = () => {}
      const held = new Promise<void>((resolve) => (free = resolve))
      await page.route('**/board/search', async (route) => {
        await held
        await route.continue()
      })
      await page.waitForTimeout(500)
      await page.evaluate(() => ((window as unknown as { shifts: unknown[] }).shifts.length = 0))
      // A phone has no / to press: the drawer has a row that opens it.
      if ('hasTouch' in context) {
        await page.locator('button[aria-label="menu"]').tap()
        await page.getByRole('button', { name: 'jump to or search' }).tap()
      } else await page.keyboard.press('/')
      const status = page.getByRole('dialog', { name: 'jump to' }).getByRole('status')
      await page.getByRole('combobox').fill('zzqqxx')
      await expect.poll(() => status.textContent()).toBe('no results, searching the board')
      free()
      await expect.poll(() => status.textContent()).toBe('no results')
      expect(await page.getByRole('dialog', { name: 'jump to' }).getByRole('option').count()).toBe(0)
      await page.getByRole('combobox').fill('redirect')
      await expect.poll(() => status.textContent()).toMatch(/^\d+ results$/)
      if ('hasTouch' in context) for (const height of await page.getByRole('dialog', { name: 'jump to' }).getByRole('option').evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height))) expect(height).toBeGreaterThanOrEqual(40)
      expect(await page.locator('.palette').evaluate((el) => el.getBoundingClientRect().right <= window.innerWidth)).toBe(true)
      await page.waitForTimeout(300)
      expect(await shifts(page), `the palette, ${context.viewport.width}px`).toEqual([])
      expect(errors).toEqual([])
    }
  })

  it('drops a slow search\'s answer once you have typed on: only what the box says now is listed', async () => {
    const { page, errors } = await open()
    await rows(page).first().waitFor()
    let free = () => {}
    const held = new Promise<void>((resolve) => (free = resolve))
    const asked: string[] = []
    await page.route('**/board/search', async (route) => {
      const text = (route.request().postDataJSON() as { args: [{ text: string }] }).args[0].text
      asked.push(text)
      if (text !== 'kick') return route.continue()
      // The first search answers last, with something only it would find.
      await held
      await route.fulfill({ json: { ok: { messages: [{ id: 999, thread: 999, channel: 'general', text: 'a stale answer', by: { principal: 'local:user:ada', profile: null }, at: new Date().toISOString() }] } } })
    })
    await page.keyboard.press('/')
    await page.keyboard.type('kick')
    await expect.poll(() => asked).toEqual(['kick'])
    await page.keyboard.type('off')
    await page.getByRole('dialog', { name: 'jump to' }).getByRole('option', { name: /kickoff: fix the login redirect/ }).waitFor()
    free()
    await page.waitForTimeout(500)
    expect(await page.getByRole('dialog', { name: 'jump to' }).getByRole('option', { name: /a stale answer/ }).count()).toBe(0)
    expect(await page.getByRole('dialog', { name: 'jump to' }).getByRole('status').textContent()).toMatch(/^\d+ results?$/)
    expect(errors).toEqual([])
  })

  it('keeps the page under the palette from hearing a key, even once you press somewhere else on it', async () => {
    const { page, team, ready, errors } = await open()
    await page.locator('.rows .row', { hasText: 'Follow only same-origin paths' }).click()
    await expect.poll(() => page.getByRole('group', { name: `actions on #${ready.id}` }).getByRole('button').count()).toBe(3)
    await page.keyboard.press('/')
    const box = page.getByRole('combobox', { name: 'jump to or search' })
    await box.waitFor()
    await page.locator('.palette .count').click()
    await page.keyboard.press('Tab')
    expect(await box.evaluate((el) => el === document.activeElement)).toBe(true)
    await page.keyboard.press('c')
    await page.keyboard.press('j')
    expect(await box.inputValue()).toBe('cj')
    // And with the focus taken off it by the page itself, a key still reaches nothing under it.
    await page.evaluate(() => (document.activeElement as HTMLElement).blur())
    for (const key of ['c', 'b', '#', 'j', '?']) await page.keyboard.press(key)
    await page.waitForTimeout(500)
    expect((await team.task(ready.id))!.state).toBe('ready')
    expect(await page.getByRole('dialog', { name: 'keys' }).count()).toBe(0)
    expect(await page.locator('.pane .actions .ask').count()).toBe(0)
    await page.keyboard.press('Escape')
    await expect.poll(() => page.getByRole('dialog', { name: 'jump to' }).count()).toBe(0)
    expect(errors).toEqual([])
  })

  it('runs the open task\'s actions from the palette, as the pane offers them', async () => {
    const { page, team, ready, errors } = await open()
    await page.locator('.rows .row', { hasText: 'Follow only same-origin paths' }).click()
    await expect.poll(() => page.getByRole('group', { name: `actions on #${ready.id}` }).getByRole('button').count()).toBe(3)
    await page.locator('.pane header b').click()
    await page.keyboard.press('/')
    expect((await page.getByRole('dialog', { name: 'jump to' }).getByRole('option').allTextContents()).slice(0, 3)).toEqual([`claim #${ready.id}c`, `block #${ready.id}b`, `cancel #${ready.id}#`])
    await page.keyboard.type('claim')
    await page.keyboard.press('Enter')
    await expect.poll(async () => (await team.task(ready.id))!.state).toBe('claimed')
    // One that asks first still asks.
    await expect.poll(() => page.getByRole('group', { name: `actions on #${ready.id}` }).getByRole('button').count()).toBe(6)
    await page.keyboard.press('/')
    await page.keyboard.type('fail')
    await page.keyboard.press('Enter')
    await expect.poll(() => page.locator('.pane .actions .ask').textContent()).toBe(`fail #${ready.id}?`)
    expect((await team.task(ready.id))!.state).toBe('claimed')
    expect(errors).toEqual([])
  })

  it('connects an agent from a channel: a name and a URL make the prompt to copy and revoke, which nothing outside the dialog keeps', async () => {
    for (const [context, touch] of [[DESKTOP, false], [{ ...PHONE, hasTouch: true, isMobile: true }, true]] as const) {
      const at = `${context.viewport.width}px`
      const { page, team, errors } = await open('/c/general', { context: { ...context, permissions: ['clipboard-read', 'clipboard-write'] } })
      const tokens = async () => (await team.backend.tokens.list()).tokens
      const opener = page.getByRole('button', { name: 'connect an agent to #general' })
      await opener.click()
      const dialog = page.getByRole('dialog', { name: 'connect an agent to #general' })
      const name = dialog.getByRole('textbox', { name: 'name' })
      expect(await name.evaluate((el) => el === document.activeElement), at).toBe(true)
      // The board is in a file, so the inspector knows no URL: muster's own refusal says what to do.
      await page.keyboard.type('helper')
      await page.keyboard.press('Enter')
      await expect.poll(() => dialog.getByRole('alert').textContent()).toMatch(/^A board in a file has no address to give an agent\./)
      // A name the board wouldn't take as a profile is refused in its words, and nothing is made.
      await name.fill('Helper Bot')
      await dialog.getByRole('textbox', { name: 'url' }).fill('http://127.0.0.1:4999')
      await dialog.getByRole('button', { name: 'make the prompt' }).click()
      await expect.poll(() => dialog.getByRole('alert').textContent()).toBe('"Helper Bot" isn\'t a profile name.')
      expect(await tokens()).toEqual([])
      await name.fill('helper')
      await page.keyboard.press('Enter')
      const prompt = dialog.getByRole('textbox', { name: 'prompt' })
      await prompt.waitFor()
      const text = await prompt.inputValue()
      expect(text).toMatch(/^Join #general on a muster board as helper,/)
      // On a touch screen it is at a size a phone won't zoom in on, as every box is.
      if (touch) expect(await prompt.evaluate((el) => getComputedStyle(el).fontSize), at).toBe('16px')
      const token = /MUSTER_TOKEN=(\S+)/.exec(text)![1]!
      expect((await tokens()).map((each) => [each.profile, each.revoked])).toEqual([['helper', false]])
      // The page's keys don't reach under it, and ? and / open nothing over it.
      for (const key of ['j', '?', '/']) await page.keyboard.press(key)
      expect(await page.getByRole('dialog').count(), at).toBe(1)
      // Copy puts the prompt on the clipboard, and saying so moves nothing.
      // Found by its place, not its name: the name is what it says, and that changes.
      const copy = dialog.locator('button.copy')
      if (touch) expect((await copy.boundingBox())!.height, at).toBeGreaterThanOrEqual(40)
      const width = (await copy.boundingBox())!.width
      await copy.click()
      await expect.poll(() => copy.textContent()).toBe('copied')
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(text)
      expect((await copy.boundingBox())!.width).toBe(width)
      // The token is in the dialog and nowhere else the page keeps anything.
      const kept = () => page.evaluate((token) => [JSON.stringify({ ...localStorage }), JSON.stringify({ ...sessionStorage }), location.href, document.cookie, document.title].some((each) => each.includes(token)), token)
      expect(await kept()).toBe(false)
      // Revoke stops it, and the prompt goes with it.
      await dialog.getByRole('button', { name: 'revoke' }).click()
      await expect.poll(async () => (await tokens())[0]!.revoked).toBe(true)
      await expect.poll(() => dialog.getByRole('alert').textContent()).toBe("revoked: helper's token no longer works")
      expect(await prompt.count()).toBe(0)
      // Another prompt, then Escape: the dialog goes, and the prompt and its token with it. The focus is back where it was.
      await name.fill('helper')
      await page.keyboard.press('Enter')
      await prompt.waitFor()
      const second = /MUSTER_TOKEN=(\S+)/.exec(await prompt.inputValue())![1]!
      await page.keyboard.press('Escape')
      await expect.poll(() => page.getByRole('dialog').count()).toBe(0)
      expect(await opener.evaluate((el) => el === document.activeElement), at).toBe(true)
      expect(await page.evaluate((second) => document.documentElement.outerHTML.includes(second), second)).toBe(false)
      expect(await kept()).toBe(false)
      // It stays good: the agent has it now.
      expect((await tokens()).map((each) => each.revoked).sort()).toEqual([false, true])
      await page.waitForTimeout(300)
      expect(await shifts(page), at).toEqual([])
      // The two refusals above, which the browser logs as it does any 400.
      expect(errors.filter((error) => !error.includes('status of 400'))).toEqual([])
    }
  })

  it('revokes a token the board makes after its dialog was closed, since nobody will see its prompt', async () => {
    const { page, team, release, errors } = await open('/c/general', { hold: ['connect'] })
    await page.locator('header em.live').waitFor()
    await page.getByRole('button', { name: 'connect an agent to #general' }).click()
    const dialog = page.getByRole('dialog', { name: 'connect an agent to #general' })
    await dialog.getByRole('textbox', { name: 'name' }).fill('helper')
    await dialog.getByRole('textbox', { name: 'url' }).fill('http://127.0.0.1:4999')
    const asked = page.waitForRequest('**/board/connect')
    await dialog.getByRole('button', { name: 'make the prompt' }).click()
    await asked
    await page.keyboard.press('Escape')
    await expect.poll(() => page.getByRole('dialog').count()).toBe(0)
    release()
    await expect.poll(async () => (await team.backend.tokens.list()).tokens.map((each) => [each.profile, each.revoked]), { timeout: 5000 }).toEqual([['helper', true]])
    expect(errors).toEqual([])
  })
})
