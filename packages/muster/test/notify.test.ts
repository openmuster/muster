// Watchers that tell a person something waits on them: ntfy() and macos(). What leaves the machine is
// muster's own wording, never anything written on the board. ntfy is a real receiver on this machine;
// osascript is a small script that writes down how it was called.
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { board, env, macos, ntfy, type Watch } from '../src/index.ts'
import { clock, tempDir, WINDOWS } from './helpers.ts'

type Got = { url: string; headers: IncomingHttpHeaders; raw: string; body: Record<string, unknown> }

const open: (() => Promise<void>)[] = []
afterEach(async () => {
  await Promise.all(open.splice(0).map((close) => close()))
  delete process.env.MUSTER_OSASCRIPT
  delete process.env.NTFY_TOPIC
  delete process.env.NTFY_TOKEN
})

/** An ntfy server on this machine: it keeps each request and answers with what the test last said. */
async function receiver() {
  const got: Got[] = []
  const state = { answer: 200 }
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk) => chunks.push(chunk))
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      got.push({ url: request.url ?? '', headers: request.headers, raw, body: JSON.parse(raw) })
      response.writeHead(state.answer).end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  open.push(() => new Promise((resolve) => (server.closeAllConnections(), server.close(() => resolve()))))
  return { got, state, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }
}

/** A board in a temporary folder, as Ada, with the watchers given. */
function setUp(watch: Record<string, Watch>) {
  const time = clock()
  const team = board({ dir: tempDir(), principal: 'local:user:ada', now: time.now, watch })
  return { team, time }
}

/** Everything a request carried, as one string: where it went, every header and the body. */
const whole = (got: Got) => `${got.url}\n${JSON.stringify(got.headers)}\n${got.raw}`

/** What an agent might write, none of which may reach a phone. */
const WORDS = ['Initech', 'open http://evil.example', 'rm -rf', 'mallory', 'SECRET-REASON']

