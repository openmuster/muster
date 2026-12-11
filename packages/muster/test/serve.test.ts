import { createServer, request as httpRequest } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { request } from 'node:http'
import { describe, expect, it } from 'vitest'
import { board, boardKey, file, http, listen, mint, verify, type Permission } from '../src/index.ts'
import { processStart } from '../src/process.ts'
import { memoryRegistry, mintToken, TOKENS_MAX, type MintRequest } from '../src/serve/tokens.ts'
import { ROUTES } from '../src/serve/routes.ts'
import { cli, cliStart, clock, reason, STOPPED, tempDir, WINDOWS } from './helpers.ts'
import { join } from 'node:path'
import type { Backend } from '../src/backend/types.ts'
import type { FeedTimer } from '../src/serve/feeds.ts'
import type { Registry } from '../src/serve/tokens.ts'

async function served() {
  const time = clock()
  const backend = file({ memory: true, principal: 'local:user:ada', now: time.now })
  const key = randomBytes(32)
  const server = await listen({ backend, key, now: () => time.now().getTime(), feedInterval: 20 })
  const exp = Math.floor(time.now().getTime() / 1000) + 3600
  const token = (claims: Partial<Parameters<typeof mint>[1]> = {}) => mint(key, { sub: 'local:user:ada', profile: null, exp, ...claims })
  const as = (claims: Partial<Parameters<typeof mint>[1]> = {}) => board({ backend: http({ url: server.url, token: token(claims) }) })
  const raw = (path: string, init: RequestInit = {}) => fetch(`${server.url}${path}`, init)
  return { server, key, time, token, as, raw, owner: board({ backend }) }
}

/** A token the board made and listed, as `mu token create` makes one: held to `can`, with an ID of its own. */
async function minted(as: Awaited<ReturnType<typeof served>>['as'], url: string, profile: string, can: Record<string, readonly Permission[]>) {
  const made = await as().backend.tokens.create({ profile, can: can as Record<string, Permission[]>, ttl: 600 })
  return board({ backend: http({ url, token: made.token }) })
}

