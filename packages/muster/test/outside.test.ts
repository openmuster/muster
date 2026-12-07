import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { board, file, github, type BoardEvent } from '../src/index.ts'
import { COMPACTED, outsideAuthor, outsideAuthors } from '../src/runner/outside.ts'
import { clock, tempDir } from './helpers.ts'

/** An event as the board's log keeps it, by whoever and with whatever data the case needs. */
const event = (type: string, principal: string, data: Record<string, unknown>, profile: string | null = null): BoardEvent => ({ seq: 3, at: '2026-12-04T00:00:00.000Z', type, by: { principal, profile }, channel: 'web/issues', thread: 1, data })
const fromGithub = { origin: { key: 'gh', external: 'acme/web#7', thread: 'acme/web#7', place: 'acme/web|issues' } }

describe('outsideAuthor', () => {
  it('reads the mark the board wrote: the author of a message or an edit from sync or an inbound webhook, and no one else', () => {
    const marked = (type: string, principal: string, untrusted: unknown, data: Record<string, unknown> = {}) => event(type, principal, { untrusted, ...data })
    expect(outsideAuthor(marked('message.posted', 'gh:user:nico', { via: 'sync', source: 'gh', author: 'nico' }))).toBe('gh:user:nico')
    // A platform that doesn't say who wrote it: the sync itself is the author.
    expect(outsideAuthor(marked('message.posted', 'gh', { via: 'sync', source: 'gh' }))).toBe('gh')
    expect(outsideAuthor(marked('message.posted', 'inbound:alerts', { via: 'inbound', source: 'alerts' }))).toBe('inbound:alerts')
    // An edit sync applied to a message the board wrote, and one an inbound webhook made.
    expect(outsideAuthor(marked('message.edited', 'gh:user:nico', { via: 'sync', source: 'gh', author: 'nico' }))).toBe('gh:user:nico')
    expect(outsideAuthor(marked('message.edited', 'inbound:alerts', { via: 'inbound', source: 'alerts' }))).toBe('inbound:alerts')
    // Words written on the board carry no mark, whatever their principal looks like.
    expect(outsideAuthor(marked('message.posted', 'local:user:ada', null))).toBeUndefined()
    expect(outsideAuthor(marked('message.posted', 'inbound:alerts', null))).toBeUndefined()
    expect(outsideAuthor(marked('message.deleted', 'gh:user:nico', { via: 'sync', source: 'gh' }, { id: 2 }))).toBeUndefined()
    expect(outsideAuthor(marked('labels.changed', 'gh:user:nico', { via: 'sync', source: 'gh' }, { id: 1 }))).toBeUndefined()
  })

  it('names the sync itself for an edit that came with no author, not the principal sync wrote it under', () => {
    // Sync writes such an edit under `gh:user:` plus whatever the author was (nothing, or empty): the mark is the accurate record.
    expect(outsideAuthor(event('message.edited', 'gh:user:', { untrusted: { via: 'sync', source: 'gh' }, origin: { key: 'gh' } }))).toBe('gh')
  })

  it('reads an event from before the board marked words, by its origin and its principal', () => {
    expect(outsideAuthor(event('message.posted', 'gh:user:nico', fromGithub))).toBe('gh:user:nico')
    expect(outsideAuthor(event('message.posted', 'gh', fromGithub))).toBe('gh')
    expect(outsideAuthor(event('message.edited', 'gh:user:nico', { origin: { key: 'gh' } }))).toBe('gh:user:nico')
    expect(outsideAuthor(event('message.posted', 'inbound:alerts', { labels: { source: 'alerts' } }))).toBe('inbound:alerts')
    // A principal that only starts so, with a profile, is someone on the board.
    expect(outsideAuthor(event('message.posted', 'inbound:alerts', {}, 'x'))).toBeUndefined()
    expect(outsideAuthor(event('message.posted', 'gh:user:nico', {}))).toBeUndefined()
    expect(outsideAuthor(event('message.posted', 'local:user:ada', {}))).toBeUndefined()
    expect(outsideAuthor(event('message.posted', 'inboundx', {}))).toBeUndefined()
    expect(outsideAuthor(event('task.created', 'inbound:alerts', { id: 1 }))).toBeUndefined()
  })
})

