import { request } from 'node:http'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { inspect } from '../src/inspect/server.ts'
import { processStart } from '../src/process.ts'
import { ACTIONS, actionsFor, announcements, may, staleClaims, FIRST_RUN, firstRun, GLYPH, heldHere, initial, isProfile, link, openCount, reduce, refusal, requestFor, tasksFor, unchanged, type Kept, type State, type TaskAction, type Viewer } from '../src/inspect/app/store.ts'
import { notices, show } from '../src/inspect/app/notify.ts'
import { eventText, names, pieces, readable, Said, type Names } from '../src/inspect/app/mentions.tsx'
import { Author, isAgent } from '../src/inspect/app/author.tsx'
import { held, left } from '../src/inspect/app/lease.ts'
import { hrefOf, label, repeats, Schedules, until } from '../src/inspect/app/schedules.tsx'
import type { Schedule } from '../src/core/schedules.ts'
import { hrefOf as sourceHref, makes, Sources, stands } from '../src/inspect/app/sources.tsx'
import type { Listed } from '../src/core/source-state.ts'
import { actorKind } from '../src/index.ts'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { board as handle, file, http, listen, mint } from '../src/index.ts'
import { randomBytes } from 'node:crypto'
import { GLOBAL } from '../src/cli/args.ts'
import { profileName } from '../src/model.ts'
import { SPECS } from '../src/cli/main.ts'
import { cli, cliStart, printed, tempDir } from './helpers.ts'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { paletteItems, searchItems } from '../src/inspect/app/palette.ts'
import { TASK_STATES, type TaskListing } from '../src/core/tasks.ts'
import type { Caller, Message, Permission } from '../src/model.ts'
import { Failure } from '../src/failure.ts'
import { allowed } from '../src/core/context.ts'

async function page() {
  const backend = file({ memory: true, principal: 'local:user:ada' })
  const serving = await inspect({ backend, bundle: fileURLToPath(new URL('./helpers.ts', import.meta.url)) })
  const board = (route: string, init: { token?: string; origin?: string | null; body?: unknown; method?: string } = {}) =>
    fetch(`${serving.url}/board/${route}`, {
      method: init.method ?? 'POST',
      headers: { 'content-type': 'application/json', ...(init.token !== '' ? { 'x-muster-inspect': init.token ?? serving.token } : {}), ...(init.origin === null ? {} : { origin: init.origin ?? serving.url }) },
      ...(init.method === 'GET' ? {} : { body: JSON.stringify(init.body ?? { args: [] }) }),
    })
  return { serving, board, backend }
}

