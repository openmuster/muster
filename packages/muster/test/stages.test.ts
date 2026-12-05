import { describe, expect, it } from 'vitest'
import { memoryBoard, reason, type Board } from './helpers.ts'

const THREE = {
  channel: 'work/checkout',
  note: 'We are adding rate limits to checkout. The limit is 100 rps per customer.',
  stages: [
    [{ title: 'Design the limiter', body: 'Write it up in the thread.', labels: { role: 'lead' } }],
    [
      { title: 'Build the limiter', labels: { role: 'worker' }, assignee: 'worker-1' },
      { title: 'Write the load test', labels: { role: 'worker' } },
    ],
    [{ title: 'Review both', labels: { role: 'reviewer' } }],
  ],
}

/** The refusal a call ends with, whole: its reason, message and data. */
const refusal = async (run: Promise<unknown>) => run.then(() => null, (error: { reason: string; message: string; data?: { errors: { path: string; message: string }[] } }) => error)

describe('tasks plan: stages', () => {
  it('makes a 3-stage plan: each task waits for every task of the stage before, and the first stage is ready', async () => {
    const { team } = memoryBoard()
    const made = await team.taskPlanStages(THREE)
    const [[design], [build, load], [review]] = made.stages as unknown as [[{ id: number }], [{ id: number }, { id: number }], [{ id: number }]]
    expect(made.stages.map((stage) => stage.map((task) => [task.state, task.needs]))).toEqual([
      [['ready', []]],
      [['waiting', [design.id]], ['waiting', [design.id]]],
      [['waiting', [build.id, load.id]]],
    ])
    expect(made.stages[1]![0]).toMatchObject({ for: 'worker-1', channel: 'work/checkout', owner: { principal: 'local:user:ada' } })
    const listed = (await team.taskList({ channel: 'work/checkout' })).tasks
    expect(listed.map((task) => [task.id, task.text, task.labels])).toEqual([
      [design.id, 'Design the limiter\n\nWrite it up in the thread.', { role: 'lead', note: String(made.note!.id) }],
      [build.id, 'Build the limiter', { role: 'worker', note: String(made.note!.id) }],
      [load.id, 'Write the load test', { role: 'worker', note: String(made.note!.id) }],
      [review.id, 'Review both', { role: 'reviewer', note: String(made.note!.id) }],
    ])
    // Completing the first stage readies the second; the third waits for both of the second.
    const held = await team.as('lead').taskClaim({ id: design.id })
    expect((await team.as('lead').taskComplete({ id: design.id, token: held.token })).readied).toEqual([build.id, load.id])
    expect((await team.task(review.id))?.state).toBe('waiting')
  })

  it('posts the note once, as a message of its own the tasks point to', async () => {
    const { team } = memoryBoard()
    const made = await team.taskPlanStages(THREE)
    expect(made.note).toMatchObject({ channel: 'work/checkout', re: null, text: THREE.note })
    expect(await team.task(made.note!.id)).toBeNull()
    const notes = (await team.readChannel({ channel: 'work/checkout' })).threads.filter((thread) => thread.message.text === THREE.note)
    expect(notes).toHaveLength(1)
    for (const task of made.stages.flat()) expect((await team.readThread({ id: task.id })).message.labels.note).toBe(String(made.note!.id))
    // With no note, nothing is posted besides the tasks, and no task carries the label.
    const bare = await team.taskPlanStages({ channel: 'work/bare', stages: [[{ title: 'one' }]] })
    expect(bare.note).toBeNull()
    expect((await team.readThread({ id: bare.stages[0]![0]!.id })).message.labels).toEqual({ 'board.task': 'ready' })
  })

  it('writes what posting the note and a tasks create for each task would, event for event', async () => {
    const planned = memoryBoard()
    await planned.team.taskPlanStages(THREE)
    const separate = memoryBoard()
    const one = separate.team
    const note = await one.post({ channel: THREE.channel, text: THREE.note })
    let before: number[] = []
    for (const stage of THREE.stages) {
      const ids: number[] = []
      for (const task of stage as { title: string; body?: string; labels: Record<string, string>; assignee?: string }[]) {
        const text = task.body ? `${task.title}\n\n${task.body}` : task.title
        const made = await one.taskCreate({ channel: THREE.channel, text, labels: { ...task.labels, note: String(note.id) }, needs: before, ...(task.assignee ? { for: task.assignee } : {}) })
        ids.push(made.task.id)
      }
      before = ids
    }
    const log = async (team: Board) => (await team.events({ after: 0 })).events.filter((event) => event.type !== 'idem.recorded')
    expect(await log(planned.team)).toEqual(await log(one))
  })

  it('writes nothing for a plan with a problem, and names each problem by its path', async () => {
    const { team } = memoryBoard()
    const before = await team.head()
    const bad = await refusal(
      team.taskPlanStages({
        channel: 'work',
        note: 'context',
        stages: [[{ title: 'fine' }], [{ title: 'fine' }, { title: 'also fine' }, { title: '' }], [{ title: 'x', labels: { note: '1', 'Bad Key': 'v' }, assignee: 'Not A Profile', needs: [1] } as never]],
      }),
    )
    expect(bad?.reason).toBe('invalid_plan')
    expect(bad?.data?.errors.map((error) => error.path)).toEqual(['stages[1][2].title', 'stages[2][0].needs', 'stages[2][0].labels.note', 'stages[2][0].labels.Bad Key', 'stages[2][0].assignee'])
    expect(bad?.message).toMatch(/^The plan has 5 problems, so nothing was written\. stages\[1\]\[2\]\.title: A task needs a title\./)
    expect(await team.head()).toBe(before)
    // A stage another follows can be waited on whole only up to the limit of needs.
    const wide = await refusal(team.taskPlanStages({ channel: 'work', stages: [Array.from({ length: 21 }, (_, at) => ({ title: `t${at}` })), [{ title: 'after' }]] }))
    expect(wide?.data?.errors).toEqual([{ path: 'stages[0]', message: 'A stage another follows holds at most 20 tasks, as a task waits for at most 20; this one has 21.' }])
    expect((await team.taskPlanStages({ channel: 'work', stages: [[{ title: 'before' }], Array.from({ length: 21 }, (_, at) => ({ title: `t${at}` }))] })).stages[1]).toHaveLength(21)
    for (const [plan, path] of [
      [{ stages: [[{ title: 'x' }]] }, 'channel'],
      [{ channel: 'Not A Channel', stages: [[{ title: 'x' }]] }, 'channel'],
      [{ channel: 'work', stages: [] }, 'stages'],
      [{ channel: 'work', stages: [[]] }, 'stages[0]'],
      [{ channel: 'work', note: '', stages: [[{ title: 'x' }]] }, 'note'],
      [{ channel: 'work', stages: [[{ title: 'two\nlines' }]] }, 'stages[0][0].title'],
      [{ channel: 'work', stages: [[{ title: 'x', body: 'y'.repeat(10_000) }]] }, 'stages[0][0].body'],
      [{ channel: 'work', stages: [Array.from({ length: 101 }, () => ({ title: 'x' }))] }, 'stages'],
    ] as const) {
      expect([path, (await refusal(team.taskPlanStages(plan as never)))?.data?.errors[0]?.path]).toEqual([path, path])
    }
  })

  it('a refusal only the write finds, after the note and earlier tasks were written, also writes nothing', async () => {
    const { team } = memoryBoard()
    const before = await team.head()
    // A block that names a schema the board doesn't have is found as the last task is posted.
    const body = 'status\n\n```json#unknown@1\n{}\n```'
    expect(await reason(team.taskPlanStages({ channel: 'work', note: 'n', stages: [[{ title: 'a' }], [{ title: 'b', body }]] }))).toBe('unknown_schema')
    expect(await team.head()).toBe(before)
  })

  it('a repeat with the same idempotency key makes nothing twice', async () => {
    const { team } = memoryBoard()
    const first = await team.taskPlanStages({ ...THREE, idempotencyKey: 'checkout' })
    const head = await team.head()
    expect(await team.taskPlanStages({ ...THREE, idempotencyKey: 'checkout' })).toEqual(first)
    expect(await team.head()).toBe(head)
    expect(await reason(team.taskPlanStages({ ...THREE, note: 'other', idempotencyKey: 'checkout' }))).toBe('idempotency_mismatch')
  })
})