describe('outsideAuthors', () => {
  const SECRET = 'whsec'
  const sign = (body: string) => createHmac('sha256', SECRET).update(body).digest('hex')

  it("names everyone sync brought text from into a thread, once each, in the order they first wrote, and nothing from another thread", async () => {
    const backend = file({ memory: true, principal: 'local:user:ada', sync: { gh: github({ secret: SECRET, token: 'ghs_token', bot: 'muster[bot]', repos: { 'acme/web': 'web/issues' } }) } })
    const team = board({ backend })
    let delivery = 0
    const gh = (kind: string, payload: unknown) => {
      const body = JSON.stringify(payload)
      return backend.syncReceive('gh', { headers: { 'x-github-event': kind, 'x-github-delivery': `d-${++delivery}`, 'x-hub-signature-256': `sha256=${sign(body)}` }, body })
    }
    const repository = { full_name: 'acme/web' }
    const issue = (number: number, body = 'Steps: ...') => ({ number, title: 'Login redirects', body })
    await gh('issues', { action: 'opened', issue: issue(7), repository, sender: { login: 'nico' } })
    const root = (await team.readChannel({ channel: 'web/issues' })).threads[0]!.message
    await team.reply({ to: root.id, text: 'on it' })
    await gh('issue_comment', { action: 'created', issue: issue(7), comment: { id: 501, body: 'and the logout too' }, repository, sender: { login: 'maya' } })
    await gh('issue_comment', { action: 'created', issue: issue(7), comment: { id: 502, body: 'please' }, repository, sender: { login: 'nico' } })
    await gh('issues', { action: 'opened', issue: issue(8), repository, sender: { login: 'mallory' } })
    expect(await outsideAuthors(team, root.id)).toEqual(['gh:user:nico', 'gh:user:maya'])
    // A thread the board started and only the board wrote in has none.
    const local = await team.post({ channel: 'web/issues', text: 'kept here' })
    await team.reply({ to: local.id, text: 'still here' })
    expect(await outsideAuthors(team, local.id)).toEqual([])
    backend.close()
  })

  it('reads a thread longer than a page to its end', async () => {
    // Mirrored, the board's thread becomes issue 9001: a comment on it comes back into this thread.
    const backend = file({ memory: true, principal: 'local:user:ada', sync: { gh: github({ secret: SECRET, token: 'ghs_token', bot: 'muster[bot]', repos: { 'acme/web': { issues: 'web/issues', mirror: true } } }) }, fetch: (async () => Response.json({ id: 9001, number: 9001 }, { status: 201 })) as typeof fetch })
    const team = board({ backend })
    await backend.syncTick()
    const root = await team.post({ channel: 'web/issues', text: 'a busy thread' })
    await backend.syncTick()
    for (let i = 0; i < 520; i++) await team.reply({ to: root.id, text: `note ${i}`, noSync: true })
    const body = JSON.stringify({ action: 'created', issue: { number: 9001, title: 'a busy thread', body: '' }, comment: { id: 77, body: 'late word' }, repository: { full_name: 'acme/web' }, sender: { login: 'nico' } })
    await backend.syncReceive('gh', { headers: { 'x-github-event': 'issue_comment', 'x-github-delivery': 'late', 'x-hub-signature-256': `sha256=${sign(body)}` }, body })
    // The comment came in, after more than a page of the thread's own writing.
    const written = (await team.events({ after: root.id - 1, filter: { re: root.id, types: ['message.posted'] }, limit: 1000 })).events
    expect([written.length, written.at(-1)!.by.principal]).toEqual([522, 'gh:user:nico'])
    expect(await outsideAuthors(team, root.id)).toEqual(['gh:user:nico'])
    backend.close()
  })

  it('takes a thread whose start compaction removed as outside text: who wrote what is gone is unknown', async () => {
    const time = clock()
    const team = board({ dir: tempDir(), now: time.now, alive: () => false, principal: 'local:user:ada' })
    // Thread 1 is read from 0, which the board never refuses; thread 2 from 1, below the floor once it is compacted.
    const [first, later] = [await team.post({ channel: 'work', text: 'old' }), await team.post({ channel: 'work', text: 'older still' })]
    await team.reply({ to: later.id, text: 'a reply' })
    expect([first.id, later.id, await outsideAuthors(team, first.id), await outsideAuthors(team, later.id)]).toEqual([1, 2, [], []])
    time.advance(31 * 86_400_000)
    const today = await team.post({ channel: 'work', text: 'a month on' })
    expect((await team.backend.compact({})).floor).toBeGreaterThan(later.id)
    expect(await outsideAuthors(team, first.id)).toEqual([COMPACTED])
    expect(await outsideAuthors(team, later.id)).toEqual([COMPACTED])
    // A thread made after the floor is read whole.
    expect(await outsideAuthors(team, today.id)).toEqual([])
    team.close()
  })

  it("names a compacted thread's remaining outside authors after the label", async () => {
    const time = clock()
    const backend = file({ memory: true, now: time.now, alive: () => false, principal: 'local:user:ada', sync: { gh: github({ secret: SECRET, token: 'ghs_token', bot: 'muster[bot]', repos: { 'acme/web': 'web/issues' } }) } })
    const team = board({ backend })
    let delivery = 0
    const gh = (kind: string, payload: unknown) => {
      const body = JSON.stringify(payload)
      return backend.syncReceive('gh', { headers: { 'x-github-event': kind, 'x-github-delivery': `d-${++delivery}`, 'x-hub-signature-256': `sha256=${sign(body)}` }, body })
    }
    const issue = (number: number) => ({ number, title: 'Login redirects', body: 'Steps: ...' })
    const repository = { full_name: 'acme/web' }
    // Issue 7's thread starts at the log's first event, which is read from 0; issue 8's is read from an event below the floor.
    await gh('issues', { action: 'opened', issue: issue(7), repository, sender: { login: 'maya' } })
    await gh('issues', { action: 'opened', issue: issue(8), repository, sender: { login: 'maya' } })
    const roots = (await team.readChannel({ channel: 'web/issues' })).threads.map((thread) => thread.message.id).sort((a, b) => a - b)
    // A month on, sync brings in a reply to each; compaction removes the threads' starts and keeps the replies.
    time.advance(31 * 86_400_000)
    await gh('issue_comment', { action: 'created', issue: issue(7), comment: { id: 501, body: 'still broken' }, repository, sender: { login: 'nico' } })
    await gh('issue_comment', { action: 'created', issue: issue(8), comment: { id: 502, body: 'same here' }, repository, sender: { login: 'rhea' } })
    expect((await backend.compact({})).floor).toBeGreaterThanOrEqual(roots[1]!)
    expect(await Promise.all(roots.map((root) => outsideAuthors(team, root)))).toEqual([[COMPACTED, 'gh:user:nico'], [COMPACTED, 'gh:user:rhea']])
    backend.close()
  })
})