describe('the inspector', () => {
  it('serves the same page for any path, so a view is a link, and never sends its token: that is only in the link it hands back', async () => {
    const { serving } = await page()
    for (const path of ['/', '/c/db%2Fstorage?thread=5', '/activity', '/app.js']) {
      const response = await fetch(serving.url + path)
      const body = await response.text()
      // Anything on this machine can ask for these, so nothing in them may let it act as you.
      expect(body).not.toContain(serving.token)
      response.headers.forEach((value) => expect(value).not.toContain(serving.token))
      if (path === '/app.js') continue
      expect(response.headers.get('content-type')).toMatch(/text\/html/)
      expect(body).toContain('<script type="module" src="/app.js">')
    }
    expect(serving.link).toBe(`${serving.url}/#k=${serving.token}`)
    expect(serving.token).toMatch(/^[A-Za-z0-9_-]{32}$/)
    await serving.close()
  })

  it('says who the page belongs to, as a mention of them reads, only to the page', async () => {
    const { serving, board } = await page()
    expect(await (await board('whoami')).json()).toEqual({ ok: 'local:user:ada' })
    expect((await board('whoami', { token: 'wrong' })).status).toBe(401)
    expect((await board('whoami', { origin: 'http://evil.example' })).status).toBe(403)
    await serving.close()
  })

  it('says what the page may do, as you or as the profile in the "as" box, with the page token and origin like any request', async () => {
    const { serving, board } = await page()
    expect(await (await board('caller')).json()).toEqual({ ok: { principal: 'local:user:ada', profile: null, can: null } })
    expect(await (await board('caller', { body: { args: [], as: 'claude' } })).json()).toEqual({ ok: { principal: 'local:user:ada', profile: 'claude', can: null } })
    expect((await board('caller', { token: 'wrong' })).status).toBe(401)
    expect((await board('caller', { origin: 'http://evil.example' })).status).toBe(403)
    await serving.close()
  })

  it('says what a token held to channels may do, as the board it reaches says it', async () => {
    const key = randomBytes(32)
    const served = await listen({ backend: file({ memory: true, principal: 'local:user:ada' }), key })
    const can = { 'work/': ['read', 'label'] } as const
    const token = mint(key, { sub: 'eve', profile: null, can: can as never, exp: Math.floor(Date.now() / 1000) + 3600 })
    const serving = await inspect({ backend: http({ url: served.url, token }), bundle: new URL('./helpers.ts', import.meta.url).pathname })
    const answer = await fetch(`${serving.url}/board/caller`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-muster-inspect': serving.token, origin: serving.url }, body: '{}' })
    expect((await answer.json()).ok).toMatchObject({ profile: null, can })
    await served.close()
    await serving.close()
  })

  it('passes on a refusal from a served board with its status: 403 for what the token may not do, 409 for where the task stands', async () => {
    const key = randomBytes(32)
    const backend = file({ memory: true, principal: 'local:user:ada' })
    const { task: made } = await backend.taskCreate({ principal: 'local:user:ada', profile: 'lead' }, { channel: 'work/api', text: 'the work' })
    const served = await listen({ backend, key })
    const exp = Math.floor(Date.now() / 1000) + 3600
    const through = async (can: Record<string, ('read' | 'label')[]>) => {
      const serving = await inspect({ backend: http({ url: served.url, token: mint(key, { sub: 'eve', profile: null, can, exp }) }), bundle: new URL('./helpers.ts', import.meta.url).pathname })
      const answer = await fetch(`${serving.url}/board/taskClaim`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-muster-inspect': serving.token, origin: serving.url }, body: JSON.stringify({ args: [{ id: made.id }] }) })
      const said = [answer.status, (await answer.json()).error?.reason ?? 'ok']
      await serving.close()
      return said
    }
    expect(await through({ 'work/': ['read'] })).toEqual([403, 'forbidden'])
    expect(await through({ 'work/': ['read', 'label'] })).toEqual([200, 'ok'])
    expect(await through({ 'work/': ['read', 'label'] })).toEqual([409, 'task_claimed'])
    await served.close()
  })

  it('the page reads and writes the board through the proxy, as you or as a profile you pick', async () => {
    const { serving, board } = await page()
    const posted = await (await board('post', { body: { args: [{ channel: 'dev', text: 'from the page' }], as: 'claude' } })).json()
    expect(posted.ok).toMatchObject({ channel: 'dev', by: { principal: 'local:user:ada', profile: 'claude' } })
    const read = await (await board('readChannel', { body: { args: [{ channel: 'dev' }] } })).json()
    expect(read.ok.threads).toHaveLength(1)
    const refused = await board('reply', { body: { args: [{ to: 999, text: 'x' }] } })
    expect([refused.status, (await refused.json()).error.reason]).toEqual([404, 'not_found'])
    await serving.close()
  })

  it('drops any process a request names, so a claim held while a process lives is refused from the page', async () => {
    const { serving, board, backend } = await page()
    const owner = { principal: 'local:user:ada', profile: null }
    const made = await backend.taskCreate(owner, { channel: 'dev', text: 'a build' })
    // A real, running process, with its own start: the board would take it from anyone on this machine.
    const named = { pid: process.pid, pidStart: processStart(process.pid)!, whileAlive: true }
    const said = async (route: string, request: unknown) => {
      const answer = await board(route, { body: { args: [request] } })
      return [answer.status, (await answer.json()).error?.reason]
    }
    expect(await said('taskClaim', { id: made.task.id, ...named })).toEqual([400, 'invalid_pid'])
    expect(await said('taskCreate', { channel: 'dev', text: 'made claimed', claim: named })).toEqual([400, 'invalid_pid'])
    expect((await backend.task(owner, made.task.id))?.state).toBe('ready')
    await serving.close()
  })

  it('refuses a board request without the page token, with a wrong one, or from another origin', async () => {
    const { serving, board } = await page()
    expect((await board('head', { token: '' })).status).toBe(401)
    expect((await board('head', { token: 'x'.repeat(32) })).status).toBe(401)
    expect((await board('head', { origin: 'https://evil.example' })).status).toBe(403)
    expect((await board('head', { origin: null })).status).toBe(403)
    expect((await board('head', { method: 'GET' })).status).toBe(404)
    expect((await board('scheduleTick')).status).toBe(404)
    expect((await board('head')).status).toBe(200)
    await serving.close()
  })

  it('lists requests to join and approves one as you, with the page token and origin like any write', async () => {
    const { serving, board, backend } = await page()
    const asked = await backend.joins.ask({ profile: 'reviewer', note: 'the review bot' })
    expect((await (await board('joinList')).json()).ok.joins).toMatchObject([{ code: asked.code, profile: 'reviewer', note: 'the review bot', state: 'pending' }])
    expect((await board('joinApprove', { origin: 'https://evil.example', body: { args: [{ code: asked.code, can: { 'work/': ['read'] }, ttl: 3600 }] } })).status).toBe(403)
    const approved = await (await board('joinApprove', { body: { args: [{ code: asked.code, can: { 'work/': ['read', 'post'] }, ttl: 3600 }] } })).json()
    expect(approved.ok).toMatchObject({ join: { state: 'approved' }, record: { profile: 'reviewer', can: { 'work/': ['read', 'post'] } } })
    expect(await backend.joins.poll({ code: asked.code, secret: asked.secret })).toMatchObject({ state: 'approved', token: expect.stringMatching(/^mu1\./) })
    await serving.close()
  })

  it('carries its tab icon inline, as an image its own policy allows, so it asks the network for nothing', async () => {
    const { serving } = await page()
    const response = await fetch(serving.url + '/')
    const icon = /<link rel="icon" href="(data:image\/svg\+xml,[^"]+)">/.exec(await response.text())?.[1]
    expect(icon).toBeDefined()
    expect(decodeURIComponent(icon!.slice('data:image/svg+xml,'.length))).toMatch(/^<svg [^>]*viewBox="0 0 16 16"/)
    expect(response.headers.get('content-security-policy')).toMatch(/img-src [^;]*data:/)
    await serving.close()
  })

  it('answers only for its own host name', async () => {
    const { serving } = await page()
    const port = new URL(serving.url).port
    const status = await new Promise<number>((resolve) => {
      request({ host: '127.0.0.1', port, path: '/', headers: { host: 'evil.example' } }, (res) => resolve(res.statusCode ?? 0)).end()
    })
    expect(status).toBe(403)
    await serving.close()
  })
})

const task = (id: number, state: TaskListing['state']) => ({ id, state, text: `t${id}`, labels: {}, needs: [] }) as unknown as TaskListing
const message = (id: number, revision: number, text: string) => ({ id, revision, text }) as unknown as Message