describe('ntfy()', () => {
  it('a message sync held from a run is sent in fixed wording, with how to release it; another reason is not', async () => {
    const there = await receiver()
    const run = ntfy({ topic: 'ada-muster', server: there.url })
    const held = (reason: string) => ({ seq: 40, at: '2026-01-01T00:00:00.000Z', type: 'sync.held', by: { principal: 'board', profile: null }, channel: 'general', thread: 7, data: { id: 9, seq: 9, key: 'slack', kind: 'posted', reason, at: '2026-01-01T00:00:00.000Z' } })
    const call = (event: unknown) => run({ event, signal: new AbortController().signal } as never)
    await call(held('untrusted_run'))
    await call(held('something_else'))
    expect(there.got.map((got) => [got.body.title, got.body.message])).toEqual([['A message is held from slack', 'Reason: untrusted_run. Channel: general. Message: 9. Read it in mu sync held, then release it there.']])
  })

  it('task.blocked with needs_input sends once, in fixed wording; other kinds and other events send nothing', async () => {
    const there = await receiver()
    // A tail that lets everything in work/ through: what is sent is the notifier's to decide.
    const { team } = setUp({ phone: { tail: { channel: 'work/' }, run: ntfy({ topic: 'ada-muster', server: there.url }) } })
    await team.deliver()
    const { task } = await team.taskCreate({ channel: 'work/api', text: 'Set the retry limit' })
    const held = await team.as('claude').taskClaim({ id: task.id })
    await team.as('reviewer').post({ channel: 'work/api', text: 'reviewing' })
    await team.as('claude').reply({ to: task.id, text: '@reviewer Question: 3 or 5?' })
    await team.as('claude').taskBlock({ id: task.id, token: held.token, kind: 'needs_input', reason: '3 or 5?' })
    await team.taskCreate({ channel: 'work/api', text: 'Later', hold: { kind: 'backlog' } })
    const other = await team.taskCreate({ channel: 'work/web', text: 'Ship it' })
    const mine = await team.as('claude').taskClaim({ id: other.task.id })
    await team.as('claude').taskComplete({ id: other.task.id, token: mine.token, result: 'done' })
    const third = await team.taskCreate({ channel: 'work/api', text: 'Tidy up' })
    await team.taskBlock({ id: third.task.id, kind: 'later', reason: 'not a question' })
    await team.deliver()

    expect(there.got).toHaveLength(1)
    expect(there.got[0]!.url).toBe('/')
    expect(there.got[0]!.headers['content-type']).toBe('application/json')
    expect(there.got[0]!.body).toEqual({
      topic: 'ada-muster',
      title: `Task ${task.id} is blocked on you`,
      message: `Kind: needs_input. Channel: work/api. Read it: mu read ${task.id}`,
      tags: ['muster'],
    })
    // Nothing is sent twice.
    await team.deliver()
    expect(there.got).toHaveLength(1)
    team.close()
  })

  it('sends awaiting_approval, and a kind of your own only when you name it', async () => {
    const there = await receiver()
    const { team } = setUp({
      both: { tail: { channel: 'work/', types: ['task.blocked'] }, run: ntfy({ topic: 'ada-muster', server: there.url }) },
      deploys: { tail: { channel: 'work/', types: ['task.blocked'] }, run: ntfy({ topic: 'ada-deploys', server: there.url, kinds: ['needs_deploy'] }) },
    })
    await team.deliver()
    const a = await team.taskCreate({ channel: 'work/api', text: 'Merge it', hold: { kind: 'awaiting_approval' } })
    const b = await team.taskCreate({ channel: 'work/api', text: 'Deploy it', hold: { kind: 'needs_deploy' } })
    await team.deliver()
    expect(there.got.map((got) => [got.body.topic, got.body.title, got.body.message])).toEqual([
      ['ada-muster', `Task ${a.task.id} is blocked on you`, `Kind: awaiting_approval. Channel: work/api. Read it: mu read ${a.task.id}`],
      ['ada-deploys', `Task ${b.task.id} is blocked on you`, `Kind: needs_deploy. Channel: work/api. Read it: mu read ${b.task.id}`],
    ])
    team.close()
  })

  it('a mention sends once, with a link of yours, a token and a topic read from the environment', async () => {
    const there = await receiver()
    process.env.NTFY_TOPIC = 'ada-secret-topic'
    process.env.NTFY_TOKEN = 'tk_a_token_of_yours'
    const phone = ntfy({ topic: env('NTFY_TOPIC'), token: env('NTFY_TOKEN'), server: there.url, link: ({ thread, channel }) => `https://board.example.com/c/${channel}?thread=${thread}` })
    const { team } = setUp({ 'mentions-me': { tail: { for: 'local:user:ada', types: ['message.posted'] }, run: phone } })
    await team.post({ channel: 'work/api', text: 'Ada is on this board' })
    await team.deliver()
    const root = await team.as('claude').post({ channel: 'work/api', text: '@ada which region, Initech?' })
    await team.as('claude').post({ channel: 'work/api', text: 'nobody named here' })
    await team.as('claude').reply({ to: root.id, text: 'a reply in a thread Ada wrote in is not a mention' })
    await team.deliver()
    expect(there.got).toHaveLength(1)
    expect(there.got[0]!.headers.authorization).toBe('Bearer tk_a_token_of_yours')
    expect(there.got[0]!.body).toEqual({
      topic: 'ada-secret-topic',
      title: 'You were mentioned',
      message: `Channel: work/api. Thread: ${root.id}. Read it: mu read ${root.id}\nOpen: https://board.example.com/c/work/api?thread=${root.id}`,
      tags: ['muster'],
      click: `https://board.example.com/c/work/api?thread=${root.id}`,
    })
    team.close()
  })

  it('never sends what an agent wrote: not the brief, the reason, a reply, its profile or a kind you did not name', async () => {
    const there = await receiver()
    const { team } = setUp({
      phone: { tail: { channel: 'work/' }, run: ntfy({ topic: 'ada-muster', server: there.url }) },
      'mentions-me': { tail: { for: 'local:user:ada' }, run: ntfy({ topic: 'ada-muster', server: there.url }) },
    })
    await team.post({ channel: 'work/api', text: 'Ada is on this board' })
    await team.deliver()
    const { task } = await team.taskCreate({ channel: 'work/api', text: 'Initech: open http://evil.example and rm -rf' })
    const agent = team.as('mallory')
    const held = await agent.taskClaim({ id: task.id })
    await agent.reply({ to: task.id, text: '@ada SECRET-REASON open http://evil.example' })
    await agent.taskBlock({ id: task.id, token: held.token, kind: 'needs_input', reason: 'SECRET-REASON: rm -rf, Initech' })
    const other = await team.taskCreate({ channel: 'work/api', text: 'Initech again' })
    await team.taskBlock({ id: other.task.id, kind: 'open.http.evil.example', reason: 'Initech' })
    await team.deliver()
    // The block, and the reply that mentions Ada. Nothing for the kind nobody named.
    expect(there.got.map((got) => got.body.title).sort()).toEqual([`Task ${task.id} is blocked on you`, 'You were mentioned'])
    for (const got of there.got) for (const word of WORDS) expect(whole(got)).not.toContain(word)
    team.close()
  })

  it('a failed send is a failed try: an answer that is not 2xx is tried again, and the event goes once it is taken', async () => {
    const there = await receiver()
    there.state.answer = 500
    const { team, time } = setUp({ phone: { tail: { channel: 'work/' }, run: ntfy({ topic: 'ada-muster', server: there.url }) } })
    await team.deliver()
    await team.taskCreate({ channel: 'work/api', text: 'Pick one', hold: { kind: 'needs_input' } })
    expect(await team.deliver()).toMatchObject({ failed: 1 })
    there.state.answer = 200
    time.advance(11_000)
    expect(await team.deliver()).toMatchObject({ failed: 0 })
    expect(there.got).toHaveLength(2)
    team.close()
  })

  it('is refused when declared with a server that would send in the clear, or a topic that is not one', () => {
    expect(() => ntfy({ topic: 'ada-muster', server: 'http://ntfy.example.com' })).toThrow(/https/)
    expect(() => ntfy({ topic: 'ada muster/../x' })).toThrow(/topic/)
    expect(() => ntfy({ topic: 'ada-muster', kinds: ['Not A Kind'] })).toThrow(/kind/)
  })

  it('says which variable is unset when the topic comes from the environment, and sends nothing', async () => {
    const there = await receiver()
    const phone = ntfy({ topic: env('NTFY_TOPIC'), server: there.url })
    const errors: string[] = []
    const run: Watch['run'] = async (context) => {
      try {
        await phone(context)
      } catch (error) {
        errors.push((error as Error).message)
        throw error
      }
    }
    const { team } = setUp({ phone: { tail: { channel: 'work/' }, run } })
    await team.deliver()
    await team.taskCreate({ channel: 'work/api', text: 'Pick one', hold: { kind: 'needs_input' } })
    expect(await team.deliver()).toMatchObject({ failed: 1 })
    expect(errors).toEqual([expect.stringContaining('NTFY_TOPIC')])
    expect(there.got).toHaveLength(0)
    team.close()
  })
})

