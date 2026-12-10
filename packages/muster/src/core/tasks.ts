import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { Failure, misuse } from '../failure.ts'
import { actorId, channelPath, channelScope, inScope, KIND, labelFilter, labelKey, labelValue, LIMITS, matchesLabels, messageText, MODEL_USED, modelUsage, profileName, type By, type Caller, type Message, type ModelUsage, type Untrusted } from '../model.ts'
import { append, type Draft } from '../store/log.ts'
import { allowed, appendAs, authorize, byOf, findMessage, fingerprintBy, limitOf, messageFor, once, type Context, type IdempotencyMatch } from './context.ts'
import { hooks, post, reply, type PostRequest } from './messages.ts'

export const LEASE_MIN_S = 30
export const LEASE_DEFAULT_S = 900
export const LEASE_MAX_S = 3600
/** How long past its last renewal a claim is kept for a holder whose process is still alive. */
export const STALE_BACKSTOP_S = 3600
/** The same, for a claim made `whileAlive`: its process is the agent's harness, which outlives each call it makes. */
export const ALIVE_BACKSTOP_S = 12 * 3600
/** How many claims may end without a result before the board holds the task. */
export const MAX_ATTEMPTS = 2
export const NEEDS_MAX = 20
export const FROM_MAX = 32
export const PLAN_MAX = 100
/** How long a result or a reason may be: what `complete`, `fail`, `block` and `cancel` take. */
export const RESULT_MAX = 1000

/** How many times a task's check may fail before the task fails: the default, and the most a task may ask for. */
export const CHECK_ATTEMPTS_DEFAULT = 3
export const CHECK_ATTEMPTS_MAX = 10
/** How long a check may run, in seconds: the default, and the most a task may ask for. */
export const CHECK_TIMEOUT_DEFAULT_S = 600
export const CHECK_TIMEOUT_MAX_S = 3600
/** How long a check's command may be. */
export const CHECK_MAX = 2000
/** The kind a task fails with once its check has failed as many times as it allows. */
export const VERIFY_FAILED = 'verify_failed'

/**
 * What a task must pass before it counts as completed: a `command`, which passes when it exits 0, or a
 * `judge`, a command that reads the task and the run on stdin and answers `{ "pass", "reason" }` on stdout.
 * `attempts` is how many times it may fail before the task fails; `timeout`, in seconds, how long it may run.
 */
export type CheckRequest = ({ command: string; judge?: undefined } | { judge: string; command?: undefined }) & { attempts?: number; timeout?: number; fromRun?: true }
/**
 * A task's check as the board keeps it, with how many times it has failed so far. `fromRun` marks one set
 * from inside a run (by an agent, or a command `mu tasks run` ran): a runner treats it as the agent's.
 */
export type TaskCheck = ({ command: string } | { judge: string }) & { attempts: number; timeout: number; failed: number; fromRun?: true }

export const TASK_STATES = ['waiting', 'ready', 'claimed', 'blocked', 'completed', 'failed', 'canceled'] as const
export type TaskState = (typeof TASK_STATES)[number]
export const OPEN_STATES: readonly TaskState[] = ['waiting', 'ready', 'claimed', 'blocked']

export type Task = {
  id: number
  channel: string
  owner: By
  for: string | null
  state: TaskState
  needs: number[]
  hold: { kind: string; reason: string | null } | null
  result: string | null
  reason: string | null
  /**
   * Who holds it and until when. `whileAlive` is there for a claim made `whileAlive`: kept past `until` while its
   * process runs, up to `whileAlive.until`, 12 hours past its last renewal.
   */
  claim: { by: By; until: string; epoch: number; whileAlive?: { until: string } } | null
  attempts: number
  rounds: number
  /** The check it must pass before it counts as completed, or null for a task that has none. */
  check: TaskCheck | null
  /**
   * Its holder said it is done, with this result, and its check is still to answer: it shows as `verifying`,
   * and is still claimed. Null otherwise.
   */
  verifying: { result: string | null } | null
  /** The kind a failed task failed with, when it was given one (`verify_failed`, `idle_timeout`). */
  failKind: string | null
  /**
   * Its last runner claimed it for a task workspace (`mu run --task-worktree`): its work is on a branch in a
   * clone of its own, and the task completes only once that runner has brought the branch into the
   * repository. Until then its holder's `complete` makes it verifying (shown `importing` with no check), and it
   * is claimed again only by a runner for a workspace, with a verifier (`workspace_required`). Cleared when it
   * completes, or by a person who may manage its channel (`taskDropWorkspace`).
   */
  workspace: boolean
}

type TaskRow = {
  id: number
  owner: string
  owner_profile: string | null
  for_profile: string | null
  state: TaskState
  hold_kind: string | null
  hold_reason: string | null
  result: string | null
  reason: string | null
  epoch: number
  claim_principal: string | null
  claim_profile: string | null
  claim_until: string | null
  claim_token: string | null
  claim_renewed: string | null
  claim_pid: number | null
  claim_pid_start: string | null
  claim_alive: number | null
  attempts: number
  rounds: number
  check_spec: string | null
  check_failed: number
  verifying: number
  pending_result: string | null
  claim_verifier: string | null
  fail_kind: string | null
  workspace: number
}

type Emit = (draft: Draft) => { seq: number }

const rowOf = (ctx: Context, id: number) => ctx.db.raw.prepare('select * from tasks where id = ?').get(id) as TaskRow | undefined

const hashOf = (token: string) => createHash('sha256').update(token).digest('hex')
const sameHash = (token: string, hash: string) => {
  const a = Buffer.from(hashOf(token), 'hex')
  const b = Buffer.from(hash, 'hex')
  return a.length === b.length && timingSafeEqual(a, b)
}

/** Whether a claim's lease has run out. */
const lapsed = (row: TaskRow, now: number) => row.state === 'claimed' && Date.parse(row.claim_until!) <= now

/** How long past its last renewal a claim is kept while its process lives. */
const backstopMs = (row: TaskRow) => (row.claim_alive === 1 ? ALIVE_BACKSTOP_S : STALE_BACKSTOP_S) * 1000

/** Whether a lapsed claim is kept because the process that holds it is still the one running. */
function kept(ctx: Context, row: TaskRow, now: number): boolean {
  if (row.claim_pid === null || row.claim_pid_start === null) return false
  if (now - Date.parse(row.claim_renewed!) >= backstopMs(row)) return false
  return ctx.alive(row.claim_pid, row.claim_pid_start)
}

function toTask(ctx: Context, row: TaskRow, root: Message): Task {
  const now = ctx.now().getTime()
  // A claim whose lease ran out is over whenever anyone looks, whatever the row still says.
  const over = lapsed(row, now) && !kept(ctx, row, now)
  const needs = (ctx.db.raw.prepare('select needs from needs where task = ? order by needs').all(row.id) as { needs: number }[]).map((need) => need.needs)
  return {
    id: row.id,
    channel: root.channel,
    owner: { principal: row.owner, profile: row.owner_profile },
    for: row.for_profile,
    state: over ? 'ready' : row.state,
    needs,
    hold: row.state === 'blocked' ? { kind: row.hold_kind!, reason: row.hold_reason } : null,
    result: row.result,
    reason: row.reason,
    claim:
      row.state === 'claimed' && !over
        ? {
            by: { principal: row.claim_principal!, profile: row.claim_profile },
            until: row.claim_until!,
            epoch: row.epoch,
            ...(row.claim_alive === 1 ? { whileAlive: { until: new Date(Date.parse(row.claim_renewed!) + ALIVE_BACKSTOP_S * 1000).toISOString() } } : {}),
          }
        : null,
    attempts: row.attempts,
    rounds: row.rounds,
    check: row.check_spec === null ? null : ({ ...(JSON.parse(row.check_spec) as object), failed: row.check_failed } as TaskCheck),
    verifying: row.state === 'claimed' && !over && row.verifying === 1 ? { result: row.pending_result } : null,
    failKind: row.state === 'failed' ? row.fail_kind : null,
    workspace: row.workspace === 1,
  }
}

export function findTask(ctx: Context, id: number): Task | null {
  const row = rowOf(ctx, id)
  if (!row) return null
  const root = findMessage(ctx.db, id)
  return root ? toTask(ctx, row, root) : null
}

const view = (ctx: Context, id: number) => findTask(ctx, id)!

function taskFor(ctx: Context, caller: Caller, id: number): { row: TaskRow; root: Message } {
  const root = messageFor(ctx, caller, id)
  const row = root.re === null ? rowOf(ctx, root.id) : undefined
  if (!row) throw new Failure('not_a_task', `${id} isn't a task.`, { next: [`mu tasks create ${id}`] })
  return { row, root }
}

/**
 * Brings a task whose lease ran out up to date, inside a write: a live local holder keeps it for
 * another lease; anything else gives it back, and the board holds a task that keeps being dropped.
 */
function settleLapse(ctx: Context, row: TaskRow, root: Message, emit: Emit): TaskRow {
  const now = ctx.now().getTime()
  if (!lapsed(row, now)) return row
  const board: By = { principal: 'board', profile: null }
  if (kept(ctx, row, now)) {
    const until = Math.min(now + LEASE_DEFAULT_S * 1000, Date.parse(row.claim_renewed!) + backstopMs(row))
    emit({ type: 'task.extended', by: board, channel: root.channel, thread: root.id, data: { id: row.id, epoch: row.epoch, until: new Date(until).toISOString() } })
    return rowOf(ctx, row.id)!
  }
  emit({ type: 'task.expired', by: board, channel: root.channel, thread: root.id, data: { id: row.id, epoch: row.epoch, from: 'claimed' } })
  if (row.attempts + 1 >= MAX_ATTEMPTS) {
    emit({
      type: 'task.blocked',
      by: board,
      channel: root.channel,
      thread: root.id,
      data: { id: row.id, kind: 'failing', reason: `${row.attempts + 1} claims ended without a result.`, from: 'ready' },
    })
  }
  return rowOf(ctx, row.id)!
}

const leaseMs = (seconds: number | undefined) => {
  const lease = seconds ?? LEASE_DEFAULT_S
  if (!Number.isFinite(lease) || lease < LEASE_MIN_S || lease > LEASE_MAX_S) {
    throw misuse('invalid_lease', `A lease is ${LEASE_MIN_S} seconds to 1 hour.`)
  }
  return lease * 1000
}

const manages = (caller: Caller, channel: string) => caller.can !== undefined && allowed(caller, channel, 'manage')

/** Whether `caller` owns the task: its principal made it, and as a profile only the profile that made it. */
const owns = (caller: Caller, row: TaskRow) => caller.principal === row.owner && (caller.profile === null || caller.profile === row.owner_profile)

function mustOwn(caller: Caller, row: TaskRow, root: Message) {
  if (manages(caller, root.channel)) return
  if (owns(caller, row)) {
    // Every token a board makes speaks for its owner's principal, so owning a task says who made it and not
    // what this token may do: changing one is a write, and takes what making one takes.
    authorize(caller, root.channel, 'post')
    return
  }
  throw new Failure('task_not_owned', `Task ${row.id} isn't yours to change.`, { hint: 'Its owner can, or the agent that holds it.' })
}

/** Whether a caller is the one a task is claimed by. */
const holds = (caller: Caller, row: TaskRow) => row.claim_principal === caller.principal && row.claim_profile === (caller.profile ?? null)

/**
 * The holder's proof: the task is still claimed under the token the board gave. A caller that sends a
 * token held a claim once, so whatever became of the task that claim is lost, and it must stop. One that
 * sends none never held it: it is told where the task stands, and what comes first.
 */
