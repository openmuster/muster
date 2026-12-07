import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import type { Io } from '../src/cli/context.ts'
import { main } from '../src/cli/main.ts'
import { answer, headerProblem, refusal } from '../src/cli/mcp.ts'
import { file, listen } from '../src/index.ts'
import { BIN, cli, cliStart, printed, systemEnv, tempDir, WINDOWS } from './helpers.ts'
import { boardKey, mint } from '../src/serve/token.ts'

/** Starts `mu mcp` and speaks to it as an agent's MCP client would: one JSON message per line, answers matched by id. */
function client(dir: string, env: Record<string, string> = {}) {
  const child = spawn(process.execPath, [BIN, 'mcp'], { env: { ...systemEnv(dir), PATH: process.env.PATH, HOME: dir, MUSTER_DIR: join(dir, 'board'), MUSTER_CONFIG: join(dir, 'config'), USER: 'ada', LOGNAME: 'ada', ...env }, stdio: ['pipe', 'pipe', 'pipe'] })
  const waiting = new Map<number, (message: any) => void>()
  const notes: any[] = []
  /** Told of each notification as it comes, and of the end. */
  const listeners = new Set<() => void>()
  let stderr = ''
  let gone: string | null = null
  child.stderr.on('data', (chunk) => (stderr += chunk))
  child.on('exit', (code, signal) => {
    gone = `mu mcp exited (${code ?? signal}):\n${stderr}`
    for (const listener of listeners) listener()
  })
  let buffer = ''
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    for (let at = buffer.indexOf('\n'); at !== -1; at = buffer.indexOf('\n')) {
      const message = JSON.parse(buffer.slice(0, at))
      buffer = buffer.slice(at + 1)
      if (message.id === undefined) {
        notes.push(message)
        for (const listener of listeners) listener()
      } else waiting.get(message.id)?.(message)
    }
  })
  /**
   * The next notification of a method, as it arrives: no time limit but the test's own, and a failure with what
   * mu printed if it exits first. With `ms`, null once that long has passed without one, to show none comes.
   */
  const note = (method: string, ms?: number) =>
    new Promise<any>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const done = () => (listeners.delete(look), clearTimeout(timer))
      const look = () => {
        const at = notes.findIndex((each) => each.method === method)
        if (at !== -1) return done(), resolve(notes.splice(at, 1)[0])
        if (gone !== null) return done(), reject(new Error(gone))
      }
      listeners.add(look)
      if (ms !== undefined) timer = setTimeout(() => (done(), resolve(null)), ms)
      look()
    })
  let next = 0
  const ask = (method: string, params?: object) =>
    new Promise<any>((resolve) => {
      const id = ++next
      waiting.set(id, resolve)
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  const mu = async (...args: string[]) => (await ask('tools/call', { name: 'mu', arguments: { args } })).result
  const exited = new Promise<void>((resolve) => child.on('exit', () => resolve()))
  /** Closes its input, as a client that goes away does, and waits for it to finish. */
  const end = async () => (child.stdin.end(), await exited)
  return { ask, mu, note, notes, raw: (line: string) => child.stdin.write(`${line}\n`), waiting, end, close: () => child.kill() }
}

/** The envelope of a 2026-07-28 client that follows tasks. */
const FOLLOWS = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/tasks': {} } } }

/** Creates a board task on the work channel and answers its ID. */
const created = async (dir: string, title: string): Promise<number> => JSON.parse((await cli(dir, ['tasks', 'create', 'work', title, '--json'])).stdout).task.id

/** Each board task's state, by ID. */
const states = async (dir: string): Promise<Record<number, string>> => Object.fromEntries(JSON.parse((await cli(dir, ['tasks', '--state', 'all', '--json'])).stdout).tasks.map((task: any) => [task.id, task.state]))

/** Reads until what it reads is what the test waits for: no time limit but the test's own. */
async function until<T>(read: () => Promise<T>, ready: (value: T) => boolean): Promise<T> {
  for (;;) {
    const value = await read()
    if (ready(value)) return value
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
}

describe('mu mcp', () => {
  // Each test waits for what it reads, so this bounds only one that hangs.
  const BOUND = 60_000

  it('introduces itself and offers one tool, with the arguments mu takes', async () => {
    const mcp = client(tempDir())
    const hello = await mcp.ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } })
    expect(hello.result).toMatchObject({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'muster' } })
    mcp.raw(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }))
    const tools = (await mcp.ask('tools/list')).result.tools
    expect(tools.map((tool: any) => [tool.name, tool.inputSchema.required])).toEqual([['mu', ['args']]])
    mcp.close()
  })

  it('an agent with no shell posts, reads, takes a task and settles it, on the same board the CLI uses', async () => {
    const dir = tempDir()
    const mcp = client(dir, { MUSTER_PROFILE: 'ide-agent' })
    expect((await mcp.mu('post', 'general', 'hello from an agent with no shell')).content[0].text).toBe('posted  #1  #general')
    // The docs that ship are there too: a search, and a long page whole.
    expect((await mcp.mu('docs', 'search', 'a claim from a run that keeps nothing')).content[0].text).toMatch(/^concepts\/tasks\s+A claim from a run that keeps nothing$/m)
    const long = (await mcp.mu('docs', 'guides/sandboxed-agents')).content[0].text as string
    expect(long.length).toBeGreaterThan(30_000)
    expect(long.trimEnd().endsWith(readFileSync(join(import.meta.dirname, '..', 'docs', '03-guides', '06-sandboxed-agents.md'), 'utf8').trimEnd().split('\n').at(-1)!)).toBe(true)
    await cli(dir, ['tasks', 'create', 'work', 'summarise the design'])
    const claimed = await mcp.mu('tasks', 'claim', '--ready', 'work')
    expect([claimed.isError, claimed.content[0].text]).toEqual([false, expect.stringMatching(/^#2  yours for 15m/)])
    expect((await mcp.mu('tasks', 'complete', '2', 'summary posted')).isError).toBe(false)
    // The CLI sees what the tool wrote, and who wrote it.
    expect((await cli(dir, ['read', 'general'])).stdout).toMatch(/ide-agent via \S+/)
    expect(JSON.parse((await cli(dir, ['tasks', '--state', 'all', '--json'])).stdout).tasks[0]).toMatchObject({ state: 'completed', result: 'summary posted' })
    // A failure comes back as the CLI words it, marked as one, and --json gives a document.
    const missing = await mcp.mu('read', '999', '--json')
    expect([missing.isError, JSON.parse(missing.content[0].text).error.reason]).toEqual([true, 'not_found'])
    mcp.close()
  })

  it('answers many held tasks through the tool, as the CLI does', async () => {
    const dir = tempDir()
    await cli(dir, ['tasks', 'create', 'work', 'retry 3 or 5?', '--hold', 'needs_input'])
    await cli(dir, ['tasks', 'create', 'work', 'which region?', '--hold', 'needs_input'])
    const mcp = client(dir)
    const answered = await mcp.mu('tasks', 'answer', '--channel', 'work', 'use the defaults')
    expect([answered.isError, answered.content[0].text]).toEqual([false, 'answered  #1  ready\nanswered  #4  ready'])
    expect(await states(dir)).toEqual({ 1: 'ready', 4: 'ready' })
    mcp.close()
  })

  it('a wait with no limit is given one, so a tool call always returns', async () => {
    const mcp = client(tempDir())
    await mcp.mu('post', 'general', 'x')
    const waited = await mcp.mu('wait', 'general', '--timeout', '1s')
    expect([waited.isError, waited.content[0].text]).toEqual([true, expect.stringContaining('Nothing matched')])
    mcp.close()
  })

  it('a claim the client gave up waiting for takes nothing, and the next call is answered while it waits', async () => {
    const dir = tempDir()
    const mcp = client(dir, { MUSTER_PROFILE: 'ide-agent' })
    await mcp.mu('whoami')
    const id = 99
    const answered = new Promise<any>((resolve) => mcp.waiting.set(id, resolve))
    mcp.raw(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'mu', arguments: { args: ['tasks', 'claim', '--ready', 'work', '--wait', '10m'] } } }))
    // While the claim waits, another call on the same connection is answered.
    expect(await mcp.ask('ping')).toMatchObject({ result: {} })
    mcp.raw(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'gave up' } }))
    // Read in order: once the ping after it is answered, the cancel has been read.
    await mcp.ask('ping')
    await cli(dir, ['tasks', 'create', 'work', 'nobody is listening for this'])
    await new Promise((resolve) => setTimeout(resolve, 2500))
    const tasks = JSON.parse((await cli(dir, ['tasks', '--state', 'all', '--json'])).stdout).tasks
    expect(tasks.map((task: any) => task.state)).toEqual(['ready'])
    // A cancelled request gets no answer.
    expect(await Promise.race([answered, new Promise((resolve) => setTimeout(() => resolve('none'), 200))])).toBe('none')
    mcp.close()
  }, BOUND)

  it('speaks protocol revision 2026-07-28: no handshake, an envelope on every request, and a version it names', async () => {
    const mcp = client(tempDir(), { MUSTER_PROFILE: 'ide-agent' })
    const envelope = (version = '2026-07-28') => ({ 'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientCapabilities': {}, 'io.modelcontextprotocol/clientInfo': { name: 'test', version: '0' } })
    const discovered = (await mcp.ask('server/discover', { _meta: envelope() })).result
    expect(discovered).toMatchObject({ resultType: 'complete', supportedVersions: expect.arrayContaining(['2026-07-28', '2025-06-18']), capabilities: { tools: {} }, ttlMs: 0, cacheScope: 'private' })
    expect(discovered._meta['io.modelcontextprotocol/serverInfo']).toMatchObject({ name: 'muster' })
    // A call needs no initialize first, and says what kind of result it is.
    const posted = (await mcp.ask('tools/call', { name: 'mu', arguments: { args: ['post', 'general', 'hello'] }, _meta: envelope() })).result
    expect(posted).toMatchObject({ resultType: 'complete', isError: false, content: [{ type: 'text', text: 'posted  #1  #general' }] })
    expect((await mcp.ask('tools/list', { _meta: envelope() })).result).toMatchObject({ resultType: 'complete', tools: [{ name: 'mu' }], ttlMs: 0 })
    // A revision it doesn't speak is refused with the ones it does, and a request with half an envelope is malformed.
    const old = (await mcp.ask('tools/list', { _meta: envelope('2099-01-01') })).error
    expect(old).toMatchObject({ code: -32022, data: { requested: '2099-01-01', supported: expect.arrayContaining(['2026-07-28']) } })
    expect((await mcp.ask('tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } })).error.code).toBe(-32602)
    expect((await mcp.ask('initialize', { protocolVersion: '2026-07-28', capabilities: {}, clientInfo: { name: 'x', version: '0' }, _meta: envelope() })).error.code).toBe(-32601)
    // A client of an earlier revision that asks for one this server doesn't know gets the newest it does.
    expect((await mcp.ask('initialize', { protocolVersion: '2099-01-01', capabilities: {}, clientInfo: { name: 'x', version: '0' } })).result.protocolVersion).toBe('2025-11-25')
    mcp.close()
  })

  it('offers the board\'s log as MCP events, polled from a cursor with the filters mu tail takes', async () => {
    const dir = tempDir()
    const mcp = client(dir, { MUSTER_PROFILE: 'ide-agent' })
    const _meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/events': {} } } }
    expect((await mcp.ask('server/discover', { _meta })).result.capabilities.extensions).toHaveProperty(['io.modelcontextprotocol/events'])
    const listed = (await mcp.ask('events/list', { _meta })).result
    expect(listed.events.map((event: any) => [event.name, event.delivery])).toEqual([['board.event', ['poll', 'push']], ['message.posted', ['poll', 'push']], ['task.changed', ['poll', 'push']]])
    // A client of an earlier revision isn't offered them.
    expect((await mcp.ask('events/list', {})).error.code).toBe(-32601)
    const poll = async (name: string, cursor: string | null, extra: object = {}) => await mcp.ask('events/poll', { name, cursor, ...extra, _meta })
    // No cursor means from now: nothing yet, and a cursor to read on from.
    const start = (await poll('message.posted', null)).result
    expect(start).toMatchObject({ resultType: 'complete', events: [], truncated: false, hasMore: false })
    await cli(dir, ['post', 'general', 'first'])
    await cli(dir, ['post', 'ops', 'second'])
    await cli(dir, ['tasks', 'create', 'work', 'fix the redirect'])
    const posted = (await poll('message.posted', start.cursor)).result
    expect(posted.events.map((event: any) => [event.name, event.data.type, event.data.message.text])).toEqual([['message.posted', 'message.posted', 'first'], ['message.posted', 'message.posted', 'second'], ['message.posted', 'message.posted', 'fix the redirect']])
    expect(posted.events[0]).toMatchObject({ eventId: expect.any(String), timestamp: expect.any(String) })
    // The filters are the ones mu tail takes, and a cursor read past is not read again.
    expect((await poll('message.posted', start.cursor, { arguments: { channel: 'ops' } })).result.events.map((event: any) => event.data.message.text)).toEqual(['second'])
    expect((await poll('message.posted', posted.cursor)).result.events).toEqual([])
    expect((await poll('task.changed', start.cursor)).result.events.map((event: any) => event.data.type)).toEqual(['task.created'])
    expect((await poll('board.event', start.cursor, { arguments: { types: ['task.'] } })).result.events.map((event: any) => event.data.type)).toEqual(['task.created'])
    // A page holds maxEvents and says more is waiting.
    const first = (await poll('message.posted', start.cursor, { maxEvents: 1 })).result
    expect([first.events.length, first.hasMore, first.nextPollMs]).toEqual([1, true, 0])
    // A cursor this board never gave starts again from now, and says events may have been missed.
    expect((await poll('message.posted', '999999')).result).toMatchObject({ events: [], truncated: true, cursor: posted.cursor })
    expect((await poll('no.such', null)).error.code).toBe(-32023)
    expect((await poll('message.posted', null, { arguments: { colour: 'red' } })).error.code).toBe(-32602)
    expect((await poll('message.posted', 'yesterday')).error.code).toBe(-32602)
    mcp.close()
  }, BOUND)

  it('streams events as they are written, replays from a cursor, beats while quiet, and stops when cancelled', async () => {
    const dir = tempDir()
    const mcp = client(dir, { MUSTER_PROFILE: 'ide-agent' })
    const _meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} }
    await cli(dir, ['post', 'general', 'before the stream'])
    const id = 70
    const ended = new Promise<any>((resolve) => mcp.waiting.set(id, resolve))
    // From cursor 0: what was already written comes first, then what is written while it is open.
    mcp.raw(JSON.stringify({ jsonrpc: '2.0', id, method: 'events/stream', params: { name: 'message.posted', cursor: '0', heartbeatMs: 5000, _meta } }))
    const active = await mcp.note('notifications/events/active')
    expect(active.params).toMatchObject({ cursor: '0', heartbeatMs: 5000, _meta: { 'io.modelcontextprotocol/subscriptionId': id } })
    expect((await mcp.note('notifications/events/event')).params).toMatchObject({ name: 'message.posted', cursor: expect.any(String), data: { message: { text: 'before the stream' } }, _meta: { 'io.modelcontextprotocol/subscriptionId': id } })
    // The connection stays usable while the stream is open.
    expect((await mcp.ask('ping')).result).toEqual({})
    await cli(dir, ['reply', '1', 'while it is open'])
    expect((await mcp.note('notifications/events/event')).params.data.message.text).toBe('while it is open')
    // Nothing happens for a heartbeat: it says it is still there, with where it has read to.
    expect((await mcp.note('notifications/events/heartbeat')).params).toMatchObject({ cursor: expect.any(String), _meta: { 'io.modelcontextprotocol/subscriptionId': id } })
    mcp.raw(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id } }))
    await mcp.ask('ping')
    await cli(dir, ['post', 'general', 'after it was cancelled'])
    expect(await mcp.note('notifications/events/event', 2500)).toBeNull()
    expect(await Promise.race([ended, new Promise((resolve) => setTimeout(() => resolve('none'), 100))])).toBe('none')
    // A stream that can't start is refused before anything is sent.
    expect((await mcp.ask('events/stream', { name: 'no.such', cursor: null, _meta })).error.code).toBe(-32023)
    mcp.close()
  }, BOUND)

  it('a call that waits is a task to a client that follows tasks: collected with tasks/get, given up with tasks/cancel', async () => {
    const dir = tempDir()
    const mcp = client(dir, { MUSTER_PROFILE: 'ide-agent' })
    const claim = async () => (await mcp.ask('tools/call', { name: 'mu', arguments: { args: ['tasks', 'claim', '--ready', 'work', '--wait', '10m'] }, _meta: FOLLOWS })).result
    const get = async (taskId: string) => (await mcp.ask('tasks/get', { taskId, _meta: FOLLOWS })).result
    expect((await mcp.ask('server/discover', { _meta: FOLLOWS })).result.capabilities.extensions).toHaveProperty(['io.modelcontextprotocol/tasks'])
    // The call answers at once with a handle, and the claim waits on behind it.
    const first = await claim()
    expect(first).toMatchObject({ resultType: 'task', taskId: expect.any(String), status: 'working', ttlMs: expect.any(Number), pollIntervalMs: expect.any(Number) })
    expect(await get(first.taskId)).toMatchObject({ resultType: 'complete', taskId: first.taskId, status: 'working' })
    const id = await created(dir, 'fix the redirect')
    const done = await until(() => get(first.taskId), (task) => task.status !== 'working')
    expect(done).toMatchObject({ status: 'completed', result: { resultType: 'complete', isError: false, content: [{ type: 'text', text: expect.stringMatching(new RegExp(`^#${id} {2}yours for`)) }] } })
    // A result read is the client's: cancelling the finished task gives nothing back.
    expect((await mcp.ask('tasks/cancel', { taskId: first.taskId, _meta: FOLLOWS })).result).toMatchObject({ resultType: 'complete' })
    expect(await states(dir)).toEqual({ [id]: 'claimed' })
    // Cancelled while it waits, it stops, and takes nothing written after.
    const second = await claim()
    await mcp.ask('tasks/cancel', { taskId: second.taskId, _meta: FOLLOWS })
    expect(await get(second.taskId)).toMatchObject({ status: 'cancelled' })
    const later = await created(dir, 'nobody is waiting for this')
    await new Promise((resolve) => setTimeout(resolve, 2500))
    expect((await states(dir))[later]).toBe('ready')
    // A call that doesn't wait answers as it always did.
    expect((await mcp.ask('tools/call', { name: 'mu', arguments: { args: ['whoami'] }, _meta: FOLLOWS })).result.resultType).toBe('complete')
    // An ID that names no task, and a client that doesn't follow tasks, are refused.
    expect((await mcp.ask('tasks/get', { taskId: 'no-such-task', _meta: FOLLOWS })).error.code).toBe(-32602)
    const plain = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} }
    expect((await mcp.ask('tasks/get', { taskId: first.taskId, _meta: plain })).error).toMatchObject({ code: -32021, data: { requiredCapabilities: { extensions: { 'io.modelcontextprotocol/tasks': {} } } } })
    mcp.close()
  }, BOUND)

  it('a call returns within 50s, however long it asks to wait, and a task waits on past that', async () => {
    const dir = tempDir()
    const mcp = client(dir, { MUSTER_PROFILE: 'ide-agent' })
    await mcp.mu('post', 'general', 'x')
    const startedAt = Date.now()
    const inline = mcp.mu('wait', 'general', '--timeout', '10m')
    const handle = (await mcp.ask('tools/call', { name: 'mu', arguments: { args: ['tasks', 'claim', '--ready', 'work', '--wait', '2m'] }, _meta: FOLLOWS })).result
    const waited = await inline
    expect([waited.isError, waited.content[0].text, Date.now() - startedAt < 58_000]).toEqual([true, expect.stringContaining('Nothing matched'), true])
    // Past the 50s a call is held to, the task is still waiting, and still takes what comes.
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, 52_000 - (Date.now() - startedAt))))
    const id = await created(dir, 'fix the redirect')
    const done = await until(async () => (await mcp.ask('tasks/get', { taskId: handle.taskId, _meta: FOLLOWS })).result, (task) => task.status !== 'working')
    expect(done).toMatchObject({ status: 'completed', result: { content: [{ text: expect.stringMatching(new RegExp(`^#${id} {2}yours for`)) }] } })
    mcp.close()
  }, 90_000)

  it('a claim a task made that nobody collected is given back, when cancelled and when the client goes away', async () => {
    const dir = tempDir()
    const mcp = client(dir, { MUSTER_PROFILE: 'ide-agent' })
    const claim = async () => (await mcp.ask('tools/call', { name: 'mu', arguments: { args: ['tasks', 'claim', '--ready', 'work', '--wait', '10m'] }, _meta: FOLLOWS })).result
    const first = await claim()
    const id = await created(dir, 'fix the redirect')
    await until(() => states(dir), (now) => now[id] === 'claimed')
    // Finished but never read, then cancelled: the claim goes back.
    await mcp.ask('tasks/cancel', { taskId: first.taskId, _meta: FOLLOWS })
    expect(await states(dir)).toEqual({ [id]: 'ready' })
    // Finished but never read, and the client goes away: the claim goes back.
    await claim()
    await until(() => states(dir), (now) => now[id] === 'claimed')
    await mcp.end()
    expect(await states(dir)).toEqual({ [id]: 'ready' })
  }, BOUND)

  it('giving back a task\'s claim never touches a newer claim on the same board task', async () => {
    const dir = tempDir()
    const mcp = client(dir, { MUSTER_PROFILE: 'ide-agent' })
    const handle = (await mcp.ask('tools/call', { name: 'mu', arguments: { args: ['tasks', 'claim', '--ready', 'work', '--wait', '10m'] }, _meta: FOLLOWS })).result
    const id = await created(dir, 'fix the redirect')
    await until(() => states(dir), (now) => now[id] === 'claimed')
    // The agent lets that claim go and takes the task again, in calls of its own: a claim the task didn't make.
    expect((await mcp.mu('tasks', 'release', String(id))).isError).toBe(false)
    expect((await mcp.mu('tasks', 'claim', String(id))).isError).toBe(false)
    // Cancelling the task gives back only what the task claimed, and that is gone already.
    await mcp.ask('tasks/cancel', { taskId: handle.taskId, _meta: FOLLOWS })
    expect(await states(dir)).toEqual({ [id]: 'claimed' })
    // The newer claim is the agent's, and settles.
    expect((await mcp.mu('tasks', 'complete', String(id), 'fixed')).isError).toBe(false)
    mcp.close()
  }, BOUND)

  it('follows tasks with subscriptions/listen: acknowledged, then each change, then done when they finish', async () => {
    const dir = tempDir()
    const mcp = client(dir, { MUSTER_PROFILE: 'ide-agent' })
    const handle = (await mcp.ask('tools/call', { name: 'mu', arguments: { args: ['tasks', 'claim', '--ready', 'work', '--wait', '10m'] }, _meta: FOLLOWS })).result
    const id = 81
    const ended = new Promise<any>((resolve) => mcp.waiting.set(id, resolve))
    mcp.raw(JSON.stringify({ jsonrpc: '2.0', id, method: 'subscriptions/listen', params: { notifications: { taskIds: [handle.taskId, 'not-a-task'] }, _meta: FOLLOWS } }))
    // Only the IDs that name this caller's tasks are followed.
    expect((await mcp.note('notifications/subscriptions/acknowledged')).params).toMatchObject({ notifications: { taskIds: [handle.taskId] }, _meta: { 'io.modelcontextprotocol/subscriptionId': id } })
    const task = await created(dir, 'fix the redirect')
    const pushed = (await mcp.note('notifications/tasks')).params
    expect(pushed).toMatchObject({ taskId: handle.taskId, status: 'completed', result: { resultType: 'complete', content: [{ text: expect.stringMatching(new RegExp(`^#${task} {2}yours for`)) }] }, _meta: { 'io.modelcontextprotocol/subscriptionId': id } })
    expect((await ended).result).toMatchObject({ resultType: 'complete' })
    // A result pushed is a result delivered: the client keeps the claim, even when it goes away.
    await mcp.end()
    expect(await states(dir)).toEqual({ [task]: 'claimed' })
  }, BOUND)

  it('gives no shell and no way to the machine\'s files, and answers a bad request without dying', async () => {
    expect(refusal(['tasks', 'run', '1', '--', 'sh'])).toMatch(/after "--"|starts a command/)
    expect(refusal(['tasks', 'run', '1'])).toMatch(/starts a command/)
    expect(refusal(['tasks', 'plan', '/etc/hosts'])).toMatch(/reads a plan from this machine/)
    expect(refusal(['tasks', 'plan', '-'])).toMatch(/reads a plan from this machine/)
    // The verb is found wherever it sits: a flag put before it doesn't hide it.
    expect(refusal(['tasks', '--json', 'run', '1'])).toMatch(/starts a command/)
    expect(refusal(['tasks', '--label', 'a=b', 'run', '--ready', 'work'])).toMatch(/starts a command/)
    expect(refusal(['tasks', '--json', 'run', '--', 'sh', '-c', 'id'])).toMatch(/after "--"/)
    expect(refusal(['schemas', '--json', 'add', 'x@1'])).toMatch(/reads a file/)
    // Which board and which name were set by whoever started the server.
    expect(refusal(['read', 'general', '--board', 'other'])).toMatch(/--board is not available/)
    expect(refusal(['read', 'general', '--board=other'])).toMatch(/--board is not available|Unknown/)
    expect(refusal(['post', 'general', 'x', '--as', 'someone-else'])).toMatch(/--as is not available/)
    expect(refusal(['read', 'general', '--url', 'https://elsewhere.example/api/board'])).toMatch(/--url is not available/)
    expect(refusal(['run', '1', '--agent', 'claude'])).toMatch(/isn't available/)
    expect(refusal(['serve'])).toMatch(/isn't available/)
    expect(refusal(['token', 'create'])).toMatch(/isn't available/)
    expect(refusal(['post', 'general', '--file', '/etc/passwd'])).toMatch(/Reading a file/)
    expect(refusal(['post', 'general', 'x', '--attach=/etc/passwd'])).toMatch(/Reading a file/)
    expect(refusal(['post', 'general', '-'])).toMatch(/Reading a file/)
    expect(refusal(['read', 'general', '--dir', '/elsewhere'])).toMatch(/--dir is not available/)
    expect(refusal(['schemas', 'add', 'x@1'])).toMatch(/reads a file/)
    expect(refusal(['read', 'general'])).toBeNull()
    const mcp = client(tempDir())
    const blocked = await mcp.mu('tasks', 'run', '1', '--', 'sh')
    expect([blocked.isError, blocked.content[0].text]).toEqual([true, expect.stringMatching(/after "--"|starts a command/)])
    // And the real thing: with the verb hidden behind a flag, nothing runs on this machine.
    const hidden = await mcp.mu('tasks', '--json', 'run', '--ready', 'work')
    expect([hidden.isError, hidden.content[0].text]).toEqual([true, expect.stringContaining('starts a command')])
    expect((await mcp.ask('tools/call', { name: 'mu', arguments: { args: 'read general' } })).error.code).toBe(-32602)
    expect((await mcp.ask('tools/call', { name: 'other', arguments: {} })).error.code).toBe(-32602)
    expect((await mcp.ask('no/such')).error.code).toBe(-32601)
    // A line that isn't JSON is answered as an error, and the next request still works.
    const bad = new Promise<any>((resolve) => mcp.waiting.set(null as never, resolve))
    mcp.raw('not json')
    expect((await bad).error.code).toBe(-32700)
    expect((await mcp.ask('ping')).result).toEqual({})
    mcp.close()
  })
})

describe('mcp over http, on mu serve', () => {
  // Each test waits for what the server prints or the board records, never for a set time: this bounds only a
  // test that hangs. A loaded runner takes seconds to start `mu serve` alone.
  const BOUND = 60_000

  /** Every server a test started, stopped after it even when the test failed before it could stop it. */
  const running = new Set<ReturnType<typeof cliStart>>()
  afterEach(async () => {
    for (const serving of running) serving.child.kill('SIGTERM')
    await Promise.all([...running].map((serving) => serving.done))
    running.clear()
  })

  async function serve() {
    const dir = tempDir()
    await cli(dir, ['post', 'general', 'board exists'])
    const serving = cliStart(dir, ['serve', '--port', '0', '--print-token'])
    running.add(serving)
    // Once it has printed its address and token, however long a loaded machine takes to get there.
    const [, url = '', owner = ''] = await printed(serving, 'stdout', /export MUSTER_URL=(\S+)\n\s*export MUSTER_TOKEN=(\S+)\n/)
    let next = 0
    const post = (body: unknown, headers: Record<string, string> = {}) =>
      fetch(`${url}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify(body) })
    const ask = async (token: string, method: string, params?: object, headers: Record<string, string> = {}) =>
      (await post({ jsonrpc: '2.0', id: ++next, method, params }, { authorization: `Bearer ${token}`, ...headers })).json() as Promise<any>
    const mu = async (token: string, args: string[], headers: Record<string, string> = {}) => (await ask(token, 'tools/call', { name: 'mu', arguments: { args } }, headers)).result
    const stop = async () => {
      serving.child.kill('SIGTERM')
      await serving.done
      running.delete(serving)
    }
    return { dir, url, owner, serving, post, ask, mu, stop }
  }

  it('prints its address, and speaks MCP one message per POST', async () => {
    const board = await serve()
    expect(board.serving.output()).toContain(`mcp    ${board.url}/mcp`)
    const hello = await board.ask(board.owner, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } })
    expect(hello.result).toMatchObject({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'muster' } })
    const note = await board.post({ jsonrpc: '2.0', method: 'notifications/initialized' }, { authorization: `Bearer ${board.owner}` })
    expect([note.status, await note.text()]).toEqual([202, ''])
    const stream = await fetch(`${board.url}/mcp`, { headers: { authorization: `Bearer ${board.owner}` } })
    expect([stream.status, stream.headers.get('allow')]).toEqual([405, 'POST'])
    expect((await board.ask(board.owner, 'tools/list')).result.tools.map((tool: any) => tool.name)).toEqual(['mu'])
    await board.stop()
  }, BOUND)

  it('writes as the profile the request names, through the same checks as any client', async () => {
    const board = await serve()
    const posted = await board.mu(board.owner, ['post', 'general', 'from far away', '--json'], { 'x-muster-profile': 'remote' })
    expect(posted.isError).toBe(false)
    expect(JSON.parse(posted.content[0].text).message.by.profile).toBe('remote')
    const read = await cli(board.dir, ['read', 'general', '--json'])
    expect(JSON.parse(read.stdout).threads.map((thread: any) => thread.message.text)).toContain('from far away')
    await board.stop()
  }, BOUND)

  it('a token held to a profile and channels holds the tool to them too', async () => {
    const board = await serve()
    const fixer = (await cli(board.dir, ['token', 'create', '--as', 'fixer', '--can', 'factory/=read,post,label'])).stdout.trim()
    const elsewhere = await board.mu(fixer, ['post', 'general', 'not here'])
    expect([elsewhere.isError, elsewhere.content[0].text]).toEqual([true, expect.stringMatching(/^error: /)])
    const allowed = await board.mu(fixer, ['post', 'factory/intake', 'here', '--json'], { 'x-muster-profile': 'lead' })
    expect(JSON.parse(allowed.content[0].text).message.by.profile).toBe('fixer')
    const task = JSON.parse((await cli(board.dir, ['tasks', 'create', 'factory/work', 'fix the redirect', '--json'])).stdout).task.id
    const claimed = await board.mu(fixer, ['tasks', 'claim', String(task)])
    expect([claimed.isError, claimed.content[0].text]).toEqual([false, expect.stringMatching(new RegExp(`^#${task} {2}yours for`))])
    const settled = await board.mu(fixer, ['tasks', 'complete', String(task), 'fixed'])
    expect([settled.isError, settled.content[0].text]).toEqual([false, `completed  #${task}`])
    const minting = await board.mu(fixer, ['token', 'create', '--as', 'fixer'])
    expect([minting.isError, minting.content[0].text]).toEqual([true, expect.stringMatching(/isn't available/)])
    await board.stop()
  }, BOUND)

  it("one caller's claim is never used for another who writes under the same profile name", async () => {
    const board = await serve()
    const task = JSON.parse((await cli(board.dir, ['tasks', 'create', 'work', 'fix the redirect', '--json'])).stdout).task.id
    const claimed = await board.mu(board.owner, ['tasks', 'claim', String(task)], { 'x-muster-profile': 'fixer' })
    expect(claimed.isError).toBe(false)
    const where = JSON.parse((await cli(board.dir, ['whoami', '--json'])).stdout).where
    const eve = mint(boardKey(where, join(board.dir, 'config')), { sub: 'local:user:eve', profile: 'fixer', exp: Math.floor(Date.now() / 1000) + 3600 })
    const taken = await board.mu(eve, ['tasks', 'complete', String(task), 'not mine to finish'])
    expect(taken.isError).toBe(true)
    const mine = await board.mu(board.owner, ['tasks', 'complete', String(task), 'fixed'], { 'x-muster-profile': 'fixer' })
    expect([mine.isError, mine.content[0].text]).toEqual([false, `completed  #${task}`])
    await board.stop()
  }, BOUND)

  it('a 2026-07-28 request repeats its version, method and tool name in headers, and is refused when they disagree', async () => {
    const board = await serve()
    const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} }
    const call = { name: 'mu', arguments: { args: ['whoami'] }, _meta: meta }
    const auth = { authorization: `Bearer ${board.owner}` }
    const good = await board.post({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: call }, { ...auth, 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': 'mu' })
    expect([good.status, ((await good.json()) as any).result.resultType]).toEqual([200, 'complete'])
    const encoded = await board.post({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: call }, { ...auth, 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': `=?base64?${Buffer.from('mu').toString('base64')}?=` })
    expect(encoded.status).toBe(200)
    const wrong: Record<string, string>[] = [{ 'mcp-method': 'tools/call', 'mcp-name': 'mu' }, { 'mcp-protocol-version': '2026-07-28', 'mcp-name': 'mu' }, { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call' }, { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': 'other' }]
    for (const headers of wrong) {
      const refused = await board.post({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: call }, { ...auth, ...headers })
      expect([refused.status, ((await refused.json()) as any).error.code]).toEqual([400, -32020])
    }
    const version = await board.post({ jsonrpc: '2.0', id: 4, method: 'tools/list', params: { _meta: { ...meta, 'io.modelcontextprotocol/protocolVersion': '2099-01-01' } } }, { ...auth, 'mcp-protocol-version': '2099-01-01', 'mcp-method': 'tools/list' })
    expect([version.status, ((await version.json()) as any).error.code]).toEqual([400, -32022])
    await board.stop()
  }, BOUND)

  it('polls events over http under the token\'s own reach, with the event name in a header', async () => {
    const board = await serve()
    const _meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} }
    const fixer = (await cli(board.dir, ['token', 'create', '--as', 'fixer', '--can', 'factory/=read,post'])).stdout.trim()
    const headers = (name?: string) => ({ authorization: `Bearer ${fixer}`, 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'events/poll', ...(name ? { 'mcp-name': name } : {}) })
    const poll = async (cursor: string | null, name = 'message.posted') => (await board.post({ jsonrpc: '2.0', id: 1, method: 'events/poll', params: { name, cursor, _meta } }, headers(name))).json() as Promise<any>
    const start = (await poll(null)).result
    await cli(board.dir, ['post', 'general', 'not for the fixer'])
    await cli(board.dir, ['post', 'factory/intake', 'for the fixer'])
    expect((await poll(start.cursor)).result.events.map((event: any) => event.data.message.text)).toEqual(['for the fixer'])
    const unnamed = await board.post({ jsonrpc: '2.0', id: 2, method: 'events/poll', params: { name: 'message.posted', cursor: null, _meta } }, headers())
    expect([unnamed.status, ((await unnamed.json()) as any).error.code]).toEqual([400, -32020])
    await board.stop()
  }, BOUND)

  it('streams events over http as server-sent events, and ends the stream when its token is revoked', async () => {
    const board = await serve()
    const _meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} }
    const made = JSON.parse((await cli(board.dir, ['token', 'create', '--as', 'watcher', '--can', 'general=read', '--json'])).stdout)
    const response = await fetch(`${board.url}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${made.token}`, 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'events/stream', 'mcp-name': 'message.posted' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'events/stream', params: { name: 'message.posted', cursor: null, _meta } }),
    })
    expect([response.status, response.headers.get('content-type')]).toEqual([200, 'text/event-stream'])
    const reader = response.body!.getReader()
    let text = ''
    const frames: any[] = []
    const next = async (method: string | null) => {
      for (;;) {
        const at = frames.findIndex((frame) => (method === null ? frame.id === 5 : frame.method === method))
        if (at !== -1) return frames.splice(at, 1)[0]
        const { value, done } = await reader.read()
        if (done) return null
        text += new TextDecoder().decode(value)
        for (let end = text.indexOf('\n\n'); end !== -1; end = text.indexOf('\n\n')) {
          frames.push(JSON.parse(text.slice(0, end).replace(/^data: /, '')))
          text = text.slice(end + 2)
        }
      }
    }
    expect((await next('notifications/events/active')).params._meta['io.modelcontextprotocol/subscriptionId']).toBe(5)
    await cli(board.dir, ['post', 'general', 'over the stream'])
    expect((await next('notifications/events/event')).params.data.message.text).toBe('over the stream')
    expect((await cli(board.dir, ['token', 'revoke', made.id])).code).toBe(0)
    expect((await next('notifications/events/terminated')).params.error.code).toBe(-32024)
    expect(await next(null)).toMatchObject({ id: 5, result: { resultType: 'complete' } })
    await board.stop()
  }, BOUND)

  // Windows: a stop from another process ends mu serve at once, so it can't give back what was claimed.
  it.skipIf(WINDOWS)('a task over http is its caller\'s alone, named by its ID in a header, and what it claimed goes back when the server stops', async () => {
    const board = await serve()
    const fixer = (await cli(board.dir, ['token', 'create', '--as', 'fixer', '--can', 'work=read'])).stdout.trim()
    const send = async (token: string, method: string, params: object, name: string) =>
      (await board.post({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: FOLLOWS } }, { authorization: `Bearer ${token}`, 'mcp-protocol-version': '2026-07-28', 'mcp-method': method, 'mcp-name': name })).json() as Promise<any>
    const handle = (await send(board.owner, 'tools/call', { name: 'mu', arguments: { args: ['tasks', 'claim', '--ready', 'work', '--wait', '10m'] } }, 'mu')).result
    expect(handle).toMatchObject({ resultType: 'task', status: 'working' })
    expect((await send(board.owner, 'tasks/get', { taskId: handle.taskId }, handle.taskId)).result.status).toBe('working')
    // The header names the task the body does.
    const named = await board.post({ jsonrpc: '2.0', id: 2, method: 'tasks/get', params: { taskId: handle.taskId, _meta: FOLLOWS } }, { authorization: `Bearer ${board.owner}`, 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tasks/get', 'mcp-name': 'another' })
    expect([named.status, ((await named.json()) as any).error.code]).toEqual([400, -32020])
    // Another token can't read it or cancel it: to it, the task doesn't exist.
    expect((await send(fixer, 'tasks/get', { taskId: handle.taskId }, handle.taskId)).error.code).toBe(-32602)
    expect((await send(fixer, 'tasks/cancel', { taskId: handle.taskId }, handle.taskId)).error.code).toBe(-32602)
    const id = await created(board.dir, 'fix the redirect')
    // Once the board records the claim the task made: the only claim on this board.
    const claimed = JSON.parse((await cli(board.dir, ['wait', '--type', 'task.claimed', '--after', '0', '--json'])).stdout).event
    expect([claimed.data.id, (await states(board.dir))[id]]).toEqual([id, 'claimed'])
    // Nobody read the result before the server stopped: the claim goes back.
    await board.stop()
    expect(await states(board.dir)).toEqual({ [id]: 'ready' })
  }, BOUND)

  it('a claim whose client hung up before anything was ready takes nothing', async () => {
    // The server mu serve runs, answering with the tool as mu serve does, in this process: here the test can
    // know when the claim's run has ended, which nothing outside the process shows.
    const dir = tempDir()
    await cli(dir, ['post', 'general', 'board exists'])
    const key = randomBytes(32)
    const owner = mint(key, { sub: 'local:user:ada', profile: null, exp: Math.floor(Date.now() / 1000) + 3600 })
    const started = Promise.withResolvers<void>()
    const ended = Promise.withResolvers<{ code: number; stopped: boolean }>()
    const run = (argv: readonly string[], io: Io) => {
      started.resolve()
      const code = main(argv, io)
      void code.then((exit) => ended.resolve({ code: exit, stopped: io.stop.aborted }), ended.reject)
      return code
    }
    let self = ''
    const server = await listen({ backend: file({ dir: join(dir, 'board'), principal: 'local:user:ada', key }), key, mcpHeaders: headerProblem, mcp: (message, as, signal, notify) => answer(message, { MUSTER_URL: self, MUSTER_TOKEN: as.token, MUSTER_INSECURE_HTTP: '1' }, run, { signal, notify }) })
    self = server.url
    try {
      const gone = new AbortController()
      const body = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'mu', arguments: { args: ['tasks', 'claim', '--ready', 'work', '--wait', '10m'] } } }
      const waiting = fetch(`${server.url}/mcp`, { method: 'POST', signal: gone.signal, headers: { 'content-type': 'application/json', authorization: `Bearer ${owner}` }, body: JSON.stringify(body) })
      void waiting.catch(() => {})
      // Hung up once the claim is running, and the task written once its run has ended, stopped by the
      // hang-up rather than at the end of its wait.
      await started.promise
      gone.abort()
      expect(await ended.promise).toEqual({ code: 1, stopped: true })
      const id = await created(dir, 'nobody is listening for this')
      expect(await states(dir)).toEqual({ [id]: 'ready' })
    } finally {
      await server.close()
    }
  }, BOUND)

  it('refuses a request with no token, a revoked token, or one sent from another site', async () => {
    const board = await serve()
    expect((await board.post({ jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(401)
    const made = JSON.parse((await cli(board.dir, ['token', 'create', '--as', 'gone', '--can', 'general=read', '--json'])).stdout)
    expect((await board.ask(made.token, 'ping')).result).toEqual({})
    // A revoke that failed would leave the token live and pass for a stale read: it must have run.
    expect((await cli(board.dir, ['token', 'revoke', made.id])).code).toBe(0)
    expect((await board.post({ jsonrpc: '2.0', id: 2, method: 'ping' }, { authorization: `Bearer ${made.token}` })).status).toBe(401)
    expect((await board.post({ jsonrpc: '2.0', id: 3, method: 'ping' }, { authorization: `Bearer ${board.owner}`, origin: 'https://evil.example' })).status).toBe(403)
    await board.stop()
  }, BOUND)
})