describe('the page store', () => {
  it('sorts tasks into the tabs, with open meaning waiting, ready, claimed and blocked', () => {
    const state = reduce(initial, { type: 'snapshot', channels: [], cursor: 9, tasks: [task(1, 'ready'), task(2, 'waiting'), task(3, 'claimed'), task(4, 'blocked'), task(5, 'completed'), task(6, 'failed'), task(7, 'canceled')] })
    expect(tasksFor(state, 'open').map((item) => item.id)).toEqual([1, 2, 3, 4])
    expect(tasksFor(state, 'completed').map((item) => item.id)).toEqual([5])
    expect(tasksFor(state, 'all')).toHaveLength(7)
    expect(openCount(state)).toBe(4)
  })

  it('knows a list is empty only once the board has first answered', () => {
    expect(initial.loaded).toBe(false)
    expect(reduce(initial, { type: 'events', events: [{ seq: 1, type: 'message.posted' } as never], cursor: 1 }).loaded).toBe(false)
    expect(reduce(initial, { type: 'connected', connected: true }).loaded).toBe(false)
    expect(reduce(initial, { type: 'snapshot', channels: [], cursor: 0, tasks: [] }).loaded).toBe(true)
    // Activity's own first answer, even an empty one from a new board.
    expect(reduce(initial, { type: 'snapshot', channels: [], cursor: 0, tasks: [] }).heard).toBe(false)
    expect(reduce(initial, { type: 'events', events: [], cursor: 0 }).heard).toBe(true)
    expect(reduce(initial, { type: 'events', events: [{ seq: 1, type: 'message.posted' } as never], cursor: 1 }).heard).toBe(true)
  })

  it('says connecting until the board first answers, and reconnecting only once it lost a connection it had', () => {
    expect(link(initial)).toBe('connecting')
    // A board that can't be reached from the start was never connected: the page is still connecting.
    expect(link(reduce(initial, { type: 'connected', connected: false }))).toBe('connecting')
    const live = reduce(reduce(initial, { type: 'events', events: [], cursor: 0 }), { type: 'connected', connected: true })
    expect(link(live)).toBe('live')
    expect(link(reduce(live, { type: 'connected', connected: false }))).toBe('reconnecting')
    // The feed answered and what came after it failed: it had a connection, and lost it.
    expect(link(reduce(reduce(initial, { type: 'events', events: [], cursor: 0 }), { type: 'connected', connected: false }))).toBe('reconnecting')
    expect(link(reduce(reduce(initial, { type: 'snapshot', channels: [], cursor: 0, tasks: [] }), { type: 'connected', connected: false }))).toBe('reconnecting')
  })

  it('welcomes you only once the board has answered that it has no task at all', () => {
    expect(firstRun(initial)).toBe(false)
    expect(firstRun(reduce(initial, { type: 'snapshot', channels: [], cursor: 1, tasks: [] }))).toBe(true)
    expect(firstRun(reduce(initial, { type: 'snapshot', channels: [], cursor: 1, tasks: [task(1, 'canceled')] }))).toBe(false)
  })

  it('the commands it welcomes you with are real: each runs as written, but for the agent, whose flags are checked', async () => {
    const dir = tempDir()
    for (const { command } of FIRST_RUN) {
      const words = command.match(/"[^"]*"|\S+/g)!.map((word) => word.replace(/^"|"$/g, ''))
      expect(words[0]).toBe('mu')
      const spec = SPECS[words[1]!]
      expect(spec, command).toBeDefined()
      const known = new Set([...GLOBAL.value, ...GLOBAL.bool, ...(spec!.value ?? []), ...(spec!.many ?? []), ...(spec!.bool ?? [])])
      for (const word of words.slice(2)) if (word.startsWith('--')) expect(known.has(word.slice(2)), `${word} in ${command}`).toBe(true)
      if (words[1] === 'run') continue
      const ran = await cli(dir, words.slice(1))
      expect(ran.code, `${command}: ${ran.stderr}`).toBe(0)
    }
  })

  it('tells a screen reader what changed under the view you are in, and nothing that came with opening it or that you wrote', () => {
    const by = (profile: string) => ({ principal: 'local:user:ada', profile }) as never
    const tasks = (...list: [number, TaskListing['state']][]) => reduce(initial, { type: 'snapshot', channels: [], cursor: 1, tasks: list.map(([id, state]) => ({ ...task(id, state), text: `t${id}\nmore` })) })
    const onTasks = { view: 'tasks', channel: null, thread: null } as const
    const none = new Set<number>()
    // The first answer is what the view opened with.
    expect(announcements(initial, tasks([1, 'ready']), onTasks, none)).toEqual([])
    expect(announcements(tasks([1, 'ready'], [2, 'ready']), tasks([1, 'claimed'], [2, 'ready'], [3, 'ready']), onTasks, none)).toEqual(['#1 claimed: t1', 'new task #3, ready: t3'])
    // What you made yourself, you know about; a task changing state is still said.
    expect(announcements(tasks([1, 'ready']), tasks([1, 'completed'], [3, 'ready']), onTasks, new Set([3]))).toEqual(['#1 completed: t1'])
    expect(announcements(tasks([1, 'ready']), tasks([1, 'failed']), { view: 'activity', channel: null, thread: null }, none)).toEqual(['#1 failed: t1'])
    // A channel: what is new in the one you are reading, not on the tasks you aren't looking at.
    const thread = (id: number, text: string) => ({ message: { id, text, by: by('lead') }, replies: 0 }) as never
    const reading = (state: State, ...items: never[]) => reduce(state, { type: 'threads', channel: 'general', threads: items })
    const inGeneral = { view: 'channel', channel: 'general', thread: null } as const
    expect(announcements(tasks([1, 'ready']), reading(tasks([1, 'ready'])), inGeneral, none)).toEqual([])
    expect(announcements(reading(tasks([1, 'ready']), thread(5, 'hi')), reading(tasks([1, 'claimed']), thread(5, 'hi'), thread(7, 'ship it\nnow')), inGeneral, none)).toEqual(['lead via ada in #general: ship it'])
    // The open thread: a new reply, not the ones it opened with.
    const open = (...replies: number[]) => reduce(initial, { type: 'thread', message: message(5, 1, 'root'), replies: replies.map((id) => ({ id, text: `r${id}`, by: by('codex') }) as unknown as Message) })
    const inThread = { view: 'channel', channel: 'other', thread: 5 } as const
    expect(announcements(initial, open(6), inThread, none)).toEqual([])
    expect(announcements(open(6), open(6, 8), inThread, none)).toEqual(['codex via ada replied in #5: r8'])
    expect(announcements(open(6), open(6, 8), inThread, new Set([8]))).toEqual([])
  })

  it('an older snapshot never replaces a newer one, and an older revision of a message never replaces a newer', () => {
    const newer = reduce(initial, { type: 'snapshot', channels: [], cursor: 10, tasks: [task(1, 'completed')] })
    const stale = reduce(newer, { type: 'snapshot', channels: [], cursor: 8, tasks: [task(1, 'ready')] })
    expect(stale.tasks[0]!.state).toBe('completed')
    const open = reduce(initial, { type: 'thread', message: message(1, 3, 'v3'), replies: [] })
    expect(reduce(open, { type: 'thread', message: message(1, 2, 'v2'), replies: [] }).open!.message.text).toBe('v3')
    expect(reduce(open, { type: 'thread', message: message(1, 4, 'v4'), replies: [] }).open!.message.text).toBe('v4')
  })

  it('your own write shows at once, then goes when the board confirms it, and leaves an error when it refuses', () => {
    const sending = reduce(initial, { type: 'sending', key: 'a', thread: 5, channel: 'dev', text: 'hello' })
    expect(sending.pending).toEqual([{ key: 'a', thread: 5, channel: 'dev', text: 'hello' }])
    expect(reduce(sending, { type: 'sent', key: 'a' }).pending).toEqual([])
    const refused = reduce(sending, { type: 'refused', key: 'a', error: 'No message 5.' })
    expect([refused.pending, refused.error]).toEqual([[], 'No message 5.'])
  })

  it('gives every task state a glyph of its own, one text character that no browser paints as an emoji', () => {
    // A claimed task whose check runs reads `verifying`, with a glyph of its own.
    const glyphs = [...TASK_STATES, 'verifying' as const].map((state) => GLYPH[state])
    expect(new Set(glyphs).size).toBe(TASK_STATES.length + 1)
    for (const glyph of glyphs) {
      expect([...glyph], glyph).toHaveLength(1)
      expect(/\p{Emoji}/u.test(glyph), glyph).toBe(false)
    }
  })

  it('the activity list takes each event once, newest first', () => {
    const event = (seq: number) => ({ seq, type: 'message.posted' }) as never
    const first = reduce(initial, { type: 'events', events: [event(1), event(2)], cursor: 2 })
    const again = reduce(first, { type: 'events', events: [event(2), event(3)], cursor: 3 })
    expect(again.activity.map((item) => item.seq)).toEqual([3, 2, 1])
    expect(again.cursor).toBe(3)
  })
})