function fence(ctx: Context, caller: Caller, row: TaskRow, token: string | undefined) {
  // The token proves the claim, and the claim is its holder's: a token that reached someone else settles nothing.
  if (row.state === 'claimed' && token && row.claim_token && sameHash(token, row.claim_token) && holds(caller, row)) return
  const read = [`mu read ${row.id}`]
  if (token) {
    throw new Failure('claim_lost', `You no longer hold task ${row.id}.`, {
      hint: "Stop working it and say so in its thread. Don't settle it.",
      next: read,
    })
  }
  if (row.state === 'claimed') {
    throw new Failure('claim_lost', `Task ${row.id} is held under a claim, and this isn't it.`, {
      hint: "Only its holder settles it. If that was you, stop and say so in its thread.",
      next: read,
    })
  }
  if (row.state === 'ready') {
    throw new Failure('task_ready', `Nobody holds task ${row.id}: it is ready.`, { hint: 'Claim it first: only the claim that holds a task settles it.', next: [`mu tasks claim ${row.id}`] })
  }
  if (row.state === 'blocked') {
    // The kind is the board's word. The reason is someone's own, and is read in the thread, not here.
    throw new Failure('task_blocked', `Task ${row.id} is blocked${row.hold_kind ? `: ${row.hold_kind}` : ''}.`, {
      hint: 'Nobody holds it. Once its owner unblocks it, it can be claimed.',
      next: read,
    })
  }
  if (row.state === 'waiting') {
    const needs = (ctx.db.raw.prepare("select n.needs as id from needs n join tasks t on t.id = n.needs where n.task = ? and t.state != 'completed' order by n.needs").all(row.id) as { id: number }[]).map((need) => `task ${need.id}`)
    throw new Failure('task_waiting', `Task ${row.id} waits for ${needs.length ? needs.join(', ') : 'what it needs'}.`, { hint: 'It can be claimed once what it waits for completes.', next: read })
  }
  throw new Failure('task_finished', `Task ${row.id} is ${row.state}.`, { hint: "It is settled: nothing settles it again.", next: read })
}

function needsOf(ctx: Context, caller: Caller, self: number | null, ids: readonly number[]): number[] {
  const needs = [...new Set(ids)]
  if (needs.length > NEEDS_MAX) throw new Failure('invalid_needs', `A task waits for at most ${NEEDS_MAX} others.`)
  for (const id of needs) {
    if (id === self) throw new Failure('invalid_needs', `A task can't wait for itself.`)
    const row = rowOf(ctx, id)
    const root = row ? findMessage(ctx.db, id) : null
    if (!row || !root || !allowed(caller, root.channel, 'read')) throw new Failure('invalid_needs', `${id} isn't a task.`)
    if (row.state === 'canceled') throw new Failure('invalid_needs', `Task ${id} was canceled, so nothing can wait for it.`)
  }
  if (self !== null) {
    // Nothing it would wait for may wait, however indirectly, for it. Completed tasks count: a round sends
    // one back. The whole graph is walked in SQLite, with no cap: `union` visits each task once, so it ends.
    const loops = ctx.db.raw
      .prepare('with recursive reach(id) as (select value from json_each(?) union select n.needs from needs n join reach r on n.task = r.id) select 1 as hit from reach where id = ? limit 1')
      .get(JSON.stringify(needs), self)
    if (loops) throw new Failure('invalid_needs', `That would make task ${self} wait for itself.`)
  }
  return needs
}

/** The state a task with these needs rests in: ready once everything it waits for completed. */
function restingState(ctx: Context, needs: readonly number[]): 'ready' | 'waiting' {
  for (const id of needs) if (rowOf(ctx, id)?.state !== 'completed') return 'waiting'
  return 'ready'
}

function readyDependents(ctx: Context, id: number, emit: Emit) {
  const board: By = { principal: 'board', profile: null }
  for (const { task } of ctx.db.raw.prepare('select task from needs where needs = ? order by task').all(id) as { task: number }[]) {
    const row = rowOf(ctx, task)
    if (!row || row.state !== 'waiting') continue
    const needs = (ctx.db.raw.prepare('select needs from needs where task = ?').all(task) as { needs: number }[]).map((need) => need.needs)
    if (restingState(ctx, needs) !== 'ready') continue
    const root = findMessage(ctx.db, task)!
    emit({ type: 'task.ready', by: board, channel: root.channel, thread: task, data: { id: task, from: 'waiting' } })
  }
}

/**
 * Gives back the time a machine was asleep. A lease runs on the wall clock, which keeps going while
 * nothing on the machine can renew; every claim that was live when the gap began gets the gap added.
 * A claim made `whileAlive` also gets it added to its last renewal, so the sleep doesn't use up its 12 hours,
 * and it counts as live while it was within them, as its lease is extended only when someone looks.
 */
export function grace(ctx: Context, gapMs: number, since: number): number[] {
  const extended: number[] = []
  ctx.db.write(() => {
    const rows = ctx.db.raw.prepare("select * from tasks where state = 'claimed'").all() as TaskRow[]
    for (const row of rows) {
      const alive = row.claim_alive === 1 && row.claim_renewed !== null
      const live = Date.parse(row.claim_until!) > since || (alive && since - Date.parse(row.claim_renewed!) < ALIVE_BACKSTOP_S * 1000)
      if (!live) continue
      const root = findMessage(ctx.db, row.id)
      if (!root) continue
      const until = new Date(Date.parse(row.claim_until!) + gapMs).toISOString()
      const renewed = alive ? { renewed: new Date(Date.parse(row.claim_renewed!) + gapMs).toISOString() } : {}
      append(ctx.db, { type: 'task.extended', by: { principal: 'board', profile: null }, channel: root.channel, thread: root.id, data: { id: row.id, epoch: row.epoch, until, ...renewed, why: 'asleep' } }, ctx.now().toISOString())
      extended.push(row.id)
    }
  })
  return extended
}

/** What the tasks under a channel have cost so far: the sum of their `cost` labels, which whoever runs an agent writes. */
export function spent(ctx: Context, channel: string): number {
  const rows = ctx.db.raw
    .prepare("select m.labels as labels from tasks t join messages m on m.id = t.id where m.channel = ? or m.channel like ? escape '\\'")
    .all(channel, channel.replaceAll('%', '\\%').replaceAll('_', '\\_') + '/%') as { labels: string }[]
  let sum = 0
  for (const row of rows) {
    const cost = Number((JSON.parse(row.labels) as Record<string, string>).cost)
    if (Number.isFinite(cost) && cost > 0) sum += cost
  }
  return sum
}

/** The budget that has run out for a channel, if one has: its own, or one set on a channel above it. */
function overBudget(ctx: Context, channel: string): { channel: string; usd: number; spent: number } | null {
  const parts = channel.split('/')
  for (let depth = parts.length; depth >= 1; depth--) {
    const at = parts.slice(0, depth).join('/')
    const row = ctx.db.raw.prepare('select usd from budgets where channel = ?').get(at) as { usd: number } | undefined
    if (!row) continue
    const used = spent(ctx, at)
    if (used >= row.usd) return { channel: at, usd: row.usd, spent: used }
  }
  return null
}

const refuseOverBudget = (ctx: Context, channel: string) => {
  const over = overBudget(ctx, channel)
  return over ? new Failure('over_budget', `#${over.channel} has spent $${over.spent.toFixed(2)} of its $${over.usd.toFixed(2)} budget.`, { hint: 'Its owner can raise it: mu budget <channel> <usd>.', data: over }) : null
}

/** Sets what the tasks under a channel may cost in all, or lifts the limit with null. Work already claimed carries on; no new claim is given past it. */
export function setBudget(ctx: Context, caller: Caller, request: { channel: string; usd: number | null }): { channel: string; usd: number | null; spent: number } {
  const channel = channelScope(request.channel.replace(/\/$/, '')).path
  if (request.usd !== null && !(Number.isFinite(request.usd) && request.usd > 0)) throw misuse('invalid_budget', 'A budget is an amount in dollars, more than 0.')
  if (caller.can !== undefined && !allowed(caller, channel, 'manage')) throw new Failure('forbidden', `You can't set a budget for "${channel}".`)
  return ctx.db.write(() => {
    appendAs(ctx, caller, { type: 'budget.set', by: byOf(caller), channel, data: { channel, usd: request.usd } }, ctx.now().toISOString())
    return { channel, usd: request.usd, spent: spent(ctx, channel) }
  })
}

export function budgets(ctx: Context, caller: Caller): { budgets: { channel: string; usd: number; spent: number }[] } {
  const rows = ctx.db.raw.prepare('select channel, usd from budgets order by channel').all() as { channel: string; usd: number }[]
  return { budgets: rows.filter((row) => allowed(caller, row.channel, 'read')).map((row) => ({ ...row, spent: spent(ctx, row.channel) })) }
}

export type CreateRequest = (PostRequest | { thread: number; idempotencyKey?: string; idempotencyMatch?: IdempotencyMatch }) & {
  needs?: number[]
  for?: string
  /** What it must pass before it counts as completed. */
  check?: CheckRequest
  /** Claimed in the same write. A task with a check is claimed only with a `verifier`, as `claim` is; `whileAlive` as `claim` takes it. */
  claim?: { lease?: number; pid?: number; pidStart?: string; whileAlive?: boolean; token?: string; verifier?: string }
  /** Made held, in the same write: no one can claim it between its making and its block. */
  hold?: { kind?: string; reason?: string }
}

/** A hold's kind and reason, checked as `block` checks them. */
function holdOf(hold: { kind?: string; reason?: string }): { kind: string; reason: string | null } {
  const kind = hold.kind ?? 'needs_input'
  if (!KIND.test(kind)) throw misuse('invalid_kind', `"${kind}" isn't a kind.`, 'A kind is lowercase letters, numbers, ".", "_" and "-".')
  if (kind === 'edited' || kind === 'failing') throw new Failure('reserved_kind', `Only the board holds a task as "${kind}".`)
  return { kind, reason: outcome(hold.reason, 'reason') }
}

/** Holds a task made in this same write. */
function holdNew(ctx: Context, caller: Caller, root: Message, hold: { kind: string; reason: string | null }, emit: Emit) {
  // A new task has no runner yet to hold it as one.
  runnerHold(rowOf(ctx, root.id)!, hold.kind, undefined)
  emit({ type: 'task.blocked', by: byOf(caller), channel: root.channel, thread: root.id, data: { id: root.id, kind: hold.kind, reason: hold.reason, from: rowOf(ctx, root.id)!.state } })
}

function makeTask(
  ctx: Context,
  caller: Caller,
  root: Message,
  options: { needs?: readonly number[]; for?: string | undefined; state?: 'ready' | 'waiting'; check?: Omit<TaskCheck, 'failed'> | null },
  emit: Emit,
) {
  if (rowOf(ctx, root.id)) throw new Failure('already_a_task', `${root.id} is already a task.`)
  const needs = options.state ? [...(options.needs ?? [])] : needsOf(ctx, caller, null, options.needs ?? [])
  // Marked here, in the write, never left to the client: what it sent is in the idempotency fingerprint as sent.
  const check = options.check ? { ...options.check, ...(options.check.fromRun || fromRunNow(ctx, caller) ? { fromRun: true as const } : {}) } : null
  emit({
    type: 'task.created',
    by: byOf(caller),
    channel: root.channel,
    thread: root.id,
    data: { id: root.id, state: options.state ?? restingState(ctx, needs), needs, for: options.for === undefined ? null : profileName(options.for), ...(check ? { check } : {}) },
  })
}

/**
 * Whether a check this caller sets now is a run's (`fromRun`), so that no runner runs it without its operator's
 * `--trust-check`. An agent shares its runner's principal, and while it works its runner holds a claim: so a
 * check set while the caller's principal holds a live claim, under any profile, is taken as the agent's. A
 * claim past its lease counts while its process is alive, as it is extended then. A token held to channels
 * can't set a check (`checkOf`); were one to, it would be a run's. This fails safe: an operator who adds a
 * task with a check while their own runner holds a claim gets the same `--trust-check` prompt. Decided by the
 * board, not by `MUSTER_TASK` on the client, which a confined agent can unset.
 */