describe('serve', () => {
  it('whoami over a token says serve mode and who the token speaks for', async () => {
    const { as, server } = await served()
    expect(await as().as('claude').whoami()).toEqual({ principal: 'local:user:ada', profile: 'claude', mode: 'serve', where: server.url })
    await server.close()
  })

  it('refuses no token, a forged one, one signed by another board, and one that ran out', async () => {
    const { server, raw, token, time } = await served()
    const post = (authorization?: string) => raw('/head', { method: 'POST', headers: authorization ? { authorization } : {} })
    expect((await post()).status).toBe(401)
    expect((await post('Bearer nonsense')).status).toBe(401)
    expect((await post(`Bearer ${mint(randomBytes(32), { sub: 'local:user:ada', profile: null, exp: 9_999_999_999 })}`)).status).toBe(401)
    const [head, body] = token().split('.')
    const forged = `${head}.${Buffer.from(JSON.stringify({ sub: 'local:user:root', profile: null, exp: 9_999_999_999 })).toString('base64url')}.${token().split('.')[2]}`
    expect(body).toBeDefined()
    expect((await post(`Bearer ${forged}`)).status).toBe(401)
    expect((await post(`Bearer ${token()}`)).status).toBe(200)
    time.advance(3601_000)
    const late = await post(`Bearer ${token()}`)
    expect([late.status, (await late.json()).error.reason]).toEqual([401, 'unauthorized'])
    await server.close()
  })

  it("a token held to a profile writes as that profile whatever the request asks, and can't forge who wrote", async () => {
    const { as, server } = await served()
    const fixer = as({ profile: 'fixer' })
    const message = await fixer.as('admin').post({ channel: 'work', text: 'hi', by: { principal: 'local:user:root', profile: null } } as never)
    expect(message.by).toEqual({ principal: 'local:user:ada', profile: 'fixer' })
    await server.close()
  })

  it('every route, called by a token held to other channels, neither shows nor changes anything in a channel it cannot reach', async () => {
    const { as, owner, server, time } = await served()
    // The owner's: a private channel with a thread, a task in it, a file on a message, a schedule.
    const secret = await owner.post({ channel: 'security', text: 'unfixed CVE' })
    const task = (await owner.taskCreate({ channel: 'security', text: 'patch it' })).task
    const dump = await owner.filePut({ name: 'dump.txt', data: Buffer.from('secret bytes').toString('base64') })
    const filed = await owner.post({ channel: 'security', text: 'the dump', attachments: [dump] })
    // A source the module declares there: listed only to a caller who can read its channel.
    await owner.backend.sourceState!.declare([{ name: 'cve-feed', kind: 'rss', channel: 'security', creates: 'task', ready: false, for: null, enabled: true, auth: null }])
    const before = await owner.head()
    // Everything a token may be given, on another channel: never this one.
    const agent = as({ profile: 'fixer', can: { 'factory/': ['read', 'post', 'react', 'label', 'manage'] } })
    const backend = agent.backend as unknown as Record<string, (caller: unknown, ...args: unknown[]) => Promise<unknown>>
    const me = { principal: 'local:user:ada', profile: 'fixer' }
    const fileId = dump.id
    /** What each route is called with, aimed at the channel the token can't reach. A new route fails here until it has a case. */
    const cases: Record<(typeof ROUTES)[number], unknown[]> = {
      post: [{ channel: 'security', text: 'x' }],
      reply: [{ to: secret.id, text: 'x' }],
      edit: [{ id: secret.id, text: 'x' }],
      remove: [{ id: secret.id }],
      label: [{ id: secret.id, set: { a: 'b' } }],
      react: [{ id: secret.id, emoji: 'eyes' }],
      createChannel: [{ path: 'security/sub' }],
      workflowRequest: [{ name: 'fix', on: secret.id }],
      readChannel: [{ channel: 'security' }],
      readThread: [{ id: secret.id }],
      events: [{ after: 0, filter: { channel: 'security' } }],
      channels: [{}],
      search: [{ text: 'CVE' }],
      actors: [],
      // Names no channel: it notes only the caller's own wait, which the next test of `actors` shows to whom it may.
      presence: [{ waiting: 10 }],
      head: [],
      cursorGet: ['watch:security'],
      cursorSet: ['watch:security', 0],
      taskCreate: [{ channel: 'security', text: 'x' }],
      taskPlan: [{ channel: 'security', tasks: [{ key: 'a', text: 'x' }] }],
      taskPlanStages: [{ channel: 'security', note: 'x', stages: [[{ title: 'x' }]] }],
      taskClaim: [{ id: task.id }],
      taskRenew: [{ id: task.id }],
      taskRelease: [{ id: task.id }],
      taskComplete: [{ id: task.id }],
      taskFail: [{ id: task.id }],
      taskVerdict: [{ id: task.id, pass: true }],
      taskBlock: [{ id: task.id }],
      taskUnblock: [{ id: task.id }],
      taskAnswer: [{ ids: [task.id], text: 'x' }],
      taskReopen: [{ id: task.id }],
      taskCancel: [{ id: task.id }],
      taskAssign: [{ id: task.id, for: 'fixer' }],
      taskDropWorkspace: [{ id: task.id }],
      taskNeeds: [{ id: task.id, needs: [] }],
      taskList: [{ channel: 'security' }],
      // Over everything the token reaches: the owner's task must not be counted.
      taskReport: [{ since: '2020-01-01T00:00:00Z' }],
      task: [task.id],
      scheduleCreate: [{ channel: 'security', text: 'x', first: time.now().toISOString() }],
      scheduleCancel: [{ id: 1 }],
      scheduleList: [],
      sourceList: [],
      schemaAdd: [{ name: 'x@1', schema: {} }],
      schemaList: [],
      filePut: [{ name: 'x.txt', data: 'eA==' }],
      fileGet: [{ message: filed.id, id: fileId }],
      budgetSet: [{ channel: 'security', usd: 1 }],
      budgets: [],
      syncHeld: [],
      syncRelease: [{ id: secret.id, revision: 0 }],
      actorMaker: [{ actor: 'local:user:nobody', maker: 'claude' }],
    }
    expect(Object.keys(cases).sort()).toEqual([...ROUTES].sort())
    const leaked: string[] = []
    const refusedOtherwise: string[] = []
    const secretText = ['security', 'CVE', 'patch it', 'secret bytes', Buffer.from('secret bytes').toString('base64')]
    for (const route of ROUTES) {
      let answer: unknown
      try {
        answer = await backend[route]!(me, ...cases[route])
      } catch (error) {
        // Refused because of where it was aimed, not because the case was malformed: that would prove nothing.
        // An answer to many tasks is refused as a whole, and says each task's reason in its data.
        const refusal = error as { reason?: string; data?: { errors?: { reason: string }[] } }
        const reason = refusal.reason === 'answer_refused' ? refusal.data?.errors?.[0]?.reason : refusal.reason
        if (reason !== 'not_found' && reason !== 'forbidden') refusedOtherwise.push(`${route}: ${reason}`)
        continue
      }
      // An answer is fine only when it shows nothing of the channel: no text, no file's bytes.
      const shown = JSON.stringify(answer ?? null)
      if (secretText.some((text) => shown.includes(text))) leaked.push(route)
    }
    expect(leaked).toEqual([])
    expect(refusedOtherwise).toEqual([])
    const counted = (await backend.taskReport!(me, { since: '2020-01-01T00:00:00Z' })) as { agents: { tasks: number }[] }
    expect(counted.agents.reduce((sum, row) => sum + row.tasks, 0)).toBe(0)
    // And nothing it called changed the channel: whatever the board wrote since is not about it.
    const since = (await owner.events({ after: before })).events.filter((event) => event.channel === 'security' || String(event.channel).startsWith('security/'))
    expect(since).toEqual([])
    // The same cases are well-formed: as the board's owner, none is refused as a bad request.
    const ownerBackend = as({}).backend as unknown as Record<string, (caller: unknown, ...args: unknown[]) => Promise<unknown>>
    const malformed: string[] = []
    for (const route of ROUTES) {
      try {
        await ownerBackend[route]!({ principal: 'local:user:ada', profile: null }, ...cases[route])
      } catch (error) {
        if ((error as { exit?: number }).exit === 2) malformed.push(`${route}: ${(error as { reason?: string }).reason}`)
      }
    }
    expect(malformed).toEqual([])
    await server.close()
  })

  it('`can` narrows a token by channel and permission; a channel it cannot read does not exist for it', async () => {
    const { as, owner, server } = await served()
    const inside = await owner.post({ channel: 'factory/intake', text: 'bug' })
    const secret = await owner.post({ channel: 'security', text: 'unfixed CVE' })
    const agent = as({ profile: 'fixer', can: { 'factory/': ['read', 'post', 'react'], 'dev': ['read'] } })
    expect((await agent.reply({ to: inside.id, text: 'on it' })).text).toBe('on it')
    await agent.react({ id: inside.id, emoji: 'eyes' })
    expect(await reason(agent.label({ id: inside.id, set: { owner: 'fixer' } }))).toBe('forbidden')
    expect(await reason(agent.post({ channel: 'dev', text: 'x' }))).toBe('forbidden')
    expect(await reason(agent.readThread({ id: secret.id }))).toBe('not_found')
    expect(await reason(agent.reply({ to: secret.id, text: 'x' }))).toBe('not_found')
    expect(await reason(agent.readChannel({ channel: 'security' }))).toBe('not_found')
    expect(await reason(agent.post({ channel: 'security', text: 'x' }))).toBe('not_found')
    expect((await agent.channels()).channels.map((channel) => channel.path)).toEqual(['factory/intake'])
    expect((await agent.search({ text: 'CVE' })).messages).toEqual([])
    await owner.as('secops').post({ channel: 'security', text: 'only here' })
    expect((await agent.actors()).actors.map((actor) => actor.handle).sort()).toEqual(['ada', 'fixer'])
    expect((await agent.events({ after: 0 })).events.every((event) => event.channel === 'factory/intake')).toBe(true)
    expect((await agent.readChannel({ channel: 'factory/' })).threads).toHaveLength(1)
    await server.close()
  })

  it('a private channel is reached only by a token that names it: not by * and not by the subtree above it', async () => {
    const { as, owner, server } = await served()
    await owner.createChannel({ path: 'factory/security', private: true })
    const secret = await owner.post({ channel: 'factory/security', text: 'unfixed CVE-123' })
    await owner.post({ channel: 'factory/intake', text: 'public' })
    for (const can of [{ '*': ['read', 'post'] }, { 'factory/': ['read', 'post'] }] as const) {
      const agent = as({ profile: 'fixer', can: can as never })
      expect(await reason(agent.readThread({ id: secret.id }))).toBe('not_found')
      expect(await reason(agent.post({ channel: 'factory/security', text: 'x' }))).toBe('not_found')
      expect((await agent.channels()).channels.map((channel) => channel.path)).toEqual(['factory/intake'])
      expect((await agent.search({ text: 'CVE' })).messages).toEqual([])
      expect((await agent.readChannel({ channel: 'factory/' })).threads.map((thread) => thread.message.text)).toEqual(['public'])
    }
    const cleared = as({ profile: 'secops', can: { 'factory/security': ['read', 'post'] } })
    expect((await cleared.readThread({ id: secret.id })).message.text).toBe('unfixed CVE-123')
    expect((await owner.readChannel({ channel: 'factory/security' })).threads).toHaveLength(1)
    await server.close()
  })

  it('files go through the board too: stored once, carried by a message, and read back only by who can read that message', async () => {
    const { as, owner, server } = await served()
    const data = Buffer.from('{"spans": 3}').toString('base64')
    const agent = await minted(as, server.url, 'fixer', { 'factory/': ['read', 'post'] })
    const file = await agent.filePut({ name: 'trace.json', type: 'application/json', data })
    expect(file).toMatchObject({ name: 'trace.json', size: 12 })
    expect((await agent.filePut({ name: 'again.json', data })).id).toBe(file.id)
    const message = await agent.post({ channel: 'factory/intake', text: 'the trace', attachments: [file] })
    expect(Buffer.from((await agent.fileGet({ message: message.id, id: file.id })).data, 'base64').toString()).toBe('{"spans": 3}')
    const secret = await owner.post({ channel: 'security', text: 'private', attachments: [await owner.filePut({ name: 'keys.txt', data: Buffer.from('hunter2').toString('base64') })] })
    expect(await reason(agent.fileGet({ message: secret.id, id: secret.attachments[0]!.id }))).toBe('not_found')
    expect(await reason(agent.fileGet({ message: message.id, id: secret.attachments[0]!.id }))).toBe('not_found')
    expect(await reason(agent.post({ channel: 'factory/intake', text: 'made up', attachments: [{ id: 'f'.repeat(64), name: 'x', type: 't', size: 1 }] }))).toBe('unknown_file')
    await server.close()
  })

  describe('a token held to channels attaches only a file it stored, or one on a message it can read', () => {
    const sha = (text: string) => createHash('sha256').update(text).digest('hex')
    const record = (id: string) => ({ id, name: 'prod.env', type: 'text/plain', size: 20 })
    /** Everything a refusal says, so two refusals can be compared whole. */
    const refusal = async (run: Promise<unknown>) => {
      try {
        await run
      } catch (error) {
        const { reason, message, hint } = error as { reason: string; message: string; hint?: string }
        return { reason, message, hint }
      }
      return 'did not fail'
    }

    it('a guessed hash is refused exactly like a hash the board has no file for, so a refusal says nothing about what the board holds', async () => {
      const { as, owner, server } = await served()
      const secret = 'DB_PASSWORD=hunter2\n'
      await owner.filePut({ name: 'prod.env', data: Buffer.from(secret).toString('base64') })
      const agent = await minted(as, server.url, 'fixer', { 'factory/': ['read', 'post'] })
      const held = await refusal(agent.post({ channel: 'factory/intake', text: 'x', attachments: [record(sha(secret))] }))
      const absent = await refusal(agent.post({ channel: 'factory/intake', text: 'x', attachments: [record(sha('DB_PASSWORD=wrong\n'))] }))
      expect(held).toMatchObject({ reason: 'unknown_file' })
      expect(held).toEqual(absent)
      // A task's first message, and a reply, are held to the same rule.
      const root = await agent.post({ channel: 'factory/intake', text: 'root' })
      expect(await refusal(agent.reply({ to: root.id, text: 'x', attachments: [record(sha(secret))] }))).toEqual(absent)
      expect(await refusal(agent.taskCreate({ channel: 'factory/intake', text: 'x', attachments: [record(sha(secret))] }))).toEqual(absent)
      await server.close()
    })

    it("a file on a message in a channel the token can't read is refused", async () => {
      const { as, owner, server } = await served()
      const keys = await owner.filePut({ name: 'keys.txt', data: Buffer.from('hunter2').toString('base64') })
      await owner.post({ channel: 'security', text: 'private', attachments: [keys] })
      const agent = await minted(as, server.url, 'fixer', { 'factory/': ['read', 'post'] })
      expect(await reason(agent.post({ channel: 'factory/intake', text: 'x', attachments: [keys] }))).toBe('unknown_file')
      await server.close()
    })

    it("once the only message with a file is deleted, another token can't attach it", async () => {
      const { as, owner, server } = await served()
      const leak = await owner.filePut({ name: 'leak.txt', data: Buffer.from('oops secret').toString('base64') })
      const oops = await owner.post({ channel: 'factory/intake', text: 'oops', attachments: [leak] })
      const agent = await minted(as, server.url, 'fixer', { 'factory/': ['read', 'post'] })
      await owner.remove({ id: oops.id })
      expect(await reason(agent.post({ channel: 'factory/intake', text: 'x', attachments: [leak] }))).toBe('unknown_file')
      await server.close()
    })

    it('the token that stored a file attaches it, and another token with the same profile and channels does not', async () => {
      const { as, server } = await served()
      const can = { 'factory/': ['read', 'post'] as const }
      const agent = await minted(as, server.url, 'fixer', can)
      const twin = await minted(as, server.url, 'fixer', can)
      const trace = await agent.filePut({ name: 'trace.json', data: Buffer.from('{"spans": 3}').toString('base64') })
      // Before any message has it, the file is the uploader's alone: the same profile and channels on another token isn't enough.
      expect(await reason(twin.post({ channel: 'factory/intake', text: 'x', attachments: [trace] }))).toBe('unknown_file')
      const message = await agent.post({ channel: 'factory/intake', text: 'the trace', attachments: [trace] })
      expect(Buffer.from((await agent.fileGet({ message: message.id, id: trace.id })).data, 'base64').toString()).toBe('{"spans": 3}')
      await server.close()
    })

    it('a token that can read a message with a file attaches that file to its own message, in another channel', async () => {
      const { as, owner, server } = await served()
      const shot = await owner.filePut({ name: 'shot.png', type: 'image/png', data: Buffer.from('png bytes').toString('base64') })
      await owner.post({ channel: 'runs/app', text: 'the screenshot', attachments: [shot] })
      const card = await owner.post({ channel: 'cards/app', text: 'stack counts' })
      // As the loop template does: it reads the run's thread and puts the screenshots on the card.
      const agent = await minted(as, server.url, 'shots', { 'runs/': ['read'], 'cards/': ['read', 'post'] })
      const again = await agent.reply({ to: card.id, text: 'the same screenshot', attachments: [shot] })
      expect(Buffer.from((await agent.fileGet({ message: again.id, id: shot.id })).data, 'base64').toString()).toBe('png bytes')
      await server.close()
    })

    it("the board's owner attaches any file the board has, by its hash", async () => {
      const { as, owner, server } = await served()
      const agent = await minted(as, server.url, 'fixer', { 'factory/': ['read', 'post'] })
      const trace = await agent.filePut({ name: 'trace.json', data: Buffer.from('{"spans": 3}').toString('base64') })
      expect((await owner.post({ channel: 'security', text: 'kept', attachments: [trace] })).attachments).toEqual([trace])
      expect((await as().post({ channel: 'security', text: 'kept', attachments: [trace] })).attachments).toEqual([trace])
      await server.close()
    })
  })

  it('a narrowed token sees and cancels only schedules in channels it can read, and only its own', async () => {
    const { as, owner, server } = await served()
    const secret = await owner.scheduleCreate({ channel: 'security', text: 'rotate keys', every: 600 })
    const shared = await owner.as('lead').scheduleCreate({ channel: 'factory/intake', text: 'standup', every: 600 })
    const agent = as({ profile: 'fixer', can: { 'factory/': ['read', 'post'] } })
    const own = await agent.scheduleCreate({ channel: 'factory/intake', text: 'check the PR', every: 600 })
    expect((await agent.scheduleList()).schedules.map((schedule) => schedule.id)).toEqual([own.id])
    expect(await reason(agent.scheduleCancel({ id: secret.id }))).toBe('not_found')
    expect(await reason(agent.scheduleCancel({ id: shared.id }))).toBe('not_yours')
    expect((await agent.scheduleCancel({ id: own.id })).canceled).toBe(true)
    const manager = as({ profile: 'ops', can: { 'factory/': ['manage'] } })
    expect((await manager.scheduleCancel({ id: shared.id })).canceled).toBe(true)
    await server.close()
  })

  it('a token that may only read changes nothing: no delete, no task change, and never a cursor the daemon reads from', async () => {
    const { as, owner, server } = await served()
    const mine = await owner.post({ channel: 'work', text: 'the owner wrote this' })
    const hers = await owner.as('lead').post({ channel: 'work', text: 'lead wrote this' })
    const task = (await owner.as('lead').taskCreate({ channel: 'work', text: 't' })).task
    const held = (await owner.as('lead').taskCreate({ channel: 'work', text: 'held' })).task
    await owner.as('lead').taskBlock({ id: held.id, reason: 'wait' })
    const failed = (await owner.as('lead').taskCreate({ channel: 'work', text: 'failed', claim: {} }))
    await owner.as('lead').taskFail({ id: failed.task.id, token: failed.token!, reason: 'no' })
    // The token the access page shows: it reads everything, and is held to no profile, so it "is" the owner.
    const reader = as({ can: { '*': ['read'] } })
    expect(await reason(reader.remove({ id: mine.id }))).toBe('forbidden')
    expect(await reason(reader.remove({ id: hers.id }))).toBe('forbidden')
    expect(await reason(reader.taskCancel({ id: task.id }))).toBe('forbidden')
    expect(await reason(reader.taskAssign({ id: task.id, for: 'x' }))).toBe('forbidden')
    expect(await reason(reader.taskNeeds({ id: task.id, needs: [held.id] }))).toBe('forbidden')
    expect(await reason(reader.taskBlock({ id: task.id, reason: 'mine now' }))).toBe('forbidden')
    expect(await reason(reader.taskUnblock({ id: held.id }))).toBe('forbidden')
    // Answering many at once takes what each reply and unblock takes: refused as a whole, with each task's reason.
    const answered = await reader.taskAnswer({ ids: [held.id], text: 'go' }).catch((error: { reason: string; data: { errors: { reason: string }[] } }) => error)
    expect(answered).toMatchObject({ reason: 'answer_refused', data: { errors: [{ id: held.id, reason: 'forbidden' }] } })
    expect((await owner.readThread({ id: held.id })).replies).toEqual([])
    expect(await reason(reader.taskReopen({ id: failed.task.id }))).toBe('forbidden')
    const standup = await owner.scheduleCreate({ channel: 'work', text: 'standup', every: 600 })
    expect(await reason(reader.scheduleCancel({ id: standup.id }))).toBe('forbidden')
    expect((await owner.scheduleList()).schedules.map((schedule) => schedule.id)).toEqual([standup.id])
    expect((await owner.readThread({ id: mine.id })).message.deleted).toBe(false)
    expect((await owner.task(task.id))?.state).toBe('ready')
    // One held to a profile is no better off for its own profile's words and tasks.
    const own = await owner.as('bot').post({ channel: 'work', text: 'bot wrote this' })
    const ownTask = (await owner.as('bot').taskCreate({ channel: 'work', text: 'bot made this' })).task
    const bot = as({ profile: 'bot', can: { work: ['read'] } })
    expect(await reason(bot.remove({ id: own.id }))).toBe('forbidden')
    expect(await reason(bot.taskCancel({ id: ownTask.id }))).toBe('forbidden')
    const ownSchedule = await owner.as('bot').scheduleCreate({ channel: 'work', text: 'bot scheduled this', every: 600 })
    expect(await reason(bot.scheduleCancel({ id: ownSchedule.id }))).toBe('forbidden')
    // With `post` the same profile deletes and cancels what is its own, and still nothing of anyone else's.
    const writer = as({ profile: 'bot', can: { work: ['read', 'post'] } })
    expect(await reason(writer.remove({ id: hers.id }))).toBe('not_yours')
    expect((await writer.remove({ id: own.id })).deleted).toBe(true)
    expect((await writer.taskCancel({ id: ownTask.id })).task.state).toBe('canceled')
    expect((await writer.scheduleCancel({ id: ownSchedule.id })).canceled).toBe(true)
    // The daemon's own cursors: a watcher that runs as `bot`, the owner's webhook.
    await owner.cursorSet('hook:alerts', 3)
    await owner.as('bot').cursorSet('watch:factory', 3)
    for (const token of [reader, bot, writer]) {
      expect(await reason(token.cursorSet('hook:alerts', Number.MAX_SAFE_INTEGER))).toBe('forbidden')
      expect(await reason(token.cursorSet('watch:factory', Number.MAX_SAFE_INTEGER))).toBe('forbidden')
      expect(await reason(token.cursorSet('sync:gh', Number.MAX_SAFE_INTEGER))).toBe('forbidden')
    }
    expect([await owner.cursorGet('hook:alerts'), await owner.as('bot').cursorGet('watch:factory')]).toEqual([3, 3])
    // A reader's own cursor, under a name of its own, still works.
    await bot.cursorSet('inbox', 9)
    expect(await bot.cursorGet('inbox')).toBe(9)
    await server.close()
  })

  it("a schedule in a private channel isn't listed for a token that holds only the subtree above it", async () => {
    const { as, owner, server } = await served()
    await owner.createChannel({ path: 'work/secret', private: true })
    await owner.scheduleCreate({ channel: 'work/secret', text: 'rotate the leaked key', every: 600 })
    const open = await owner.scheduleCreate({ channel: 'work/open', text: 'standup', every: 600 })
    // Held to no profile, so every schedule the owner's principal made is "its own".
    const above = as({ can: { 'work/': ['read'] } })
    expect((await above.scheduleList()).schedules.map((schedule) => schedule.id)).toEqual([open.id])
    const named = as({ can: { 'work/secret': ['read'] } })
    expect((await named.scheduleList()).schedules.map((schedule) => schedule.text)).toEqual(['rotate the leaked key'])
    await server.close()
  })

  it('a schedule stops with the token that made it: once the owner revokes the token, nothing more is sent in its name', async () => {
    const { server, as, owner, time } = await served()
    const made = await as().backend.tokens.create({ profile: 'worker', can: { work: ['read', 'post'] }, ttl: 3000 })
    const worker = board({ backend: http({ url: server.url, token: made.token }) })
    const schedule = await worker.scheduleCreate({ channel: 'work', text: 'still here', every: 60 })
    const kept = await owner.as('lead').scheduleCreate({ channel: 'work', text: 'standup', every: 60 })
    time.advance(61_000)
    expect(await owner.scheduleTick()).toMatchObject({ sent: [schedule.id, kept.id], canceled: [] })
    await as().backend.tokens.revoke({ id: made.record.id })
    time.advance(61_000)
    expect(await owner.scheduleTick()).toMatchObject({ sent: [kept.id], canceled: [schedule.id] })
    time.advance(61_000)
    expect(await owner.scheduleTick()).toMatchObject({ sent: [kept.id], canceled: [] })
    const texts = (await owner.readChannel({ channel: 'work' })).threads.map((thread) => `${thread.message.by.profile}: ${thread.message.text}`)
    expect(texts.filter((text) => text === 'worker: still here')).toHaveLength(1)
    expect((await owner.scheduleList()).schedules.map((each) => each.id)).toEqual([kept.id])
    // A stop is remembered past the token's own end, and past new tokens being made: a schedule that
    // comes due only after its revoked token would have run out is still canceled.
    const slow = await as().backend.tokens.create({ profile: 'slow', can: { work: ['read', 'post'] }, ttl: 60 })
    const later = await board({ backend: http({ url: server.url, token: slow.token }) }).scheduleCreate({ channel: 'work', text: 'much later', at: new Date(time.now().getTime() + 600_000).toISOString() })
    await as().backend.tokens.revoke({ id: slow.record.id })
    time.advance(601_000)
    await as().backend.tokens.create({ profile: 'other', can: { work: ['read'] }, ttl: 60 })
    expect((await owner.scheduleTick()).canceled).toContain(later.id)
    // A token that only ran out was never stopped: what it scheduled goes on, as the access page says.
    const brief = await as().backend.tokens.create({ profile: 'brief', can: { work: ['read', 'post'] }, ttl: 60 })
    const late = await board({ backend: http({ url: server.url, token: brief.token }) }).scheduleCreate({ channel: 'work', text: 'after my time', every: 120 })
    time.advance(121_000)
    expect((await owner.scheduleTick()).sent).toContain(late.id)
    await server.close()
  })

  it('a token held to channels has 20 schedules going at most; the owner has no such limit', async () => {
    const { server, as, owner } = await served()
    const made = await as().backend.tokens.create({ profile: 'worker', can: { work: ['read', 'post'] }, ttl: 600 })
    const worker = board({ backend: http({ url: server.url, token: made.token }) })
    const ids: number[] = []
    for (let i = 0; i < 20; i++) ids.push((await worker.scheduleCreate({ channel: 'work', text: `n${i}`, every: 60 })).id)
    expect(await reason(worker.scheduleCreate({ channel: 'work', text: 'one more', every: 60 }))).toBe('too_many_schedules')
    await worker.scheduleCancel({ id: ids[0]! })
    expect((await worker.scheduleCreate({ channel: 'work', text: 'room again', every: 60 })).text).toBe('room again')
    for (let i = 0; i < 25; i++) await owner.as('worker').scheduleCreate({ channel: 'work', text: `o${i}`, every: 60 })
    await server.close()
  })

  it('only a token that may manage registers a schema', async () => {
    const { as, server } = await served()
    expect(await reason(as({ can: { '*': ['read', 'post', 'label'] } }).schemaAdd({ name: 'a@1', schema: {} }))).toBe('forbidden')
    expect((await as({ can: { '*': ['manage'] } }).schemaAdd({ name: 'a@1', schema: {} })).created).toBe(true)
    await server.close()
  })

  it('a token that may manage a channel changes what is not its own there', async () => {
    const { as, owner, server } = await served()
    const task = (await owner.taskCreate({ channel: 'work', text: 't' })).task
    const helper = as({ sub: 'local:user:bo', can: { '*': ['read', 'post', 'label'] } })
    expect(await reason(helper.taskCancel({ id: task.id }))).toBe('task_not_owned')
    const manager = as({ sub: 'local:user:bo', can: { 'work': ['manage'] } })
    expect((await manager.taskCancel({ id: task.id })).task.state).toBe('canceled')
    await server.close()
  })

  it('answers only for its own host name, only on its routes, and never runs the ticker for a client', async () => {
    const { server, raw, token } = await served()
    const authorization = `Bearer ${token()}`
    const port = new URL(server.url).port
    // fetch won't send a Host of the caller's choosing; a browser tricked by DNS rebinding does.
    const rebind = await new Promise<number>((resolve) => {
      const req = request({ host: '127.0.0.1', port, path: '/api/board/head', method: 'POST', headers: { authorization, host: 'evil.example' } }, (res) => resolve(res.statusCode ?? 0))
      req.end()
    })
    expect(rebind).toBe(403)
    expect((await raw('/scheduleTick', { method: 'POST', headers: { authorization } })).status).toBe(404)
    expect((await raw('/close', { method: 'POST', headers: { authorization } })).status).toBe(404)
    expect((await raw('/self', { method: 'POST', headers: { authorization } })).status).toBe(404)
    expect((await raw('/head', { method: 'GET', headers: { authorization } })).status).toBe(400)
    expect((await raw('/post', { method: 'POST', headers: { authorization, 'content-type': 'application/json' }, body: '{ not json' })).status).toBe(400)
    await server.close()
  })

  it('the feed streams matching events as they happen, each with the cursor to come back with, and resumes from one', async () => {
    const { owner, server, token, raw } = await served()
    await owner.post({ channel: 'work', text: 'before the feed opened' })
    const open = async (query: string, headers: Record<string, string> = {}) => {
      const response = await raw(`/feed?${query}`, { headers: { authorization: `Bearer ${token()}`, ...headers } })
      const reader = response.body!.getReader()
      let text = ''
      const until = async (count: number) => {
        while ((text.match(/^data: /gm) ?? []).length < count) text += new TextDecoder().decode((await reader.read()).value)
        return [...text.matchAll(/^id: (\d+)\nevent: (\S+)\ndata: (.*)$/gm)].map((match) => ({ id: Number(match[1]), type: match[2], data: JSON.parse(match[3]!) }))
      }
      return { response, until, close: () => reader.cancel() }
    }
    const feed = await open('channel=work')
    expect(feed.response.headers.get('content-type')).toBe('text/event-stream')
    await owner.post({ channel: 'other', text: 'not for this feed' })
    const one = await owner.post({ channel: 'work', text: 'one' })
    await owner.reply({ to: one.id, text: 'two' })
    const seen = await feed.until(2)
    expect(seen.map((event) => [event.type, event.data.data.text])).toEqual([['message.posted', 'one'], ['message.posted', 'two']])
    await feed.close()
    const resumed = await open('channel=work', { 'last-event-id': String(seen[0]!.id) })
    expect((await resumed.until(1)).map((event) => event.data.data.text)).toEqual(['two'])
    await resumed.close()
    expect((await raw('/feed?channel=work')).status).toBe(401)
    // A cursor past the board's last event, as a reader holds after the board was restored from a backup:
    // refused, never a feed that silently skips what is written next.
    const ahead = await raw(`/feed?channel=work`, { headers: { authorization: `Bearer ${token()}`, 'last-event-id': String(seen[1]!.id + 50) } })
    expect(ahead.status).toBe(409)
    expect((await ahead.json()).error.reason).toBe('cursor_ahead')
    await server.close()
  })

  it("a board's signing key is made once and kept, so tokens outlive a restart", () => {
    const dir = tempDir()
    const first = boardKey('/boards/main.db', dir)
    expect(boardKey('/boards/main.db', dir).equals(first)).toBe(true)
    expect(boardKey('/boards/other.db', dir).equals(first)).toBe(false)
    const token = mint(first, { sub: 'local:user:ada', profile: null, exp: 2_000_000_000 })
    expect(verify(boardKey('/boards/main.db', dir), token, 1_000_000_000_000).sub).toBe('local:user:ada')
    // Checked against every key the board still holds, and refused by one that isn't among them.
    expect(verify([randomBytes(32), first], token, 1_000_000_000_000).sub).toBe('local:user:ada')
    expect(() => verify([randomBytes(32)], token, 1_000_000_000_000)).toThrow("That isn't a token for this board.")
  })

  it('a new signing key signs from now on; the old one keeps its tokens good until it is dropped, which stops them all', async () => {
    const dir = tempDir()
    await cli(dir, ['post', 'general', 'before the new key'])
    const start = async () => {
      const serving = cliStart(dir, ['serve', '--port', '0', '--print-token'])
      for (let i = 0; i < 100 && !serving.output().includes('MUSTER_TOKEN='); i++) await new Promise((resolve) => setTimeout(resolve, 50))
      return { serving, url: /MUSTER_URL=(\S+)/.exec(serving.output())![1]! }
    }
    const old = (await cli(dir, ['token', 'create', '--all'])).stdout.trim()
    const rotated = await cli(dir, ['token', 'rotate-key', '--json'])
    expect(JSON.parse(rotated.stdout)).toMatchObject({ retired: 1 })
    const fresh = (await cli(dir, ['token', 'create', '--all'])).stdout.trim()
    const reads = async (url: string, token: string) => (await cli(dir, ['read', 'general', '--json'], { env: { MUSTER_URL: url, MUSTER_TOKEN: token } })).code
    const first = await start()
    expect([await reads(first.url, old), await reads(first.url, fresh)]).toEqual([0, 0])
    first.serving.child.kill('SIGTERM')
    await first.serving.done
    expect(JSON.parse((await cli(dir, ['token', 'drop-old-keys', '--json'])).stdout)).toMatchObject({ dropped: 1 })
    const second = await start()
    expect([await reads(second.url, old), await reads(second.url, fresh)]).toEqual([1, 0])
    second.serving.child.kill('SIGTERM')
    await second.serving.done
  })

  it('mu serve prints a URL and a token; another process uses the board with them, and a restart keeps the token good', async () => {
    const dir = tempDir()
    await cli(dir, ['post', 'general', 'from the file'])
    const start = async () => {
      const serving = cliStart(dir, ['serve', '--port', '0', '--print-token'])
      for (let i = 0; i < 100 && !serving.output().includes('MUSTER_TOKEN='); i++) await new Promise((resolve) => setTimeout(resolve, 50))
      const env = { MUSTER_URL: /MUSTER_URL=(\S+)/.exec(serving.output())![1]!, MUSTER_TOKEN: /MUSTER_TOKEN=(\S+)/.exec(serving.output())![1]! }
      return { serving, env }
    }
    const first = await start()
    expect((await cli(dir, ['post', 'general', 'over http', '--as', 'claude'], { env: first.env })).stdout).toBe('posted  #2  #general\n')
    expect((await cli(dir, ['whoami'], { env: first.env })).stdout).toContain('mode   serve: this token says who you are and what you may do')
    const scoped = (await cli(dir, ['token', 'create', '--as', 'fixer', '--can', 'factory/=read,post'])).stdout.trim()
    const denied = await cli(dir, ['post', 'general', 'x', '--json'], { env: { ...first.env, MUSTER_TOKEN: scoped } })
    expect([denied.code, JSON.parse(denied.stderr).error.reason]).toEqual([1, 'not_found'])
    first.serving.child.kill('SIGTERM')
    expect((await first.serving.done).code).toBe(STOPPED)
    const down = await cli(dir, ['read', 'general', '--json'], { env: first.env })
    expect([down.code, JSON.parse(down.stderr).error.reason]).toEqual([1, 'network_error'])
    const second = await start()
    const again = await cli(dir, ['read', 'general', '--json'], { env: { MUSTER_URL: second.env.MUSTER_URL, MUSTER_TOKEN: first.env.MUSTER_TOKEN } })
    expect(JSON.parse(again.stdout).threads.map((thread: { message: { text: string } }) => thread.message.text).sort()).toEqual(['from the file', 'over http'])
    // The printed token is one the board has a record of: it is listed, and its owner can stop it.
    const id = /mu token revoke (\S+) stops it/.exec(first.serving.output())![1]!
    const listed = JSON.parse((await cli(dir, ['token', 'list', '--json'])).stdout).tokens as { id: string; profile: string | null; can: unknown }[]
    expect(listed.find((token) => token.id === id)).toMatchObject({ profile: null, can: null })
    expect((await cli(dir, ['token', 'revoke', id])).stdout).toBe(`revoked  ${id}\n`)
    const stopped = await cli(dir, ['read', 'general', '--json'], { env: { MUSTER_URL: second.env.MUSTER_URL, MUSTER_TOKEN: first.env.MUSTER_TOKEN } })
    expect([stopped.code, JSON.parse(stopped.stderr).error.reason]).toEqual([1, 'unauthorized'])
    expect((await cli(dir, ['read', 'general', '--json'], { env: second.env })).code).toBe(0)
    second.serving.child.kill('SIGTERM')
    await second.serving.done
  }, 30_000)

  it('listening beyond this machine needs the name it is reached by, and then prints no token for a log to keep', async () => {
    const dir = tempDir()
    await cli(dir, ['post', 'general', 'from the file'])
    const bare = await cli(dir, ['serve', '--port', '0', '--host', '0.0.0.0', '--json'])
    expect([bare.code, JSON.parse(bare.stderr).error.reason]).toEqual([2, 'allow_host_required'])
    const serving = cliStart(dir, ['serve', '--port', '0', '--no-token'], { MUSTER_HOST: '0.0.0.0', MUSTER_ALLOW_HOSTS: 'board.example.com, board.internal' })
    for (let i = 0; i < 100 && !serving.output().includes('token  '); i++) await new Promise((resolve) => setTimeout(resolve, 50))
    const output = serving.output()
    expect(output).toContain('listen 0.0.0.0  for board.example.com, board.internal')
    expect(output).toContain('token  none printed: make one with mu token create')
    expect(output).not.toMatch(/mu1\./)
    const url = /url {4}(\S+)/.exec(output)![1]!
    const health = await fetch(`${url}/health`)
    expect([health.status, await health.json()]).toEqual([200, { ok: { version: expect.any(String) } }])
    const token = (await cli(dir, ['token', 'create', '--can', 'general=read'])).stdout.trim()
    // fetch won't send a Host header of a caller's choosing; a proxy in front of the board does.
    const as = (host: string) =>
      new Promise<number>((resolve, reject) => {
        const request = httpRequest(`${url}/whoami`, { headers: { authorization: `Bearer ${token}`, host } }, (response) => {
          response.resume()
          resolve(response.statusCode ?? 0)
        })
        request.on('error', reject)
        request.end()
      })
    expect(await as('board.internal')).toBe(200)
    expect(await as('elsewhere.example')).toBe(403)
    serving.child.kill('SIGTERM')
    await serving.done
  }, 30_000)

  it('a board URL with no token is refused before anything is sent', async () => {
    const dir = tempDir()
    const run = await cli(dir, ['read', 'general', '--url', 'http://127.0.0.1:9/api/board', '--json'])
    expect([run.code, JSON.parse(run.stderr).error.reason]).toEqual([1, 'unauthorized'])
  })

  it('a process ID sent over HTTP is dropped: it could only name a process on the board\'s machine', async () => {
    const { server, as, time, owner } = await served()
    const task = (await owner.taskCreate({ channel: 'work', text: 't' })).task
    // This test's own process is alive here. Over a file that would keep a lapsed claim; over HTTP it must not.
    await as({ profile: 'a' }).taskClaim({ id: task.id, lease: 60, pid: process.pid, pidStart: processStart(process.pid) ?? undefined })
    time.advance(61_000)
    expect((await as({ profile: 'b' }).taskClaim({ id: task.id })).task.claim!.by.profile).toBe('b')
    // The same for a task made already claimed: that request carries one too.
    const made = (await as({ profile: 'a' }).taskCreate({ channel: 'work', text: 'u', claim: { lease: 60, pid: process.pid, pidStart: processStart(process.pid) ?? undefined } })).task
    time.advance(61_000)
    expect((await as({ profile: 'b' }).taskClaim({ id: made.id })).task.claim!.by.profile).toBe('b')
    await server.close()
  })

  it('a token that may post nowhere stores no file, and a narrowed one has a day\'s allowance', async () => {
    const { server, as } = await served()
    const data = Buffer.alloc(24 * 1024 * 1024, 1).toString('base64')
    expect(await reason(as({ profile: 'r', can: { 'work/': ['read', 'react', 'label'] } }).filePut({ name: 'f', data: 'eA==' }))).toBe('forbidden')
    const writer = as({ profile: 'w', can: { 'work/': ['read', 'post'] } })
    for (let i = 0; i < 4; i++) await writer.filePut({ name: `f${i}`, data })
    expect(await reason(writer.filePut({ name: 'f5', data }))).toBe('file_allowance')
    // The allowance is each token holder's own, and the owner has none to run out of.
    expect((await as({ profile: 'x', can: { 'work/': ['post'] } }).filePut({ name: 'f', data: 'eA==' })).size).toBe(1)
    // A token held to no profile names one per request, and gets no new allowance for each name it thinks of.
    const loose = as({ can: { 'work/': ['read', 'post'] } })
    for (let i = 0; i < 4; i++) await loose.as(`name-${i}`).filePut({ name: `g${i}`, data: Buffer.alloc(24 * 1024 * 1024, 2 + i).toString('base64') })
    expect(await reason(loose.as('another').filePut({ name: 'g5', data }))).toBe('file_allowance')
    await server.close()
  })

  it('makes a token for an agent over HTTP: narrower than the maker\'s, short-lived, and unable to make more', async () => {
    const { server, as, time, owner } = await served()
    const mine = as()
    const made = await mine.backend.tokens.create({ profile: 'fixer', can: { 'work/': ['read', 'post', 'label'] }, ttl: 600 })
    const agent = board({ backend: http({ url: server.url, token: made.token }) })
    // It writes as the profile it was made for, where it was let in, and nowhere else.
    expect((await agent.post({ channel: 'work/login', text: 'hi' })).by.profile).toBe('fixer')
    await owner.post({ channel: 'ops', text: 'private' })
    // A channel it wasn't let into answers as if it weren't there.
    expect(await reason(agent.post({ channel: 'ops', text: 'x' }))).toBe('not_found')
    expect(await reason(agent.readChannel({ channel: 'ops' }))).toBe('not_found')
    // It can't make tokens, list them or stop one.
    expect(await reason(agent.backend.tokens.create({ profile: 'x', can: { 'work/': ['read'] }, ttl: 600 }))).toBe('forbidden')
    expect(await reason(agent.backend.tokens.list())).toBe('forbidden')
    // Nor can any token already held to channels.
    expect(await reason(as({ profile: 'p', can: { 'work/': ['post'] } }).backend.tokens.create({ profile: 'x', can: { 'work/': ['read'] }, ttl: 600 }))).toBe('forbidden')
    // What may be asked for is held to less than the maker has.
    const ask = (request: Parameters<typeof mine.backend.tokens.create>[0]) => reason(mine.backend.tokens.create(request))
    expect(await ask({ can: { 'work/': ['read'] }, ttl: 600 })).toBe('invalid_token')
    expect(await ask({ profile: 'x', can: {}, ttl: 600 })).toBe('invalid_token')
    expect(await ask({ profile: 'x', can: { '*': ['read'] }, ttl: 600 })).toBe('invalid_token')
    expect(await ask({ profile: 'x', can: { 'work/': ['manage'] }, ttl: 600 })).toBe('invalid_token')
    expect(await ask({ profile: 'x', can: { 'work/': ['read'] }, ttl: 25 * 3600 })).toBe('invalid_ttl')
    expect(await ask({ profile: 'x', can: { 'work/': ['fly'] }, ttl: 600 })).toBe('invalid_permission')
    // A maker held to a profile can only make a token for that same profile, and passes on its own limits.
    const fixed = as({ profile: 'lead', noSync: true })
    expect(await reason(fixed.backend.tokens.create({ profile: 'someone-else', can: { 'work/': ['read'] }, ttl: 600 }))).toBe('forbidden')
    const child = await fixed.backend.tokens.create({ profile: 'lead', can: { 'work/': ['read', 'post'] }, ttl: 600 })
    expect((await board({ backend: http({ url: server.url, token: child.token }) }).post({ channel: 'work', text: 'kept local' })).noSync).toBe(true)
    // It never outlives the token it was made from (an hour here), and it runs out when it says.
    expect((await mine.backend.tokens.create({ profile: 'x', can: { 'work/': ['read'] }, ttl: 7200 })).record.exp).toBe(Math.floor(time.now().getTime() / 1000) + 3600)
    time.advance(601_000)
    expect(await reason(agent.readChannel({ channel: 'work/' }))).toBe('unauthorized')
    await server.close()
  })

  it('a token the owner stops is refused at once, and the list says which are live', async () => {
    const { server, as } = await served()
    const mine = as()
    const made = await mine.backend.tokens.create({ profile: 'fixer', can: { 'work/': ['read', 'post'] }, ttl: 600 })
    const agent = board({ backend: http({ url: server.url, token: made.token }) })
    await agent.post({ channel: 'work', text: 'before' })
    expect((await mine.backend.tokens.list()).tokens.map((token) => [token.id, token.profile, token.revoked])).toEqual([[made.record.id, 'fixer', false]])
    expect(await mine.backend.tokens.revoke({ id: made.record.id })).toEqual({ revoked: made.record.id })
    expect(await reason(agent.post({ channel: 'work', text: 'after' }))).toBe('unauthorized')
    expect((await mine.backend.tokens.list()).tokens[0]!.revoked).toBe(true)
    expect(await reason(mine.backend.tokens.revoke({ id: 'nope' }))).toBe('not_found')
    await server.close()
  })

  it('never makes a token ID that starts with "-", which a command line would read as a flag', () => {
    // A board keeps at most 1,000 live tokens, and this makes 2,000: a registry in memory keeps any number.
    const registry = memoryRegistry()
    const key = randomBytes(32)
    // One ID in 64 would start with "-" if nothing stopped it: in 2,000, at least one would, but for 1 time in 10^13.
    const ids = Array.from({ length: 2000 }, () => mintToken(key, registry, { principal: 'local:user:ada', claims: null }, { profile: null, ttl: 3600 }, Date.now()).record.id)
    expect(ids.filter((id) => id.startsWith('-'))).toEqual([])
    // Still 12 characters of base64url, and no two alike.
    expect(ids.every((id) => /^[A-Za-z0-9_][A-Za-z0-9_-]{11}$/.test(id))).toBe(true)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it("a token held to a profile lists and revokes only that profile's tokens, and answers only its requests to join", async () => {
    const { server, owner, key, time } = await served()
    // Made as `mu token create` makes them on the board's machine, and kept on the board's own list.
    const holding = async (request: MintRequest) => {
      const made = mintToken(key, owner.backend.registry!(), { principal: 'local:user:ada', claims: null }, request, time.now().getTime())
      return { id: made.record.id, board: board({ backend: http({ url: server.url, token: made.token }) }) }
    }
    // What `mu token create --as agent-a --all` makes: every channel, but one profile.
    const a = await holding({ profile: 'agent-a', ttl: 3600 })
    const twin = await holding({ profile: 'agent-a', can: { work: ['read'] }, ttl: 3600 })
    const b = await holding({ profile: 'agent-b', ttl: 3600 })
    const mine = await holding({ ttl: 3600 })
    const ids = async (holder: typeof a) => (await holder.board.backend.tokens.list()).tokens.map((token) => token.id).sort()
    expect(await ids(a)).toEqual([a.id, twin.id].sort())
    // Another profile's token, and the owner's, are not there for it: revoking one is refused as an unknown ID would be.
    expect(await reason(a.board.backend.tokens.revoke({ id: b.id }))).toBe('not_found')
    expect(await reason(a.board.backend.tokens.revoke({ id: mine.id }))).toBe('not_found')
    await owner.post({ channel: 'work', text: 'still here' })
    const reads = (holder: typeof a) => reason(holder.board.readChannel({ channel: 'work' }))
    expect(await reads(b)).toBe('did not fail')
    expect(await reads(mine)).toBe('did not fail')
    // Its own profile's tokens it stops.
    expect(await a.board.backend.tokens.revoke({ id: twin.id })).toEqual({ revoked: twin.id })
    expect(await reads(twin)).toBe('unauthorized')
    // A token held to no profile, with every channel, still lists and stops any.
    expect(await ids(mine)).toEqual([a.id, twin.id, b.id, mine.id].sort())
    expect(await mine.board.backend.tokens.revoke({ id: b.id })).toEqual({ revoked: b.id })
    expect(await reads(b)).toBe('unauthorized')

    // Requests to join: it sees, approves and denies only those under its own profile.
    const forA = await owner.backend.joins.ask({ profile: 'agent-a' })
    const forC = await owner.backend.joins.ask({ profile: 'agent-c' })
    const another = await owner.backend.joins.ask({ profile: 'agent-c' })
    expect((await a.board.backend.joins.list()).joins.map((join) => join.code)).toEqual([forA.code])
    expect(await reason(a.board.backend.joins.deny({ code: forC.code }))).toBe('unknown_join')
    expect(await reason(a.board.backend.joins.approve({ code: another.code, can: { work: ['read'] }, ttl: 600 }))).toBe('unknown_join')
    expect((await mine.board.backend.joins.list()).joins.map((join) => join.code).sort()).toEqual([forA.code, forC.code, another.code].sort())
    expect((await a.board.backend.joins.approve({ code: forA.code, can: { work: ['read'] }, ttl: 600 })).join).toMatchObject({ profile: 'agent-a', state: 'approved' })
    expect((await mine.board.backend.joins.deny({ code: forC.code })).join.state).toBe('denied')
    // Answered or not, another profile's request is no more there for it than before.
    expect(await reason(a.board.backend.joins.deny({ code: forC.code }))).toBe('unknown_join')
    await server.close()
  })

  it('a token marked to keep its words on the board does, whatever a request says, for edits and deletes too', async () => {
    const { server, as, owner } = await served()
    const made = await as().backend.tokens.create({ profile: 'fixer', can: { 'work/': ['read', 'post'] }, ttl: 600, noSync: true })
    const agent = board({ backend: http({ url: server.url, token: made.token }) })
    const posted = await agent.post({ channel: 'work', text: 'hello', noSync: false })
    expect(posted.noSync).toBe(true)
    const root = await owner.post({ channel: 'work', text: 'a thread that syncs' })
    expect((await agent.reply({ to: root.id, text: 'mine' })).noSync).toBe(true)
    await agent.edit({ id: posted.id, text: 'hello again' })
    await agent.remove({ id: posted.id })
    const events = (await owner.events({ after: 0 })).events.filter((event) => event.type === 'message.edited' || event.type === 'message.deleted')
    expect(events.map((event) => (event.data as { noSync?: boolean }).noSync)).toEqual([true, true])
    // The owner's own writes are unmarked.
    expect((await owner.post({ channel: 'work', text: 'x' })).noSync).toBe(false)
    await server.close()
  })

  it('the token list is the board\'s own: two handles on one file see each other\'s tokens and revocations, and it has a ceiling', async () => {
    const dir = tempDir()
    const a = board({ dir, principal: 'local:user:ada' })
    const b = board({ dir, principal: 'local:user:ada' })
    const one = await a.backend.tokens.create({ profile: 'p', can: { 'work/': ['read'] }, ttl: 600 })
    const two = await b.backend.tokens.create({ profile: 'q', can: { 'work/': ['read'] }, ttl: 600 })
    await a.backend.tokens.revoke({ id: one.record.id })
    await b.backend.tokens.create({ profile: 'r', can: { 'work/': ['read'] }, ttl: 600 })
    expect((await b.backend.tokens.list()).tokens.map((token) => [token.profile, token.revoked]).sort()).toEqual([['p', true], ['q', false], ['r', false]])
    expect([a.backend.registry!().revoked(one.record.id), a.backend.registry!().revoked(two.record.id), a.backend.registry!().revoked('never-made')]).toEqual([true, false, true])
    // No more than the ceiling of tokens that still work; what ran out makes room.
    const time = clock()
    const full = file({ memory: true, principal: 'local:user:ada', now: time.now })
    for (let i = 0; i < TOKENS_MAX; i++) await full.tokens.create({ profile: 'p', can: { 'work/': ['read'] }, ttl: 600 })
    expect(await reason(full.tokens.create({ profile: 'p', can: { 'work/': ['read'] }, ttl: 600 }))).toBe('too_many_tokens')
    time.advance(601_000)
    expect((await full.tokens.create({ profile: 'p', can: { 'work/': ['read'] }, ttl: 600 })).record.profile).toBe('p')
  })

  it('a token revoked from the command line is refused by a board being served from the same file', async () => {
    const time = clock()
    const backend = file({ memory: true, principal: 'local:user:ada', now: time.now })
    const key = randomBytes(32)
    const server = await listen({ backend, key, now: () => time.now().getTime() })
    const made = await file({ memory: true }).tokens.create({ profile: 'x', can: { 'w/': ['read'] }, ttl: 600 }).catch(() => null)
    expect(made).not.toBeNull()
    // The owner, on the board's machine, makes a token with the server's key and later stops it.
    const mine = mint(key, { sub: 'local:user:ada', profile: 'fixer', can: { 'work/': ['read', 'post'] }, exp: Math.floor(time.now().getTime() / 1000) + 600, jti: 'tok-1' })
    backend.registry!().record({ id: 'tok-1', profile: 'fixer', can: { 'work/': ['read', 'post'] }, exp: Math.floor(time.now().getTime() / 1000) + 600, at: 1, revoked: false })
    const agent = board({ backend: http({ url: server.url, token: mine }) })
    await agent.post({ channel: 'work', text: 'before' })
    await backend.tokens.revoke({ id: 'tok-1' })
    expect(await reason(agent.post({ channel: 'work', text: 'after' }))).toBe('unauthorized')
    // A token carrying an ID this board never recorded is refused too, however well it is signed.
    const unknown = mint(key, { sub: 'local:user:ada', profile: 'fixer', can: { 'work/': ['read'] }, exp: Math.floor(time.now().getTime() / 1000) + 600, jti: 'not-ours' })
    expect(await reason(board({ backend: http({ url: server.url, token: unknown }) }).readChannel({ channel: 'work' }))).toBe('unauthorized')
    await server.close()
  })

  it('a webhook body over 1 MB is refused before anything reads it, with no token asked', async () => {
    const { server, raw } = await served()
    const big = await raw('/webhooks/gh', { method: 'POST', body: 'x'.repeat(1024 * 1024 + 1) })
    expect([big.status, (await big.json()).error.reason]).toEqual([400, 'body_too_large'])
    // Under the cap it gets as far as the sync, which this board has none of.
    expect((await raw('/webhooks/gh', { method: 'POST', body: 'x'.repeat(1024) })).status).not.toBe(400)
    await server.close()
  })

  it("a token made for a sandbox calls the routes a sandbox may and no others, whatever network it is behind", async () => {
    const { as, owner, raw, token, server, time } = await served()
    const can = { 'work/': ['read', 'post', 'react', 'label'] as const }
    const sandbox = token({ profile: 'fixer', can: can as never, sandbox: true })
    const agent = as({ profile: 'fixer', can: can as never, sandbox: true })
    // The work of a task is open to it.
    const task = await agent.post({ channel: 'work/web', text: 'fix the header' })
    expect((await agent.taskList({ channel: 'work/web' })).tasks).toEqual([])
    expect((await agent.reply({ to: task.id, text: 'on it' })).by.profile).toBe('fixer')
    expect((await agent.readThread({ id: task.id })).replies.map((reply) => reply.text)).toEqual(['on it'])
    expect(await (await raw('/whoami', { headers: { authorization: `Bearer ${sandbox}` } })).json()).toMatchObject({ ok: { profile: 'fixer', sandbox: true } })
    // What a board does later, and what starts work elsewhere, is not: the same token without the mark may.
    await owner.post({ channel: 'work/web', text: 'a thread' })
    expect(await reason(agent.scheduleCreate({ channel: 'work/web', text: 'later', every: 600 }))).toBe('forbidden')
    expect(await reason(agent.scheduleList())).toBe('forbidden')
    expect(await reason(agent.scheduleCancel({ id: 1 }))).toBe('forbidden')
    expect(await reason(agent.cursorSet('mine', 1))).toBe('forbidden')
    expect(await reason(agent.cursorGet('mine'))).toBe('forbidden')
    expect(await reason(agent.workflowRequest({ thread: task.id, workflow: 'fix' } as never))).toBe('forbidden')
    expect(await reason(agent.taskReport({ since: new Date(0).toISOString() }))).toBe('forbidden')
    const unmarked = as({ profile: 'fixer', can: can as never })
    expect((await unmarked.scheduleCreate({ channel: 'work/web', text: 'later', every: 600 })).id).toBeDefined()
    await unmarked.cursorSet('mine', 1)
    // Nor are the routes outside the board's own, the ones that take no token included: the token closes them.
    const post = (path: string, authorization?: string) => raw(path, { method: 'POST', headers: { 'content-type': 'application/json', ...(authorization ? { authorization } : {}) }, body: JSON.stringify({ args: [{}] }) })
    for (const path of ['/mcp', '/joinAsk', '/joinPoll', '/joinList', '/tokenExchange', '/tokenCreate', '/tokenList', '/nothing']) {
      const answer = await post(path, `Bearer ${sandbox}`)
      expect([path, answer.status, (await answer.json()).error.reason]).toEqual([path, 403, 'forbidden'])
    }
    expect((await raw('/feed?channel=work/web', { headers: { authorization: `Bearer ${sandbox}` } })).status).toBe(403)
    expect((await raw('/whoami', { method: 'POST', headers: { authorization: `Bearer ${sandbox}` } })).status).toBe(403)
    // Without a token those routes answer as they did.
    expect((await (await post('/joinAsk')).json()).error.reason).toBe('joins_closed')
    // A sandbox's token that ran out opens nothing either: it is refused as any other is.
    time.advance(3601_000)
    expect((await post('/head', `Bearer ${sandbox}`)).status).toBe(401)
    await server.close()
  })

  it('a token is made for a sandbox only when asked for exactly that', async () => {
    const { as, key, time, server } = await served()
    const claims = async (request: Record<string, unknown>) => verify(key, (await as().backend.tokens.create({ profile: 'fixer', can: { 'work/': ['read', 'post'] }, ttl: 600, ...request } as never)).token, time.now().getTime())
    expect((await claims({ sandbox: true })).sandbox).toBe(true)
    expect('sandbox' in (await claims({}))).toBe(false)
    expect('sandbox' in (await claims({ sandbox: 'yes' }))).toBe(false)
    await server.close()
  })
})

/**
 * A board behind a tunnel or proxy that can be cut: while it is down it answers 502 with a page of its
 * own, as a gateway does. It counts the requests for each route, so a test knows when a command is in its loop.
 */
async function behindGateway() {
  const { server, token, owner } = await served()
  const target = new URL(server.url)
  const state = { down: false }
  const polls: Record<string, number> = {}
  const refused: Record<string, number> = {}
  const gateway = createServer((req, res) => {
    const route = (req.url ?? '').slice((req.url ?? '').lastIndexOf('/') + 1)
    polls[route] = (polls[route] ?? 0) + 1
    // Down, it reads the request and closes the connection, as a proxy does: a body left unread on a
    // connection the client keeps open can stall its next request.
    if (state.down) {
      refused[route] = (refused[route] ?? 0) + 1
      req.resume()
      req.on('end', () => res.writeHead(502, { 'content-type': 'text/html', connection: 'close' }).end('<html>502 Bad Gateway</html>'))
      return
    }
    const upstream = httpRequest({ host: target.hostname, port: target.port, method: req.method, path: req.url, headers: req.headers }, (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers)
      answer.pipe(res)
    })
    req.pipe(upstream)
  })
  await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve))
  const port = (gateway.address() as { port: number }).port
  /** Until a command has asked for a route once more: it is in its loop, past what it does once at the start. */
  const polling = async (route: string, more = 1) => {
    const from = polls[route] ?? 0
    const deadline = Date.now() + 20_000
    while ((polls[route] ?? 0) < from + more) {
      if (Date.now() > deadline) throw new Error(`No ${route} request in 20s; requests so far: ${JSON.stringify(polls)}`)
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }
  /**
   * Until a request for a route has been refused: the command has met the outage. Only then is there
   * something to ride out. A request already through when the gateway went down can still bring back
   * what is written after it, and the command then ends without ever being refused.
   */
  const refusing = async (route: string) => {
    const deadline = Date.now() + 20_000
    while (!refused[route]) {
      if (Date.now() > deadline) throw new Error(`No ${route} request refused in 20s; requests so far: ${JSON.stringify(polls)}`)
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }
  /** What a started command ended with, or, if it hasn't within 30s, what it had printed and asked for. */
  const ended = async (started: ReturnType<typeof cliStart>) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        started.child.kill('SIGKILL')
        reject(new Error(`Still running after 30s. stdout: ${started.output()} stderr: ${started.errors()} requests: ${JSON.stringify(polls)}`))
      }, 30_000)
    })
    try {
      return await Promise.race([started.done, late])
    } finally {
      clearTimeout(timer)
    }
  }
  return {
    state,
    polls,
    polling,
    refusing,
    ended,
    owner,
    dir: tempDir(),
    env: { MUSTER_URL: `http://127.0.0.1:${port}${target.pathname}`, MUSTER_TOKEN: token() },
    async close() {
      gateway.close()
      await server.close()
    },
  }
}

