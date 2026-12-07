import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { traceRefusal, TRACE_WAIT, TRACE_WINDOW } from '../src/cli/refusals.ts'
import { Failure } from '../src/failure.ts'
import { ABSOLUTE_PATH, cli, cliStart, memoryBoard, tempDir, WINDOWS, workFolder } from './helpers.ts'

type Message = { text: string; labels: Record<string, string>; channel: string }

/** What a watcher gives the command it starts, as `pointer` gives it: who woke it, never the text. */
const WATCHER = { MUSTER_WATCHER: 'runner', MUSTER_EVENT: '1', MUSTER_EVENT_TYPE: 'task.created', MUSTER_ATTEMPT: '1' }

const replies = async (dir: string, task: number): Promise<Message[]> => JSON.parse((await cli(dir, ['read', String(task), '--json'])).stdout).replies
const traces = (messages: Message[]) => messages.filter((message) => message.labels.refused !== undefined)
const posted = async (dir: string, channel: string): Promise<Message[]> => JSON.parse((await cli(dir, ['read', channel, '--json'])).stdout).threads.map((thread: { message: Message }) => thread.message)

/** No folder of this machine, nor any other path: a trace says the reason and fixed words only. */
const pathless = (text: string, dir: string) => {
  expect(text).not.toContain(dir)
  expect(text).not.toMatch(/[\\/]/)
}

