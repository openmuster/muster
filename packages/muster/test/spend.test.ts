import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { addSpend } from '../src/cli/spend.ts'
import type { Board } from '../src/index.ts'
import { ABSOLUTE_PATH, BIN, cli, memoryBoard, tempDir, WINDOWS, workFolder } from './helpers.ts'

/**
 * Commands on the agent's PATH, `mu` among them, written as shell scripts: beside `dir`, never in it, as `mu run`
 * won't start an agent's CLI from inside the folder the agent works in.
 */
function fakes(dir: string, scripts: Record<string, string>) {
  const bin = `${dir}-bin`
  mkdirSync(bin, { recursive: true })
  for (const [name, body] of Object.entries({ mu: `exec ${process.execPath} ${BIN} "$@"`, ...scripts })) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`)
    chmodSync(join(bin, name), 0o755)
  }
  return { PATH: `${bin}:${ABSOLUTE_PATH}` }
}

const json = (ran: { stdout: string }) => JSON.parse(ran.stdout)
const labelsOf = async (dir: string) => json(await cli(dir, ['read', '1', '--json'])).message.labels as Record<string, string>
/** A task's `cost` and `tokens` labels, and none of its others. */
const spent = async (team: Board, id: number) => {
  const { cost, tokens } = (await team.readThread({ id })).message.labels
  return { ...(cost !== undefined ? { cost } : {}), ...(tokens !== undefined ? { tokens } : {}) }
}

/** Claude Code as a run sees it: it says the task is done, and reports $0.10 and 100 tokens. */
const agent = `cat >/dev/null; mu tasks complete $MUSTER_TASK done >/dev/null; echo '{"type":"result","subtype":"success","is_error":false,"total_cost_usd":0.10,"usage":{"input_tokens":90,"output_tokens":10}}'`

/** A judge that can't judge the first time it is asked, and passes after, saying its call cost $0.25 and 1200 tokens. */
const judge = (dir: string) =>
  [
    'cat >/dev/null',
    `if [ ! -f ${dir}/judged ]; then touch ${dir}/judged; echo '{"pass": false, "unavailable": true, "reason": "the API is down"}'; exit 0; fi`,
    `echo '{"pass": true, "reason": "ok", "usage": {"model": "judge-model-1", "input": 1000, "output": 200, "cost": 0.25}}'`,
  ].join('\n')

describe("a task's cost and tokens labels", () => {
  it("add each run's spend to what the task's earlier runs recorded, and a run with no dollar figure leaves cost alone", async () => {
    const { team } = memoryBoard()
    const { task } = await team.taskCreate({ channel: 'work', text: 't' })
    await addSpend(team, task.id, { tokens: 1200 })
    expect(await spent(team, task.id)).toEqual({ tokens: '1200' })
    await addSpend(team, task.id, { cost: 0.1, tokens: 100 })
    await addSpend(team, task.id, { cost: 0.25, tokens: 50 })
    await addSpend(team, task.id, {})
    expect(await spent(team, task.id)).toEqual({ cost: '0.3500', tokens: '1350' })
  })

  it('count a write sent again under its key once: its answer was lost, not the write', async () => {
    const { team } = memoryBoard()
    const { task } = await team.taskCreate({ channel: 'work', text: 't' })
    await addSpend(team, task.id, { cost: 0.1, tokens: 100 }, { key: 'run-1' })
    await addSpend(team, task.id, { cost: 0.1, tokens: 100 }, { key: 'run-1' })
    expect(await spent(team, task.id)).toEqual({ cost: '0.1000', tokens: '100' })
    await addSpend(team, task.id, { cost: 0.1, tokens: 100 }, { key: 'run-2' })
    expect(await spent(team, task.id)).toEqual({ cost: '0.2000', tokens: '200' })
  })

  it('lose neither of two runs that write at once', async () => {
    const { team } = memoryBoard()
    const { task } = await team.taskCreate({ channel: 'work', text: 't' })
    await Promise.all([addSpend(team, task.id, { cost: 0.1, tokens: 100 }), addSpend(team, task.id, { cost: 0.2, tokens: 200 }), addSpend(team, task.id, { cost: 0.4, tokens: 400 })])
    expect(await spent(team, task.id)).toEqual({ cost: '0.7000', tokens: '700' })
  })

  it('count a cost label that is not a number as nothing, and replace it', async () => {
    const { team } = memoryBoard()
    const { task } = await team.taskCreate({ channel: 'work', text: 't', labels: { cost: 'lots' } })
    await addSpend(team, task.id, { cost: 0.1, tokens: 100 })
    expect(await spent(team, task.id)).toEqual({ cost: '0.1000', tokens: '100' })
  })
})

// Windows: the agents here are #!/bin/sh scripts started by name, which Windows can't start without a shell.
describe.skipIf(WINDOWS)('mu run, run again', () => {
  it("adds up a task's spend over a run that was held and the run after it, the judge's included, and the budget sees the total", async () => {
    const dir = tempDir()
    const work = workFolder(dir)
    const env = fakes(dir, { claude: agent, judge: judge(dir) })
    await cli(dir, ['tasks', 'create', 'work', 'make it pass', '--judge', 'judge'])
    await cli(dir, ['budget', 'work', '10'])
    const held = await cli(dir, ['run', '1', '--agent', 'claude', '--cwd', work, '--trust-check'], { env })
    expect(held.code).toBe(1)
    expect(json(await cli(dir, ['tasks', '--state', 'all', '--json'])).tasks[0]).toMatchObject({ state: 'blocked', hold: { kind: 'check_unavailable' } })
    expect(await labelsOf(dir)).toMatchObject({ cost: '0.1000', tokens: '100' })
    await cli(dir, ['tasks', 'unblock', '1'])
    const ran = await cli(dir, ['run', '1', '--agent', 'claude', '--cwd', work, '--trust-check'], { env })
    expect(ran.code).toBe(0)
    // $0.10 and 100 tokens for each agent run, and $0.25 and 1200 tokens for the judge that passed.
    expect(await labelsOf(dir)).toMatchObject({ cost: '0.4500', tokens: '1400' })
    expect(json(await cli(dir, ['budget', '--json'])).budgets).toEqual([{ channel: 'work', usd: 10, spent: 0.45 }])
  }, 60_000)

  it("counts a runner that was killed for nothing it didn't record, and the run after it for its own spend once", async () => {
    const dir = tempDir()
    const work = workFolder(dir)
    const env = fakes(dir, { claude: agent, judge: judge(dir) })
    await cli(dir, ['tasks', 'create', 'work', 'make it pass', '--judge', 'judge'])
    await cli(dir, ['run', '1', '--agent', 'claude', '--cwd', work, '--trust-check'], { env })
    await cli(dir, ['tasks', 'unblock', '1'])
    // The agent kills the runner that started it, as a crash would: the task is left claimed by a process that is gone.
    const crash = fakes(`${dir}-crash`, { claude: 'cat >/dev/null; kill -9 $PPID' })
    const killed = await cli(dir, ['run', '1', '--agent', 'claude', '--cwd', work, '--trust-check', '--bypass-permissions'], { env: crash })
    expect(killed.signal).toBe('SIGKILL')
    expect(await labelsOf(dir)).toMatchObject({ cost: '0.1000', tokens: '100' })
    // Its operator gives the claim back with the token the runner kept, and runs the task again.
    expect((await cli(dir, ['tasks', 'release', '1'])).code).toBe(0)
    const ran = await cli(dir, ['run', '1', '--agent', 'claude', '--cwd', work, '--trust-check'], { env })
    expect(ran.code).toBe(0)
    expect(await labelsOf(dir)).toMatchObject({ cost: '0.4500', tokens: '1400' })
  }, 60_000)

  it('counts the run that could not resume a remembered session, as well as the fresh one after it', async () => {
    const dir = tempDir()
    const work = workFolder(dir)
    const env = fakes(dir, {
      claude: [
        'cat >/dev/null',
        'case "$*" in *--resume*)',
        `  echo '{"type":"result","subtype":"error_during_execution","is_error":true,"total_cost_usd":0.05,"usage":{"input_tokens":40,"output_tokens":10}}'`,
        '  echo "No conversation found with session ID: c95ba2d4-gone" >&2; exit 1;;',
        'esac',
        'mu tasks complete $MUSTER_TASK done >/dev/null',
        `echo '{"type":"result","subtype":"success","is_error":false,"session_id":"new-1","total_cost_usd":0.10,"usage":{"input_tokens":90,"output_tokens":10}}'`,
      ].join('\n'),
    })
    await cli(dir, ['tasks', 'create', 'work', 't'])
    await cli(dir, ['label', '1', 'session=c95ba2d4-gone', 'agent=claude'])
    const ran = await cli(dir, ['run', '1', '--agent', 'claude', '--cwd', work], { env })
    expect(ran.code).toBe(0)
    expect(await labelsOf(dir)).toMatchObject({ cost: '0.1500', tokens: '150', session: 'new-1' })
  }, 30_000)
})