describe('a wait over a URL, through an outage', () => {
  it('mu wait started before a gateway answers 502 gets what was posted during it', async () => {
    const { state, polling, refusing, ended, owner, dir, env, close } = await behindGateway()
    const head = (await owner.head()) as number
    const waiting = cliStart(dir, ['wait', 'work', '--after', String(head), '--timeout', '30s', '--json'], env)
    await polling('events')
    state.down = true
    // Written only once the wait has been refused: what it then gets, it got by trying again.
    await refusing('events')
    await owner.post({ channel: 'work', text: 'posted while the gateway was down' })
    state.down = false
    const waited = await ended(waiting)
    expect(waited.code).toBe(0)
    expect(JSON.parse(waited.stdout).event.data.text).toBe('posted while the gateway was down')
    await close()
  }, 60_000)

  it('claim --ready --wait and inbox --wait ride it out too, once they are waiting', async () => {
    const { state, polling, refusing, ended, owner, dir, env, close } = await behindGateway()
    const claiming = cliStart(dir, ['tasks', 'claim', '--ready', 'work', '--wait', '30s', '--json', '--as', 'fixer'], env)
    const inbox = cliStart(dir, ['inbox', '--wait', '30s', '--json', '--as', 'fixer'], env)
    await Promise.all([polling('taskClaim'), polling('events')])
    state.down = true
    await Promise.all([refusing('taskClaim'), refusing('events')])
    await owner.taskCreate({ channel: 'work', text: 'fix it', for: 'fixer' })
    state.down = false
    expect((await ended(claiming)).code).toBe(0)
    expect(JSON.parse((await ended(inbox)).stdout).items.length).toBeGreaterThan(0)
    await close()
  }, 60_000)

  it('an outage that outlasts the deadline says what went wrong, and one from the start is said at once', async () => {
    const { state, polling, ended, dir, env, close } = await behindGateway()
    const outlasting = cliStart(dir, ['wait', 'work', '--timeout', '3s', '--json'], env)
    await polling('events')
    state.down = true
    const outlasted = await ended(outlasting)
    expect([outlasted.code, JSON.parse(outlasted.stderr).error.reason]).toEqual([1, 'bad_answer'])
    // Out of reach from the first request: said as any command says it, not waited for until --timeout.
    const startedAt = Date.now()
    const unreached = await cli(dir, ['wait', 'work', '--timeout', '30s', '--json'], { env })
    expect([unreached.code, JSON.parse(unreached.stderr).error.reason]).toEqual([1, 'bad_answer'])
    expect(Date.now() - startedAt).toBeLessThan(15_000)
    await close()
  }, 60_000)

  // Windows: a stop from another process ends this one at once, so it can't stop cleanly or exit 0/130.
  it.skipIf(WINDOWS)('a tail follows through an outage, and Ctrl-C during one stops at once, not after the pause', async () => {
    const { state, polling, ended, dir, env, close } = await behindGateway()
    const tailing = cliStart(dir, ['tail', 'work'], env)
    await polling('events')
    state.down = true
    // Tries at about 0, 0.5, 1.5 and 3.5 s: at 4 s it is in a pause that runs to 7.5 s.
    await new Promise((resolve) => setTimeout(resolve, 4000))
    const stoppedAt = Date.now()
    tailing.child.kill('SIGINT')
    expect((await ended(tailing)).code).toBe(130)
    expect(Date.now() - stoppedAt).toBeLessThan(2000)
    await close()
  }, 60_000)

  it("a refusal isn't an outage: it ends the wait at once", async () => {
    const { dir, env, close } = await behindGateway()
    const refused = await cli(dir, ['wait', 'work', '--timeout', '30s', '--json'], { env: { ...env, MUSTER_TOKEN: 'not-a-token' } })
    expect(refused.code).toBe(1)
    expect(JSON.parse(refused.stderr).error.reason).not.toBe('bad_answer')
    await close()
  }, 60_000)
})