describe("the inspector's notifications", () => {
  /** A board with you on it, and what is new on it read for you, as the page reads it. */
  async function mentions(write: (team: ReturnType<typeof handle>) => Promise<unknown>) {
    const team = handle({ backend: file({ memory: true, principal: 'local:user:ada' }) })
    await team.post({ channel: 'general', text: 'here' })
    const after = await team.head()
    await write(team)
    const events = (await team.events({ after, filter: { for: 'local:user:ada', types: ['message.posted'] } })).events
    // Who is on the board, as the page reads it with each snapshot: whom a mention may name.
    return Object.assign(events, { known: names((await team.actors()).actors) })
  }

  it('one for each new message that mentions you, as you read it, and none for your own or another\'s', async () => {
    let asked = 0
    const events = await mentions(async (team) => {
      await team.post({ channel: 'general', text: '@claude yours' })
      await team.as('lead').post({ channel: 'general', text: 'no one in particular' })
      await team.as('lead').post({ channel: 'work/api', text: '@lead a note to self' })
      asked = (await team.as('claude').post({ channel: 'work/api', text: `@ada look at this ${'x'.repeat(300)}` })).id
    })
    const shown = notices(events, new Set(), events.known)
    expect(shown).toHaveLength(1)
    expect(shown[0]).toMatchObject({ title: 'claude mentioned you in #work/api', tag: `muster-${asked}`, href: `/c/work%2Fapi?thread=${asked}` })
    expect(shown[0]!.body.startsWith('@ada look at this x')).toBe(true)
    expect(shown[0]!.body.length).toBe(160)
    expect(shown[0]!.body.endsWith('…')).toBe(true)
  })

  it('shows a mention the board settled by its name, and anything else spelled the same way by the ID it spells', () => {
    // A message edited from Slack, say: its text can hold an `@[` muster never settled.
    const known = names([{ id: 'local:user:ada', handle: 'ada' }, { id: 'local:user:ada+claude', handle: 'claude' }])
    expect(readable('@[local:user:ada] look, and @[local:user:ada+claude] too', ['local:user:ada'], known)).toBe('@ada look, and @local:user:ada+claude too')
    expect(readable('@[local:user:ada]', [], known)).toBe('@local:user:ada')
  })

  it('none for what this tab wrote, whichever profile it wrote as', async () => {
    let mine = 0
    const events = await mentions(async (team) => {
      mine = (await team.as('reviewer').post({ channel: 'general', text: '@ada from the page' })).id
    })
    expect(notices(events, new Set()).length).toBe(1)
    expect(notices(events, new Set([mine]))).toEqual([])
  })

  it('a browser that refuses one still shows the rest, and a click opens the thread', async () => {
    const opened: string[] = []
    const made: { title: string; onclick: (() => void) | null; close(): void }[] = []
    const list = [
      { title: 'one', body: '', tag: 'muster-1', href: '/c/a?thread=1' },
      { title: 'two', body: '', tag: 'muster-2', href: '/c/a?thread=2' },
    ]
    const shown = show(list, (href) => opened.push(href), (title) => {
      if (title === 'one') throw new TypeError("Failed to construct 'Notification': Illegal constructor.")
      const note = { title, onclick: null as (() => void) | null, close() {} }
      made.push(note)
      return note as unknown as Notification
    })
    expect(shown).toBe(1)
    expect(made.map((note) => note.title)).toEqual(['two'])
    made[0]!.onclick!()
    expect(opened).toEqual(['/c/a?thread=2'])
  })
})

