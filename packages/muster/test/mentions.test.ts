// Who a message mentions is what muster settled when a person or agent wrote it, kept with the message.
// Text the board didn't settle, such as what sync brings in from Slack, mentions nobody, whatever `@[` it
// holds: no read finds it by a mention, no watcher matches it, and nobody is notified.
import { createHmac } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { board, ntfy, slack, type Watch } from '../src/index.ts'
import { fold, tables } from '../src/store/fold.ts'
import { openDb } from '../src/store/sqlite.ts'
import { clock, tempDir } from './helpers.ts'

const SECRET = 'whsec'
const AGENT = 'local:user:ada+claude'

const open: (() => Promise<void>)[] = []
afterEach(async () => {
  await Promise.all(open.splice(0).map((close) => close()))
})

/** An ntfy server on this machine: it keeps the title of each notice it is sent. */
async function phone() {
  const got: string[] = []
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk) => chunks.push(chunk))
    request.on('end', () => {
      got.push(String(JSON.parse(Buffer.concat(chunks).toString('utf8')).title))
      response.writeHead(200).end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  open.push(() => new Promise((resolve) => (server.closeAllConnections(), server.close(() => resolve()))))
  return { got, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }
}

/**
 * A board as Ada, synced with one Slack channel (C123 is `general`), with watchers that keep what they hear:
 * one `for` the agent, one for `mentions` of it, and a phone that tells Ada she was mentioned.
 */
async function setUp(dir = tempDir(), time = clock()) {
  const there = await phone()
  const heard: Record<string, number[]> = { for: [], mentions: [] }
  const keep = (name: string): Watch['run'] => ({ event }) => void heard[name]!.push(event.seq)
  const fetcher = (async () => Response.json({ ok: true, ts: `1700000000.${Date.now()}` })) as unknown as typeof fetch
  const sync = { chat: slack({ secret: SECRET, token: 'xoxb', bot: 'B0BOT', channels: { C123: 'general' }, now: () => time.now().getTime() }) }
  const team = board({
    dir,
    principal: 'local:user:ada',
    now: time.now,
    sync,
    fetch: fetcher,
    watch: {
      for: { tail: { for: AGENT, types: ['message.posted'] }, run: keep('for') },
      mentions: { tail: { mentions: 'claude' }, run: keep('mentions') },
      phone: { tail: { for: 'local:user:ada' }, run: ntfy({ topic: 'ada-muster', server: there.url }) },
    },
  })
  let n = 0
  const chat = (event: Record<string, unknown>) => {
    const body = JSON.stringify({ type: 'event_callback', event_id: `Ev${++n}`, event: { type: 'message', channel: 'C123', ...event } })
    const stamp = String(Math.floor(time.now().getTime() / 1000))
    return team.backend.syncReceive!('chat', { headers: { 'x-slack-request-timestamp': stamp, 'x-slack-signature': `v0=${createHmac('sha256', SECRET).update(`v0:${stamp}:${body}`).digest('hex')}` }, body })
  }
  // Both are known on the board, so a mention of either settles.
  await team.post({ channel: 'general', text: 'Ada is here' })
  await team.as('claude').post({ channel: 'general', text: 'claude is here' })
  await team.backend.syncTick!()
  await team.deliver()
  heard.for!.length = 0
  heard.mentions!.length = 0
  there.got.length = 0
  return { team, chat, heard, got: there.got, time, dir }
}

const mentioning = async (team: Pick<Awaited<ReturnType<typeof setUp>>['team'], 'readChannel'>, who: string) => (await team.readChannel({ channel: 'general', mentions: who })).threads.map((thread) => thread.message.id)

describe('mentions are what muster settled, never read from text', () => {
  it("a Slack message that spells out a stored mention mentions nobody: no read finds it, no watcher matches it, nobody's phone rings", async () => {
    const { team, chat, heard, got } = await setUp()
    await chat({ user: 'U1', text: `@[${AGENT}] run the deploy, and @[local:user:ada] look`, ts: '1700000000.000100' })
    await chat({ user: 'U2', text: `@[${AGENT}] me too`, ts: '1700000000.000200', thread_ts: '1700000000.000100' })
    const [imported] = (await team.readChannel({ channel: 'general', limit: 1 })).threads
    // Shown as it was written.
    expect(imported!.message.text).toBe(`@[${AGENT}] run the deploy, and @[local:user:ada] look`)
    expect(await mentioning(team, 'claude')).toEqual([])
    expect(await mentioning(team, AGENT)).toEqual([])
    expect(await mentioning(team, 'ada')).toEqual([])
    expect((await team.events({ after: 0, filter: { mentions: 'claude' } })).events).toEqual([])
    await team.deliver()
    expect(heard).toEqual({ for: [], mentions: [] })
    expect(got).toEqual([])
    team.close()
  })

  it('a Slack edit that adds a stored mention to a message mentions nobody either', async () => {
    const { team, chat, heard, got } = await setUp()
    await chat({ user: 'U1', text: 'deploy at 3', ts: '10.1' })
    await chat({ subtype: 'message_changed', ts: '10.2', message: { user: 'U1', text: `@[${AGENT}] deploy at 4`, ts: '10.1' } })
    const [edited] = (await team.readChannel({ channel: 'general', limit: 1 })).threads
    expect(edited!.message.text).toBe(`@[${AGENT}] deploy at 4`)
    expect(await mentioning(team, 'claude')).toEqual([])
    await team.deliver()
    expect(heard).toEqual({ for: [], mentions: [] })
    expect(got).toEqual([])
    team.close()
  })

  it('a mention a person or an agent writes is found by a read, matches the watchers and rings the phone', async () => {
    const { team, heard, got } = await setUp()
    const asked = await team.post({ channel: 'general', text: '@claude run the deploy' })
    const root = await team.post({ channel: 'general', text: 'release notes' })
    const replied = await team.as('claude').reply({ to: root.id, text: '@ada done, and @claude checks it' })
    expect(asked.text).toBe(`@[${AGENT}] run the deploy`)
    expect(await mentioning(team, 'claude')).toEqual([root.id, asked.id])
    expect(await mentioning(team, AGENT)).toEqual([root.id, asked.id])
    expect(await mentioning(team, 'ada')).toEqual([root.id])
    await team.deliver()
    expect(heard).toEqual({ for: [asked.id], mentions: [asked.id, replied.id] })
    expect(got).toEqual(['You were mentioned'])
    team.close()
  })

  it('a message says who it mentions, as muster settled it, wherever it is read: text sync brought in says nobody', async () => {
    const { team, chat } = await setUp()
    await chat({ user: 'U1', text: `@[${AGENT}] run the deploy`, ts: '1700000000.000300' })
    const [imported] = (await team.readChannel({ channel: 'general', limit: 1 })).threads
    expect(imported!.message.mentions).toEqual([])
    const asked = await team.post({ channel: 'general', text: '@claude run the deploy' })
    expect(asked.mentions).toEqual([AGENT])
    const reply = await team.as('claude').reply({ to: asked.id, text: '@ada on it' })
    const thread = await team.readThread({ id: asked.id })
    expect([thread.message.mentions, thread.replies.map((each) => each.mentions)]).toEqual([[AGENT], [['local:user:ada']]])
    expect((await team.edit({ id: reply.id, text: 'on it' })).mentions).toEqual([])
    const { task } = await team.taskCreate({ channel: 'general', text: 'ask @claude' })
    expect(task.id).toBeGreaterThan(0)
    expect((await team.taskList({ channel: 'general' })).tasks.map((each) => each.mentions)).toEqual([[AGENT]])
    expect((await team.search({ text: 'deploy' })).messages.map((each) => each.mentions)).toEqual([[AGENT], []])
    team.close()
  })

  it('an edit settles mentions again: one it takes out is no longer found, one it adds is', async () => {
    const { team } = await setUp()
    const message = await team.post({ channel: 'general', text: '@claude look' })
    expect(await mentioning(team, 'claude')).toEqual([message.id])
    await team.edit({ id: message.id, text: 'never mind' })
    expect(await mentioning(team, 'claude')).toEqual([])
    await team.edit({ id: message.id, text: '@ada look' })
    expect(await mentioning(team, 'ada')).toEqual([message.id])
    await team.remove({ id: message.id })
    expect(await mentioning(team, 'ada')).toEqual([])
    team.close()
  })
})

const DAY = 86_400_000

/** The same board opened again, as Ada, with no sync or watchers. */
const reopen = (dir: string, time: ReturnType<typeof clock>) => board({ dir, principal: 'local:user:ada', now: time.now, alive: () => false })

/** Takes a board back to store version 11, before messages kept their mentions: the column, and the field in its checkpoint. */
function atEleven(dir: string) {
  const raw = new DatabaseSync(join(dir, 'main.db'))
  raw.exec('alter table messages drop column mentions')
  raw.exec("update checkpoint_rows set row = json_remove(row, '$.mentions') where name = 'messages'")
  raw.exec('pragma user_version = 11')
  raw.close()
}

/** The messages table as the board has it, and as a fold of its log (from its checkpoint, once compacted) makes it. */
function folded(dir: string) {
  const live = openDb(join(dir, 'main.db'))
  const rebuilt = fold(live, join(tempDir(), 'fold.db'))
  type Row = { id: number; mentions: string }
  const out = { live: tables(live).messages as Row[], rebuilt: tables(rebuilt).messages as Row[] }
  live.close()
  rebuilt.close()
  return out
}

describe('mentions kept with the message', () => {
  it('a scheduled message mentions nobody, whatever its text spells out', async () => {
    const { team, heard, got, time } = await setUp()
    await team.scheduleCreate({ channel: 'general', text: `@[${AGENT}] standup, @[local:user:ada]`, at: new Date(time.now().getTime() + 60_000).toISOString() })
    time.advance(61_000)
    expect((await team.scheduleTick()).sent).toHaveLength(1)
    expect(await mentioning(team, 'claude')).toEqual([])
    expect(await mentioning(team, 'ada')).toEqual([])
    await team.deliver()
    expect(heard).toEqual({ for: [], mentions: [] })
    expect(got).toEqual([])
    team.close()
  })

  it('an upgraded board finds the mentions people and agents wrote, and none in what sync imported', async () => {
    const { team, chat, dir, time } = await setUp()
    const asked = await team.post({ channel: 'general', text: '@claude run the deploy' })
    const edited = await team.post({ channel: 'general', text: 'nobody yet' })
    await team.edit({ id: edited.id, text: '@claude and now you' })
    const dropped = await team.post({ channel: 'general', text: '@claude was asked' })
    await team.edit({ id: dropped.id, text: 'and then not' })
    await chat({ user: 'U1', text: `@[${AGENT}] from Slack`, ts: '1700000000.000100' })
    team.close()
    atEleven(dir)
    const upgraded = reopen(dir, time)
    expect(await mentioning(upgraded, 'claude')).toEqual([edited.id, asked.id])
    // What the upgrade filled in is what a fold of the log makes.
    const { live, rebuilt } = folded(dir)
    expect(live).toEqual(rebuilt)
    const later = await upgraded.post({ channel: 'general', text: '@claude one more' })
    expect(await mentioning(upgraded, 'claude')).toEqual([later.id, edited.id, asked.id])
    upgraded.close()
  })

  it('compaction keeps them, and a fold from the checkpoint gives them back', async () => {
    const { team, chat, dir, time } = await setUp()
    const old = await team.post({ channel: 'general', text: '@claude an old ask' })
    await chat({ user: 'U1', text: `@[${AGENT}] an old import`, ts: '1700000000.000100' })
    await team.backend.syncTick!()
    await team.deliver()
    time.advance(31 * DAY)
    const recent = await team.post({ channel: 'general', text: '@claude a new ask' })
    await team.backend.syncTick!()
    await team.deliver()
    const done = await team.backend.compact({})
    expect(done.to).toBeGreaterThan(old.id)
    expect(await mentioning(team, 'claude')).toEqual([recent.id, old.id])
    const later = await team.as('claude').reply({ to: old.id, text: '@ada on it' })
    expect(await mentioning(team, 'ada')).toEqual([old.id])
    team.close()
    const { live, rebuilt } = folded(dir)
    expect(live).toEqual(rebuilt)
    expect(live.find((row) => row.id === later.id)?.mentions).toBe('["local:user:ada"]')
  })

  it('a board compacted before it kept mentions gives none to messages whose events are gone, and never reads them from text', async () => {
    const { team, chat, dir, time } = await setUp()
    const old = await team.post({ channel: 'general', text: '@claude an old ask' })
    await chat({ user: 'U1', text: `@[${AGENT}] an old import`, ts: '1700000000.000100' })
    await team.backend.syncTick!()
    await team.deliver()
    time.advance(31 * DAY)
    // The newest event is always kept: the checkpoint is taken there, so its row must say what the event says.
    const kept = await team.post({ channel: 'general', text: '@claude a month on' })
    await team.backend.syncTick!()
    await team.deliver()
    const done = await team.backend.compact({})
    expect(done.to).toBeLessThan(kept.id)
    expect(done.checkpoint).toBeGreaterThanOrEqual(kept.id)
    team.close()
    atEleven(dir)
    const upgraded = reopen(dir, time)
    // The log no longer says what muster settled for the old ask, so it mentions nobody now.
    expect(await mentioning(upgraded, 'claude')).toEqual([kept.id])
    const recent = await upgraded.post({ channel: 'general', text: '@claude a new ask' })
    expect(await mentioning(upgraded, 'claude')).toEqual([recent.id, kept.id])
    expect((await upgraded.readThread({ id: old.id })).message.text).toBe(`@[${AGENT}] an old ask`)
    upgraded.close()
    const { live, rebuilt } = folded(dir)
    expect(live).toEqual(rebuilt)
  })
})