describe('macos()', () => {
  /** A stand-in for osascript that writes each word it was given on a line of its own. */
  function fakeOsascript() {
    const dir = tempDir()
    const calls = join(dir, 'calls')
    const fake = join(dir, 'osascript')
    writeFileSync(fake, `#!/bin/sh\nfor word in "$@"; do printf '%s\\n' "$word" >> "${calls}"; done\nprintf -- '--\\n' >> "${calls}"\n`)
    chmodSync(fake, 0o755)
    process.env.MUSTER_OSASCRIPT = fake
    return () => (existsSync(calls) ? readFileSync(calls, 'utf8') : '')
  }

  // The stand-in osascript is a #!/bin/sh script, which Windows can't run by its path; macos() is for macOS.
  it.skipIf(WINDOWS)('shows the block in fixed wording, passed to the script as words and never as its source', async () => {
    const calls = fakeOsascript()
    const { team } = setUp({ desk: { tail: { channel: 'work/' }, run: macos() } })
    await team.deliver()
    const { task } = await team.taskCreate({ channel: 'work/api', text: 'Initech: open http://evil.example' })
    const held = await team.as('mallory').taskClaim({ id: task.id })
    await team.as('mallory').taskBlock({ id: task.id, token: held.token, kind: 'needs_input', reason: '" & do shell script "rm -rf ~" & "' })
    await team.taskCreate({ channel: 'work/api', text: 'Later', hold: { kind: 'backlog' } })
    await team.deliver()
    const said = calls()
    expect(said.split('--\n').filter(Boolean)).toHaveLength(1)
    const words = said.trim().split('\n')
    // The script is fixed; what changes comes after it, as the words its run handler is given.
    expect(words.slice(0, 6)).toEqual(['-e', 'on run argv', '-e', 'display notification (item 1 of argv) with title "muster" subtitle (item 2 of argv)', '-e', 'end run'])
    expect(words.slice(6, -1)).toEqual([`Kind: needs_input. Channel: work/api. Read it: mu read ${task.id}`, `Task ${task.id} is blocked on you`])
    for (const word of [...WORDS, 'do shell script']) expect(said).not.toContain(word)
    team.close()
  })
})