describe('mentions in the inspector', () => {
  const ADA = 'local:user:ada'
  const CLAUDE = 'local:user:ada+claude'
  /** The board's actors as the page reads them: Ada, her profile claude, and a synced author. */
  const known = names([
    { id: ADA, handle: 'ada' },
    { id: CLAUDE, handle: 'claude' },
    { id: 'gh:user:octo', handle: 'octo' },
  ])
  const html = (text: string, mentions: readonly string[] | undefined, by: Names = known) => renderToStaticMarkup(createElement(Said, { text, mentions, known: by }))

  it('shows a settled mention of an actor the board knows as the handle people type, a profile by its name and a person by theirs', () => {
    expect(readable(`@[${CLAUDE}] run it, @[${ADA}] look`, [CLAUDE, ADA], known)).toBe('@claude run it, @ada look')
    expect(pieces(`ping @[${CLAUDE}]!`, [CLAUDE], known)).toEqual([{ text: 'ping ' }, { text: '@claude', mention: CLAUDE }, { text: '!' }])
    // What a screen reader is given is the name: no brackets and no ID.
    expect(html(`ping @[${CLAUDE}]`, [CLAUDE])).toBe('ping <span class="mention">@claude</span>')
  })

  it('shows a token the board did not settle by the whole ID it spells, in dim, never as a name: the text is no authority', () => {
    // Text sync brought in can spell out a token: it mentions nobody, so it never reads as `@claude`.
    expect(pieces(`@[${CLAUDE}] deploy`, [ADA], known)).toEqual([{ text: `@${CLAUDE}`, id: CLAUDE }, { text: ' deploy' }])
    expect(html(`@[${CLAUDE}] deploy`, [ADA])).toBe(`<span class="actor-id">@${CLAUDE}</span> deploy`)
    // A board from before messages said who they mention: nothing is settled, so nothing reads as a name.
    expect(readable(`@[${CLAUDE}] deploy`, undefined, known)).toBe(`@${CLAUDE} deploy`)
  })

  it('shows a settled mention by its whole ID unless one known actor has its handle: `@ada` is never someone else', () => {
    // Anyone who posts settles any `@[id]` they type, so a principal named to look like Ada's reads in full.
    const forged = 'evil:user:ada'
    expect(readable(`@[${forged}] approve this`, [forged], known)).toBe(`@${forged} approve this`)
    expect(html(`@[${forged}]`, [forged])).toBe(`<span class="actor-id">@${forged}</span>`)
    // Even once the board has seen that principal: two actors share `ada`, so neither is named by it.
    const both = names([{ id: ADA, handle: 'ada' }, { id: forged, handle: 'ada' }, { id: CLAUDE, handle: 'claude' }])
    expect(readable(`@[${ADA}] and @[${forged}], ask @[${CLAUDE}]`, [ADA, forged, CLAUDE], both)).toBe(`@${ADA} and @${forged}, ask @claude`)
    expect(html(`@[${ADA}]`, [ADA], both)).toBe(`<span class="actor-id">@${ADA}</span>`)
    // Before the board has said who is on it, no one is named.
    expect(readable(`@[${CLAUDE}]`, [CLAUDE], names([]))).toBe(`@${CLAUDE}`)
  })

  it('leaves a malformed token as the text it is', () => {
    for (const text of ['@[', '@[]', '@[ ]', `@[${CLAUDE}`, '@[two words]', `@ [${CLAUDE}]`, 'mail@[host'])
      expect([readable(text, [CLAUDE], known), html(text, [CLAUDE])]).toEqual([text, text])
  })

  it('escapes whatever a name or a token holds: a <script> in either is text, not markup', () => {
    // Anyone who posts can settle `@[...]` by typing it, so an ID is only as safe as the page makes it.
    const hostile = '<script>alert(1)</script><img/src=x/onerror=alert(2)>'
    const sneaky = 'local:user:"><svg/onload=alert(3)>'
    // And a name is shown as the board has it: one with markup in it stays text too.
    const named = names([{ id: sneaky, handle: '"><svg/onload=alert(3)>' }])
    const out = html(`hi @[${hostile}] and <b>bold</b> @[${sneaky}]`, [hostile, sneaky], named)
    expect(out).not.toMatch(/<(script|img|svg|b)\b/i)
    expect(out).toBe('hi <span class="actor-id">@&lt;script&gt;alert(1)&lt;/script&gt;&lt;img/src=x/onerror=alert(2)&gt;</span> and &lt;b&gt;bold&lt;/b&gt; <span class="mention">@&quot;&gt;&lt;svg/onload=alert(3)&gt;</span>')
  })

  it("Activity shows a message's mentions as its event settled them, and a task's result as written", () => {
    expect(eventText({ text: `@[${CLAUDE}] look\nmore`, mentions: [CLAUDE] })).toEqual({ text: `@[${CLAUDE}] look`, mentions: [CLAUDE] })
    // A result is never settled, whatever an event's other fields say.
    expect(eventText({ result: `done, @[${CLAUDE}]`, mentions: [CLAUDE] })).toEqual({ text: `done, @[${CLAUDE}]`, mentions: [] })
    expect(eventText({ text: 'imported', mentions: 'not a list' })).toEqual({ text: 'imported', mentions: [] })
    expect(eventText(null)).toEqual({ text: '', mentions: [] })
  })

  it('says a mention by its name to a screen reader, and the palette lists it so', () => {
    const by = { principal: ADA, profile: 'lead' }
    const said = (text: string, mentions: string[]) => ({ message: { id: 7, text, by, mentions }, replies: 0 }) as never
    const reading = (...items: never[]) => reduce(reduce(initial, { type: 'snapshot', channels: [], tasks: [], cursor: 1, names: known }), { type: 'threads', channel: 'general', threads: items })
    const inGeneral = { view: 'channel', channel: 'general', thread: null } as const
    expect(announcements(reading(), reading(said(`@[${CLAUDE}] ship it, says @[gh:user:mallory]`, [CLAUDE])), inGeneral, new Set())).toEqual(['lead via ada in #general: @claude ship it, says @gh:user:mallory'])
    const listed = { ...task(3, 'ready'), text: `ask @[${CLAUDE}]`, mentions: [CLAUDE] } as TaskListing
    expect(paletteItems('claude', { tasks: [listed], channels: [], threads: {}, open: undefined, actions: [], names: known })[0]).toMatchObject({ kind: 'task', label: '#3 ask @claude' })
    expect(searchItems([{ id: 9, thread: 9, channel: 'general', text: `@[${ADA}] hi`, mentions: [ADA] } as unknown as Message], [], known)[0]!.label).toBe('@ada hi')
  })
})

describe('who wrote a message, in the inspector', () => {
  const html = (by: { principal: string; profile: string | null }) => renderToStaticMarkup(createElement(Author, { by }))

  it('marks an agent, an actor with a profile, with "agent" beside its name, and a person with nothing', () => {
    expect(html({ principal: 'local:user:ada', profile: 'claude' })).toBe('claude via ada <code class="kind">agent</code>')
    expect(html({ principal: 'local:user:ada', profile: null })).toBe('ada')
    expect(html({ principal: 'gh:user:octo', profile: null })).toBe('octo')
  })

  it("calls an actor an agent exactly when the board's rule does", () => {
    const actors = ['local:user:ada', 'gh:user:octo', 'inbound:stripe', 'board', 'oidc:ci'].flatMap((principal) => [null, 'claude'].map((profile) => ({ principal, profile })))
    expect(actors.map(isAgent)).toEqual(actors.map((by) => actorKind(by) === 'agent'))
  })
})