function fromRunNow(ctx: Context, caller: Caller): boolean {
  return caller.can !== undefined || holdsLiveClaim(ctx, caller.principal)
}

/** Whether a principal holds a live claim now, under any profile: a claim past its lease counts while its process is alive. */
export function holdsLiveClaim(ctx: Context, principal: string): boolean {
  const now = ctx.now().getTime()
  const held = ctx.db.raw.prepare("select * from tasks where state = 'claimed' and claim_principal = ?").all(principal) as TaskRow[]
  return held.some((row) => !lapsed(row, now) || kept(ctx, row, now))
}

/** Who holds a task's live claim, and at what epoch; null when nobody does. What a run's token is checked against when it is made. */
export function liveClaim(ctx: Context, id: number): { principal: string; profile: string | null; epoch: number } | null {
  if (!Number.isSafeInteger(id)) return null
  const row = ctx.db.raw.prepare("select * from tasks where id = ? and state = 'claimed'").get(id) as TaskRow | undefined
  const now = ctx.now().getTime()
  if (!row || (lapsed(row, now) && !kept(ctx, row, now))) return null
  return { principal: row.claim_principal!, profile: row.claim_profile, epoch: row.epoch }
}

/**
 * A task's check, as given, made whole and checked before anything is written. A check is a command a runner
 * starts on its own machine, so only a caller that may do everything its principal may sets one: a token held
 * to channels, such as a sandboxed agent's, never does, or what it wrote would run outside its sandbox.
 */
export function checkOf(caller: Caller, check: unknown): Omit<TaskCheck, 'failed'> | null {
  if (check === undefined || check === null) return null
  const shape = 'A check is { "command": "<cmd>" } or { "judge": "<cmd>" }, with "attempts" and "timeout" (seconds) if you like.'
  if (!isRecord(check)) throw misuse('invalid_check', `${show(check)} isn't a check.`, shape)
  for (const key of Object.keys(check)) if (!['command', 'judge', 'attempts', 'timeout', 'fromRun'].includes(key)) throw misuse('invalid_check', `"${key}" isn't part of a check.`, shape)
  const { command, judge, attempts, timeout, fromRun } = check
  // A client may mark its check as a run's, never unmark it: the board decides that part (see `fromRunNow`).
  if (fromRun !== undefined && typeof fromRun !== 'boolean') throw misuse('invalid_check', '"fromRun" is true, or left out.', shape)
  if ((command === undefined) === (judge === undefined)) throw misuse('invalid_check', 'A check is a command or a judge: give one of them.', shape)
  const run = command ?? judge
  if (typeof run !== 'string' || run.trim().length === 0 || run.length > CHECK_MAX || run.includes('\0')) throw misuse('invalid_check', `A check's command is text of 1 to ${CHECK_MAX} characters.`, shape)
  if (attempts !== undefined && !(Number.isInteger(attempts) && (attempts as number) >= 1 && (attempts as number) <= CHECK_ATTEMPTS_MAX)) throw misuse('invalid_check', `A check's attempts are 1 to ${CHECK_ATTEMPTS_MAX}.`)
  if (timeout !== undefined && !(Number.isInteger(timeout) && (timeout as number) >= 1 && (timeout as number) <= CHECK_TIMEOUT_MAX_S)) throw misuse('invalid_check', `A check's timeout is 1 to ${CHECK_TIMEOUT_MAX_S} seconds.`)
  if (caller.can !== undefined) throw new Failure('check_not_allowed', "A token held to channels can't set a check: a check is a command that runs on the runner's machine.", { hint: 'Set it as the board\'s owner, or with a token that is not held to channels.' })
  return { ...(command !== undefined ? { command: run } : { judge: run }), attempts: (attempts as number | undefined) ?? CHECK_ATTEMPTS_DEFAULT, timeout: (timeout as number | undefined) ?? CHECK_TIMEOUT_DEFAULT_S, ...(fromRun ? { fromRun: true as const } : {}) }
}

/**
 * A token a caller brings instead of taking the board's: for a run that can't keep one between its
 * processes and derives the same secret in each. It is a secret like the board's own, so it has to be
 * as hard to guess: 32 to 200 characters of base64url, which an HMAC-SHA256 is.
 */
function chosenToken(token: unknown, what: 'token' | 'verifier' = 'token'): string | undefined {
  if (token === undefined) return undefined
  // Long enough, and not a placeholder: a value of a few repeated characters is one somebody typed.
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{32,200}$/.test(token) || new Set(token).size < 8) {
    if (what === 'verifier') throw misuse('invalid_verifier', 'A verifier is 32 to 200 characters of base64url.', 'Make it from random bytes, and keep it from the agent.')
    throw misuse('invalid_claim_token', 'A claim token you choose is 32 to 200 characters of base64url.', 'Derive it from a secret, such as an HMAC-SHA256 of the run\'s ID. Leave it out and the board makes one.')
  }
  return token
}

/**
 * Why a task with a check is claimed only with a verifier: its check is answered with the verifier alone, so
 * a claim without one would leave it to the claim's token, which the agent working it holds.
 */
const verifierRequired = (id: number, workspace: boolean) =>
  workspace
    ? new Failure('verifier_required', `Task ${id}'s work is in a task workspace, and a runner claims it: one that keeps a verifier from its agent and brings the branch into the repository itself.`, {
        hint: 'Run it through mu run --task-worktree, which picks up the branch already there.',
        next: [`mu run ${id} --task-worktree --agent claude`],
      })
    : new Failure('verifier_required', `Task ${id} has a check, so a runner claims it: one that keeps a verifier from its agent and answers the check itself.`, {
        hint: 'Run it through a runner: mu run, or mu tasks run with a command that does the work (true if it is done).',
        next: [`mu tasks run ${id} -- <cmd>`],
      })

/** Whether a task is for a runner to claim, with a verifier: it has a check, or a workspace's branch still to bring in. */
const forRunner = (row: TaskRow) => row.check_spec !== null || row.workspace === 1

/**
 * Why a task with a workspace mark is claimed only for a workspace: its work is on a branch in a clone that
 * only such a runner brings in. A runner without one has nothing to import, and would complete it without.
 */
const workspaceRequired = (id: number) =>
  new Failure('workspace_required', `Task ${id}'s work is on a branch in a task workspace that hasn't come into the repository, so only a run with --task-worktree claims it.`, {
    hint: 'Run it with --task-worktree, which picks up the branch already there. To finish it without that branch, a person who manages its channel drops the mark first.',
    next: [`mu run ${id} --task-worktree --agent claude`, `mu tasks drop-workspace ${id}`],
  })

function claimNow(ctx: Context, caller: Caller, row: TaskRow, root: Message, claim: { lease?: number; pid?: number; pidStart?: string; whileAlive?: boolean; token?: string; verifier?: string; workspace?: boolean }, emit: Emit): string {
  const whileAlive = claim.whileAlive === true
  const token = chosenToken(claim.token) ?? randomBytes(16).toString('base64url')
  const verifier = chosenToken(claim.verifier, 'verifier')
  const workspace = claim.workspace === true
  // Who may set a check may mark a task for a workspace, as the mark gates who claims it later: never a token held to channels.
  if (workspace && caller.can !== undefined) throw new Failure('workspace_not_allowed', "A token held to channels can't claim a task for a task workspace: the mark it sets decides who may claim the task later.", { hint: 'Claim it as the board\'s owner, or with a token that is not held to channels.' })
  // A claim for a workspace has its runner answer the import, with the verifier alone, as a check is answered.
  if ((forRunner(row) || workspace) && verifier === undefined) throw verifierRequired(row.id, row.check_spec === null)
  // The mark is the task's, not the claim's: a claim with no workspace never clears it.
  if (row.workspace === 1 && !workspace) throw workspaceRequired(row.id)
  const until = new Date(ctx.now().getTime() + leaseMs(claim.lease)).toISOString()
  emit({
    type: 'task.claimed',
    by: byOf(caller),
    channel: root.channel,
    thread: root.id,
    // Whether the claimer was a token held to channels, such as a sandbox's: a workflow trusts a step's
    // result only from a claim its own worker made, never from one an agent in the run's channel made.
    data: { id: row.id, epoch: row.epoch + 1, until, token: hashOf(token), pid: claim.pid ?? null, pidStart: claim.pidStart ?? null, ...(whileAlive ? { whileAlive: true } : {}), from: 'ready', ...(caller.can !== undefined ? { narrowed: true } : {}), ...(verifier ? { verifier: hashOf(verifier) } : {}), ...(workspace ? { workspace: true } : {}) },
  })
  return token
}

export function create(ctx: Context, caller: Caller, request: CreateRequest): { task: Task; message: Message; token?: string } {
  const hold = request.hold ? holdOf(request.hold) : null
  const check = checkOf(caller, request.check)
  if (hold && request.claim) throw misuse('hold_and_claim', 'A task made held is not claimed: it is for later.', 'Make it held, or claim it, not both.')
  if (request.claim) refuseAlive(request.claim)
  if ('thread' in request) {
    return once(
      ctx,
      caller,
      request.idempotencyKey,
      fingerprintBy(request, { op: 'tasks.create', thread: request.thread, needs: request.needs ?? [], for: request.for ?? null, ...(hold ? { hold } : {}), ...(check ? { check } : {}) }, { op: 'tasks.create', thread: request.thread }),
      (emit) => {
        const root = messageFor(ctx, caller, request.thread)
        if (root.re !== null) throw new Failure('not_a_root', `${request.thread} is a reply; a task is a thread's first message.`, { next: [`mu tasks create ${root.thread}`] })
        authorize(caller, root.channel, 'post')
        makeTask(ctx, caller, root, { needs: request.needs ?? [], for: request.for, check }, emit)
        if (hold) holdNew(ctx, caller, root, hold, emit)
        const token = request.claim && rowOf(ctx, root.id)!.state === 'ready' ? claimNow(ctx, caller, rowOf(ctx, root.id)!, root, request.claim, emit) : undefined
        return { answer: { task: view(ctx, root.id), message: findMessage(ctx.db, root.id)!, ...(token ? { token } : {}) }, ref: root.id }
      },
      (id: number) => ({ task: view(ctx, id), message: findMessage(ctx.db, id)! }),
    )
  }
  const { needs, for: assignee, claim, idempotencyKey, idempotencyMatch, hold: _hold, check: _check, ...message } = request
  return once(
    ctx,
    caller,
    idempotencyKey,
    fingerprintBy({ idempotencyMatch }, { op: 'tasks.create', message, needs: needs ?? [], for: assignee ?? null, ...(hold ? { hold } : {}), ...(check ? { check } : {}) }, { op: 'tasks.create', channel: message.channel }),
    (emit) => {
      // The transaction is already open: post() joins it through the same write.
      const root = postInside(ctx, caller, message, emit)
      makeTask(ctx, caller, root, { needs: needs ?? [], for: assignee, check }, emit)
      if (hold) holdNew(ctx, caller, root, hold, emit)
      const token = claim && rowOf(ctx, root.id)!.state === 'ready' ? claimNow(ctx, caller, rowOf(ctx, root.id)!, root, claim, emit) : undefined
      return { answer: { task: view(ctx, root.id), message: findMessage(ctx.db, root.id)!, ...(token ? { token } : {}) }, ref: root.id }
    },
    (id: number) => ({ task: view(ctx, id), message: findMessage(ctx.db, id)! }),
  )
}

/** Posts a root from inside a write that is already open. */
function postInside(ctx: Context, caller: Caller, request: PostRequest, emit: Emit): Message {
  const nested: Context = { ...ctx, db: { ...ctx.db, write: (fn) => fn() } }
  void emit
  return post(nested, caller, { ...request, idempotencyKey: undefined } as PostRequest)
}

