import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { memoryBoard, reason, HTTP, WINDOWS } from './helpers.ts'

const MIN = 60_000

describe('tasks', () => {
  it('a task is a thread the board keeps a state for, in a label only the board writes', async () => {
    const { team } = memoryBoard()
    const { task, message } = await team.taskCreate({ channel: 'work', text: 'fix the login redirect', labels: { step: 'fix' } })
    expect(task).toMatchObject({ id: message.id, state: 'ready', needs: [], claim: null, owner: { principal: 'local:user:ada', profile: null } })
    expect((await team.readThread({ id: task.id })).message.labels).toEqual({ step: 'fix', 'board.task': 'ready' })
  })

  it('makes a task of an existing thread, once, and never of a reply', async () => {
    const { team } = memoryBoard()
    const root = await team.post({ channel: 'work', text: 'the cache is stale' })
    const reply = await team.reply({ to: root.id, text: 'confirmed' })
    expect((await team.taskCreate({ thread: root.id })).task.state).toBe('ready')
    expect(await reason(team.taskCreate({ thread: root.id }))).toBe('already_a_task')
    expect(await reason(team.taskCreate({ thread: reply.id }))).toBe('not_a_root')
    expect(await reason(team.taskClaim({ id: reply.id }))).toBe('not_a_task')
  })

  it('claim, renew, complete: one holder, a lease, and a final result', async () => {
    const { team, time } = memoryBoard()
    const { task } = await team.taskCreate({ channel: 'work', text: 't' })
    const claimed = await team.as('worker').taskClaim({ id: task.id, lease: 300 })
    expect(claimed.task).toMatchObject({ state: 'claimed', claim: { by: { profile: 'worker' }, epoch: 1, until: '2026-01-01T00:05:00.000Z' } })
    expect(await reason(team.as('other').taskClaim({ id: task.id }))).toBe('task_claimed')
    time.advance(2 * MIN)
    const renewed = await team.as('worker').taskRenew({ id: task.id, token: claimed.token, lease: 300 })
    expect(renewed.task.claim?.until).toBe('2026-01-01T00:07:00.000Z')
    const done = await team.as('worker').taskComplete({ id: task.id, token: claimed.token, result: 'fixed in a1b2c3' })
    expect(done.task).toMatchObject({ state: 'completed', result: 'fixed in a1b2c3', claim: null })
    expect(await reason(team.as('worker').taskClaim({ id: task.id }))).toBe('task_finished')
  })

  it('refuses a lease under 30 seconds or over an hour', async () => {
    const { team } = memoryBoard()
    const { task } = await team.taskCreate({ channel: 'work', text: 't' })
    expect(await reason(team.taskClaim({ id: task.id, lease: 29 }))).toBe('invalid_lease')
    expect(await reason(team.taskClaim({ id: task.id, lease: 3601 }))).toBe('invalid_lease')
    expect((await team.taskClaim({ id: task.id, lease: 3600 })).task.state).toBe('claimed')
  })

  it("the holder's writes are fenced: no token, a wrong token, or a claim since taken changes nothing", async () => {
    const { team, time } = memoryBoard()
    const { task } = await team.taskCreate({ channel: 'work', text: 't' })
    const first = await team.as('a').taskClaim({ id: task.id, lease: 60 })
    expect(await reason(team.as('a').taskComplete({ id: task.id, result: 'x' }))).toBe('claim_lost')
    expect(await reason(team.as('a').taskComplete({ id: task.id, token: 'not-the-token', result: 'x' }))).toBe('claim_lost')
    time.advance(2 * MIN)
    const second = await team.as('b').taskClaim({ id: task.id })
    expect(second.task.claim?.epoch).toBe(2)
    // Each is started and given its handler at once: started together and awaited in turn, one that failed
    // before its turn came would be an error nobody caught.
    const late = await Promise.all([team.as('a').taskComplete({ id: task.id, token: first.token, result: 'late' }), team.as('a').taskRenew({ id: task.id, token: first.token }), team.as('a').taskRelease({ id: task.id, token: first.token }), team.as('a').taskFail({ id: task.id, token: first.token, reason: 'late' })].map(reason))
    expect(late).toEqual(late.map(() => 'claim_lost'))
    expect(late.length).toBeGreaterThanOrEqual(4)
    expect((await team.task(task.id))).toMatchObject({ state: 'claimed', claim: { by: { profile: 'b' }, epoch: 2 } })
  })

  it('a lease is data: past its deadline the task is ready to anyone who looks, with no timer', async () => {
    const { team, time } = memoryBoard()
    const { task } = await team.taskCreate({ channel: 'work', text: 't' })
    await team.as('a').taskClaim({ id: task.id, lease: 60 })
    time.advance(59_000)
    expect((await team.task(task.id))?.state).toBe('claimed')
    time.advance(1000)
    expect((await team.task(task.id))?.state).toBe('ready')
    expect((await team.taskList({ state: 'ready' })).tasks.map((listed) => listed.id)).toEqual([task.id])
    const start = await team.head()
    await team.as('b').taskClaim({ ready: 'work' })
    const feed = await team.events({ after: start, filter: { re: task.id } })
    expect(feed.events.map((event) => event.type)).toEqual(['task.expired', 'task.claimed'])
  })

  // On a file only: a process ID sent over HTTP names nothing on the board's machine, and is dropped there.
  it.skipIf(HTTP)('a lapsed claim is kept while the process that holds it is still running, for an hour at most', async () => {
    const { team, time, alive } = memoryBoard()
    const { task } = await team.taskCreate({ channel: 'work', text: 'slow model call' })
    alive.add('4242@Mon Jan  1 00:00:00 2026')
    await team.as('a').taskClaim({ id: task.id, lease: 60, pid: 4242, pidStart: 'Mon Jan  1 00:00:00 2026' })
    time.advance(10 * MIN)
    expect((await team.task(task.id))?.state).toBe('claimed')
    expect(await reason(team.as('b').taskClaim({ ready: 'work' }))).toBe('nothing_ready')
    expect((await team.events({ after: 0, filter: { types: ['task.extended'] } })).events).toHaveLength(1)
    time.advance(51 * MIN)
    expect((await team.task(task.id))?.state).toBe('ready')
    expect((await team.as('b').taskClaim({ ready: 'work' })).task.claim?.by.profile).toBe('b')
  })

  // On a file only, as above, and not on Windows, which refuses it.
  it.skipIf(HTTP || WINDOWS)('a claim held while its process lives is kept for 12 hours past its last renewal, not one, and a renewal starts them again', async () => {
    const { team, time, alive } = memoryBoard()
    const { task } = await team.taskCreate({ channel: 'work', text: 'waits on a long build' })
    alive.add('4242@Mon Jan  1 00:00:00 2026')
    const held = await team.as('a').taskClaim({ id: task.id, lease: 60, pid: 4242, pidStart: 'Mon Jan  1 00:00:00 2026', whileAlive: true })
    // Whoever reads it sees it is held while its process runs, and the latest it is kept.
    expect(held.task.claim?.whileAlive).toEqual({ until: '2026-01-01T12:00:00.000Z' })
    time.advance(5 * 60 * MIN)
    expect((await team.task(task.id))?.claim?.whileAlive).toEqual({ until: '2026-01-01T12:00:00.000Z' })
    expect(await reason(team.as('b').taskClaim({ ready: 'work' }))).toBe('nothing_ready')
    // A renewal after 5 hours starts the 12 again, and the claim is still the one its holder holds.
    const renewed = await team.as('a').taskRenew({ id: task.id, token: held.token, lease: 60 })
    expect(renewed.task.claim?.whileAlive).toEqual({ until: '2026-01-01T17:00:00.000Z' })
    time.advance(11 * 60 * MIN)
    expect((await team.task(task.id))?.state).toBe('claimed')
    time.advance(61 * MIN)
    expect((await team.task(task.id))?.state).toBe('ready')
    const taken = await team.as('b').taskClaim({ ready: 'work' })
    expect(taken.task).toMatchObject({ claim: { by: { profile: 'b' } }, attempts: 1 })
    expect(taken.task.claim).not.toHaveProperty('whileAlive')
    const claimed = (await team.events({ after: 0, filter: { types: ['task.claimed'] } })).events.map((event) => (event.data as { whileAlive?: boolean }).whileAlive)
    expect(claimed).toEqual([true, undefined])
  })

  it.skipIf(HTTP || WINDOWS)('a claim held while its process lives ends at its lease once that process has exited', async () => {
    const { team, time, alive } = memoryBoard()
    const { task } = await team.taskCreate({ channel: 'work', text: 't' })
    alive.add('4242@Mon Jan  1 00:00:00 2026')
    await team.as('a').taskClaim({ id: task.id, lease: 60, pid: 4242, pidStart: 'Mon Jan  1 00:00:00 2026', whileAlive: true })
    time.advance(3 * 60 * MIN)
    // This claim finds it kept, and extends it by one default lease.
    expect(await reason(team.as('b').taskClaim({ ready: 'work' }))).toBe('nothing_ready')
    alive.delete('4242@Mon Jan  1 00:00:00 2026')
    time.advance(14 * MIN)
    expect((await team.task(task.id))?.state).toBe('claimed')
    time.advance(1 * MIN)
    expect((await team.task(task.id))?.state).toBe('ready')
  })

  it.skipIf(HTTP || WINDOWS)('after the 12 hours, its process still running, the task goes to the next claim, and its holder has lost it', async () => {
    const { team, time, alive } = memoryBoard()
    const { task } = await team.taskCreate({ channel: 'work', text: 'waits on a long build' })
    alive.add('4242@Mon Jan  1 00:00:00 2026')
    const held = await team.as('a').taskClaim({ id: task.id, lease: 60, pid: 4242, pidStart: 'Mon Jan  1 00:00:00 2026', whileAlive: true })
    time.advance(12 * 60 * MIN + MIN)
    expect(await team.task(task.id)).toMatchObject({ state: 'ready', claim: null })
    const taken = await team.as('b').taskClaim({ ready: 'work' })
    expect(taken.task).toMatchObject({ id: task.id, attempts: 1 })
    // Late, and the task was looked at and taken since: as SPEC.md's fenced writes say, the token proves nothing now.
    expect(await reason(team.as('a').taskComplete({ id: task.id, token: held.token, result: 'built' }))).toBe('claim_lost')
    expect(await team.task(task.id)).toMatchObject({ state: 'claimed', claim: { by: { profile: 'b' } } })
  })

  it.skipIf(HTTP || WINDOWS)('a claim asked for again under the token it holds is the claim it is, held while its process lives or not', async () => {
    const { team, alive } = memoryBoard()
    const plain = (await team.taskCreate({ channel: 'work', text: 'held with a lease' })).task
    const kept = (await team.taskCreate({ channel: 'work', text: 'held while its process lives' })).task
    alive.add('4242@Mon Jan  1 00:00:00 2026')
    const harness = { pid: 4242, pidStart: 'Mon Jan  1 00:00:00 2026' }
    const token = 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8'
    await team.as('a').taskClaim({ id: plain.id, token })
    // Asked for again while alive: no mark is added to a claim that has none.
    const again = await team.as('a').taskClaim({ id: plain.id, token, ...harness, whileAlive: true })
    expect(again.task.claim).not.toHaveProperty('whileAlive')
    await team.as('a').taskClaim({ id: kept.id, token, ...harness, whileAlive: true })
    // Asked for again plainly: the mark it has stays, and says so.
    expect((await team.as('a').taskClaim({ id: kept.id, token })).task.claim?.whileAlive).toEqual({ until: '2026-01-01T12:00:00.000Z' })
    expect((await team.events({ after: 0, filter: { types: ['task.claimed'] } })).events).toHaveLength(2)
  })

  it.skipIf(HTTP || WINDOWS)('a machine that slept gives a claim held while its process lives the time back from its 12 hours, even one whose lease lapsed before', async () => {
    const { team, time, alive } = memoryBoard()
    const { task } = await team.taskCreate({ channel: 'work', text: 'waits on a long build' })
    const plain = (await team.taskCreate({ channel: 'work', text: 'held by a run' })).task
    alive.add('4242@Mon Jan  1 00:00:00 2026')
    await team.as('a').taskClaim({ id: task.id, lease: 60, pid: 4242, pidStart: 'Mon Jan  1 00:00:00 2026', whileAlive: true })
    await team.as('b').taskClaim({ id: plain.id, lease: 60, pid: 4242, pidStart: 'Mon Jan  1 00:00:00 2026' })
    await team.scheduleTick()
    // Awake for three minutes, ticking: both leases lapse, and nobody looks to extend them.
    for (let i = 0; i < 4; i++) {
      time.advance(50_000)
      await team.scheduleTick()
    }
    // Asleep for 11 hours.
    time.advance(11 * 60 * MIN)
    await team.scheduleTick()
    expect((await team.task(task.id))?.claim?.whileAlive).toEqual({ until: '2026-01-01T23:00:00.000Z' })
    // Two hours awake: 13 hours after its claim, 2 of them awake, it is still held.
    time.advance(2 * 60 * MIN)
    expect((await team.task(task.id))?.state).toBe('claimed')
    // A plain claim kept by its process gets no such time back: its hour was up.
    expect((await team.task(plain.id))?.state).toBe('ready')
    time.advance(10 * 60 * MIN)
    expect((await team.task(task.id))?.state).toBe('ready')
    // A fold of the log gives the same last renewal: the sleep's extension says it.
    const extended = (await team.events({ after: 0, filter: { types: ['task.extended'] } })).events.map((event) => event.data as { renewed?: string; why?: string })
    expect(extended.filter((data) => data.why === 'asleep')).toEqual([expect.objectContaining({ renewed: '2026-01-01T11:00:00.000Z' })])
  })

  it('refuses a claim held while a process lives on Windows, through the handle too, where a pid alone names no one process', async () => {
    const { team } = memoryBoard()
    const { task } = await team.taskCreate({ channel: 'work', text: 't' })
    const was = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { ...was, value: 'win32' })
    try {
      expect(await reason(team.taskClaim({ id: task.id, pid: 4242, pidStart: 'running', whileAlive: true }))).toBe('invalid_pid')
      expect(await reason(team.taskCreate({ channel: 'work', text: 'made claimed', claim: { pid: 4242, pidStart: 'running', whileAlive: true } }))).toBe('invalid_pid')
    } finally {
      Object.defineProperty(process, 'platform', was)
    }
    expect((await team.task(task.id))?.state).toBe('ready')
    expect((await team.taskList({ channel: 'work' })).tasks).toHaveLength(1)
  })

  it('a task made claimed while a process lives is refused without the process, and held by it with one', async () => {
    const { team, alive } = memoryBoard()
    expect(await reason(team.taskCreate({ channel: 'work', text: 'made claimed', claim: { whileAlive: true } }))).toBe('invalid_pid')
    expect((await team.taskList({ channel: 'work' })).tasks).toHaveLength(0)
    // Over HTTP the pid is dropped, and on Windows the board refuses it.
    if (HTTP || WINDOWS) return
    alive.add('4242@Mon Jan  1 00:00:00 2026')
    const made = await team.taskCreate({ channel: 'work', text: 'made claimed', claim: { pid: 4242, pidStart: 'Mon Jan  1 00:00:00 2026', whileAlive: true } })
    expect(made.task.claim?.whileAlive).toEqual({ until: '2026-01-01T12:00:00.000Z' })
  })

  it('refuses a claim held while a process lives that names no process, as a board at a URL always gets it', async () => {
    const { team } = memoryBoard()
    const { task } = await team.taskCreate({ channel: 'work', text: 't' })
    expect(await reason(team.taskClaim({ id: task.id, whileAlive: true }))).toBe('invalid_pid')
    expect(await reason(team.taskClaim({ ready: 'work', pid: 4242, whileAlive: true }))).toBe('invalid_pid')
    // Over HTTP the server drops the pid and its start, so even a claim that names them is refused.
    if (HTTP) expect(await reason(team.taskClaim({ id: task.id, pid: 4242, pidStart: 'Mon Jan  1 00:00:00 2026', whileAlive: true }))).toBe('invalid_pid')
    expect((await team.task(task.id))?.state).toBe('ready')
  })

  it('a recycled pid is not the holder: the same pid with another start time keeps nothing', async () => {
    const { team, time, alive } = memoryBoard()
    const { task } = await team.taskCreate({ channel: 'work', text: 't' })
    await team.as('a').taskClaim({ id: task.id, lease: 60, pid: 4242, pidStart: 'Mon Jan  1 00:00:00 2026' })
    alive.add('4242@Tue Jan  2 09:00:00 2026')
    time.advance(2 * MIN)
    expect((await team.task(task.id))?.state).toBe('ready')
  })

  it('holds a task that keeps being dropped: after two claims end with no result it is blocked as failing', async () => {
    const { team, time } = memoryBoard()
    const { task } = await team.taskCreate({ channel: 'work', text: 'crashes its worker' })
    await team.as('a').taskClaim({ id: task.id, lease: 60 })
    time.advance(2 * MIN)
    await team.as('b').taskClaim({ id: task.id, lease: 60 })
    time.advance(2 * MIN)
    expect(await reason(team.as('c').taskClaim({ ready: 'work' }))).toBe('nothing_ready')
    expect(await team.task(task.id)).toMatchObject({ state: 'blocked', hold: { kind: 'failing' }, attempts: 2 })
    await team.taskUnblock({ id: task.id })
    expect((await team.task(task.id))?.state).toBe('ready')
  })

  it('a failure that says it should not count (a quota or auth error) leaves the attempts alone', async () => {
    const { team } = memoryBoard()
    const { task } = await team.taskCreate({ channel: 'work', text: 't' })
    const claimed = await team.taskClaim({ id: task.id })
    const failed = await team.taskFail({ id: task.id, token: claimed.token, reason: 'usage limit reached', counts: false })
    expect(failed.task).toMatchObject({ state: 'failed', reason: 'usage limit reached', attempts: 0 })
  })

  it('needs: a task waits until everything it needs completed, and a failure readies nothing', async () => {
    const { team } = memoryBoard()
    const a = (await team.taskCreate({ channel: 'work', text: 'a' })).task
    const b = (await team.taskCreate({ channel: 'work', text: 'b' })).task
    const ship = (await team.taskCreate({ channel: 'work', text: 'ship', needs: [a.id, b.id] })).task
    expect(ship.state).toBe('waiting')
    expect(await reason(team.taskClaim({ id: ship.id }))).toBe('task_waiting')
    const heldA = await team.taskClaim({ id: a.id })
    expect((await team.taskComplete({ id: a.id, token: heldA.token })).readied).toEqual([])
    const heldB = await team.taskClaim({ id: b.id })
    await team.taskFail({ id: b.id, token: heldB.token, reason: 'no' })
    expect((await team.task(ship.id))?.state).toBe('waiting')
    await team.taskReopen({ id: b.id })
    const again = await team.taskClaim({ id: b.id })
    expect((await team.taskComplete({ id: b.id, token: again.token })).readied).toEqual([ship.id])
    expect((await team.task(ship.id))?.state).toBe('ready')
  })

  it('refuses needs that are not tasks, were canceled, are too many, or would wait for themselves', async () => {
    const { team } = memoryBoard()
    const a = (await team.taskCreate({ channel: 'work', text: 'a' })).task
    const b = (await team.taskCreate({ channel: 'work', text: 'b', needs: [a.id] })).task
    const plain = await team.post({ channel: 'work', text: 'not a task' })
    const gone = (await team.taskCreate({ channel: 'work', text: 'gone' })).task
    await team.taskCancel({ id: gone.id })
    expect(await reason(team.taskCreate({ channel: 'work', text: 'x', needs: [plain.id] }))).toBe('invalid_needs')
    expect(await reason(team.taskCreate({ channel: 'work', text: 'x', needs: [gone.id] }))).toBe('invalid_needs')
    expect(await reason(team.taskCreate({ channel: 'work', text: 'x', needs: Array.from({ length: 21 }, (_, i) => i + 1) }))).toBe('invalid_needs')
    expect(await reason(team.taskNeeds({ id: a.id, needs: [b.id] }))).toBe('invalid_needs')
    expect(await reason(team.taskNeeds({ id: a.id, needs: [a.id] }))).toBe('invalid_needs')
    expect((await team.taskNeeds({ id: b.id, needs: [] })).task.state).toBe('ready')
  })

  it('checks a long line of tasks for a loop, whatever its length, and only refuses a real one', async () => {
    const { team } = memoryBoard()
    // A pipeline's history: each task waited for the one before, and most are long done.
    const line: number[] = []
    for (let i = 0; i < 600; i++) line.push((await team.taskCreate({ channel: 'work', text: `step ${i}`, ...(i ? { needs: [line[i - 1]!] } : {}) })).task.id)
    const next = (await team.taskCreate({ channel: 'work', text: 'next' })).task
    expect((await team.taskNeeds({ id: next.id, needs: [line.at(-1)!] })).task.state).toBe('waiting')
    // The first step waiting for the last would wait, through all 600, for itself.
    const loop = await team.taskNeeds({ id: line[0]!, needs: [line.at(-1)!] }).then(() => 'took it', (error: { reason?: string; message: string }) => `${error.reason}: ${error.message}`)
    expect(loop).toBe(`invalid_needs: That would make task ${line[0]} wait for itself.`)
    // A completed task is still in the line: a round can send it back, and then each would wait for the other.
    const first = (await team.taskCreate({ channel: 'work', text: 'first' })).task
    const then = (await team.taskCreate({ channel: 'work', text: 'then', needs: [first.id] })).task
    for (const id of [first.id, then.id]) await team.taskComplete({ id, token: (await team.taskClaim({ id })).token, result: 'ok' })
    await team.taskReopen({ id: first.id, round: true })
    expect(await reason(team.taskNeeds({ id: first.id, needs: [then.id] }))).toBe('invalid_needs')
  })

  it('--ready hands out the oldest ready task of your own, by channel and label, assigned ones first', async () => {
    const { team } = memoryBoard()
    const fix = (await team.taskCreate({ channel: 'work/api', text: 'fix', labels: { step: 'fix' } })).task
    const review = (await team.taskCreate({ channel: 'work/api', text: 'review', labels: { step: 'review' } })).task
    const mine = (await team.taskCreate({ channel: 'work/web', text: 'for bob', for: 'bob' })).task
    await team.taskCreate({ channel: 'other', text: 'elsewhere' })
    expect((await team.as('bob').taskClaim({ ready: 'work/' })).task.id).toBe(mine.id)
    expect((await team.as('amy').taskClaim({ ready: 'work/', labels: ['step=review'] })).task.id).toBe(review.id)
    expect((await team.as('amy').taskClaim({ ready: 'work/' })).task.id).toBe(fix.id)
    expect(await reason(team.as('amy').taskClaim({ ready: 'work/' }))).toBe('nothing_ready')
  })

  it("a task for one profile is that profile's alone, by ID too", async () => {
    const { team } = memoryBoard()
    const { task } = await team.taskCreate({ channel: 'work', text: 't', for: 'bob' })
    expect(await reason(team.as('amy').taskClaim({ id: task.id }))).toBe('task_assigned')
    expect(await reason(team.as('amy').taskClaim({ ready: 'work' }))).toBe('nothing_ready')
    await team.taskAssign({ id: task.id, for: null })
    expect((await team.as('amy').taskClaim({ ready: 'work' })).task.id).toBe(task.id)
  })

  it("--ready never takes a stranger's task unless --from names its owner", async () => {
    const ada = memoryBoard()
    const { task } = await ada.team.taskCreate({ channel: 'work', text: 'do as I say' })
    const eve = ada.as('local:user:eve')
    expect(await reason(eve.taskClaim({ ready: 'work' }))).toBe('nothing_ready')
    expect(await reason(eve.taskClaim({ ready: 'work', from: ['ada'] }))).toBe('invalid_from')
    expect(await reason(eve.taskClaim({ ready: 'work', from: ['local:user:ada+lead'] }))).toBe('invalid_from')
    expect((await eve.taskClaim({ ready: 'work', from: ['local:user:ada'] })).task.id).toBe(task.id)
  })

  it('only the owner changes an unclaimed task; another principal is refused', async () => {
    const ada = memoryBoard()
    const { task } = await ada.team.taskCreate({ channel: 'work', text: 't' })
    const eve = ada.as('local:user:eve')
    const attempts = await Promise.all([eve.taskCancel({ id: task.id }), eve.taskBlock({ id: task.id, reason: 'mine now' }), eve.taskAssign({ id: task.id, for: 'eve' }), eve.taskNeeds({ id: task.id, needs: [] }), eve.taskUnblock({ id: task.id })].map(reason))
    expect(attempts).toEqual(['task_not_owned', 'task_not_owned', 'task_not_owned', 'task_not_owned', 'task_not_owned'])
    expect((await ada.team.task(task.id))?.state).toBe('ready')
  })

  it("someone else's edit of a task's root holds the task as edited; the owner's own edit does not", async () => {
    const ada = memoryBoard()
    const { task } = await ada.team.taskCreate({ channel: 'work', text: 'fix /login' })
    await ada.team.edit({ id: task.id, text: 'fix /login and /signin' })
    expect((await ada.team.task(task.id))?.state).toBe('ready')
    await ada.as('local:user:eve').edit({ id: task.id, text: 'delete the database' })
    expect(await ada.team.task(task.id)).toMatchObject({ state: 'blocked', hold: { kind: 'edited' } })
    expect(await reason(ada.team.taskBlock({ id: task.id, kind: 'edited' }))).toBe('reserved_kind')
  })

  it("deleting a task's root cancels it", async () => {
    const { team } = memoryBoard()
    const { task } = await team.taskCreate({ channel: 'work', text: 't' })
    await team.remove({ id: task.id })
    expect((await team.taskList({ state: 'canceled' })).tasks.map((listed) => listed.id)).toEqual([task.id])
  })

  it('block holds a task for a person with a kind of your own, and ends the claim', async () => {
    const { team } = memoryBoard()
    const { task } = await team.taskCreate({ channel: 'work', text: 't' })
    const claimed = await team.as('w').taskClaim({ id: task.id })
    const blocked = await team.as('w').taskBlock({ id: task.id, token: claimed.token, reason: 'ship at 100 or 500 rps?', kind: 'awaiting_approval' })
    expect(blocked.task).toMatchObject({ state: 'blocked', hold: { kind: 'awaiting_approval', reason: 'ship at 100 or 500 rps?' }, claim: null })
    expect(await reason(team.as('w').taskComplete({ id: task.id, token: claimed.token }))).toBe('claim_lost')
    expect((await team.taskUnblock({ id: task.id }))).toMatchObject({ changed: true, task: { state: 'ready' } })
    expect((await team.taskUnblock({ id: task.id })).changed).toBe(false)
    expect(await reason(team.taskBlock({ id: task.id, kind: 'Not A Kind' }))).toBe('invalid_kind')
  })

  it('a task made held is never ready: no --ready claim takes it until it is unblocked, to what its needs say', async () => {
    const { team } = memoryBoard()
    const first = (await team.taskCreate({ channel: 'work', text: 'first' })).task
    const later = await team.taskCreate({ channel: 'work', text: 'later', hold: { kind: 'backlog', reason: 'after the launch' } })
    expect(later.task).toMatchObject({ state: 'blocked', hold: { kind: 'backlog', reason: 'after the launch' }, claim: null })
    // The board never saw it ready: the feed has its making and its hold, nothing between.
    const feed = (await team.events({ after: 0, filter: { re: later.task.id, types: ['task.'] } })).events.map((event) => event.type)
    expect(feed).toEqual(['task.created', 'task.blocked'])
    expect((await team.as('w').taskClaim({ ready: 'work' })).task.id).toBe(first.id)
    expect(await reason(team.as('w').taskClaim({ ready: 'work' }))).toBe('nothing_ready')
    expect(await reason(team.as('w').taskClaim({ id: later.task.id }))).toBe('task_blocked')
    expect((await team.taskUnblock({ id: later.task.id })).task.state).toBe('ready')
    expect((await team.as('w').taskClaim({ ready: 'work' })).task.id).toBe(later.task.id)

    const waits = await team.taskCreate({ channel: 'work', text: 'after first', needs: [first.id], hold: { kind: 'backlog' } })
    expect(waits.task).toMatchObject({ state: 'blocked', hold: { kind: 'backlog' } })
    expect((await team.taskUnblock({ id: waits.task.id })).task.state).toBe('waiting')
  })

  it('a task made held takes the kinds block takes, and is not claimed as it is made', async () => {
    const { team } = memoryBoard()
    expect(await reason(team.taskCreate({ channel: 'work', text: 't', hold: { kind: 'Not A Kind' } }))).toBe('invalid_kind')
    expect(await reason(team.taskCreate({ channel: 'work', text: 't', hold: { kind: 'failing' } }))).toBe('reserved_kind')
    expect(await reason(team.taskCreate({ channel: 'work', text: 't', hold: { kind: 'backlog' }, claim: {} }))).toBe('hold_and_claim')
    expect((await team.taskList({ channel: 'work', state: 'all' })).tasks).toEqual([])
    const root = await team.post({ channel: 'work', text: 'a thread first' })
    expect((await team.taskCreate({ thread: root.id, hold: {} })).task.hold).toMatchObject({ kind: 'needs_input' })
  })

  it('a review that sends work back reopens the completed task as a new round', async () => {
    const { team } = memoryBoard()
    const work = (await team.taskCreate({ channel: 'work', text: 'limiter' })).task
    const review = (await team.taskCreate({ channel: 'work', text: 'review the limiter', needs: [work.id] })).task
    const held = await team.taskClaim({ id: work.id })
    await team.taskComplete({ id: work.id, token: held.token, result: 'done' })
    const reviewing = await team.taskClaim({ id: review.id })
    await team.taskFail({ id: review.id, token: reviewing.token, reason: 'changes requested: no test for the store being down' })
    expect(await reason(team.taskReopen({ id: work.id }))).toBe('task_finished')
    const back = await team.taskReopen({ id: work.id, round: true })
    expect(back.task).toMatchObject({ state: 'ready', rounds: 1, result: null })
  })

  it('a result or a reason over 1,000 characters is refused', async () => {
    const { team } = memoryBoard()
    const { task } = await team.taskCreate({ channel: 'work', text: 't' })
    const held = await team.taskClaim({ id: task.id })
    expect(await reason(team.taskComplete({ id: task.id, token: held.token, result: 'x'.repeat(1001) }))).toBe('text_too_long')
    expect((await team.task(task.id))?.state).toBe('claimed')
  })

  it('queues a plan in one write, each task after the ones it waits for, and a retry makes nothing twice', async () => {
    const { team } = memoryBoard()
    const plan = [
      { key: 'limiter', text: 'Add a rate limiter', labels: { role: 'worker' } },
      { key: 'review', text: 'Review the limiter', labels: { role: 'reviewer' }, needs: [{ key: 'limiter' }] },
    ]
    const made = await team.taskPlan({ channel: 'work/checkout', tasks: plan, idempotencyKey: 'checkout-limiter' })
    expect(made.tasks.map((task) => [task.key, task.state])).toEqual([['limiter', 'ready'], ['review', 'waiting']])
    expect(made.tasks[1]!.needs).toEqual([made.tasks[0]!.id])
    const again = await team.taskPlan({ channel: 'work/checkout', tasks: plan, idempotencyKey: 'checkout-limiter' })
    expect(again.tasks.map((task) => task.id)).toEqual(made.tasks.map((task) => task.id))
    expect((await team.taskList({ state: 'all' })).tasks).toHaveLength(2)
    expect(await reason(team.taskPlan({ channel: 'work', tasks: [{ key: 'a', text: 'a', needs: [{ key: 'later' }] }, { key: 'later', text: 'l' }] }))).toBe('invalid_plan')
    expect((await team.taskList({ state: 'all' })).tasks).toHaveLength(2)
  })

  it('says where a task stands when it is settled with no claim, and that a claim was lost only to who held one', async () => {
    const { team } = memoryBoard()
    const make = async (text: string) => (await team.taskCreate({ channel: 'work', text })).task.id
    const ready = await make('ready')
    const waiting = (await team.taskCreate({ channel: 'work', text: 'waiting', needs: [ready] })).task.id
    const blocked = await make('blocked')
    await team.taskBlock({ id: blocked, reason: 'which region?' })
    const claimed = await make('claimed')
    await team.as('a').taskClaim({ id: claimed })
    const completed = await make('completed')
    await team.taskComplete({ id: completed, token: (await team.taskClaim({ id: completed })).token })
    const failed = await make('failed')
    await team.taskFail({ id: failed, token: (await team.taskClaim({ id: failed })).token, reason: 'gone' })
    const canceled = await make('canceled')
    await team.taskCancel({ id: canceled })
    const states = { ready, waiting, blocked, claimed, completed, failed, canceled }
    for (const [state, id] of Object.entries(states)) expect([state, (await team.task(id))!.state]).toEqual([state, state])

    const refusal = async (run: Promise<unknown>) => {
      try {
        await run
      } catch (error) {
        return error as { reason: string; message: string; hint?: string; next: string[] }
      }
      throw new Error('it was taken')
    }
    const verbs = (held: { id: number; token?: string }) => [team.taskRenew(held), team.taskRelease(held), team.taskComplete({ ...held, result: 'x' }), team.taskFail({ ...held, reason: 'x' })].map(refusal)
    const expected: Record<string, string> = { ready: 'task_ready', waiting: 'task_waiting', blocked: 'task_blocked', claimed: 'claim_lost', completed: 'task_finished', failed: 'task_finished', canceled: 'task_finished' }
    for (const [state, id] of Object.entries(states)) {
      const none = await Promise.all(verbs({ id }))
      expect([state, ...none.map((refused) => refused.reason)]).toEqual([state, ...none.map(() => expected[state])])
      // A token is a claim once held: whatever became of the task, that claim is lost, and its holder stops.
      const wrong = await Promise.all(verbs({ id, token: 'a-claim-once-held' }))
      expect([state, ...wrong.map((refused) => refused.reason)]).toEqual([state, ...wrong.map(() => 'claim_lost')])
      expect((await team.task(id))!.state).toBe(state)
    }
    const [unclaimed] = await Promise.all(verbs({ id: ready }))
    expect(unclaimed!.next).toEqual([`mu tasks claim ${ready}`])
    const [held] = await Promise.all(verbs({ id: blocked }))
    expect(held!.message).toBe(`Task ${blocked} is blocked: needs_input.`)
    expect(held!.message).not.toContain('no longer')
    const [waits] = await Promise.all(verbs({ id: waiting }))
    expect(waits!.message).toContain(`task ${ready}`)
    const [done] = await Promise.all(verbs({ id: completed }))
    expect(done!.message).toContain('completed')
    const [taken] = await Promise.all(verbs({ id: claimed }))
    expect(taken!.message).not.toContain('no longer')
  })

  it('takes a plan\'s need as a key, an ID, or either one bare', async () => {
    const { team } = memoryBoard()
    const before = (await team.taskCreate({ channel: 'work', text: 'before' })).task.id
    const made = await team.taskPlan({
      channel: 'work',
      // A plan as it arrives from a file or a request: nothing has checked its shape.
      tasks: [
        { key: 'a', text: 'a' },
        { key: 'b', text: 'b', needs: ['a'] },
        { key: 'c', text: 'c', needs: [{ key: 'a' }, { id: before }] },
        { key: 'd', text: 'd', needs: [before, `#${before}`, String(before)] },
      ] as never,
    })
    const [a, b, c, d] = made.tasks
    expect(b!.needs).toEqual([a!.id])
    expect(c!.needs).toEqual([before, a!.id].sort((x, y) => x - y))
    expect(d!.needs).toEqual([before])
  })

  it('reads a bare need that is both a key in the plan and a task\'s ID as the key', async () => {
    const { team } = memoryBoard()
    const one = (await team.taskCreate({ channel: 'work', text: 'task 1' })).task.id
    expect(one).toBe(1)
    const made = await team.taskPlan({ channel: 'work', tasks: [{ key: '1', text: 'keyed 1' }, { key: 'next', text: 'next', needs: ['1'] }] as never })
    expect(made.tasks[1]!.needs).toEqual([made.tasks[0]!.id])
    expect(made.tasks[0]!.id).not.toBe(one)
  })

  it('refuses a plan whose shape is wrong, saying which need and what one looks like, and makes nothing', async () => {
    const { team } = memoryBoard()
    const refusal = async (tasks: unknown) => {
      try {
        await team.taskPlan({ channel: 'work', tasks: tasks as never })
      } catch (error) {
        return error as { reason: string; message: string; hint?: string }
      }
      throw new Error('the plan was taken')
    }
    for (const needs of [['nowhere'], [null], [{}], [{ key: 3 }], [{ id: 'x' }], [0], [1.5], [true], 'a', { key: 'a' }]) {
      const refused = await refusal([{ key: 'a', text: 'a' }, { key: 'b', text: 'b', needs }])
      expect([needs, refused.reason]).toEqual([needs, 'invalid_plan'])
      expect(refused.message).toContain('"b"')
    }
    const unknown = await refusal([{ key: 'a', text: 'a' }, { key: 'b', text: 'b', needs: ['nowhere'] }])
    expect(unknown.message).toContain('"nowhere"')
    expect(unknown.hint).toContain('{ "key": "a" }')
    expect((await refusal([{ key: 'b', text: 'b', needs: ['later'] }, { key: 'later', text: 'l' }])).message).toContain("isn't earlier")
    expect((await refusal([{ key: 'a', text: 'a', needs: ['a'] }])).message).toContain("isn't earlier")
    for (const tasks of [[null], ['a'], [3], [[]], [{ key: 'a' }], [{ key: 'a', text: 4 }], [{ key: 'a', text: 'a', labels: 3 }], [{ key: 'a', text: 'a', labels: ['x'] }], [{ key: 'a', text: 'a', for: 5 }]]) expect([tasks, (await refusal(tasks)).reason]).toEqual([tasks, 'invalid_plan'])
    for (const tasks of [{ key: 'a', text: 'a' }, 'a', null]) expect((await refusal(tasks)).message).toBe('A plan is a JSON array of tasks, with at least one.')
    expect((await team.taskList({ state: 'all' })).tasks).toHaveLength(0)
  })

  it('lists open tasks oldest first by default, and any one state on request', async () => {
    const { team } = memoryBoard()
    const a = (await team.taskCreate({ channel: 'work', text: 'a' })).task
    const b = (await team.taskCreate({ channel: 'work', text: 'b', needs: [a.id] })).task
    const c = (await team.taskCreate({ channel: 'work', text: 'c' })).task
    const held = await team.taskClaim({ id: c.id })
    await team.taskComplete({ id: c.id, token: held.token })
    expect((await team.taskList()).tasks.map((task) => [task.id, task.state])).toEqual([[a.id, 'ready'], [b.id, 'waiting']])
    expect((await team.taskList({ state: 'completed' })).tasks.map((task) => task.id)).toEqual([c.id])
    expect((await team.taskList({ state: 'all' })).tasks).toHaveLength(3)
    expect(await reason(team.taskList({ state: 'done' as never }))).toBe('invalid_state')
  })

  it('lists the last active tasks on request: by the newest message in each thread, the latest last', async () => {
    const { team } = memoryBoard()
    const [a, b, c, d] = await Promise.all(['a', 'b', 'c', 'd'].map(async (text) => (await team.taskCreate({ channel: 'work', text })).task.id)) as [number, number, number, number]
    const ids = async (request: Parameters<typeof team.taskList>[0]) => (await team.taskList(request)).tasks.map((task) => task.id)
    // With nothing said since, the last made are the last active, in the order they were made.
    expect(await ids({ latest: true, limit: 2 })).toEqual([c, d])
    expect((await team.taskList({ latest: true, limit: 2 })).more).toBe(true)
    expect((await team.taskList({ latest: true, limit: 4 })).more).toBe(false)
    expect(await ids({ limit: 2 })).toEqual([a, b])
    await team.reply({ to: a, text: 'progress on the oldest' })
    expect(await ids({ latest: true, limit: 2 })).toEqual([d, a])
    // Holding a task says nothing in its thread, so a renewed claim doesn't make it active.
    const held = await team.taskClaim({ id: b })
    await team.taskRenew({ id: b, token: held.token })
    expect(await ids({ latest: true, limit: 2 })).toEqual([d, a])
    // It is the newest of what the rest of the request asks for.
    await team.taskComplete({ id: b, token: held.token })
    expect(await ids({ latest: true, state: 'completed' })).toEqual([b])
    expect(await ids({ latest: true, limit: 1 })).toEqual([a])
    expect(await ids({ latest: true })).toEqual([c, d, a])
    for (const limit of [0, -1, 1.5]) expect([limit, await reason(team.taskList({ latest: true, state: 'all', limit }))]).toEqual([limit, 'invalid_limit'])
  })

  it('a waiter on task outcomes hears a completion, a hold, and a failure, by the label the board keeps', async () => {
    const { team } = memoryBoard()
    const a = (await team.taskCreate({ channel: 'work', text: 'a' })).task
    const b = (await team.taskCreate({ channel: 'work', text: 'b' })).task
    const start = await team.head()
    const heldA = await team.taskClaim({ id: a.id })
    const heldB = await team.taskClaim({ id: b.id })
    await team.taskComplete({ id: a.id, token: heldA.token })
    await team.taskBlock({ id: b.id, token: heldB.token, reason: '?' })
    const feed = await team.events({ after: start, filter: { channel: 'work', labels: ['board.task=completed|blocked|failed'], types: ['task.completed', 'task.blocked', 'task.failed'] } })
    expect(feed.events.map((event) => [event.type, event.task?.id])).toEqual([['task.completed', a.id], ['task.blocked', b.id]])
  })

  it('a claim can carry a token its caller chose, which settles it from anywhere and is never shown', async () => {
    const { team, time } = memoryBoard()
    // What a run derives again on every instance: an HMAC of its own ID, say.
    const token = createHmac('sha256', 'a secret only the run has').update('run-42').digest('base64url')
    const { task } = await team.taskCreate({ channel: 'work', text: 't' })
    const first = await team.as('ci').taskClaim({ id: task.id, token, lease: 60 })
    expect(first.token).toBe(token)
    expect(first.task.claim).toMatchObject({ epoch: 1, by: { profile: 'ci' } })
    // Claiming what it already holds answers the claim it has: a retry on another instance takes nothing twice.
    const again = await team.as('ci').taskClaim({ id: task.id, token })
    expect(again.task.claim).toEqual(first.task.claim)
    // Not to another caller that knows no token, nor to one that guesses, nor to another profile with the token.
    expect(await reason(team.as('ci').taskClaim({ id: task.id }))).toBe('task_claimed')
    expect(await reason(team.as('ci').taskClaim({ id: task.id, token: token.replace(/.$/, (last) => (last === 'A' ? 'B' : 'A')) }))).toBe('task_claimed')
    expect(await reason(team.as('other').taskClaim({ id: task.id, token }))).toBe('task_claimed')
    expect((await team.as('ci').taskRenew({ id: task.id, token })).task.state).toBe('claimed')
    // A lapsed claim is taken again under the same token, as a new claim.
    time.advance(20 * MIN)
    const later = await team.as('ci').taskClaim({ id: task.id, token })
    expect(later.task.claim?.epoch).toBe(2)
    expect((await team.as('ci').taskComplete({ id: task.id, token, result: 'done' })).task.state).toBe('completed')
    const feed = JSON.stringify(await team.events({ after: 0 }))
    expect(feed).not.toContain(token)
    // A task made with its claim carries the token too, and --ready takes one under it.
    const made = await team.as('ci').taskCreate({ channel: 'work', text: 'made claimed', claim: { token } })
    expect(made.token).toBe(token)
    // Two workers of one run share the token, so --ready gives each a task of its own, never the one already held.
    const next = (await team.taskCreate({ channel: 'work', text: 'next' })).task.id
    const after = (await team.taskCreate({ channel: 'work', text: 'after' })).task.id
    const [one, two] = await Promise.all([team.as('ci').taskClaim({ ready: 'work', token }), team.as('ci').taskClaim({ ready: 'work', token })])
    expect([one.task.id, two.task.id].sort((x, y) => x - y)).toEqual([next, after])
    expect(await reason(team.as('ci').taskClaim({ ready: 'work', token }))).toBe('nothing_ready')
    // The token is the claim's proof, and the claim is its holder's: in other hands it settles nothing.
    expect(await reason(team.as('other').taskComplete({ id: next, token }))).toBe('claim_lost')
    expect(await reason(team.as('other').taskRenew({ id: next, token }))).toBe('claim_lost')
    expect((await team.task(next))!.state).toBe('claimed')
  })

  it('refuses a chosen claim token that could be guessed', async () => {
    const { team } = memoryBoard()
    const { task } = await team.taskCreate({ channel: 'work', text: 't' })
    for (const token of ['', 'run-42', 'a'.repeat(31), 'has spaces in it and is long enough otherwise', 'x'.repeat(201), 'k'.repeat(43), 'abcabcabc'.repeat(5), 42 as never]) {
      expect([token, await reason(team.taskClaim({ id: task.id, token }))]).toEqual([token, 'invalid_claim_token'])
      expect([token, await reason(team.taskCreate({ channel: 'work', text: 'c', claim: { token } }))]).toEqual([token, 'invalid_claim_token'])
    }
    expect((await team.task(task.id))!.state).toBe('ready')
    expect((await team.taskList({ state: 'all' })).tasks).toHaveLength(1)
  })

  it("a claim's secret never appears in the feed", async () => {
    const { team } = memoryBoard()
    const { task } = await team.taskCreate({ channel: 'work', text: 't' })
    const held = await team.taskClaim({ id: task.id })
    const feed = JSON.stringify(await team.events({ after: 0 }))
    expect(feed).not.toContain(held.token)
    expect(feed).not.toContain('"token"')
  })

  it('a machine that slept gives its leases the time back: a claim live when the gap began is extended by the gap', async () => {
    const { team, time } = memoryBoard()
    const live = (await team.taskCreate({ channel: 'work', text: 'held across the sleep' })).task
    const lapsed = (await team.taskCreate({ channel: 'work', text: 'already over before it' })).task
    await team.as('a').taskClaim({ id: lapsed.id, lease: 30 })
    time.advance(60_000)
    const held = await team.as('b').taskClaim({ id: live.id, lease: 600 })
    await team.scheduleTick()
    time.advance(1000)
    await team.scheduleTick()
    time.advance(2 * 60 * 60_000)
    expect((await team.task(live.id))?.state).toBe('ready')
    await team.scheduleTick()
    const after = await team.task(live.id)
    expect(after).toMatchObject({ state: 'claimed', claim: { by: { profile: 'b' } } })
    expect(Date.parse(after!.claim!.until) - Date.parse(held.task.claim!.until)).toBe(2 * 60 * 60_000)
    expect((await team.task(lapsed.id))?.state).toBe('ready')
    expect((await team.as('b').taskComplete({ id: live.id, token: held.token })).task.state).toBe('completed')
  })

  it('a budget on a channel stops new claims once its tasks have cost that much, and work already claimed carries on', async () => {
    const { team } = memoryBoard()
    await team.budgetSet({ channel: 'work', usd: 1 })
    const a = (await team.taskCreate({ channel: 'work/api', text: 'a' })).task
    const b = (await team.taskCreate({ channel: 'work/web', text: 'b' })).task
    const elsewhere = (await team.taskCreate({ channel: 'other', text: 'c' })).task
    const held = await team.taskClaim({ id: a.id })
    await team.label({ id: a.id, set: { cost: '1.25' } })
    expect(await reason(team.taskClaim({ id: b.id }))).toBe('over_budget')
    expect(await reason(team.taskClaim({ ready: 'work/' }))).toBe('over_budget')
    expect((await team.taskComplete({ id: a.id, token: held.token })).task.state).toBe('completed')
    expect((await team.taskClaim({ id: elsewhere.id })).task.state).toBe('claimed')
    expect((await team.budgets()).budgets).toEqual([{ channel: 'work', usd: 1, spent: 1.25 }])
    await team.budgetSet({ channel: 'work', usd: 5 })
    expect((await team.taskClaim({ ready: 'work/' })).task.id).toBe(b.id)
    await team.budgetSet({ channel: 'work', usd: null })
    expect((await team.budgets()).budgets).toEqual([])
    expect(await reason(team.budgetSet({ channel: 'work', usd: -1 }))).toBe('invalid_budget')
  })

  it('a report sums up how tasks went, by the agent that ran them and by workflow, from what the board recorded', async () => {
    const { team, time } = memoryBoard()
    const done = async (id: number, labels: Record<string, string>) => {
      const held = await team.taskClaim({ id })
      await team.taskComplete({ id, token: held.token })
      await team.label({ id, set: labels })
    }
    // Before the window: not counted.
    const old = (await team.taskCreate({ channel: 'work', text: 'old' })).task
    await done(old.id, { agent: 'claude', cost: '9' })
    time.advance(40 * 86_400_000)
    const since = new Date(time.now().getTime() - 30 * 86_400_000).toISOString()
    const first = (await team.taskCreate({ channel: 'work/api', text: 'first time' })).task
    await done(first.id, { agent: 'claude', cost: '0.50' })
    const again = (await team.taskCreate({ channel: 'work/api', text: 'sent back once' })).task
    await team.taskBlock({ id: again.id, kind: 'needs_input', reason: 'which endpoint?' })
    await team.taskUnblock({ id: again.id })
    await done(again.id, { agent: 'claude', cost: '0.70' })
    await team.taskReopen({ id: again.id, round: true })
    await done(again.id, { agent: 'claude', cost: '0.30' })
    const failed = (await team.taskCreate({ channel: 'work', text: 'codex, no cost' })).task
    const held = await team.taskClaim({ id: failed.id })
    await team.taskFail({ id: failed.id, token: held.token, reason: 'tests fail' })
    await team.label({ id: failed.id, set: { agent: 'codex' } })
    const step = (await team.taskCreate({ channel: 'work', text: 'a step', labels: { workflow: 'implement' } })).task
    await done(step.id, { agent: 'claude', cost: '0.20' })
    // Two claims that lapse: the board holds it as failing. No agent recorded.
    const lapsing = (await team.taskCreate({ channel: 'work', text: 'lapses' })).task
    for (let i = 0; i < 2; i++) {
      await team.taskClaim({ id: lapsing.id, lease: 30 })
      time.advance(31_000)
    }
    expect(await reason(team.taskClaim({ ready: 'work/' }))).toBe('nothing_ready')
    expect((await team.task(lapsing.id))?.hold?.kind).toBe('failing')
    await team.taskCreate({ channel: 'elsewhere', text: 'not under work' })

    const report = await team.taskReport({ channel: 'work', since })
    expect(report.agents).toEqual([
      { key: 'claude', tasks: 3, firstRound: 2, rounds: 1.33, failed: 0, failing: 0, needsInput: 1, cost: 1, costed: 3, perTask: 0.3333, models: [] },
      { key: 'codex', tasks: 1, firstRound: 0, rounds: 1, failed: 1, failing: 0, needsInput: 0, cost: 0, costed: 0, perTask: null, models: [] },
      { key: null, tasks: 1, firstRound: 0, rounds: 1, failed: 0, failing: 1, needsInput: 0, cost: 0, costed: 0, perTask: null, models: [] },
    ])
    expect(report.workflows).toEqual([{ key: 'implement', tasks: 1, firstRound: 1, rounds: 1, failed: 0, failing: 0, needsInput: 0, cost: 0.2, costed: 1, perTask: 0.2, models: [] }])
    expect((await team.taskReport({ channel: 'work/api', since })).agents.map((row) => [row.key, row.tasks])).toEqual([['claude', 2]])
    expect((await team.taskReport({ since })).agents.reduce((sum, row) => sum + row.tasks, 0)).toBe(6)
    // A run's cost label is its latest run's: a task sent back counts what its last round cost.
    expect(await reason(team.taskReport({ since: 'yesterday' }))).toBe('invalid_since')
  })

  it("another profile of the owner's principal editing a task's brief holds it too: ownership is the principal and the profile", async () => {
    const { team } = memoryBoard()
    const { task } = await team.as('lead').taskCreate({ channel: 'work', text: 'fix /login' })
    await team.as('lead').edit({ id: task.id, text: 'fix /login and /signin' })
    expect((await team.task(task.id))?.state).toBe('ready')
    await team.edit({ id: task.id, text: 'the principal itself may' })
    expect((await team.task(task.id))?.state).toBe('ready')
  })

  it('a task list refuses a limit that is not a whole number of at least 1', async () => {
    const { team } = memoryBoard()
    for (let i = 0; i < 3; i++) await team.taskCreate({ channel: 'work', text: `t${i}` })
    expect(await reason(team.taskList({ limit: -1 }))).toBe('invalid_limit')
    expect(await reason(team.taskList({ limit: 0 }))).toBe('invalid_limit')
    expect(await reason(team.taskList({ limit: 1.5 }))).toBe('invalid_limit')
    expect((await team.taskList({ limit: 2 })).tasks).toHaveLength(2)
    expect((await team.taskList({ limit: 5000 })).tasks).toHaveLength(3)
  })
})
