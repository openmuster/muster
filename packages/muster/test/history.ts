import { board } from '../src/index.ts'
import { clock } from './helpers.ts'

/** A small deterministic generator, so a failing history can be run again from its seed. */
function random(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 2 ** 32
  }
}

/**
 * A random history of writes by four actors on a board in `dir`, on a clock of its own: refusals are part of it.
 * The clock is returned, so a test can go on from where the history ended.
 */
export async function history(dir: string, seed: number, steps: number, time = clock()) {
  const next = random(seed)
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!
  const team = board({ dir, now: time.now, alive: () => false, principal: 'local:user:ada' })
  const who = [team, team.as('lead'), team.as('worker'), team.as('reviewer')]
  const channels = ['dev', 'db/storage', 'db/consensus']
  const words = ['alpha', 'beta', 'gamma', 'delta', 'kappa']
  const messages: number[] = []
  const taskIds: number[] = []
  const schedules: number[] = []
  const tokens = new Map<number, { token: string; as: number }>()
  for (let step = 0; step < steps; step++) {
    time.advance(Math.floor(next() * 200_000))
    const actor = Math.floor(next() * who.length)
    const me = who[actor]!
    // Every other write mentions someone, by handle or by ID, so a fold and a checkpoint keep mentions too. Picked
    // by step, not at random, so a seed's history is the one it was.
    const mention = ['', '@lead ', '', '@worker ', '', '@[local:user:ada+reviewer] '][step % 6]!
    const text = `${mention}${pick(words)} ${pick(words)} ${step}`
    const some = () => pick(messages)
    try {
      switch (Math.floor(next() * 17)) {
        case 0: messages.push((await me.post({ channel: pick(channels), text, labels: next() < 0.5 ? { kind: pick(words) } : {} })).id); break
        case 1: if (messages.length) messages.push((await me.reply({ to: some(), text })).id); break
        case 2: if (messages.length) await me.edit({ id: some(), text }); break
        case 3: if (messages.length) await me.remove({ id: some() }); break
        case 4: if (messages.length) await me.label({ id: some(), set: { [pick(['step', 'owner'])]: pick(words) } }); break
        case 5: if (messages.length) await me.label({ id: some(), unset: ['step'] }); break
        case 6: if (messages.length) await me.react({ id: some(), emoji: pick(['eyes', 'rocket']), remove: next() < 0.3 }); break
        case 7: { const made = await me.taskCreate({ channel: pick(channels), text, needs: taskIds.length && next() < 0.5 ? [pick(taskIds)] : [], idempotencyKey: next() < 0.3 ? `k${step % 7}` : undefined } as never); taskIds.push(made.task.id); messages.push(made.task.id); break }
        case 8: { const held = await me.taskClaim(next() < 0.5 && taskIds.length ? { id: pick(taskIds), lease: 60, ...(taskIds.length % 3 === 0 ? { pid: 4242, pidStart: 'Mon Jan  1 00:00:00 2026', whileAlive: true } : {}) } : { ready: 'db/', lease: 120 }); tokens.set(held.task.id, { token: held.token, as: actor }); break }
        case 9: if (tokens.size) { const [id, held] = pick([...tokens]); await who[held.as]!.taskComplete({ id, token: held.token, result: text }); tokens.delete(id) } break
        case 10: if (tokens.size) { const [id, held] = pick([...tokens]); await who[held.as]!.taskFail({ id, token: held.token, reason: text }); tokens.delete(id) } break
        case 11: if (tokens.size) { const [id, held] = pick([...tokens]); await who[held.as]!.taskBlock({ id, token: held.token, reason: text, kind: 'needs_input' }); tokens.delete(id) } break
        case 12: if (taskIds.length) await pick([() => me.taskUnblock({ id: pick(taskIds) }), () => me.taskReopen({ id: pick(taskIds), round: next() < 0.5 }), () => me.taskCancel({ id: pick(taskIds) }), () => me.taskAssign({ id: pick(taskIds), for: next() < 0.5 ? 'worker' : null })])(); break
        case 13: if (taskIds.length > 1) await me.taskNeeds({ id: pick(taskIds), needs: next() < 0.5 ? [] : [pick(taskIds)] }); break
        case 14: schedules.push((await me.scheduleCreate(messages.length && next() < 0.5 ? { thread: some(), text, every: 600, times: 3 } : { channel: pick(channels), text, at: new Date(time.now().getTime() + 60_000).toISOString() })).id); break
        case 15: await team.scheduleTick(); break
        case 16: if (schedules.length) await me.scheduleCancel({ id: pick(schedules) }); break
      }
    } catch (error) {
      // Refusals are part of a history. Anything that isn't a board's refusal is a bug.
      if (typeof (error as { reason?: unknown }).reason !== 'string') throw error
    }
  }
  team.close()
  return time
}

