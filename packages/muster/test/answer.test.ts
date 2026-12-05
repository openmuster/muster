import { describe, expect, it } from 'vitest'
import { memoryBoard, reason, type Board } from './helpers.ts'

/** A task an agent claimed and blocked with a question, as `mu tasks block --kind` leaves it. */
async function asked(owner: Board, channel: string, text: string, kind = 'needs_input') {
  const { task } = await owner.taskCreate({ channel, text })
  const claimed = await owner.as('agent').taskClaim({ id: task.id })
  await owner.as('agent').taskBlock({ id: task.id, token: claimed.token, reason: `${text}?`, kind })
  return task.id
}

const replies = async (team: Board, id: number) => (await team.readThread({ id })).replies.map((reply) => reply.text)

describe('tasks answer: many held tasks at once', () => {
  it('answers three blocked tasks in one write: a reply in each thread, and each unblocked', async () => {
    const { team } = memoryBoard()
    const ids = [await asked(team, 'work/a', 'retry 3 or 5'), await asked(team, 'work/b', 'which region'), await asked(team, 'work/c', 'keep the flag')]
    const before = await team.head()
    const done = await team.taskAnswer({ ids, text: 'Go with the first option.' })
    expect(done.skipped).toEqual([])
    expect(done.answered.map((each) => [each.task.id, each.task.state, each.reply.thread, each.reply.text])).toEqual(ids.map((id) => [id, 'ready', id, 'Go with the first option.']))
    for (const id of ids) expect(await replies(team, id)).toEqual(['Go with the first option.'])
    // One write: a reply and an unblock for each, and nothing between them that another writer could see half of.
    const types = (await team.events({ after: before })).events.map((event) => [event.type, event.thread])
    expect(types).toEqual(ids.flatMap((id) => [['message.posted', id], ['task.ready', id]]))
  })

  it('skips a task that is not blocked, or is blocked for something else, and says why', async () => {
    const { team } = memoryBoard()
    const question = await asked(team, 'work', 'retry 3 or 5')
    const ready = (await team.taskCreate({ channel: 'work', text: 'nothing to ask' })).task.id
    const later = (await team.taskCreate({ channel: 'work', text: 'after the launch', hold: { kind: 'backlog' } })).task.id
    const done = await team.taskAnswer({ ids: [ready, question, later], text: '3' })
    expect(done.answered.map((each) => each.task.id)).toEqual([question])
    expect(done.skipped).toEqual([
      { id: ready, reason: 'not_blocked', message: `Task ${ready} is ready, not blocked.` },
      { id: later, reason: 'other_kind', message: `Task ${later} is blocked as backlog, not needs_input.` },
    ])
    // A skipped task is left as it was: no reply, no change of state.
    expect(await replies(team, ready)).toEqual([])
    expect(await team.task(later)).toMatchObject({ state: 'blocked', hold: { kind: 'backlog' } })
    // Asked about another kind, the backlog task is the one answered.
    expect((await team.taskAnswer({ ids: [later], kind: 'backlog', text: 'now' })).answered.map((each) => each.task.state)).toEqual(['ready'])
  })

  it('writes nothing when one task can not be answered, and names every one that can not', async () => {
    const { team } = memoryBoard()
    const lead = team.as('lead')
    const first = await asked(lead, 'work', 'first')
    // Another profile's task: the lead can't unblock it on its own, so it can't answer it here either.
    const theirs = await asked(team.as('other'), 'work', 'theirs')
    const last = await asked(lead, 'work', 'last')
    const before = await team.head()
    let refused: { reason?: string; message?: string; data?: { errors: unknown[] } } = {}
    try {
      await lead.taskAnswer({ ids: [first, theirs, last, 999], text: 'yes' })
    } catch (error) {
      refused = error as typeof refused
    }
    expect(refused.reason).toBe('answer_refused')
    expect(refused.message).toBe(`2 of 4 tasks can't be answered (#${theirs} task_not_owned, #999 not_found), so none was.`)
    expect(refused.data?.errors).toEqual([
      { id: theirs, reason: 'task_not_owned', message: `Task ${theirs} isn't yours to change.` },
      { id: 999, reason: 'not_found', message: 'No message 999.' },
    ])
    // The first task's reply and unblock were made before the refusal was found, and are gone with it.
    expect(await team.head()).toBe(before)
    for (const id of [first, theirs, last]) {
      expect(await replies(team, id)).toEqual([])
      expect((await team.task(id))?.state).toBe('blocked')
    }
  })

  it('takes what answering one by one takes: another principal is refused, its owner is not', async () => {
    const ada = memoryBoard()
    const id = await asked(ada.team, 'work', 'retry 3 or 5')
    const eve = ada.as('local:user:eve')
    expect(await reason(eve.taskAnswer({ ids: [id], text: 'mine now' }))).toBe('answer_refused')
    expect(await reason(eve.taskUnblock({ id }))).toBe('task_not_owned')
    expect((await ada.team.task(id))?.state).toBe('blocked')
    expect((await ada.team.taskAnswer({ ids: [id], text: '3' })).answered).toHaveLength(1)
  })

  it('with a channel, answers every task under it held with the kind, and nothing elsewhere', async () => {
    const { team } = memoryBoard()
    const a = await asked(team, 'work/api', 'a')
    const b = await asked(team, 'work/web', 'b')
    const approval = await asked(team, 'work/api', 'ship it', 'awaiting_approval')
    const elsewhere = await asked(team, 'ops', 'c')
    await team.taskCreate({ channel: 'work/api', text: 'ready, not asked' })
    const done = await team.taskAnswer({ channel: 'work/', text: 'use the defaults' })
    expect(done.answered.map((each) => each.task.id)).toEqual([a, b])
    expect(done.skipped).toEqual([])
    for (const id of [approval, elsewhere]) expect((await team.task(id))?.state).toBe('blocked')
    expect((await team.taskAnswer({ channel: 'work/api', kind: 'awaiting_approval', text: 'approved' })).answered.map((each) => each.task.id)).toEqual([approval])
    // Nothing left to answer is an answer to nothing, not a failure.
    expect(await team.taskAnswer({ channel: 'work/', text: 'again' })).toEqual({ answered: [], skipped: [] })
  })

  it('a repeat with the same idempotency key gets the first answer and posts nothing twice', async () => {
    const { team } = memoryBoard()
    const id = await asked(team, 'work', 'retry 3 or 5')
    const first = await team.taskAnswer({ ids: [id], text: '3', idempotencyKey: 'answer-1' })
    const again = await team.taskAnswer({ ids: [id], text: '3', idempotencyKey: 'answer-1' })
    expect(again).toEqual(first)
    expect(await replies(team, id)).toEqual(['3'])
    expect(await reason(team.taskAnswer({ ids: [id], text: '5', idempotencyKey: 'answer-1' }))).toBe('idempotency_mismatch')
  })

  it('refuses a request that names no tasks, both tasks and a channel, or a kind that is not one', async () => {
    const { team } = memoryBoard()
    expect(await reason(team.taskAnswer({ text: 'x' }))).toBe('invalid_args')
    expect(await reason(team.taskAnswer({ ids: [1], channel: 'work', text: 'x' }))).toBe('invalid_args')
    expect(await reason(team.taskAnswer({ ids: [], text: 'x' }))).toBe('invalid_id')
    expect(await reason(team.taskAnswer({ ids: [1], text: '' }))).toBe('empty_text')
    expect(await reason(team.taskAnswer({ ids: [1], kind: 'Needs Input', text: 'x' }))).toBe('invalid_kind')
    expect(await reason(team.taskAnswer({ ids: Array.from({ length: 101 }, (_, at) => at + 1), text: 'x' }))).toBe('too_many_tasks')
  })
})