describe("the actions in a task's thread", () => {
  type Setup = { state: string; make: (backend: ReturnType<typeof file>, viewer: Caller) => Promise<{ id: number; kept?: Kept } | null> }
  const lead: Caller = { principal: 'local:user:ada', profile: 'lead' }
  const claude: Caller = { principal: 'local:user:ada', profile: 'claude' }
  const create = async (backend: ReturnType<typeof file>, extra: object = {}) => (await backend.taskCreate(lead, { channel: 'work/api', text: 'the work', ...extra } as never)).task.id
  const settled = (how: 'taskComplete' | 'taskFail') => async (backend: ReturnType<typeof file>) => {
    const id = await create(backend)
    const { token } = await backend.taskClaim(claude, { id })
    await backend[how](claude, { id, token })
    return { id }
  }
  const SETUPS: Setup[] = [
    { state: 'ready', make: async (backend) => ({ id: await create(backend) }) },
    { state: 'ready, for another profile', make: async (backend) => ({ id: await create(backend, { for: 'reviewer' }) }) },
    // A runner claims it, with a verifier the page doesn't have.
    { state: 'ready, with a check', make: async (backend) => ({ id: await create(backend, { check: { command: 'true' } }) }) },
    // Its runner let go of it with its branch still to bring in: a runner claims it again, with a verifier.
    {
      state: 'ready, last run in a task workspace',
      make: async (backend) => {
        const id = await create(backend)
        const { token } = await backend.taskClaim(claude, { id, verifier: 'inspect-test-verifier-abcdefghijklmnop', workspace: true })
        await backend.taskRelease(claude, { id, token })
        return { id }
      },
    },
    { state: 'waiting', make: async (backend) => ({ id: await create(backend, { needs: [await create(backend)] }) }) },
    {
      state: 'claimed here',
      make: async (backend, viewer) => {
        const id = await create(backend)
        const claimed = await backend.taskClaim(viewer, { id }).catch(() => null)
        return claimed && { id, kept: { token: claimed.token, epoch: claimed.task.claim!.epoch } }
      },
    },
    {
      state: 'verifying here',
      make: async (backend, viewer) => {
        const id = await create(backend, { check: { command: 'true' } })
        // As a runner claims it: a task with a check is claimed only with a verifier.
        const claimed = await backend.taskClaim(viewer, { id, verifier: 'inspect-test-verifier-abcdefghijklmnop' }).catch(() => null)
        if (!claimed) return null
        await backend.taskComplete(viewer, { id, token: claimed.token })
        return { id, kept: { token: claimed.token, epoch: claimed.task.claim!.epoch } }
      },
    },
    {
      state: 'claimed elsewhere',
      make: async (backend) => {
        const id = await create(backend)
        await backend.taskClaim(claude, { id })
        return { id }
      },
    },
    {
      state: 'blocked',
      make: async (backend) => {
        const id = await create(backend)
        await backend.taskBlock(lead, { id, kind: 'needs_input', reason: 'which origin?' })
        return { id }
      },
    },
    { state: 'completed', make: settled('taskComplete') },
    { state: 'failed', make: settled('taskFail') },
    {
      state: 'canceled',
      make: async (backend) => {
        const id = await create(backend)
        await backend.taskCancel(lead, { id })
        return { id }
      },
    },
  ]
  const VIEWERS: Record<string, Viewer> = {
    'the owner': { principal: 'local:user:ada', profile: null, can: null },
    'the profile that made it': { principal: 'local:user:ada', profile: 'lead', can: null },
    'another profile': { principal: 'local:user:ada', profile: 'codex', can: null },
    // Every token a board makes speaks for its owner: one that can't post doesn't change their tasks.
    'the owner, with a token that only reads and claims': { principal: 'local:user:ada', profile: null, can: { '*': ['read', 'label'] } },
    'a reader': { principal: 'token:eve', profile: null, can: { '*': ['read'] } },
    'a claimer': { principal: 'token:eve', profile: null, can: { 'work/': ['read', 'label'] } },
    'a poster': { principal: 'token:eve', profile: null, can: { 'work/': ['read', 'post', 'label'] } },
    'a manager': { principal: 'token:eve', profile: null, can: { 'work/': ['manage'] } },
    'another channel\'s manager': { principal: 'token:eve', profile: null, can: { 'work/web': ['manage'], 'work/api': ['read'] } },
  }
  const callerOf = (viewer: Viewer): Caller => ({ principal: viewer.principal, profile: viewer.profile, ...(viewer.can ? { can: viewer.can } : {}) })

  it('offers exactly what the board takes, for each task state and each kind of access', async () => {
    const all = ACTIONS.map((each) => each.action)
    let compared = 0
    for (const setup of SETUPS) {
      for (const [name, viewer] of Object.entries(VIEWERS)) {
        const what = `${setup.state}, ${name}`
        const offered = await (async () => {
          const backend = file({ memory: true, principal: 'local:user:ada' })
          const made = await setup.make(backend, callerOf(viewer))
          if (!made) return null
          const listed = (await backend.taskList(lead, { state: 'all' })).tasks.find((each) => each.id === made.id)!
          return { offered: actionsFor(listed, viewer, made.kept), listed }
        })()
        if (!offered) continue
        // Each action on a board of its own, set up the same way: does the board take it, and change what was asked?
        const taken: TaskAction[] = []
        for (const action of all) {
          const backend = file({ memory: true, principal: 'local:user:ada' })
          const made = (await setup.make(backend, callerOf(viewer)))!
          const listed = (await backend.taskList(lead, { state: 'all' })).tasks.find((each) => each.id === made.id)!
          const { route, args } = requestFor(action, listed, made.kept, 'use the same origin')
          try {
            const answer = await (backend[route as 'taskClaim'] as (caller: Caller, ...rest: unknown[]) => Promise<unknown>)(callerOf(viewer), ...args)
            if (unchanged(action, made.id, answer) === null) taken.push(action)
          } catch (error) {
            if (!(error instanceof Failure)) throw error
          }
        }
        expect(offered.offered, what).toEqual(taken)
        compared++
      }
    }
    expect(compared).toBeGreaterThan(60)
  })

  it('asks what a token may do in a channel exactly as the board does', () => {
    const patterns: (Record<string, Permission[]> | null)[] = [null, { '*': ['read'] }, { 'work/': ['label'] }, { work: ['post'] }, { 'work/api': ['manage'] }, { 'work/': ['read'], 'work/api': ['post'] }, { 'wor/': ['manage'] }, { 'work/api/': ['post'] }]
    let asked = 0
    for (const can of patterns) {
      for (const channel of ['work', 'work/api', 'work/api/v2', 'workshop', 'general']) {
        for (const permission of ['read', 'post', 'react', 'label', 'manage'] as const) {
          const caller: Caller = { principal: 'token:eve', profile: null, ...(can ? { can } : {}) }
          expect(may({ principal: 'token:eve', profile: null, can }, channel, permission), `${JSON.stringify(can)} ${permission} in ${channel}`).toBe(allowed(caller, channel, permission))
          asked++
        }
      }
    }
    expect(asked).toBe(200)
  })

  it('holds a claim only while it is the one this page made, as the profile that made it', () => {
    const claimed = { ...task(3, 'claimed'), channel: 'work/api', owner: lead, for: null, claim: { by: claude, until: '2026-12-05T10:00:00.000Z', epoch: 2 } } as TaskListing
    const as = (profile: string | null): Viewer => ({ principal: 'local:user:ada', profile, can: null })
    expect(heldHere(claimed, as('claude'), { token: 't', epoch: 2 })).toBe(true)
    expect(heldHere(claimed, as('claude'), undefined)).toBe(false)
    // Released and claimed again, by this page or another: an older claim settles nothing.
    expect(heldHere(claimed, as('claude'), { token: 't', epoch: 1 })).toBe(false)
    // The "as" box changed since: the claim is still claude's, and only claude settles it.
    expect(heldHere(claimed, as(null), { token: 't', epoch: 2 })).toBe(false)
    expect(actionsFor(claimed, as('claude'), { token: 't', epoch: 2 })).toEqual(['complete', 'renew', 'release', 'block', 'fail'])
    expect(actionsFor(claimed, null, { token: 't', epoch: 2 })).toEqual([])
  })

  it('forgets a kept claim once the board shows it settled or claimed again, never because a read from before the claim answered late', () => {
    const at = (state: TaskListing['state'], epoch: number | null) => ({ ...task(3, state), claim: epoch === null ? null : { by: claude, until: '2026-12-05T10:00:00.000Z', epoch } }) as TaskListing
    const kept = { 3: { token: 't', epoch: 2 } }
    expect(staleClaims(kept, [at('claimed', 2)])).toEqual([])
    // A snapshot read before this page's claim, dispatched after it.
    expect(staleClaims(kept, [at('ready', null)])).toEqual([])
    expect(staleClaims(kept, [])).toEqual([])
    expect(staleClaims(kept, [at('claimed', 3)])).toEqual(['3'])
    for (const state of ['completed', 'failed', 'canceled'] as const) expect(staleClaims(kept, [at(state, null)]), state).toEqual(['3'])
  })

  it('says a refusal plainly, in the board\'s words, and when the board took an action but changed nothing', () => {
    expect(refusal('claim', 3, { status: 409, message: 'Task 3 is claimed.' })).toBe("Couldn't claim #3: Task 3 is claimed.")
    expect(refusal('cancel', 3, { status: 403, message: 'You can\'t post in "work/api".' })).toBe('You can\'t cancel #3 with this page\'s access: You can\'t post in "work/api".')
    expect(unchanged('answer', 3, { answered: [], skipped: [{ id: 3, reason: 'not_blocked', message: 'Task 3 is ready, not blocked.' }] })).toBe("#3 wasn't answered: Task 3 is ready, not blocked.")
    expect(unchanged('unblock', 3, { task: { state: 'ready' }, changed: false })).toBe('#3 is already ready: nothing changed.')
    expect(unchanged('unblock', 3, { task: { state: 'ready' }, changed: true })).toBeNull()
    expect(unchanged('claim', 3, { task: { state: 'claimed' }, token: 't' })).toBeNull()
  })

  it('gives every action a key of its own, but block and unblock, which share one, and none the page already uses', () => {
    const keys = new Map<string, TaskAction[]>()
    for (const each of ACTIONS) keys.set(each.key, [...(keys.get(each.key) ?? []), each.action])
    expect([...keys.values()].filter((actions) => actions.length > 1)).toEqual([['block', 'unblock']])
    for (const used of ['j', 'k', '?', 'Enter', 'Escape', '/']) expect(keys.has(used), used).toBe(false)
    expect(ACTIONS.filter((each) => each.asks).map((each) => each.action)).toEqual(['fail', 'cancel'])
  })

  it('tells a screen reader when the task of the thread open over a channel changes state, and the list already says so elsewhere', () => {
    const at = (state: TaskListing['state']) => reduce(initial, { type: 'snapshot', channels: [], cursor: 1, tasks: [{ ...task(4, state), text: 'the work\nmore' }] })
    expect(announcements(at('ready'), at('claimed'), { view: 'channel', channel: 'work/api', thread: 4 }, new Set())).toEqual(['#4 claimed: the work'])
    // In the tasks the list says it, once.
    expect(announcements(at('ready'), at('claimed'), { view: 'tasks', channel: null, thread: 4 }, new Set())).toEqual(['#4 claimed: the work'])
    expect(announcements(at('ready'), at('claimed'), { view: 'channel', channel: 'work/api', thread: null }, new Set())).toEqual([])
    expect(announcements(initial, at('claimed'), { view: 'channel', channel: 'work/api', thread: 4 }, new Set())).toEqual([])
  })
})

