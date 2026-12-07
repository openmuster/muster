import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { traceRefusal, TRACE_WINDOW } from '../src/cli/refusals.ts'
import { Failure } from '../src/failure.ts'
import { ABSOLUTE_PATH, cli, memoryBoard, tempDir, workFolder } from './helpers.ts'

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

  it("throws nothing when the board can't take the note", async () => {
    const { team } = memoryBoard()
    // No such task, and no such channel: the read fails, and so nothing is posted, and nothing is thrown.
    await expect(traceRefusal(team, Date.now(), { task: '99' }, refusal)).resolves.toBeUndefined()
    await expect(traceRefusal(team, Date.now(), { task: 'nine' }, refusal)).resolves.toBeUndefined()
    await expect(traceRefusal(team, Date.now(), { ready: 'not a channel!' }, refusal)).resolves.toBeUndefined()
  })
})