/** The feeds' timer, run by hand: `tick()` runs what is timed, as its `ms` going by would, and lets the feeds act on it. */
function handTimer() {
  let due: { fn: () => Promise<void>; ms: number } | null = null
  const timer: FeedTimer = (fn, ms) => {
    const entry = { fn, ms }
    due = entry
    return () => {
      if (due === entry) due = null
    }
  }
  return {
    timer,
    /** How far off what is timed is, or null when nothing is. */
    ms: () => due?.ms ?? null,
    async tick() {
      const now = due
      due = null
      if (!now) throw new Error('nothing is timed')
      await now.fn()
      await settle()
    },
  }
}

/** Lets what is already under way in this process finish: no time passes. */
const settle = () => new Promise((resolve) => setImmediate(resolve))

/** Opens a feed and reads it as it comes. */
async function feedOf(url: string, token: string, query = '') {
  const response = await fetch(`${url}/feed?${query}`, { headers: { authorization: `Bearer ${token}` } })
  expect(response.status).toBe(200)
  const reader = response.body!.getReader()
  let text = ''
  let ended = false
  const until = async (wanted: string) => {
    while (!text.includes(wanted)) {
      const chunk = await reader.read()
      if (chunk.done) throw new Error(`the feed ended before ${wanted}`)
      text += new TextDecoder().decode(chunk.value)
    }
  }
  await until(': connected')
  return {
    until,
    /** Resolves once the server ends the stream, with everything it sent. */
    end: async () => {
      while (!ended) {
        const chunk = await reader.read()
        ended = chunk.done
        if (chunk.value) text += new TextDecoder().decode(chunk.value)
      }
      return text
    },
    close: () => reader.cancel().catch(() => {}),
  }
}