describe('a run refused before its claim', () => {
  // Runs on Windows too: each run is refused before an agent would start, so no stand-in agent is run.
  it('leaves one note on the task it names, a watcher starting it on every wake, and the refusal is printed as before', async () => {
    const dir = tempDir()
    await cli(dir, ['tasks', 'create', 'work', 't'])
    // `cli` keeps the config folder in `dir`: a working folder of `dir` holds it, as a home folder holds it by default.
    const run = () => cli(dir, ['run', '1', '--agent', 'codex', '--cwd', dir, '--json'], { env: WATCHER })
    const first = await run()
    const error = JSON.parse(first.stderr).error
    expect([first.code, error.reason]).toEqual([2, 'cwd_holds_config'])
    expect(error.message).toBe(`The working folder ${dir} holds muster's config folder ${join(dir, 'config')}, which a confined agent may then write, and muster runs or trusts what it holds outside the agent's sandbox.`)
    const noted = traces(await replies(dir, 1))
    expect(noted).toHaveLength(1)
    expect(noted[0]!.labels).toEqual({ refused: 'cwd_holds_config' })
    expect(noted[0]!.text).toContain('(cwd_holds_config)')
    pathless(noted[0]!.text, dir)
    // Woken again within the window: refused the same way, and the thread gets nothing more.
    const second = await run()
    expect([second.code, JSON.parse(second.stderr).error]).toEqual([2, error])
    expect(traces(await replies(dir, 1))).toHaveLength(1)
    // Still unclaimed: the note is no claim.
    expect(JSON.parse((await cli(dir, ['tasks', '--state', 'all', '--json'])).stdout).tasks[0]).toMatchObject({ state: 'ready' })
    // Another reason is another note: a relative PATH entry, refused first, from a folder that's fine.
    const relative = await cli(dir, ['run', '1', '--agent', 'codex', '--cwd', workFolder(dir), '--json'], { env: { ...WATCHER, PATH: `.${ABSOLUTE_PATH ? `:${ABSOLUTE_PATH}` : ''}` } })
    expect(JSON.parse(relative.stderr).error.reason).toBe('path_relative')
    const both = traces(await replies(dir, 1))
    expect(both.map((message) => message.labels.refused)).toEqual(['cwd_holds_config', 'path_relative'])
    pathless(both[1]!.text, dir)
  })

  it('with --ready leaves one note in the channel, and none on a task', async () => {
    const dir = tempDir()
    await cli(dir, ['tasks', 'create', 'work', 't'])
    const run = () => cli(dir, ['run', '--ready', 'work', '--agent', 'codex', '--cwd', dir, '--json'], { env: WATCHER })
    expect(JSON.parse((await run()).stderr).error.reason).toBe('cwd_holds_config')
    expect(JSON.parse((await run()).stderr).error.reason).toBe('cwd_holds_config')
    const noted = traces(await posted(dir, 'work'))
    expect(noted).toHaveLength(1)
    expect(noted[0]).toMatchObject({ channel: 'work', labels: { refused: 'cwd_holds_config' } })
    pathless(noted[0]!.text, dir)
    expect(traces(await replies(dir, 1))).toHaveLength(0)
  })

  it('against a board that takes the request and never answers, still exits with its refusal within the bound, and SIGTERM ends it', async () => {
    const dir = tempDir()
    let asked = 0
    let heard: () => void = () => {}
    // A board that never answers: the request is taken and held.
    const stalled = createServer(() => {
      asked++
      heard()
    })
    await new Promise<void>((resolve) => stalled.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(stalled.address() as AddressInfo).port}`
    const env = { ...WATCHER, MUSTER_URL: url, MUSTER_TOKEN: 'mt_x' }
    const args = ['run', '1', '--agent', 'codex', '--cwd', dir, '--json']
    try {
      const started = Date.now()
      const refused = await cli(dir, args, { env, timeout: TRACE_WAIT + 20_000 })
      expect([refused.code, JSON.parse(refused.stderr).error.reason]).toEqual([2, 'cwd_holds_config'])
      expect(Date.now() - started).toBeLessThan(TRACE_WAIT + 10_000)
      expect(asked).toBeGreaterThan(0)
      // Windows: a stop from another process ends this one at once, so there is no refusal to say then.
      if (WINDOWS) return
      // Told to stop while it waits on the board: it stops, with the refusal said.
      const waiting = cliStart(dir, args, env)
      const reached = asked
      await new Promise<void>((resolve) => (heard = () => asked > reached && resolve()))
      const told = Date.now()
      waiting.child.kill('SIGTERM')
      const ended = await waiting.done
      expect(Date.now() - told).toBeLessThan(3000)
      expect([ended.code, JSON.parse(ended.stderr).error.reason]).toEqual([2, 'cwd_holds_config'])
    } finally {
      stalled.closeAllConnections()
      stalled.close()
    }
  }, 60_000)

  it('prints the refusal as before without --json', async () => {
    const dir = tempDir()
    await cli(dir, ['tasks', 'create', 'work', 't'])
    const refused = await cli(dir, ['run', '1', '--agent', 'codex', '--cwd', dir], { env: WATCHER })
    expect(refused.code).toBe(2)
    expect(refused.stdout).toBe('')
    expect(refused.stderr.split('\n')[0]).toBe(`error: The working folder ${dir} holds muster's config folder ${join(dir, 'config')}, which a confined agent may then write, and muster runs or trusts what it holds outside the agent's sandbox.`)
    expect(traces(await replies(dir, 1))).toHaveLength(1)
  })

  it("makes no board that isn't there", async () => {
    const dir = tempDir()
    const refused = await cli(dir, ['run', '1', '--agent', 'codex', '--cwd', dir, '--json'], { env: WATCHER })
    expect(JSON.parse(refused.stderr).error.reason).toBe('cwd_holds_config')
    expect(existsSync(join(dir, 'board', 'main.db'))).toBe(false)
  })
})

describe('traceRefusal', () => {
  const refusal = new Failure('cwd_holds_config', 'The working folder /home/ada holds /home/ada/.config/muster.', { hint: 'MUSTER_CONFIG names that config folder.', exit: 2 })

  it('notes a reason once a window, per task and per channel, and again once the window has passed', async () => {
    const { team, time } = memoryBoard()
    const created = await team.taskCreate({ channel: 'work', text: 't' })
    const now = () => time.now().getTime()
    const noted = async () => traces((await team.readThread({ id: created.task.id })).replies)
    await traceRefusal(team, now(), { task: String(created.task.id) }, refusal)
    await traceRefusal(team, now(), { task: String(created.task.id) }, refusal)
    expect(await noted()).toHaveLength(1)
    expect((await noted())[0]!.text).not.toMatch(/[\\/]/)
    time.advance(TRACE_WINDOW - 1)
    await traceRefusal(team, now(), { task: String(created.task.id) }, refusal)
    expect(await noted()).toHaveLength(1)
    time.advance(1)
    await traceRefusal(team, now(), { task: String(created.task.id) }, refusal)
    expect(await noted()).toHaveLength(2)
    // A channel keeps its own window.
    await traceRefusal(team, now(), { ready: 'work' }, refusal)
    await traceRefusal(team, now(), { ready: 'work' }, refusal)
    expect(traces((await team.readChannel({ channel: 'work' })).threads.map((thread) => thread.message))).toHaveLength(1)
  })

  it("notes nothing for what isn't a refusal before the claim, nor where the run names no task", async () => {
    const { team } = memoryBoard()
    const created = await team.taskCreate({ channel: 'work', text: 't' })
    await traceRefusal(team, Date.now(), { task: String(created.task.id) }, new Failure('unknown_agent', 'No agent "x".'))
    await traceRefusal(team, Date.now(), { task: String(created.task.id) }, new Error('boom'))
    await traceRefusal(team, Date.now(), {}, refusal)
    expect((await team.readThread({ id: created.task.id })).replies).toEqual([])
    expect((await team.readChannel({ channel: 'work' })).threads).toHaveLength(1)
  })

  it('keeps a window per task: a note on one task stands for no other', async () => {
    const { team, time } = memoryBoard()
    const first = await team.taskCreate({ channel: 'work', text: 'a' })
    const second = await team.taskCreate({ channel: 'work', text: 'b' })
    await traceRefusal(team, time.now().getTime(), { task: String(first.task.id) }, refusal)
    await traceRefusal(team, time.now().getTime(), { task: String(second.task.id) }, refusal)
    // And the channel's top level is a place of its own: a note on a task's thread stands for no --ready.
    await traceRefusal(team, time.now().getTime(), { ready: 'work' }, refusal)
    expect(traces((await team.readChannel({ channel: 'work' })).threads.map((thread) => thread.message))).toHaveLength(1)
    for (const id of [first.task.id, second.task.id]) expect(traces((await team.readThread({ id })).replies)).toHaveLength(1)
  })

  it('keeps each task its window however many tasks in its channel are refused: 21 tasks, 3 rounds, one note each', async () => {
    const { team, time } = memoryBoard()
    const ids: number[] = []
    for (let i = 0; i < 21; i++) ids.push((await team.taskCreate({ channel: 'work', text: `t${i}` })).task.id)
    // A --ready worker on the same channel, refused too: its note stands beside the tasks'.
    await traceRefusal(team, time.now().getTime(), { ready: 'work' }, refusal)
    for (let round = 0; round < 3; round++) {
      for (const id of ids) {
        await traceRefusal(team, time.now().getTime(), { task: String(id) }, refusal)
        time.advance(1000)
      }
      await traceRefusal(team, time.now().getTime(), { ready: 'work' }, refusal)
    }
    for (const id of ids) expect(traces((await team.readThread({ id })).replies)).toHaveLength(1)
    expect(traces((await team.readChannel({ channel: 'work' })).threads.map((thread) => thread.message))).toHaveLength(1)
  })

  it('with --ready <channel>/ notes in that channel when its tasks are all in channels under it', async () => {
    const { team, time } = memoryBoard()
    await team.taskCreate({ channel: 'work/api', text: 't' })
    await traceRefusal(team, time.now().getTime(), { ready: 'work/' }, refusal)
    await traceRefusal(team, time.now().getTime(), { ready: 'work/' }, refusal)
    const noted = traces((await team.readChannel({ channel: 'work' })).threads.map((thread) => thread.message))
    expect(noted.map((message) => message.channel)).toEqual(['work'])
  })

  it('notes nothing on a task that is over or on a plain message', async () => {
    const { team } = memoryBoard()
    const done = await team.taskCreate({ channel: 'work', text: 'a' })
    await team.taskCancel({ id: done.task.id })
    const plain = await team.post({ channel: 'work', text: 'hello' })
    await traceRefusal(team, Date.now(), { task: String(done.task.id) }, refusal)
    await traceRefusal(team, Date.now(), { task: String(plain.id) }, refusal)
    expect((await team.readThread({ id: done.task.id })).replies).toEqual([])
    expect((await team.readThread({ id: plain.id })).replies).toEqual([])
  })

  it('notes each refusal a run makes before its claim, with no path', async () => {
    const { team, time } = memoryBoard()
    const reasons = ['path_relative', 'board_folder_unsafe', 'program_in_tree', 'cwd_holds_config', 'sandbox_unavailable', 'worktree_root_writable', 'commondir_unsafe', 'program_not_found', 'sandbox_cwd_has_secrets']
    for (const reason of reasons) {
      const created = await team.taskCreate({ channel: 'work', text: reason })
      await traceRefusal(team, time.now().getTime(), { task: String(created.task.id) }, new Failure(reason, 'The folder /home/ada is refused.'))
      const [noted, ...more] = traces((await team.readThread({ id: created.task.id })).replies)
      expect([noted?.labels.refused, more.length]).toEqual([reason, 0])
      expect(noted!.text).toContain(`(${reason})`)
      expect(noted!.text).not.toMatch(/[\\/]/)
    }
  })

  it("takes a reason the table doesn't hold as none, even one every object has", async () => {
    const { team } = memoryBoard()
    const created = await team.taskCreate({ channel: 'work', text: 't' })
    for (const reason of ['constructor', 'toString', '__proto__']) await traceRefusal(team, Date.now(), { task: String(created.task.id) }, new Failure(reason, 'from a board'))
    expect((await team.readThread({ id: created.task.id })).replies).toEqual([])
  })

  it("throws nothing when the board can't take the note", async () => {
    const { team } = memoryBoard()
    // No such task, and no such channel: the read fails, and so nothing is posted, and nothing is thrown.
    await expect(traceRefusal(team, Date.now(), { task: '99' }, refusal)).resolves.toBeUndefined()
    await expect(traceRefusal(team, Date.now(), { task: 'nine' }, refusal)).resolves.toBeUndefined()
    await expect(traceRefusal(team, Date.now(), { ready: 'not a channel!' }, refusal)).resolves.toBeUndefined()
  })
})