/** What a task in a plan waits for: an earlier task by its key, or a task already on the board by its ID. Either may be written bare. */
export type PlanNeed = { key: string } | { id: number } | string | number
export type PlanTask = { key: string; text: string; labels?: Record<string, string>; needs?: PlanNeed[]; for?: string; check?: CheckRequest }

const NEED_SHAPE = 'A need is an earlier task\'s key or a task\'s ID: { "key": "a" } or { "id": 12 }, or either one bare, "a" or 12.'
const isId = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value > 0
const show = (value: unknown) => JSON.stringify(value) ?? String(value)

/**
 * What each task of a plan waits for, checked before anything is written: a plan comes from a file or a
 * request, so nothing about its shape is taken on trust. A bare string is a key when the plan has that
 * key, and otherwise a task's ID.
 */
function planNeeds(tasks: readonly PlanTask[]): ({ key: string } | { id: number })[][] {
  const keys = new Set<string>()
  for (const task of tasks as readonly unknown[]) {
    if (typeof task !== 'object' || task === null || Array.isArray(task)) throw misuse('invalid_plan', `${show(task)} isn't a task.`, 'A task in a plan is { "key", "text", "labels", "needs" }.')
    const { key, text } = task as { key?: unknown; text?: unknown }
    if (typeof key !== 'string' || key.length === 0) throw misuse('invalid_plan', 'Every task in a plan needs a "key".')
    if (keys.has(key)) throw misuse('invalid_plan', `Two tasks share the key "${key}".`)
    if (typeof text !== 'string') throw misuse('invalid_plan', `"${key}" has no "text": the text is the job.`)
    const { labels, for: assignee } = task as { labels?: unknown; for?: unknown }
    if (labels !== undefined && (typeof labels !== 'object' || labels === null || Array.isArray(labels))) throw misuse('invalid_plan', `"${key}" has labels that aren't { "k": "v" }: ${show(labels)}.`)
    if (assignee !== undefined && typeof assignee !== 'string') throw misuse('invalid_plan', `"${key}" is for ${show(assignee)}, which isn't a profile's name.`)
    keys.add(key)
  }
  const earlier = new Set<string>()
  return tasks.map((task) => {
    const refuse = (what: string) => misuse('invalid_plan', `"${task.key}" ${what}`, NEED_SHAPE)
    const byKey = (key: string) => {
      if (!earlier.has(key)) throw refuse(`waits for "${key}", which isn't earlier in the plan.`)
      return { key }
    }
    const needs: unknown = task.needs ?? []
    if (!Array.isArray(needs)) throw refuse(`has needs that aren't a list: ${show(needs)}.`)
    const settled = needs.map((need: unknown) => {
      if (isId(need)) return { id: need }
      if (typeof need === 'string') {
        if (keys.has(need)) return byKey(need)
        if (/^#?[1-9][0-9]*$/.test(need)) return { id: Number(need.replace('#', '')) }
        throw refuse(`waits for "${need}", which is neither a key in this plan nor a task's ID.`)
      }
      if (typeof need === 'object' && need !== null) {
        const { key, id } = need as { key?: unknown; id?: unknown }
        if (isId(id) && key === undefined) return { id }
        if (typeof key === 'string' && id === undefined) {
          if (!keys.has(key)) throw refuse(`waits for "${key}", which isn't a key in this plan.`)
          return byKey(key)
        }
      }
      throw refuse(`has a need that isn't one: ${show(need)}.`)
    })
    earlier.add(task.key)
    return settled
  })
}

/** Queues a whole plan in one write: each task after the ones it waits for, by its key. */
export function plan(ctx: Context, caller: Caller, request: { channel: string; tasks: PlanTask[]; idempotencyKey?: string; idempotencyMatch?: IdempotencyMatch }): { tasks: (Task & { key: string })[] } {
  if (!Array.isArray(request.tasks) || request.tasks.length === 0) throw misuse('empty_plan', 'A plan is a JSON array of tasks, with at least one.')
  if (request.tasks.length > PLAN_MAX) throw new Failure('plan_too_large', `A plan holds at most ${PLAN_MAX} tasks.`, { hint: 'Queue it in several writes.' })
  const needed = planNeeds(request.tasks)
  const checks = request.tasks.map((task) => {
    try {
      return checkOf(caller, task.check)
    } catch (error) {
      if (error instanceof Failure && error.reason === 'invalid_check') throw misuse('invalid_plan', `"${task.key}" has a check that isn't one: ${error.message}`)
      throw error
    }
  })
  return once(
    ctx,
    caller,
    request.idempotencyKey,
    fingerprintBy(request, { op: 'tasks.plan', channel: request.channel, tasks: request.tasks }, { op: 'tasks.plan', channel: request.channel }),
    (emit) => {
      const made = new Map<string, number>()
      request.tasks.forEach((task, at) => {
        const needs = needed[at]!.map((need) => ('id' in need ? need.id : made.get(need.key)!))
        const root = postInside(ctx, caller, { channel: request.channel, text: task.text, ...(task.labels ? { labels: task.labels } : {}) }, emit)
        makeTask(ctx, caller, root, { needs, for: task.for, check: checks[at] ?? null }, emit)
        made.set(task.key, root.id)
      })
      const ids = [...made.entries()]
      return { answer: { tasks: ids.map(([key, id]) => ({ ...view(ctx, id), key })) }, ref: ids }
    },
    (ids: [string, number][]) => ({ tasks: ids.map(([key, id]) => ({ ...view(ctx, id), key })) }),
  )
}

/** One task of a staged plan: what `tasks create` takes, with the text as a title and an optional body. */
export type StagedTask = { title: string; body?: string; labels?: Record<string, string>; assignee?: string; check?: CheckRequest }

/** Stages that run in order, each task of a stage waiting for every task of the one before, and a note they all read. */
export type StagedPlan = { channel: string; note?: string; stages: StagedTask[][]; idempotencyKey?: string; idempotencyMatch?: IdempotencyMatch }

export type Staged = { note: Message | null; stages: Task[][] }

/** The label that points each task of a staged plan at the plan's note, by the note's ID. */
const NOTE_LABEL = 'note'

const TASK_FIELDS = ['title', 'body', 'labels', 'assignee', 'check']
const PLAN_FIELDS = ['channel', 'note', 'stages', 'idempotencyKey', 'idempotencyMatch']
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** Runs a check that throws a `Failure`, and keeps what it said under a path instead. */
function checked<T>(problems: { path: string; message: string }[], path: string, check: () => T): T | undefined {
  try {
    return check()
  } catch (error) {
    if (!(error instanceof Failure)) throw error
    problems.push({ path, message: error.message })
    return undefined
  }
}

/**
 * A staged plan as it will be written, checked whole before anything is: it comes from a file or a request,
 * so nothing about its shape is taken on trust. Every problem is named by its path (`stages[1][2].title`),
 * with the checks `tasks create` makes.
 */
type StagedRow = { text: string; labels: Record<string, string>; for: string | undefined; check: Omit<TaskCheck, 'failed'> | null }

function stagesOf(caller: Caller, request: StagedPlan): { channel: string; note: string | null; stages: StagedRow[][] } {
  const problems: { path: string; message: string }[] = []
  const problem = (path: string, message: string) => void problems.push({ path, message })
  if (!isRecord(request)) throw misuse('invalid_plan', 'A staged plan is { "channel", "note", "stages" }.')
  for (const key of Object.keys(request)) if (!PLAN_FIELDS.includes(key)) problem(key, `"${key}" isn't part of a staged plan: it has ${PLAN_FIELDS.slice(0, 3).join(', ')}.`)
  const channel = typeof request.channel === 'string' ? checked(problems, 'channel', () => channelPath(request.channel)) : (problem('channel', 'A staged plan names the channel its tasks go in.'), undefined)
  let note: string | null = null
  if (request.note !== undefined) {
    if (typeof request.note !== 'string') problem('note', 'The note is text.')
    else note = checked(problems, 'note', () => messageText(request.note!)) ?? null
  }
  const stages: StagedRow[][] = []
  if (!Array.isArray(request.stages) || request.stages.length === 0) problem('stages', 'A staged plan is a list of stages, with at least one.')
  else {
    const total = request.stages.reduce((sum: number, stage: unknown) => sum + (Array.isArray(stage) ? stage.length : 0), 0)
    if (total > PLAN_MAX) problem('stages', `A plan holds at most ${PLAN_MAX} tasks; this one has ${total}.`)
    request.stages.forEach((stage: unknown, s) => {
      const at = `stages[${s}]`
      if (!Array.isArray(stage) || stage.length === 0) return problem(at, 'A stage is a list of tasks, with at least one.')
      // Every task of the next stage waits for each of this one's, and a task waits for at most NEEDS_MAX.
      if (s < request.stages.length - 1 && stage.length > NEEDS_MAX) problem(at, `A stage another follows holds at most ${NEEDS_MAX} tasks, as a task waits for at most ${NEEDS_MAX}; this one has ${stage.length}.`)
      stages.push(
        stage.map((task: unknown, t) => {
          const here = `${at}[${t}]`
          if (!isRecord(task)) {
            problem(here, `A task is { ${TASK_FIELDS.map((field) => `"${field}"`).join(', ')} }.`)
            return { text: '', labels: {}, for: undefined, check: null }
          }
          for (const key of Object.keys(task)) if (!TASK_FIELDS.includes(key)) problem(`${here}.${key}`, `"${key}" isn't part of a staged task: it has ${TASK_FIELDS.join(', ')}.${key === 'needs' ? ' A task waits for the stage before it.' : ''}`)
          const { title, body, labels, assignee, check } = task
          if (typeof title !== 'string' || title.trim().length === 0) problem(`${here}.title`, 'A task needs a title.')
          else if (/[\r\n]/.test(title)) problem(`${here}.title`, 'A title is one line: put the rest in "body".')
          if (body !== undefined && typeof body !== 'string') problem(`${here}.body`, 'A body is text.')
          const text = typeof title === 'string' ? (typeof body === 'string' && body.length > 0 ? `${title}\n\n${body}` : title) : ''
          if (typeof title === 'string' && title.length > 0) checked(problems, typeof body === 'string' ? `${here}.body` : `${here}.title`, () => messageText(text))
          const clean: Record<string, string> = {}
          if (labels !== undefined && !isRecord(labels)) problem(`${here}.labels`, 'Labels are { "key": "value" }.')
          else if (labels !== undefined) {
            if (Object.keys(labels).length > LIMITS.labels) problem(`${here}.labels`, `A task carries at most ${LIMITS.labels} labels.`)
            for (const [key, value] of Object.entries(labels)) {
              const path = `${here}.labels.${key}`
              if (note !== null && key === NOTE_LABEL) problem(path, `The plan has a note, and "${NOTE_LABEL}" is the label that points each task at it.`)
              else if (typeof value !== 'string') problem(path, 'A label\'s value is text.')
              else if (checked(problems, path, () => labelKey(key)) !== undefined && checked(problems, path, () => labelValue(key, value)) !== undefined) clean[key] = value
            }
          }
          let assigned: string | undefined
          if (assignee !== undefined) assigned = typeof assignee === 'string' ? checked(problems, `${here}.assignee`, () => profileName(assignee)) : (problem(`${here}.assignee`, "An assignee is a profile's name."), undefined)
          const verify = check === undefined ? null : (checked(problems, `${here}.check`, () => checkOf(caller, check)) ?? null)
          return { text, labels: clean, for: assigned, check: verify }
        }),
      )
    })
  }
  if (problems.length) {
    const shown = problems.slice(0, 3).map((each) => `${each.path}: ${each.message}`).join(' ')
    throw new Failure('invalid_plan', `The plan has ${problems.length === 1 ? 'a problem' : `${problems.length} problems`}, so nothing was written. ${shown}${problems.length > 3 ? ` And ${problems.length - 3} more.` : ''}`, { exit: 2, data: { errors: problems } })
  }
  return { channel: channel!, note, stages }
}

/**
 * Queues a staged plan in one write: the note first, as a message of its own in the plan's channel, then each
 * stage's tasks, each waiting for every task of the stage before (`needs`) and labelled with the note's ID.
 * It writes what posting the note and a `tasks create` for each task would, in the same order.
 */
export function planStages(ctx: Context, caller: Caller, request: StagedPlan): Staged {
  const plan = stagesOf(caller, request)
  const recall = (ref: { note: number | null; stages: number[][] }): Staged => ({
    note: ref.note === null ? null : findMessage(ctx.db, ref.note)!,
    stages: ref.stages.map((ids) => ids.map((id) => view(ctx, id))),
  })
  return once(
    ctx,
    caller,
    request.idempotencyKey,
    fingerprintBy(request, { op: 'tasks.stages', ...plan }, { op: 'tasks.stages', channel: plan.channel }),
    (emit) => {
      const note = plan.note === null ? null : postInside(ctx, caller, { channel: plan.channel, text: plan.note }, emit)
      const pointer: Record<string, string> = note === null ? {} : { [NOTE_LABEL]: String(note.id) }
      let before: number[] = []
      const stages = plan.stages.map((stage) => {
        const made = stage.map((task) => {
          const root = postInside(ctx, caller, { channel: plan.channel, text: task.text, labels: { ...task.labels, ...pointer } }, emit)
          makeTask(ctx, caller, root, { needs: before, for: task.for, check: task.check }, emit)
          return root.id
        })
        before = made
        return made
      })
      const ref = { note: note?.id ?? null, stages }
      return { answer: recall(ref), ref }
    },
    recall,
  )
}

export type ClaimRequest = {
  id?: number
  /** Take the oldest ready task in this channel or subtree. */
  ready?: string
  labels?: string[]
  /** Other owners whose tasks to take, by principal. */
  from?: string[]
  /** With `ready`: take only a task this actor created, by its full ID (`local:user:ada+workflows`). */
  by?: string
  lease?: number
  pid?: number
  pidStart?: string
  /**
   * Kept while the process `pid` and `pidStart` name lives, up to 12 hours past the last renewal rather than one:
   * for a process that outlives the claimer, such as the agent's harness. Refused without both, and on Windows.
   */
  whileAlive?: boolean
  /** A token the caller chose, in place of one the board makes. Claiming a task already held under it answers that claim. */
  token?: string
  /**
   * A second secret the claimer keeps to itself, as a runner does from the agent it starts: only a caller
   * that brings it answers the task's check, so the agent, which holds the claim's token, can't pass its own work.
   */
  verifier?: string
  /**
   * Claimed for a task workspace, by a runner that brings the task's branch into the repository: its holder's
   * `complete` makes it verifying until that runner answers, and it needs the `verifier`. See `Task.workspace`.
   */
  workspace?: boolean
}

/**
 * Refuses a `whileAlive` claim the board can't keep: one that names no process and its start, as a board at a URL
 * always gets it (`mu serve` and the inspector drop both: their machine can't see the claimer's), and any on
 * Windows, where a pid alone can't tell a process from a later one given the same pid.
 */
function refuseAlive(claim: { whileAlive?: boolean; pid?: number; pidStart?: string }) {
  if (claim.whileAlive !== true) return
  if (process.platform === 'win32') throw misuse('invalid_pid', "A claim held while a process lives isn't kept on Windows, where a pid alone can't tell one process from a later one.", 'Claim with a lease, and renew it: mu tasks renew <id>.')
  if (claim.pid === undefined || claim.pidStart === undefined) {
    throw misuse('invalid_pid', 'A claim held while a process lives names that process: its pid and when it started.', 'Claim on a board in a file, on the machine the process runs on: mu tasks claim <id> --while-alive <pid>.')
  }
}

export function claim(ctx: Context, caller: Caller, request: ClaimRequest): { task: Task; token: string } {
  refuseAlive(request)
  // What a claim learns on the way (a lease that ran out, a task to hold) is kept even when it takes nothing:
  // a refusal after that is returned, and thrown once the write has landed.
  const outcome = claimOrRefusal(ctx, caller, request)
  if (outcome instanceof Failure) throw outcome
  return outcome
}

/** Whether a caller already holds a task under the token it chose. */
const heldUnder = (caller: Caller, row: TaskRow, chosen: string | undefined) => row.state === 'claimed' && chosen !== undefined && row.claim_token !== null && sameHash(chosen, row.claim_token) && holds(caller, row)

function claimOrRefusal(ctx: Context, caller: Caller, request: ClaimRequest): { task: Task; token: string } | Failure {
  const chosen = chosenToken(request.token)
  return once<{ task: Task; token: string } | Failure>(
    ctx,
    caller,
    undefined,
    null,
    (emit) => {
      if (request.id !== undefined) {
        const found = taskFor(ctx, caller, request.id)
        authorize(caller, found.root.channel, 'label')
        const row = settleLapse(ctx, found.row, found.root, emit)
        // A caller that claims what it already holds, under the token it chose, has the claim it asked for.
        if (heldUnder(caller, row, chosen)) return { answer: { task: view(ctx, row.id), token: chosen! }, ref: null }
        if (row.state !== 'ready') {
          const finished = row.state === 'completed' || row.state === 'failed' || row.state === 'canceled'
          const refusal = new Failure(finished ? 'task_finished' : row.state === 'claimed' ? 'task_claimed' : `task_${row.state}`, `Task ${row.id} is ${row.state}.`, {
            next: [`mu read ${row.id}`],
          })
          return { answer: refusal, ref: null }
        }
        if (row.for_profile !== null && row.for_profile !== caller.profile) {
          throw new Failure('task_assigned', `Task ${row.id} is for ${row.for_profile}.`)
        }
        const broke = refuseOverBudget(ctx, found.root.channel)
        if (broke) return { answer: broke, ref: null }
        const token = claimNow(ctx, caller, row, found.root, request, emit)
        return { answer: { task: view(ctx, row.id), token }, ref: null }
      }
      if (request.ready === undefined) throw misuse('nothing_to_claim', 'Name a task, or --ready <channel>.')
      const scope = channelScope(request.ready)
      const from = [...new Set(request.from ?? [])]
      if (from.length > FROM_MAX) throw misuse('invalid_from', `--from takes at most ${FROM_MAX} owners.`)
      for (const owner of from) if (!/^[^\s:]+:\S+$/.test(owner) || owner.includes('+')) throw misuse('invalid_from', `"${owner}" isn't an owner's ID.`, 'Use the ID from `mu actors`, cut at the "+".')
      const owners = new Set([caller.principal, ...from])
      const by = request.by
      if (by !== undefined && (typeof by !== 'string' || !/^[^\s:+]+:[^\s+]+(\+[^\s+]+)?$/.test(by))) {
        throw misuse('invalid_by', `"${String(by)}" isn't an actor's ID.`, 'Use the whole ID from `mu actors`, profile and all: local:user:ada+workflows.')
      }
      const filters = (request.labels ?? []).map(labelFilter)
      const candidates = ctx.db.raw.prepare("select * from tasks where state in ('ready', 'claimed') order by id").all() as TaskRow[]
      let pick: { row: TaskRow; root: Message } | null = null
      let overspent: Failure | null = null
      // A task with a check, or a workspace's branch to bring in, is for a runner, which claims with a verifier: anyone else passes it by.
      let checked: TaskRow | null = null
      const verifies = request.verifier !== undefined
      const imports = verifies && request.workspace === true
      for (const candidate of candidates) {
        if (!owners.has(candidate.owner)) continue
        // Exactly who made it: the same principal under another profile is someone else.
        if (by !== undefined && actorId({ principal: candidate.owner, profile: candidate.owner_profile }) !== by) continue
        if (candidate.for_profile !== null && candidate.for_profile !== caller.profile) continue
        const root = findMessage(ctx.db, candidate.id)
        if (!root || root.deleted || !inScope(root.channel, scope) || !allowed(caller, root.channel, 'label')) continue
        if (!matchesLabels(root.labels, filters)) continue
        const row = settleLapse(ctx, candidate, root, emit)
        // Not what it already holds under a token it chose: two workers of one run share that token, and
        // each asks for a task of its own. Only a claim by ID is answered again.
        if (row.state !== 'ready') continue
        if ((forRunner(row) && !verifies) || (row.workspace === 1 && !imports)) {
          checked ??= row
          continue
        }
        const broke = refuseOverBudget(ctx, root.channel)
        if (broke) {
          overspent ??= broke
          continue
        }
        // A task assigned to this profile goes before the pool.
        if (row.for_profile !== null) {
          pick = { row, root }
          break
        }
        pick ??= { row, root }
      }
      if (!pick && overspent) return { answer: overspent, ref: null }
      if (!pick) {
        // Still nothing_ready, so a worker or a --wait waits on as it would: but it says what it passed by.
        if (checked !== null) {
          const branch = checked.workspace === 1
          const why = branch ? 'its branch is still to come in from a task workspace' : 'it has a check'
          const next = branch ? `mu run ${checked.id} --task-worktree --agent claude` : `mu tasks run ${checked.id} -- <cmd>`
          return { answer: new Failure('nothing_ready', `Nothing is ready in ${request.ready} that you can claim: task ${checked.id} is ready, but ${why}, so a runner claims it.`, { hint: 'Run it through a runner: mu run, or mu tasks run.', next: [next] }), ref: null }
        }
        return { answer: new Failure('nothing_ready', `Nothing is ready in ${request.ready}.`, { hint: "That isn't a failure of the work: there is nothing to take." }), ref: null }
      }
      const token = claimNow(ctx, caller, pick.row, pick.root, request, emit)
      return { answer: { task: view(ctx, pick.row.id), token }, ref: null }
    },
    () => {
      throw new Error('unreachable')
    },
  )
}

type Held = { id: number; token?: string | undefined }

function write<T>(ctx: Context, caller: Caller, run: (emit: Emit) => T): T {
  return once(ctx, caller, undefined, null, (emit) => ({ answer: run(emit), ref: null }), () => {
    throw new Error('unreachable')
  })
}

export function renew(ctx: Context, caller: Caller, request: Held & { lease?: number }): { task: Task } {
  return write(ctx, caller, (emit) => {
    const { row, root } = taskFor(ctx, caller, request.id)
    fence(ctx, caller, row, request.token)
    const until = new Date(ctx.now().getTime() + leaseMs(request.lease)).toISOString()
    emit({ type: 'task.renewed', by: byOf(caller), channel: root.channel, thread: root.id, data: { id: row.id, epoch: row.epoch, until } })
    return { task: view(ctx, row.id) }
  })
}

export function release(ctx: Context, caller: Caller, request: Held): { task: Task } {
  return write(ctx, caller, (emit) => {
    const { row, root } = taskFor(ctx, caller, request.id)
    fence(ctx, caller, row, request.token)
    emit({ type: 'task.released', by: byOf(caller), channel: root.channel, thread: root.id, data: { id: row.id, epoch: row.epoch, from: 'claimed' } })
    return { task: view(ctx, row.id) }
  })
}

const outcome = (text: string | undefined, what: string) => {
  if (text !== undefined && text.length > RESULT_MAX) throw new Failure('text_too_long', `A ${what} holds up to ${RESULT_MAX.toLocaleString('en-US')} characters.`, { hint: 'Put the rest in a reply.' })
  return text ?? null
}

export function complete(ctx: Context, caller: Caller, request: Held & { result?: string }): { task: Task; readied: number[] } {
  const result = outcome(request.result, 'result')
  return write(ctx, caller, (emit) => {
    const { row, root } = taskFor(ctx, caller, request.id)
    fence(ctx, caller, row, request.token)
    // A task with a check is done once the check passes, not once its holder says so: until then it is verifying.
    // So is one in a task workspace, until its runner has brought the branch into the repository (`import`).
    if (forRunner(row)) {
      const waits = row.check_spec !== null ? 'its check' : 'its branch to come into the repository'
      if (row.verifying === 1) throw new Failure('task_verifying', `Task ${row.id} is waiting on ${waits}.`, { hint: 'Its runner answers that: wait for it, and read the thread.', next: [`mu read ${row.id}`] })
      emit({ type: 'task.verifying', by: byOf(caller), channel: root.channel, thread: root.id, data: { id: row.id, epoch: row.epoch, result, attempt: row.check_failed + 1, from: 'claimed', ...(row.workspace === 1 ? { import: true } : {}) } })
      return { task: view(ctx, row.id), readied: [] }
    }
    emit({ type: 'task.completed', by: byOf(caller), channel: root.channel, thread: root.id, data: { id: row.id, epoch: row.epoch, result, from: 'claimed' } })
    const before = new Set((ctx.db.raw.prepare("select id from tasks where state = 'ready'").all() as { id: number }[]).map((task) => task.id))
    readyDependents(ctx, row.id, emit)
    const readied = (ctx.db.raw.prepare("select id from tasks where state = 'ready' order by id").all() as { id: number }[]).map((task) => task.id).filter((id) => !before.has(id))
    return { task: view(ctx, row.id), readied }
  })
}

export function fail(ctx: Context, caller: Caller, request: Held & { reason?: string; counts?: boolean; kind?: string }): { task: Task } {
  const reason = outcome(request.reason, 'reason')
  const kind = request.kind
  if (kind !== undefined && (typeof kind !== 'string' || !KIND.test(kind))) throw misuse('invalid_kind', `"${String(kind)}" isn't a kind.`, 'A kind is lowercase letters, numbers, ".", "_" and "-".')
  if (kind === VERIFY_FAILED) throw new Failure('reserved_kind', `Only the board fails a task as "${kind}".`)
  return write(ctx, caller, (emit) => {
    const { row, root } = taskFor(ctx, caller, request.id)
    fence(ctx, caller, row, request.token)
    emit({ type: 'task.failed', by: byOf(caller), channel: root.channel, thread: root.id, data: { id: row.id, epoch: row.epoch, reason, counts: request.counts !== false, from: 'claimed', ...(kind !== undefined ? { kind } : {}) } })
    return { task: view(ctx, row.id) }
  })
}

export type VerdictRequest = Held & {
  /** Whether the check passed. */
  pass: boolean
  /** Why, in a line: what the check found. */
  reason?: string
  /** The secret the runner claimed with, when it claimed with one. */
  verifier?: string
  /** What the judge's model call used, when the judge said: recorded beside the verdict as a `model.used` event. */
  usage?: ModelUsage
}

/**
 * Answers a verifying task's check, as its holder. A pass completes the task with the result its holder gave,
 * and readies what waited for it. A fail sends it back to its holder, still claimed, for another attempt; once
 * it has failed as many times as the check allows, the task fails, with kind `verify_failed`.
 */
export function verdict(ctx: Context, caller: Caller, request: VerdictRequest): { task: Task; readied: number[] } {
  const reason = outcome(request.reason, 'reason')
  if (typeof request.pass !== 'boolean') throw misuse('invalid_verdict', 'A verdict passes or fails: give "pass" as true or false.')
  const usage = request.usage === undefined ? null : modelUsage(request.usage)
  if (request.usage !== undefined && usage === null) throw misuse('invalid_verdict', 'A verdict\'s "usage" is { model, input, output } with whole token counts, and "cost" in dollars if known.')
  return write(ctx, caller, (emit) => {
    const { row, root } = taskFor(ctx, caller, request.id)
    fence(ctx, caller, row, request.token)
    if (row.verifying !== 1) throw new Failure('not_verifying', `Task ${row.id} isn't waiting on a check.`, { hint: 'A check is answered after its holder says the task is done.', next: [`mu read ${row.id}`] })
    // Always the verifier, never the claim's token alone: the agent working the task holds that token.
    if (row.claim_verifier === null || !(typeof request.verifier === 'string' && sameHash(request.verifier, row.claim_verifier))) {
      throw new Failure('not_the_verifier', `Task ${row.id}'s check is answered by the runner that claimed it.`, { hint: 'An agent says the task is done; its runner runs the check and answers it.' })
    }
    // With no check, it waits only on its import, which isn't failed: a runner whose import is refused holds the task.
    if (!request.pass && row.check_spec === null) throw misuse('invalid_verdict', `Task ${row.id} has no check to fail: it waits only on its branch coming in.`, 'Hold it instead: a refused import is a person\'s to look at.')
    const by = byOf(caller)
    const attempt = row.check_failed + 1
    emit({ type: 'task.verified', by, channel: root.channel, thread: root.id, data: { id: row.id, epoch: row.epoch, pass: request.pass, reason, attempt } })
    if (usage) emit({ type: MODEL_USED, by, channel: root.channel, thread: root.id, data: { for: 'judge', id: row.id, attempt, ...usage } })
    if (request.pass) {
      emit({ type: 'task.completed', by, channel: root.channel, thread: root.id, data: { id: row.id, epoch: row.epoch, result: row.pending_result, from: 'claimed' } })
      const before = new Set((ctx.db.raw.prepare("select id from tasks where state = 'ready'").all() as { id: number }[]).map((task) => task.id))
      readyDependents(ctx, row.id, emit)
      const readied = (ctx.db.raw.prepare("select id from tasks where state = 'ready' order by id").all() as { id: number }[]).map((task) => task.id).filter((id) => !before.has(id))
      return { task: view(ctx, row.id), readied }
    }
    const most = (JSON.parse(row.check_spec!) as { attempts: number }).attempts
    if (attempt >= most) {
      const why = `The check failed ${attempt} ${attempt === 1 ? 'time' : 'times'}${reason ? `. Last: ${reason}` : '.'}`.slice(0, RESULT_MAX)
      emit({ type: 'task.failed', by: { principal: 'board', profile: null }, channel: root.channel, thread: root.id, data: { id: row.id, epoch: row.epoch, reason: why, counts: true, from: 'claimed', kind: VERIFY_FAILED } })
    }
    return { task: view(ctx, row.id), readied: [] }
  })
}

/**
 * A fact a board's proof record keeps, written by a process that can write muster's config folder, which a
 * confined agent can't (see `backend/proofs.ts`). Checks and results are kept as hashes, so it holds no task's text.
 *
 * - `sealed`: the record began. Beside it, each task the record had no `spec` for got one from the board (`seal`),
 *   and each completed task it had nothing on got a `vouch`: taken as it was then, and only while it stays so.
 * - `spec`: a task's check and needs, as a person set them when making it, or vouched for them. One from the seal
 *   never stands over one a person wrote.
 * - `claim`: a runner claimed it with a verifier, for its check or a task workspace's import.
 * - `pass`: that runner's verdict completed it. `vouch`: a person took its completion as it was (`--vouch`).
 * - `reopened`: a person reopened it, so no earlier verdict stands. `dropped`: a person dropped its workspace mark,
 *   so no earlier claim for a workspace gates it.
 */
export type ProofEntry =
  | { kind: 'sealed'; task: 0 }
  | { kind: 'spec'; task: number; check: string | null; needs: number[]; seal?: true }
  | { kind: 'claim'; task: number; epoch: number; check: string | null; workspace: boolean }
  | { kind: 'pass' | 'vouch'; task: number; epoch: number; check: string | null; result: string }
  | { kind: 'reopened' | 'dropped'; task: number }

type Spec = Extract<ProofEntry, { kind: 'spec' }>

/**
 * The hold kinds only a runner gives, with the verifier it claimed with: a hold that a proof or a changed check
 * made. Anyone else's would read as a runner's (`check_needs_trust` is runner/verify.ts's, `needs_unverified` too).
 */
const RUNNER_HOLDS = new Set(['check_needs_trust', 'needs_unverified'])

/** How many tasks a proof reads through, at most, before it calls the rest unproven. */
const PROOF_MAX = 1000

/** A check's fingerprint, as `sameCheck` tells two apart: its kind and text, its attempts and timeout, and whether a run set it. */
export function checkHash(check: ({ command: string } | { judge: string }) & { attempts: number; timeout: number; fromRun?: true }): string {
  const kind = 'judge' in check ? ['judge', check.judge] : ['command', check.command]
  return createHash('sha256').update(JSON.stringify([...kind, check.attempts, check.timeout, check.fromRun === true])).digest('hex')
}

/** A result's fingerprint, none told apart from empty. */
export const resultHash = (result: string | null): string => createHash('sha256').update(result === null ? '\0none' : `=${result}`).digest('hex')

const rowCheck = (row: TaskRow) => (row.check_spec === null ? null : checkHash(JSON.parse(row.check_spec) as TaskCheck))
const boardNeeds = (ctx: Context, id: number) => (ctx.db.raw.prepare('select needs from needs where task = ? order by needs').all(id) as { needs: number }[]).map((need) => need.needs)
/**
 * Which of one task's entries is its `spec`: its last one a person or runner wrote, or failing that the last the
 * seal wrote, which never stands over one written before it. -1 for none.
 */
export function specAt(list: readonly ProofEntry[]): number {
  const own = list.findLastIndex((entry) => entry.kind === 'spec' && entry.seal !== true)
  return own >= 0 ? own : list.findLastIndex((entry) => entry.kind === 'spec')
}

const lastSpec = (entries: readonly ProofEntry[], id: number) => {
  const list = entries.filter((entry) => entry.task === id)
  return list[specAt(list)] as Spec | undefined
}

/** A new task's `spec`, read in the write that made it: what its maker set. */
export function proofSpec(ctx: Context, id: number): Spec | null {
  const row = rowOf(ctx, id)
  return row ? { kind: 'spec', task: id, check: rowCheck(row), needs: boardNeeds(ctx, id) } : null
}

/**
 * What seals a board's record, from the board as it is when a process that can write the record first finds no
 * seal in it: `sealed`, a `spec` for each task the record has none for and that isn't completed, and a `vouch` for
 * each completed task the record has nothing on, with its epoch, check and result as they are. Never a `spec` over
 * one recorded. Tampering before then is a limit.
 */
export function proofSeal(ctx: Context, entries: readonly ProofEntry[]): ProofEntry[] {
  const known = new Set(entries.map((entry) => entry.task))
  const specced = new Set(entries.filter((entry) => entry.kind === 'spec').map((entry) => entry.task))
  const out: ProofEntry[] = [{ kind: 'sealed', task: 0 }]
  for (const row of ctx.db.raw.prepare('select * from tasks order by id').all() as TaskRow[]) {
    const check = sealedCheck(row)
    if (row.state !== 'completed' && !specced.has(row.id)) out.push({ kind: 'spec', task: row.id, check, needs: boardNeeds(ctx, row.id), seal: true })
    if (row.state === 'completed' && !known.has(row.id)) out.push({ kind: 'vouch', task: row.id, epoch: row.epoch, check, result: resultHash(row.result) })
  }
  return out
}

/**
 * What the seal records for a task's check that it can't read, as an agent could leave one to keep the record from
 * ever being sealed: a value no check's hash ever is, so the task is unproven until a person vouches for it.
 */
const UNREADABLE_CHECK = 'unreadable'

/** The seal's hash of a row's check: `UNREADABLE_CHECK` for one it can't read, never a throw. */
function sealedCheck(row: TaskRow): string | null {
  try {
    return rowCheck(row)
  } catch {
    return UNREADABLE_CHECK
  }
}

/**
 * A person's new needs for a task, as a `spec` that keeps the check the record has for it, never the board's. Null
 * when the board's check isn't that one: then the record is left as it was, for a person to vouch for.
 */
export function proofNeeds(ctx: Context, id: number, needs: readonly number[], entries: readonly ProofEntry[]): Spec | null {
  const row = rowOf(ctx, id)
  const recorded = lastSpec(entries, id)?.check ?? null
  if (!row || rowCheck(row) !== recorded) return null
  return { kind: 'spec', task: id, check: recorded, needs: [...new Set(needs)].sort((a, b) => a - b) }
}

/** What a vouch takes: the check it records, and each need's completion, as `mu tasks vouch` shows them. */
export type VouchPreview = {
  task: number
  /** The check recorded as the task's, when the record has another or none: as the board has it, and its hash. */
  check?: { check: TaskCheck | null; hash: string | null }
  needs: { id: number; epoch: number; check: string | null; result: string }[]
  /** A short digest of exactly what is taken: `unblock --vouch` records only while the board still gives this one. */
  token: string
  entries: ProofEntry[]
}

/**
 * What a person's vouch for a task records, read from the record's own proof of it, never from the board's hold,
 * which an agent can write: a `spec` with the board's check when the record has another or none, and a `vouch` for
 * each completed task it needs that is unproven, each with its epoch, check and result as they are now.
 */
export function proofVouch(ctx: Context, id: number, entries: readonly ProofEntry[]): VouchPreview | null {
  const row = rowOf(ctx, id)
  if (!row) return null
  const found = proof(ctx, id, entries)
  const out: ProofEntry[] = []
  let check: VouchPreview['check']
  if (found.check === 'unrecorded' || found.check === 'changed') {
    check = { check: row.check_spec === null ? null : (JSON.parse(row.check_spec) as TaskCheck), hash: rowCheck(row) }
    out.push({ kind: 'spec', task: id, check: rowCheck(row), needs: lastSpec(entries, id)?.needs ?? boardNeeds(ctx, id) })
  }
  const needs: VouchPreview['needs'] = []
  for (const need of found.unproven) {
    const at = need.why === 'unverified' ? rowOf(ctx, need.id) : undefined
    if (!at) continue
    const vouch = { kind: 'vouch' as const, task: need.id, epoch: at.epoch, check: rowCheck(at), result: resultHash(at.result) }
    out.push(vouch)
    needs.push({ id: need.id, epoch: vouch.epoch, check: vouch.check, result: vouch.result })
  }
  const token = createHash('sha256').update(JSON.stringify([id, out])).digest('hex').slice(0, 32)
  return { task: id, ...(check ? { check } : {}), needs, token, entries: out }
}

/**
 * What a board's proof record says of a task a runner just claimed. `check`: whether its check is the one the
 * record has (`none` when neither has one, `unrecorded` when the record never saw it, `changed` when they differ,
 * taken away or added). `unproven`: the tasks it needs, and through tasks with nothing to pass what those need,
 * that aren't completed with a passing verdict or a person's vouch the record has: completed past their check or
 * import (`unverified`), not completed though it was made ready (`not_completed`), or not there (`gone`).
 *
 * Read from the board's tables and the record alone: never from events, which an agent that writes the board's
 * file can forge, and never trusting the board where it and the record disagree. A need's needs come from the
 * board and its last `spec` both, so an edge taken out of the file still counts. A task the record has no `spec`
 * for was made by something that can't write the record, as an agent: it has nothing to pass only while neither
 * the board nor any claim the record has gave it a check. A verdict or a vouch, the seal's for a task completed
 * before the record began among them, counts only while the board shows the epoch, check and result it took.
 */
export type Proof = { check: 'none' | 'recorded' | 'unrecorded' | 'changed'; unproven: { id: number; why: 'unverified' | 'not_completed' | 'gone' | 'too_many' }[] }

export function proof(ctx: Context, id: number, entries: readonly ProofEntry[]): Proof {
  const of = new Map<number, ProofEntry[]>()
  for (const entry of entries) of.set(entry.task, [...(of.get(entry.task) ?? []), entry])
  const needsOf = (task: number) => [...new Set([...boardNeeds(ctx, task), ...(lastSpec(entries, task)?.needs ?? [])])]
  const row = rowOf(ctx, id)
  const mine = row ? rowCheck(row) : null
  const spec = lastSpec(entries, id)
  const check: Proof['check'] = spec ? (spec.check !== mine ? 'changed' : mine === null ? 'none' : 'recorded') : mine === null ? 'none' : 'unrecorded'
  const unproven: Proof['unproven'] = []
  // A set of what was read and a bound on how much: needs written into the file may loop, or run long.
  const seen = new Set<number>([id])
  const next = needsOf(id)
  let read = 0
  while (next.length) {
    const need = next.pop()!
    if (seen.has(need)) continue
    seen.add(need)
    if (++read > PROOF_MAX) {
      unproven.push({ id: need, why: 'too_many' })
      break
    }
    const at = rowOf(ctx, need)
    if (!at) {
      unproven.push({ id: need, why: 'gone' })
      continue
    }
    if (at.state !== 'completed') {
      unproven.push({ id: need, why: 'not_completed' })
      continue
    }
    const list = of.get(need) ?? []
    const from = specAt(list)
    const specCheck = from >= 0 ? (list[from] as Spec).check : null
    const dropped = list.findLastIndex((entry) => entry.kind === 'dropped')
    const gated =
      specCheck !== null ||
      rowCheck(at) !== null ||
      list.some((entry, at) => entry.kind === 'claim' && ((at > from && entry.check !== null) || (at > dropped && entry.workspace)))
    const last = list.at(-1)
    // A verdict or a vouch settles the need while the board still shows what it settled: what it needed was looked
    // at then, by its runner's claim or by a person. One the board no longer matches was written past.
    if (last?.kind === 'pass' || last?.kind === 'vouch') {
      const holds = last.epoch === at.epoch && last.result === resultHash(at.result) && last.check === rowCheck(at) && (last.kind === 'vouch' || from < 0 || last.check === specCheck)
      if (!holds) unproven.push({ id: need, why: 'unverified' })
      continue
    }
    if (gated) {
      unproven.push({ id: need, why: 'unverified' })
      continue
    }
    // A task with nothing to pass is as proven as what it needed.
    next.push(...needsOf(need))
  }
  return { check, unproven: unproven.sort((a, b) => a.id - b.id) }
}

/** Refuses a hold kind only a runner gives, from anyone but the runner holding the task with its verifier. */
function runnerHold(row: TaskRow, kind: string, verifier: unknown) {
  if (!RUNNER_HOLDS.has(kind)) return
  if (row.state === 'claimed' && row.claim_verifier !== null && typeof verifier === 'string' && sameHash(verifier, row.claim_verifier)) return
  throw new Failure('reserved_kind', `Only the runner that claimed a task holds it as "${kind}".`, { hint: 'Hold it with another kind, such as needs_input.' })
}

export function block(ctx: Context, caller: Caller, request: Held & { reason?: string; kind?: string; verifier?: string }): { task: Task } {
  const { kind, reason } = holdOf(request)
  return write(ctx, caller, (emit) => {
    const found = taskFor(ctx, caller, request.id)
    const row = request.token ? found.row : settleLapse(ctx, found.row, found.root, emit)
    runnerHold(row, kind, request.verifier)
    if (row.state === 'claimed') fence(ctx, caller, row, request.token)
    else if (row.state === 'ready' || row.state === 'waiting') mustOwn(caller, row, found.root)
    else throw new Failure(`task_${row.state}`, `Task ${row.id} is ${row.state}.`)
    emit({ type: 'task.blocked', by: byOf(caller), channel: found.root.channel, thread: found.root.id, data: { id: row.id, kind, reason, from: row.state } })
    return { task: view(ctx, row.id) }
  })
}

/**
 * Unblocks a held task. `vouch` is for a board in a file, with its proof record's `entries`: the token `mu tasks
 * vouch` gave, for the record to take the task's check and the completions of the tasks it needs as they were shown
 * (see `proofVouch`). It is read again in the same write as the unblock, and one the board no longer gives is
 * refused (`vouch_changed`), with nothing written. Without `entries` it is ignored, as a served board does.
 */
export function unblock(ctx: Context, caller: Caller, request: { id: number; vouch?: string }, entries?: readonly ProofEntry[]): { task: Task; changed: boolean; vouched?: VouchPreview } {
  return write(ctx, caller, (emit) => {
    const { row, root } = taskFor(ctx, caller, request.id)
    mustOwn(caller, row, root)
    if (row.state !== 'blocked') return { task: view(ctx, row.id), changed: false }
    const vouched = request.vouch !== undefined && entries ? proofVouch(ctx, row.id, entries) : null
    if (vouched && vouched.token !== request.vouch) {
      throw new Failure('vouch_changed', `Task ${row.id}'s check or what it needs isn't what that token was given for: the board changed since, or the token is another task's.`, {
        hint: 'Read it again, and vouch for what it is now.',
        next: [`mu tasks vouch ${row.id}`],
      })
    }
    const needs = (ctx.db.raw.prepare('select needs from needs where task = ?').all(row.id) as { needs: number }[]).map((need) => need.needs)
    emit({ type: `task.${restingState(ctx, needs)}`, by: byOf(caller), channel: root.channel, thread: root.id, data: { id: row.id, from: 'blocked' } })
    return { task: view(ctx, row.id), changed: true, ...(vouched ? { vouched } : {}) }
  })
}

/** The most tasks one answer reaches: as many as a plan makes. */
const ANSWER_MAX = PLAN_MAX

export type AnswerRequest = {
  /** The tasks to answer, by ID. Give these or `channel`. */
  ids?: number[]
  /** Every task blocked with `kind` in this channel, or under it with a trailing `/`, that the caller may read. */
  channel?: string
  /** The hold kind a task must be blocked with to be answered. Default `needs_input`. */
  kind?: string
  /** The answer, posted as a reply in each task's thread. */
  text: string
  idempotencyKey?: string
}

/** A task an answer left alone, and why: it isn't blocked, or it is blocked for something other than the kind asked about. */
export type AnswerSkip = { id: number; reason: 'not_blocked' | 'other_kind'; message: string }
export type Answered = { answered: { task: Task; reply: Message }[]; skipped: AnswerSkip[] }

/**
 * Answers many held tasks in one write: a reply in each one's thread with the same text, then an unblock,
 * each with the checks it takes on its own. A task that isn't blocked with the kind asked about is skipped,
 * and said so. Any other refusal is about the task it names, and they are all returned together: then
 * nothing is written, so an answer never reaches some of the tasks it was meant for and not the rest.
 */
export function answer(ctx: Context, caller: Caller, request: AnswerRequest): Answered {
  const text = messageText(request.text)
  const kind = request.kind ?? 'needs_input'
  if (!KIND.test(kind)) throw misuse('invalid_kind', `"${kind}" isn't a kind.`, 'A kind is lowercase letters, numbers, ".", "_" and "-".')
  const byIds = request.ids !== undefined
  if (byIds === (request.channel !== undefined)) throw misuse('invalid_args', 'Name the tasks to answer, or a channel, not both.', 'mu tasks answer <id>... "<text>", or mu tasks answer --channel <channel> "<text>".')
  if (byIds && (!Array.isArray(request.ids) || request.ids.length === 0 || !request.ids.every(isId))) throw misuse('invalid_id', 'Name the tasks to answer by their IDs.')
  const ids = byIds ? [...new Set(request.ids)] : []
  if (ids.length > ANSWER_MAX) throw misuse('too_many_tasks', `An answer reaches at most ${ANSWER_MAX} tasks.`, 'Answer them in several writes.')
  const scope = byIds ? null : channelScope(request.channel!)
  const nested: Context = { ...ctx, db: { ...ctx.db, write: (fn) => fn() } }
  const recall = (ref: { answered: [number, number][]; skipped: AnswerSkip[] }): Answered => ({
    answered: ref.answered.map(([id, replyId]) => ({ task: view(ctx, id), reply: findMessage(ctx.db, replyId)! })),
    skipped: ref.skipped,
  })
  return once(
    ctx,
    caller,
    request.idempotencyKey,
    { op: 'tasks.answer', ids, channel: scope, kind, text },
    () => {
      // The tasks a channel holds that are waiting on this kind of answer, oldest first: one the caller can't read isn't there for it.
      const targets = byIds
        ? ids
        : (ctx.db.raw.prepare("select id from tasks where state = 'blocked' and hold_kind = ? order by id").all(kind) as { id: number }[])
            .map((row) => ({ id: row.id, root: findMessage(ctx.db, row.id) }))
            .filter(({ root }) => root !== null && !root.deleted && inScope(root.channel, scope!) && allowed(caller, root.channel, 'read'))
            .map(({ id }) => id)
      if (targets.length > ANSWER_MAX) throw new Failure('too_many_tasks', `${targets.length} tasks in ${request.channel} wait on ${kind}, and an answer reaches at most ${ANSWER_MAX}.`, { hint: 'Narrow it to a channel under this one, or name the tasks by ID.' })
      const answered: [number, number][] = []
      const skipped: AnswerSkip[] = []
      const errors: { id: number; reason: string; message: string }[] = []
      for (const id of targets) {
        try {
          const { row } = taskFor(ctx, caller, id)
          if (row.state !== 'blocked') {
            skipped.push({ id, reason: 'not_blocked', message: `Task ${id} is ${row.state}, not blocked.` })
            continue
          }
          if (row.hold_kind !== kind) {
            skipped.push({ id, reason: 'other_kind', message: `Task ${id} is blocked as ${row.hold_kind}, not ${kind}.` })
            continue
          }
          // The same two writes, with the same checks, as answering it on its own: the reply first, so whoever
          // takes the task next finds the answer in its thread.
          const posted = reply(nested, caller, { to: id, text })
          unblock(nested, caller, { id })
          answered.push([id, posted.id])
        } catch (error) {
          if (!(error instanceof Failure)) throw error
          errors.push({ id, reason: error.reason, message: error.message })
        }
      }
      if (errors.length) {
        const named = errors.map((error) => `#${error.id} ${error.reason}`).join(', ')
        throw new Failure('answer_refused', `${errors.length} of ${targets.length} ${targets.length === 1 ? 'task' : 'tasks'} can't be answered (${named}), so none was.`, {
          hint: 'Leave those out, or have their owner answer them.',
          data: { errors },
        })
      }
      const ref = { answered, skipped }
      return { answer: recall(ref), ref }
    },
    recall,
  )
}

export function reopen(ctx: Context, caller: Caller, request: { id: number; round?: boolean }): { task: Task; changed: boolean } {
  return write(ctx, caller, (emit) => {
    const { row, root } = taskFor(ctx, caller, request.id)
    mustOwn(caller, row, root)
    // A completed task comes back only as a new round: a review sent it back.
    const from = row.state === 'failed' || (row.state === 'completed' && request.round === true)
    if (!from) {
      if (row.state === 'completed') throw new Failure('task_finished', `Task ${row.id} is completed.`, { hint: 'Pass --round to send it back for another round.' })
      return { task: view(ctx, row.id), changed: false }
    }
    const needs = (ctx.db.raw.prepare('select needs from needs where task = ?').all(row.id) as { needs: number }[]).map((need) => need.needs)
    emit({ type: 'task.reopened', by: byOf(caller), channel: root.channel, thread: root.id, data: { id: row.id, state: restingState(ctx, needs), round: request.round === true, from: row.state } })
    return { task: view(ctx, row.id), changed: true }
  })
}

export function cancel(ctx: Context, caller: Caller, request: { id: number }): { task: Task } {
  return write(ctx, caller, (emit) => {
    const { row, root } = taskFor(ctx, caller, request.id)
    mustOwn(caller, row, root)
    if (!OPEN_STATES.includes(row.state)) throw new Failure('task_finished', `Task ${row.id} is ${row.state}.`)
    emit({ type: 'task.canceled', by: byOf(caller), channel: root.channel, thread: root.id, data: { id: row.id, from: row.state } })
    return { task: view(ctx, row.id) }
  })
}

export function assign(ctx: Context, caller: Caller, request: { id: number; for: string | null }): { task: Task } {
  const assignee = request.for === null ? null : profileName(request.for)
  return write(ctx, caller, (emit) => {
    const found = taskFor(ctx, caller, request.id)
    mustOwn(caller, found.row, found.root)
    const row = settleLapse(ctx, found.row, found.root, emit)
    if (!OPEN_STATES.includes(row.state)) throw new Failure('task_finished', `Task ${row.id} is ${row.state}.`)
    if (row.state === 'claimed') throw new Failure('task_claimed', `Task ${row.id} is claimed; assign it once it's released.`)
    emit({ type: 'task.assigned', by: byOf(caller), channel: found.root.channel, thread: found.root.id, data: { id: row.id, for: assignee } })
    return { task: view(ctx, row.id) }
  })
}

/**
 * Drops a task's workspace mark, so it may be claimed and completed without its branch coming in from its task
 * workspace: for a person who has looked at that branch and decided. Takes `manage` on its channel, a task
 * nobody holds, and a caller whose principal holds no live claim (`drop_refused_in_run`). Appends
 * `task.workspace_dropped`; a task with no mark is left as it is.
 */
export function dropWorkspace(ctx: Context, caller: Caller, request: { id: number }): { task: Task; changed: boolean } {
  return write(ctx, caller, (emit) => {
    const found = taskFor(ctx, caller, request.id)
    authorize(caller, found.root.channel, 'manage')
    // The agent a mark gates shares its runner's principal: while that principal holds a live claim, as during
    // a run, a drop is taken as the agent's (see `fromRunNow`), and refused.
    if (fromRunNow(ctx, caller)) throw new Failure('drop_refused_in_run', `Task ${request.id}'s workspace mark isn't dropped from inside a run: your principal holds a claim now, as a run's agent does.`, { hint: 'A person drops it outside any run, once no task of theirs is claimed.' })
    const row = settleLapse(ctx, found.row, found.root, emit)
    if (row.workspace !== 1) return { task: view(ctx, row.id), changed: false }
    if (row.state === 'claimed') throw new Failure('task_claimed', `Task ${row.id} is claimed, and its runner brings the branch in: drop the mark once it's released.`, { next: [`mu read ${row.id}`] })
    emit({ type: 'task.workspace_dropped', by: byOf(caller), channel: found.root.channel, thread: found.root.id, data: { id: row.id, from: row.state } })
    return { task: view(ctx, row.id), changed: true }
  })
}

export function setNeeds(ctx: Context, caller: Caller, request: { id: number; needs: number[] }): { task: Task } {
  return write(ctx, caller, (emit) => {
    const { row, root } = taskFor(ctx, caller, request.id)
    mustOwn(caller, row, root)
    if (row.state !== 'waiting' && row.state !== 'ready' && row.state !== 'blocked') throw new Failure(`task_${row.state}`, `Task ${row.id} is ${row.state}.`)
    const needs = needsOf(ctx, caller, row.id, request.needs)
    emit({ type: 'task.needs_changed', by: byOf(caller), channel: root.channel, thread: root.id, data: { id: row.id, needs } })
    if (row.state !== 'blocked') {
      const next = restingState(ctx, needs)
      if (next !== row.state) emit({ type: `task.${next}`, by: byOf(caller), channel: root.channel, thread: root.id, data: { id: row.id, from: row.state } })
    }
    return { task: view(ctx, row.id) }
  })
}

/**
 * A task with its first message: what it says, who it mentions as muster settled it, its labels, who made it and
 * when, and where its words came from when nobody on the board wrote them.
 */
export type TaskListing = Task & { text: string; mentions: string[]; labels: Record<string, string>; by: By; at: string; untrusted: Untrusted | null }

/**
 * The tasks a caller may read, the first made first. With `latest` it is the `limit` last active instead,
 * the latest last: a thread is active when something is said in it, so a claim renewed in silence
 * doesn't count. `more` says some that matched were left out.
 */
export function list(
  ctx: Context,
  caller: Caller,
  request: { channel?: string; state?: TaskState | 'open' | 'all'; labels?: string[]; limit?: number; latest?: boolean } = {},
): { tasks: TaskListing[]; more: boolean } {
  const scope = request.channel === undefined ? null : channelScope(request.channel)
  const filters = (request.labels ?? []).map(labelFilter)
  const want = request.state ?? 'open'
  if (want !== 'open' && want !== 'all' && !TASK_STATES.includes(want)) throw misuse('invalid_state', `"${want}" isn't a task state.`, `One of: open, all, ${TASK_STATES.join(', ')}.`)
  const limit = limitOf(request.limit, 200, 1000)
  const latest = request.latest === true
  const rows = ctx.db.raw.prepare('select * from tasks order by id').all() as TaskRow[]
  const tasks: TaskListing[] = []
  let more = false
  for (const row of rows) {
    const root = findMessage(ctx.db, row.id)
    if (!root || !allowed(caller, root.channel, 'read')) continue
    if (scope && !inScope(root.channel, scope)) continue
    const { 'board.task': _state, ...labels } = root.labels
    if (!matchesLabels(root.labels, filters)) continue
    const task = toTask(ctx, row, root)
    if (want === 'open' ? !OPEN_STATES.includes(task.state) : want !== 'all' && task.state !== want) continue
    if (!latest && tasks.length === limit) {
      more = true
      break
    }
    tasks.push({ ...task, text: root.text, mentions: root.mentions, labels, by: root.by, at: root.at, untrusted: root.untrusted })
  }
  if (!latest) return { tasks, more }
  // IDs are given in the order things were written, so a thread's newest message is its highest ID.
  const newest = ctx.db.raw.prepare('select max(id) as id from messages where thread = ? and deleted = 0')
  const active = new Map(tasks.map((task) => [task.id, (newest.get(task.id) as { id: number | null }).id ?? task.id]))
  // A sort keeps ties as they came, and no two messages share an ID.
  const kept = tasks.sort((x, y) => active.get(x.id)! - active.get(y.id)!).slice(-limit)
  return { tasks: kept, more: tasks.length > limit }
}

/** Holds an open task whose first message was changed by someone other than its owner. Sync calls it for edits a platform sends. */
export function holdIfEdited(ctx: Context, editor: By, message: Message, emit: Emit) {
  hooks.edited?.(ctx, { principal: editor.principal, profile: editor.profile }, message, emit as never)
}

// A task's root has rules a plain message doesn't: an edit by someone else holds it, and deleting it cancels it.
hooks.edited = (ctx, caller, message, emit) => {
  const row = message.re === null ? rowOf(ctx, message.id) : undefined
  // The same test as every other owner check: the principal, and as a profile only the one that made the task.
  if (!row || !OPEN_STATES.includes(row.state) || owns(caller, row)) return
  if (row.state === 'blocked' && row.hold_kind === 'edited') return
  emit({
    type: 'task.blocked',
    by: { principal: 'board', profile: null },
    channel: message.channel,
    thread: message.id,
    data: { id: row.id, kind: 'edited', reason: 'Someone other than its owner edited the task.', from: row.state },
  })
}

hooks.deleted = (ctx, _caller, message, emit) => {
  const row = message.re === null ? rowOf(ctx, message.id) : undefined
  if (!row || !OPEN_STATES.includes(row.state)) return
  emit({ type: 'task.canceled', by: { principal: 'board', profile: null }, channel: message.channel, thread: message.id, data: { id: row.id, from: row.state } })
}