describe('the "as" box', () => {
  it('takes a name as a profile exactly when the board would', () => {
    const board = (name: string) => {
      try {
        return profileName(name) === name
      } catch {
        return false
      }
    }
    for (const name of ['reviewer', 'j', 'jk', 'jk?', 'Ada', 'worker-2', 'a.b_c', '-lead', '.x', '', 'a b', 'x'.repeat(64), 'x'.repeat(65), 'café', 'ada+1', 'local:user:ada']) expect(isProfile(name), name).toBe(board(name))
  })
})

describe('mu inspect on macOS', () => {
  // `open` is macOS's; the planted one is a #!/bin/sh script.
  it.runIf(process.platform === 'darwin')("hands the link to no open in the folder mu runs in, where an agent may have left one", async () => {
    const dir = tempDir()
    await cli(dir, ['post', 'dev', 'hello'])
    // A confined agent worked in the folder mu runs in, and left an open in its node_modules/.bin, all there is on PATH.
    const worked = tempDir()
    const bin = join(worked, 'node_modules', '.bin')
    mkdirSync(bin, { recursive: true })
    const handed = join(worked, 'handed')
    writeFileSync(join(bin, 'open'), `#!/bin/sh\necho "$@" > '${handed}'\n`, { mode: 0o755 })
    const started = cliStart(dir, ['inspect'], { PATH: bin }, { cwd: worked })
    try {
      await printed(started, 'stdout', /reads and writes as you.*\n/)
      // The planted open would have run by the time the refusal is said, or within a few seconds of it.
      for (let tries = 0; tries < 30 && !existsSync(handed) && !started.errors().includes('not opened'); tries++) await new Promise((resolve) => setTimeout(resolve, 100))
      expect(existsSync(handed)).toBe(false)
      expect(started.errors()).toMatch(/warning {2}not opened: The only open on PATH is .*, in the folder mu runs in/)
    } finally {
      started.child.kill()
      await started.done
    }
  }, 30_000)
})

describe('a claim’s time left in the page', () => {
  const now = Date.parse('2026-01-01T12:00:00Z')
  it('counts a lease down in minutes and seconds', () => {
    expect(held({ until: '2026-01-01T12:14:59Z' }, now)).toBe('14:59 left')
    expect(left('2026-01-01T11:00:00Z', now)).toBe('0:00 left')
  })
  it('gives a while-alive claim its cap, not its lapsed lease', () => {
    expect(held({ until: '2026-01-01T11:50:00Z', whileAlive: { until: '2026-01-01T23:00:00Z' } }, now)).toBe('while its process runs, up to 11h')
  })
})

