import { afterEach, describe, expect, it } from 'vitest'
import { cancel, get, listen, start, stopAll } from '../src/cli/mcp-tasks.ts'

/** What a claim prints when it took board task 7. */
const CLAIMED = { resultType: 'complete' as const, content: [{ type: 'text' as const, text: '#7  yours for 15m' }], isError: false }

const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

afterEach(async () => {
  await stopAll()
})

describe('MCP tasks', () => {
  it('a claim that lands as its task is cancelled goes back, even when the client read the cancelled task', async () => {
    const released: number[] = []
    let finish = () => {}
    // The claim has already taken the task when the cancel arrives: it ends with the claim in its output.
    const handle = await start({
      owner: 'ada',
      caller: 'ada',
      describe: 'tasks claim --ready work --wait 10m',
      run: (signal) => new Promise((resolve) => signal.addEventListener('abort', () => (finish = () => resolve(CLAIMED)))),
      release: async (id) => void released.push(id),
    })
    await cancel('ada', handle!.taskId)
    expect((await get('ada', handle!.taskId)).status).toBe('cancelled')
    finish()
    await settle()
    expect(released).toEqual([7])
  })

  it('caps the tasks one token runs at 16, whatever profile each names', async () => {
    const work = (owner: string, caller: string) => ({ owner, caller, describe: 'wait', run: (signal: AbortSignal) => new Promise<typeof CLAIMED>((resolve) => signal.addEventListener('abort', () => resolve(CLAIMED))) })
    for (let i = 0; i < 16; i++) expect(await start(work(`profile-${i}`, 'one-token'))).not.toBeNull()
    // Past the cap the call waits inside itself instead.
    expect(await start(work('profile-16', 'one-token'))).toBeNull()
    expect(await start(work('profile-0', 'another-token'))).not.toBeNull()
  })

  it('listening to a task that already finished acknowledges it before sending it', async () => {
    const handle = await start({ owner: 'ada', caller: 'ada', describe: 'wait', run: async () => CLAIMED })
    await settle()
    const said: string[] = []
    await listen('ada', [handle!.taskId], (ids) => void said.push(`acknowledged ${ids.join(',')}`), (task) => void said.push(`task ${String(task.status)}`), new AbortController().signal)
    expect(said).toEqual([`acknowledged ${handle!.taskId}`, 'task completed'])
  })
})