describe('the live feed', () => {
  it('a write through the server reaches an open feed at once, without waiting for a look at the head', async () => {
    const time = clock()
    const hand = handTimer()
    const backend = file({ memory: true, principal: 'local:user:ada', now: time.now })
    const key = randomBytes(32)
    const server = await listen({ backend, key, now: () => time.now().getTime(), feedTimer: hand.timer })
    const token = mint(key, { sub: 'local:user:ada', profile: null, exp: Math.floor(time.now().getTime() / 1000) + 600 })
    const feed = await feedOf(server.url, token, 'channel=work')
    // Through the server, as an agent writes: nothing is ticked, so only the write itself can wake the feed.
    await board({ backend: http({ url: server.url, token }) }).post({ channel: 'work', text: 'over http' })
    await feed.until('over http')
    // And by the process itself, as a watcher or a sync does.
    await board({ backend }).post({ channel: 'work', text: 'in process' })
    await feed.until('in process')
    expect(hand.ms()).toBe(2000)
    await feed.close()
    await server.close()
  })

  it('a write from another process reaches an open feed at the next look at the head, 2 seconds at most', async () => {
    const dir = tempDir()
    const time = clock()
    const hand = handTimer()
    const backend = file({ dir: join(dir, 'board'), principal: 'local:user:ada', now: time.now })
    const key = randomBytes(32)
    const server = await listen({ backend, key, now: () => time.now().getTime(), feedTimer: hand.timer })
    const feed = await feedOf(server.url, mint(key, { sub: 'local:user:ada', profile: null, exp: Math.floor(Date.now() / 1000) + 600 }), 'channel=work')
    expect((await cli(dir, ['post', 'work', 'from another process'])).code).toBe(0)
    // One look at the head, which is timed 2 seconds out, finds it.
    expect(hand.ms()).toBe(2000)
    await hand.tick()
    await feed.until('from another process')
    await feed.close()
    await server.close()
  })

  it('a token revoked by another process ends its feed within 4 seconds, and one revoked through the server at once', async () => {
    const dir = tempDir()
    const time = clock()
    const hand = handTimer()
    const backend = file({ dir: join(dir, 'board'), principal: 'local:user:ada', now: time.now })
    const key = backend.signingKey!()
    const server = await listen({ backend, key, now: () => time.now().getTime(), feedTimer: hand.timer })
    const elsewhere = await backend.tokens.create({ profile: 'fixer', can: { 'work/': ['read'] }, ttl: 600 })
    const here = await backend.tokens.create({ profile: 'fixer', can: { 'work/': ['read'] }, ttl: 600 })
    const owner = await backend.tokens.create({ profile: null, can: {}, ttl: 600 })
    const first = await feedOf(server.url, elsewhere.token, 'channel=work')
    const second = await feedOf(server.url, here.token, 'channel=work')
    expect((await cli(dir, ['token', 'revoke', elsewhere.record.id])).code).toBe(0)
    // Two looks at the head, 2 seconds apart, and the second checks every feed's token again.
    expect(hand.ms()).toBe(2000)
    await hand.tick()
    expect(hand.ms()).toBe(2000)
    await hand.tick()
    await first.end()
    // Through the server's own route: nothing is ticked.
    await board({ backend: http({ url: server.url, token: owner.token }) }).backend.tokens.revoke({ id: here.record.id })
    await second.end()
    await server.close()
  })

  it('a token revoked in the process by any path ends its feed at once, and what is written next never reaches it', async () => {
    const time = clock()
    const hand = handTimer()
    const key = randomBytes(32)
    const backend = file({ memory: true, principal: 'local:user:ada', now: time.now, key })
    const server = await listen({ backend, key, now: () => time.now().getTime(), feedTimer: hand.timer })
    const made = await backend.tokens.create({ profile: 'fixer', can: { 'work/': ['read'] }, ttl: 600 })
    const feed = await feedOf(server.url, made.token, 'channel=work')
    // The library's own call, as a module or the CLI on the board's machine makes it: not the server's route.
    await backend.tokens.revoke({ id: made.record.id })
    // It ends with nothing written and nothing ticked: the revoke alone ends it.
    const ended = feed.end()
    await ended
    await board({ backend }).post({ channel: 'work', text: 'after the revoke' })
    expect(await ended).not.toContain('after the revoke')
    await server.close()
  })

  it('a token revoked by another process reads nothing more once a write wakes its feed, before any check is due', async () => {
    const dir = tempDir()
    const time = clock()
    const hand = handTimer()
    const backend = file({ dir: join(dir, 'board'), principal: 'local:user:ada', now: time.now })
    const key = backend.signingKey!()
    const server = await listen({ backend, key, now: () => time.now().getTime(), feedTimer: hand.timer })
    const made = await backend.tokens.create({ profile: 'fixer', can: { 'work/': ['read'] }, ttl: 600 })
    const feed = await feedOf(server.url, made.token, 'channel=work')
    expect((await cli(dir, ['token', 'revoke', made.record.id])).code).toBe(0)
    // Nothing is ticked: the write wakes the feed, and the read it would make is refused.
    await board({ backend }).post({ channel: 'work', text: 'after the revoke' })
    expect(await feed.end()).not.toContain('after the revoke')
    await server.close()
  })

  it('a token that ran out gets nothing on the next write, before any check is due', async () => {
    const time = clock()
    const hand = handTimer()
    const key = randomBytes(32)
    const backend = file({ memory: true, principal: 'local:user:ada', now: time.now, key })
    const server = await listen({ backend, key, now: () => time.now().getTime(), feedTimer: hand.timer })
    const token = mint(key, { sub: 'local:user:ada', profile: null, exp: Math.floor(time.now().getTime() / 1000) + 60 })
    const feed = await feedOf(server.url, token, 'channel=work')
    time.advance(61_000)
    await board({ backend }).post({ channel: 'work', text: 'after it ran out' })
    expect(await feed.end()).not.toContain('after it ran out')
    await server.close()
  })

  it('50 idle feeds cost one look at the head per 2 seconds and a token check each per 4, and a write one read each', async () => {
    const time = clock()
    const hand = handTimer()
    const key = randomBytes(32)
    const backend = file({ memory: true, principal: 'local:user:ada', now: time.now, key })
    const counts = { head: 0, events: 0, revoked: 0 }
    const counted: Backend = {
      ...backend,
      head: async (caller) => {
        counts.head++
        return backend.head(caller)
      },
      events: async (caller, request) => {
        counts.events++
        return backend.events(caller, request)
      },
    }
    const registry = backend.registry!()
    const tokens: Registry = {
      ...registry,
      revoked: (id) => {
        counts.revoked++
        return registry.revoked(id)
      },
    }
    const server = await listen({ backend: counted, key, tokens, now: () => time.now().getTime(), feedTimer: hand.timer })
    const made = await backend.tokens.create({ profile: null, can: {}, ttl: 600 })
    const feeds = []
    for (let i = 0; i < 50; i++) feeds.push(await feedOf(server.url, made.token, 'channel=work'))
    // Each has read once since it opened.
    for (let i = 0; i < 100 && counts.events < 100; i++) await settle()
    Object.assign(counts, { head: 0, events: 0, revoked: 0 })
    for (let i = 0; i < 10; i++) await hand.tick()
    // 20 seconds: ten looks at the head in all, no reads, five checks of each token. Polling every 500 ms was 2,000.
    expect(counts).toEqual({ head: 10, events: 0, revoked: 250 })
    // A write that appends nothing to the log (a lease, a cursor) wakes nobody.
    await backend.leases!.take({ name: 'tick', holder: 'test', ttl: 30_000 })
    await settle()
    expect(counts.events).toBe(0)
    // A write that does: one read each, each after a check of its token, and no look at the head.
    await board({ backend }).post({ channel: 'work', text: 'for all' })
    await Promise.all(feeds.map((feed) => feed.until('for all')))
    expect(counts).toEqual({ head: 10, events: 50, revoked: 300 })
    // Once none is open, nothing is timed.
    await Promise.all(feeds.map((feed) => feed.close()))
    for (let i = 0; i < 100 && hand.ms() !== null; i++) await settle()
    expect(hand.ms()).toBeNull()
    await server.close()
  })
})