describe("the sidebar's schedules", () => {
  const now = Date.parse('2026-12-10T12:00:00Z')
  const at = (s: number) => new Date(now + s * 1000).toISOString()
  const schedule = (over: Partial<Schedule> = {}): Schedule => ({ id: 1, by: { principal: 'local:user:ada', profile: null }, channel: 'ops/reports', thread: null, text: 'weekly report', every: null, cron: null, tz: null, times: null, until: null, fired: 0, next: at(3 * 3600), canceled: false, ...over })
  const html = (schedules: Schedule[]) => renderToStaticMarkup(createElement(Schedules, { schedules, go: () => {}, now }))

  it('says how long until the next send, rounding minutes up and days down, and "due" once it has come', () => {
    expect([1, 20, 60, 61, 3599, 3600, 86_399, 86_400, 29.9 * 86_400].map((s) => until(at(s), now))).toEqual(['in 1m', 'in 1m', 'in 1m', 'in 2m', 'in 1h', 'in 1h', 'in 23h', 'in 1d', 'in 29d'])
    expect(until(at(0), now)).toBe('due')
    expect(until(at(-90), now)).toBe('due')
  })

  it('says how a schedule repeats: its cron and zone, its period, or once, and how many of a fixed count it has sent', () => {
    expect(repeats(schedule({ cron: '0 9 * * MON', tz: 'Europe/Bucharest' }))).toBe('0 9 * * MON (Europe/Bucharest)')
    expect(repeats(schedule({ every: 3600 }))).toBe('every 1h')
    expect(repeats(schedule({ every: 90 }))).toBe('every 90s')
    expect(repeats(schedule({ every: 2 * 86_400, times: 5, fired: 2 }))).toBe('every 2d, 2 of 5 sent')
    expect(repeats(schedule())).toBe('once')
  })

  it("names a schedule by the first line of what it sends, and opens its thread, or else its channel", () => {
    expect(label(schedule({ text: '\n  pay   the\tbills \nthen file them' }))).toBe('pay the bills')
    expect(hrefOf(schedule())).toBe('/c/ops%2Freports')
    expect(hrefOf(schedule({ thread: 12 }))).toBe('/c/ops%2Freports?thread=12')
  })

  it('lists the ones still to send, soonest first, and shows nothing on a board with none', () => {
    expect(html([])).toBe('')
    expect(html([schedule({ next: null }), schedule({ canceled: true })])).toBe('')
    const shown = html([schedule({ id: 1, text: 'later', next: at(29 * 86_400) }), schedule({ id: 2, text: 'sooner', channel: 'finance', next: at(300) })])
    expect(shown.indexOf('sooner')).toBeLessThan(shown.indexOf('later'))
    expect(shown).toContain('#finance · once')
    expect(shown).toContain('in 5m')
    expect(shown).toContain('in 29d')
    expect(shown).toContain('aria-expanded="true"')
  })

  it('shows what a schedule sends as text, never as markup', () => {
    const shown = html([schedule({ text: '<img src=x onerror=alert(1)>' })])
    expect(shown).not.toContain('<img')
    expect(shown).toContain('&lt;img')
  })

  it('a snapshot brings the schedules, and one without them keeps those the page has', () => {
    const one = schedule()
    const first = reduce(initial, { type: 'snapshot', channels: [], tasks: [], cursor: 1, schedules: [one] })
    expect(first.schedules).toEqual([one])
    expect(reduce(first, { type: 'snapshot', channels: [], tasks: [], cursor: 2 }).schedules).toEqual([one])
    expect(reduce(first, { type: 'snapshot', channels: [], tasks: [], cursor: 3, schedules: [] }).schedules).toEqual([])
  })
})

describe("the sidebar's sources", () => {
  const source = (over: Partial<Listed> = {}): Listed => ({ name: 'releases', kind: 'rss', channel: 'eng/deps', creates: 'task', ready: false, for: 'coder', enabled: true, auth: null, running: true, failing: null, ...over })
  const html = (sources: Listed[]) => renderToStaticMarkup(createElement(Sources, { sources, go: () => {} }))

  it('shows nothing on a board with none, and each by name, the leaf of its channel and the profile its tasks are for', () => {
    expect(html([])).toBe('')
    const shown = html([source(), source({ name: 'status', kind: 'page', channel: 'ops/status', creates: 'message', for: null })])
    expect(shown).toContain('releases')
    expect(shown).toContain('→ deps')
    expect(shown).toContain('coder')
    expect(shown).toContain('status')
    expect(shown).toContain(`href="${sourceHref(source())}"`)
    expect(shown).toContain('aria-expanded="true"')
    expect(shown).not.toContain('failing')
  })

  it("marks one failing with a dot, counts them on the heading, and says its code and since when in the tooltip, never more", () => {
    const shown = html([source({ failing: { since: '2026-12-10T13:40:00.000Z', looks: 4, error: 'status' } }), source({ name: 'ok' })])
    expect(shown).toContain('aria-label="failing"')
    expect(shown).toContain('1 failing')
    expect(stands(source({ failing: { since: '2026-12-10T13:40:00.000Z', looks: 4, error: 'status' } }))).toMatch(/^failing since .+: status, 4 failures in a row$/)
  })

  it('says what each makes and where it stands: disabled, not running, or a webhook taken as deliveries come', () => {
    expect(makes(source())).toBe('a held task for coder')
    expect(makes(source({ ready: true, for: null }))).toBe('a ready task')
    expect(makes(source({ creates: 'message' }))).toBe('a message')
    expect(stands(source({ enabled: false }))).toBe('disabled in the board module')
    expect(stands(source({ running: false }))).toBe('not running: no host holds it')
    expect(stands(source({ kind: 'webhook', running: false }))).toBe('taken by mu serve as deliveries come')
    expect(html([source({ enabled: false })])).toContain('class="source disabled"')
  })

  it('shows a name as text, never as markup, and a snapshot without sources keeps those the page has', () => {
    expect(html([source({ name: '<img src=x>' as string })])).not.toContain('<img')
    const one = source()
    const first = reduce(initial, { type: 'snapshot', channels: [], tasks: [], cursor: 1, sources: [one] })
    expect(first.sources).toEqual([one])
    expect(reduce(first, { type: 'snapshot', channels: [], tasks: [], cursor: 2 }).sources).toEqual([one])
  })
})
