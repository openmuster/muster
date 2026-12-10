// What `mu tasks` does: list tasks, make one or a plan of them, claim, renew, release, complete, fail, block, unblock,
// vouch, answer, reopen, cancel, assign, set what one needs, and the flags each verb takes. `mu tasks run` and the claim
// are in run.ts, which `tasks` calls; the entry in the commands table, with the spec, stays in main.ts.
import { readFileSync } from 'node:fs'
import { isAncestor, processStart, signallable } from '../process.ts'
import type { CheckRequest, PlanTask, StagedPlan, Task, TaskState, VouchPreview } from '../core/tasks.ts'
import { Failure, misuse } from '../failure.ts'
import { GLOBAL, duration, id, list, on, pairs, str, type Flags, type Parsed } from './args.ts'
import { dropClaim, heldClaim } from './claims.ts'
import { shownState, span, taskRow, taskState } from './format.ts'
import { claimWith, runTask } from './run.ts'
import { attach, chosenClaim, keep, key, lease, print, shell, textOf, type Run } from './context.ts'

const TASK_VERBS = ['create', 'claim', 'renew', 'release', 'complete', 'fail', 'block', 'unblock', 'vouch', 'answer', 'reopen', 'cancel', 'assign', 'drop-workspace', 'needs', 'run', 'plan'] as const

/**
 * The flags each verb takes. `tasks` parses the flags of all of them, so without this a flag only another
 * verb reads was taken and dropped: `tasks complete 5 --file report.md` completed with no result.
 */
const CLAIM_FLAGS = ['ready', 'label', 'from', 'by', 'lease', 'wait']
const TASK_FLAGS: Record<(typeof TASK_VERBS)[number] | 'list', readonly string[]> = {
  list: ['state', 'limit', 'label', 'latest'],
  create: ['label', 'needs', 'for', 'claim', 'lease', 'hold', 'reason', 'file', 'idempotency-key', 'no-sync', 'attach', 'verify', 'judge', 'verify-attempts', 'verify-timeout'],
  claim: [...CLAIM_FLAGS, 'while-alive'],
  renew: ['lease'],
  release: [],
  complete: ['result'],
  fail: ['reason', 'no-count', 'kind'],
  block: ['reason', 'kind'],
  unblock: ['vouch'],
  vouch: [],
  answer: ['channel', 'kind', 'file', 'idempotency-key'],
  reopen: ['round'],
  cancel: [],
  assign: ['for', 'pool'],
  'drop-workspace': [],
  needs: ['none'],
  run: [...CLAIM_FLAGS, 'result', 'trust-check'],
  plan: ['idempotency-key'],
}

function refuseOtherVerbsFlags(verb: keyof typeof TASK_FLAGS, flags: Flags) {
  const takes = TASK_FLAGS[verb]
  const global = new Set<string>([...GLOBAL.value, ...GLOBAL.bool])
  const other = Object.keys(flags).find((name) => !global.has(name) && !takes.includes(name))
  if (other === undefined) return
  const command = verb === 'list' ? 'mu tasks' : `mu tasks ${verb}`
  const what = takes.length ? `${command} takes ${takes.map((name) => `--${name}`).join(', ')}.` : `${command} takes no flags of its own.`
  const report = (verb === 'complete' || verb === 'fail' || verb === 'block') && other === 'file' ? ' A long report goes in a reply: mu reply <thread> --file <path>.' : ''
  throw misuse('unknown_flag', `--${other} isn't a flag of ${command}.`, what + report)
}

/** A task's check, from `--verify '<cmd>'` or `--judge '<cmd>'`, with `--verify-attempts` and `--verify-timeout`. The board checks the rest. */
function checkFlags(flags: Flags): CheckRequest | undefined {
  const command = str(flags, 'verify')
  const judge = str(flags, 'judge')
  const attempts = str(flags, 'verify-attempts')
  const timeout = str(flags, 'verify-timeout')
  if (command !== undefined && judge !== undefined) throw misuse('invalid_check', 'A task has one check: --verify or --judge, not both.')
  if (command === undefined && judge === undefined) {
    if (attempts !== undefined || timeout !== undefined) throw misuse('invalid_check', `--verify-${attempts !== undefined ? 'attempts' : 'timeout'} is about a check: give --verify '<cmd>' or --judge '<cmd>' with it.`)
    return undefined
  }
  if (attempts !== undefined && !/^[1-9][0-9]*$/.test(attempts)) throw misuse('invalid_check', '--verify-attempts is a whole number, 1 or more.')
  return {
    ...(command !== undefined ? { command } : { judge: judge! }),
    ...(attempts !== undefined ? { attempts: Number(attempts) } : {}),
    ...(timeout !== undefined ? { timeout: Math.round(duration(timeout, 'verify-timeout')) } : {}),
  } as CheckRequest
}

/**
 * The process `--while-alive` names, checked here, where it runs. It must be one this `mu` runs under, such as
 * the agent's harness: not pid 1, which every process runs under, not another user's, and not an unrelated one,
 * which would hold the task for as long as it happens to run. A pid alone on Windows could be a later process
 * given the same pid, and a process that isn't running, or whose start can't be read, would keep nothing.
 */
function aliveFlag(parsed: Parsed): number | undefined {
  const value = str(parsed.flags, 'while-alive')
  if (value === undefined) return undefined
  const pid = Number(value)
  const hint = "Name a process this mu runs under that outlives the call, such as your agent's harness: $PPID from its shell tool."
  if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(pid)) throw misuse('invalid_pid', `"${value}" isn't a process ID.`, hint)
  if (process.platform === 'win32') throw misuse('invalid_pid', "--while-alive isn't available on Windows, where a pid alone can't tell one process from a later one.", 'Claim with a lease, and renew it: mu tasks renew <id>.')
  if (pid === 1) throw misuse('invalid_pid', 'Process 1 runs for as long as the machine does, so it would hold the task until the 12 hours are up.', hint)
  if (processStart(pid) === null) throw misuse('invalid_pid', `${pid} isn't a running process.`, hint)
  if (!signallable(pid)) throw misuse('invalid_pid', `${pid} is another user's process.`, hint)
  if (!isAncestor(pid)) throw misuse('invalid_pid', `${pid} isn't a process this mu runs under.`, hint)
  return pid
}

/** How a claim is held, as `mu tasks claim` says it: from the claim the board gave back, which may be one already held. */
const heldLine = (run: Run, task: Task, now: number) =>
  task.claim?.whileAlive ? `yours while its process runs, up to ${run.paint.dim(span(Date.parse(task.claim.whileAlive.until) - now))}` : `yours for ${run.paint.dim(span(Date.parse(task.claim!.until) - now))}`

const outcomeLine = (run: Run, word: string, task: Task, now: number) => `${word}  ${run.paint.dim(`#${task.id}`)}  ${taskState(task, now, run.paint)}`

/** What a vouch takes, a line each: the check's exact command and hash, and each need's epoch and result's hash. */
function vouchLines(preview: VouchPreview, verb: string): string[] {
  const short = (hash: string | null) => (hash === null ? 'none' : hash.slice(0, 12))
  const lines: string[] = []
  if (preview.check) {
    const shown = preview.check.check === null ? 'none' : 'judge' in preview.check.check ? `judge ${preview.check.check.judge}` : preview.check.check.command
    lines.push(`${verb}  #${preview.task}  check: ${shown}  (sha256 ${short(preview.check.hash)})`)
  }
  for (const need of preview.needs) lines.push(`${verb}  #${preview.task}  need #${need.id}: completed at epoch ${need.epoch}, result sha256 ${short(need.result)}, check sha256 ${short(need.check)}`)
  return lines.length ? lines : [`${verb}  #${preview.task}  nothing: the proof record already backs it`]
}

const shownPreview = (preview: VouchPreview) => {
  const { entries: _entries, ...shown } = preview
  return shown
}

export async function tasks(run: Run, parsed: Parsed): Promise<number | void> {
  const verb = parsed.positionals[0]
  const now = () => run.now()
  refuseOtherVerbsFlags(verb !== undefined && (TASK_VERBS as readonly string[]).includes(verb) ? (verb as (typeof TASK_VERBS)[number]) : 'list', parsed.flags)
  if (verb === undefined || !(TASK_VERBS as readonly string[]).includes(verb)) {
    const state = str(parsed.flags, 'state') as TaskState | 'open' | 'all' | undefined
    const labels = list(parsed.flags, 'label')
    const limit = str(parsed.flags, 'limit')
    const found = await run.team.taskList({
      ...(verb !== undefined ? { channel: verb } : {}),
      ...(state !== undefined ? { state } : {}),
      ...(labels.length ? { labels } : {}),
      ...(limit !== undefined ? { limit: Number(limit) } : {}),
      ...(on(parsed.flags, 'latest') ? { latest: true } : {}),
    })
    return print(run, { tasks: found.tasks }, () =>
      found.tasks.length === 0 ? `no ${state && state !== 'all' ? state + ' ' : state === 'all' ? '' : 'open '}tasks` : found.tasks.map((task) => taskRow(task, now(), run.paint)).join('\n') + (found.more ? (on(parsed.flags, 'latest') ? '\n(the last active: others not shown)' : '\n(more not shown: narrow with --state or --label, or see --latest)') : ''),
    )
  }

  const me = await run.team.whoami()
  const target = parsed.positionals[1]
  const held = (task: number) => ({ id: task, token: chosenClaim(run) ?? heldClaim(me, task) })

  switch (verb) {
    case 'create': {
      const needs = list(parsed.flags, 'needs').map((need) => id(need, 'a task'))
      const assignee = str(parsed.flags, 'for')
      const holdKind = str(parsed.flags, 'hold')
      const holdReason = str(parsed.flags, 'reason')
      if (holdReason !== undefined && holdKind === undefined) throw misuse('invalid_args', '--reason says why a task is held: give --hold <kind> with it.')
      const hold = holdKind === undefined ? {} : { hold: { kind: holdKind, ...(holdReason !== undefined ? { reason: holdReason } : {}) } }
      const check = checkFlags(parsed.flags)
      const common = { ...hold, ...(check ? { check } : {}), ...(needs.length ? { needs } : {}), ...(assignee !== undefined ? { for: assignee } : {}), ...(on(parsed.flags, 'claim') ? { claim: { ...lease(parsed.flags), ...(chosenClaim(run) !== undefined ? { token: chosenClaim(run) } : {}) } } : {}), ...key(parsed.flags) }
      const planFile = str(parsed.flags, 'file')
      if (planFile !== undefined && parsed.positionals[2] === undefined && target !== undefined && !/^#?[1-9][0-9]*$/.test(target)) {
        let source: string
        try {
          source = planFile === '-' ? run.io.stdin() : readFileSync(planFile, 'utf8')
        } catch (error) {
          throw misuse('invalid_plan', `Couldn't read the plan at ${planFile}: ${(error as NodeJS.ErrnoException).code === 'ENOENT' ? 'no such file' : (error as Error).message}.`)
        }
        // What one task takes, as it was given: a plan's tasks carry their own.
        const ofOne = [
          ...list(parsed.flags, 'label').flatMap((label) => ['--label', label]),
          ...list(parsed.flags, 'needs').flatMap((need) => ['--needs', need]),
          ...(assignee !== undefined ? ['--for', assignee] : []),
          ...(on(parsed.flags, 'claim') ? ['--claim'] : []),
          ...(holdKind !== undefined ? ['--hold', holdKind] : []),
          ...(check ? ['--verify'] : []),
          ...(on(parsed.flags, 'no-sync') ? ['--no-sync'] : []),
          ...list(parsed.flags, 'attach').flatMap((path) => ['--attach', path]),
        ]
        let plan: PlanTask[]
        try {
          plan = JSON.parse(source) as PlanTask[]
        } catch {
          // `post` and `reply` read their text from --file, so a task's text arrives here the same way.
          const kept = [...ofOne, ...(['lease', 'idempotency-key', 'as', 'board', 'dir', 'url'] as const).flatMap((name) => (str(parsed.flags, name) !== undefined ? [`--${name}`, str(parsed.flags, name)!] : []))]
          const command = ['mu', 'tasks', 'create', target, '-', ...kept].map(shell).join(' ') + (planFile === '-' ? '' : ` < ${shell(planFile)}`)
          throw new Failure('invalid_plan', `${planFile === '-' ? 'What came on stdin' : planFile} isn't JSON, so it isn't a plan of tasks.`, {
            exit: 2,
            hint: 'For one task with that text, give - as the text and the file on stdin.',
            next: [command],
          })
        }
        if (ofOne.length) throw misuse('invalid_plan', `${ofOne[0]} is one task's, and this is a plan of tasks.`, 'In a plan each task carries its own: { "key", "text", "labels", "needs", "for" }.')
        const made = await run.team.taskPlan({ channel: target, tasks: plan, ...key(parsed.flags) })
        return print(run, made, () => made.tasks.map((task) => `created  #${task.id}  ${task.state.padEnd(8)}  ${task.key}`).join('\n'))
      }
      if (target === undefined) throw misuse('invalid_channel', 'Name a channel and the task, or a thread to make a task of.')
      const labels = pairs(list(parsed.flags, 'label'), 'label')
      const ofThread = /^#?[1-9][0-9]*$/.test(target)
      // A thread made a task keeps the files its root has: a reply attaches more.
      if (ofThread && list(parsed.flags, 'attach').length) throw misuse('invalid_args', `--attach starts a task with files, and #${id(target)} has started.`, `Attach them in a reply: mu reply ${id(target)} "<text>" --attach <path>.`)
      const made = ofThread
        ? await run.team.taskCreate({ thread: id(target), ...common })
        : await run.team.taskCreate({ channel: target, text: textOf({ ...parsed, flags: { ...parsed.flags, file: false } }, 2, run.io), ...(Object.keys(labels).length ? { labels } : {}), ...(on(parsed.flags, 'no-sync') ? { noSync: true } : {}), ...(await attach(run, list(parsed.flags, 'attach'))), ...common })
      if (made.token) keep(run, me, made.task.id, { token: made.token, until: made.task.claim!.until })
      const { token: _token, ...document } = made
      return print(run, { ...document, outcome: 'created' }, () => outcomeLine(run, 'created', made.task, now()))
    }
    case 'claim': {
      const alive = aliveFlag(parsed)
      const claimed = await claimWith(run, parsed, target, me, alive, undefined, false, alive !== undefined)
      return print(run, { task: claimed.task, outcome: 'claimed' }, () => `${run.paint.dim(`#${claimed.task.id}`)}  ${heldLine(run, claimed.task, now())}  #${claimed.task.channel}`)
    }
    case 'renew': {
      const task = id(target, 'a task')
      const renewed = await run.team.taskRenew({ ...held(task), ...lease(parsed.flags) })
      keep(run, me, task, { token: held(task).token!, until: renewed.task.claim!.until })
      return print(run, { ...renewed, outcome: 'renewed' }, () => `#${task}  yours for ${span(Date.parse(renewed.task.claim!.until) - now())}`)
    }
    case 'release': {
      const task = id(target, 'a task')
      const released = await run.team.taskRelease(held(task))
      dropClaim(me, task)
      return print(run, { ...released, outcome: 'released' }, () => outcomeLine(run, 'released', released.task, now()))
    }
    case 'complete': {
      const task = id(target, 'a task')
      const result = parsed.positionals[2] ?? str(parsed.flags, 'result')
      const done = await run.team.taskComplete({ ...held(task), ...(result !== undefined ? { result } : {}) })
      // A task with a check is still claimed while it is checked: a check that fails sends it back to this claim.
      // One in a task workspace is too, until its runner has brought its branch into the repository.
      if (done.task.verifying) {
        const next = done.task.check === null ? 'its runner brings your branch into the repository, then it is completed' : `its runner ${done.task.workspace ? 'brings your branch into the repository and ' : ''}runs the check; a fail comes back to you in its thread`
        return print(run, { ...done, outcome: 'verifying' }, () => `${run.paint.state(shownState(done.task))}  ${run.paint.dim(`#${task}`)}  ${next}`)
      }
      dropClaim(me, task)
      return print(run, { ...done, outcome: 'completed' }, () => [`${run.paint.state('completed')}  ${run.paint.dim(`#${task}`)}`, ...done.readied.map((next) => `${run.paint.state('ready')}      ${run.paint.dim(`#${next}`)}`)].join('\n'))
    }
    case 'fail': {
      const task = id(target, 'a task')
      const reason = parsed.positionals[2] ?? str(parsed.flags, 'reason')
      if (reason === undefined) throw misuse('missing_reason', 'Say why: mu tasks fail 812 "the endpoint was removed".')
      const kind = str(parsed.flags, 'kind')
      const failed = await run.team.taskFail({ ...held(task), reason, ...(on(parsed.flags, 'no-count') ? { counts: false } : {}), ...(kind !== undefined ? { kind } : {}) })
      dropClaim(me, task)
      return print(run, { ...failed, outcome: 'failed' }, () => `${run.paint.state('failed')}  ${run.paint.dim(`#${task}`)}`)
    }
    case 'block': {
      const task = id(target, 'a task')
      const reason = parsed.positionals[2] ?? str(parsed.flags, 'reason')
      const kind = str(parsed.flags, 'kind')
      const blocked = await run.team.taskBlock({ ...held(task), ...(reason !== undefined ? { reason } : {}), ...(kind !== undefined ? { kind } : {}) })
      dropClaim(me, task)
      return print(run, { ...blocked, outcome: 'blocked' }, () => outcomeLine(run, 'blocked', blocked.task, now()))
    }
    case 'vouch': {
      const task = id(target, 'a task')
      const preview = await run.team.backend.vouchPreview?.(task)
      if (preview === undefined) throw misuse('vouch_unsupported', 'Vouching is for a board in a file: a served board keeps no proof record, as it answers its checks itself.', 'Unblock it as it is.')
      if (preview === null) throw new Failure('not_a_task', `${task} isn't a task.`)
      return print(run, shownPreview(preview), () => [...vouchLines(preview, 'vouch   '), `token    ${preview.token}: mu tasks unblock ${task} --vouch ${preview.token}`].join('\n'))
    }
    case 'unblock': {
      const vouch = str(parsed.flags, 'vouch')
      if (vouch !== undefined && run.team.backend.kind !== 'file') throw misuse('vouch_unsupported', '--vouch is for a board in a file: a served board keeps no proof record, as it answers its checks itself.', 'Leave out --vouch.')
      const done = await run.team.taskUnblock({ id: id(target, 'a task'), ...(vouch !== undefined ? { vouch } : {}) })
      return print(run, { task: done.task, outcome: done.changed ? 'unblocked' : 'unchanged', ...(done.vouched ? { vouched: shownPreview(done.vouched) } : {}) }, () =>
        [outcomeLine(run, done.changed ? 'unblocked' : 'unchanged', done.task, now()), ...(done.vouched ? vouchLines(done.vouched, 'vouched ') : [])].join('\n'),
      )
    }
    case 'answer': {
      // The text is the last argument, or --file, or - for stdin; every argument before it names a task.
      const channel = str(parsed.flags, 'channel')
      const kind = str(parsed.flags, 'kind')
      const fromFile = str(parsed.flags, 'file') !== undefined
      const args = parsed.positionals.slice(1)
      const named = fromFile ? args : args.slice(0, -1)
      if (channel !== undefined && named.length) throw misuse('invalid_args', '--channel answers every task held in it: leave out the IDs.', `Or name the tasks without --channel: mu tasks answer ${named.join(' ')} "<text>".`)
      const usage = 'mu tasks answer <id>... "<text>", or mu tasks answer --channel <channel> "<text>".'
      if (channel === undefined && named.length === 0) throw misuse(args.length ? 'empty_text' : 'invalid_args', args.length ? 'Give the answer after the IDs, or --file <path>.' : 'Name the tasks to answer, or --channel <channel>, and the answer.', usage)
      const last = fromFile ? undefined : args.at(-1)
      if (!fromFile && last === undefined) throw misuse('empty_text', 'Give the answer, or --file <path>.', usage)
      const text = fromFile ? textOf(parsed, 0, run.io) : last === '-' ? run.io.stdin() : last!
      const done = await run.team.taskAnswer({
        ...(channel !== undefined ? { channel } : { ids: named.map((each) => id(each, 'a task')) }),
        ...(kind !== undefined ? { kind } : {}),
        text,
        ...key(parsed.flags),
      })
      return print(run, done, () => {
        const lines = [
          ...done.answered.map((each) => outcomeLine(run, 'answered', each.task, now())),
          ...done.skipped.map((each) => `skipped   ${run.paint.dim(`#${each.id}`)}  ${each.message}`),
        ]
        return lines.length ? lines.join('\n') : `no tasks blocked as ${kind ?? 'needs_input'} in ${channel}`
      })
    }
    case 'reopen': {
      const done = await run.team.taskReopen({ id: id(target, 'a task'), ...(on(parsed.flags, 'round') ? { round: true } : {}) })
      return print(run, { task: done.task, outcome: done.changed ? 'reopened' : 'unchanged' }, () => outcomeLine(run, done.changed ? 'reopened' : 'unchanged', done.task, now()))
    }
    case 'cancel': {
      const done = await run.team.taskCancel({ id: id(target, 'a task') })
      return print(run, { ...done, outcome: 'canceled' }, () => `canceled  #${done.task.id}`)
    }
    case 'assign': {
      const assignee = str(parsed.flags, 'for')
      if (assignee === undefined && !on(parsed.flags, 'pool')) throw misuse('missing_assignee', 'Say who: --for <profile>, or --pool for anyone.')
      const done = await run.team.taskAssign({ id: id(target, 'a task'), for: on(parsed.flags, 'pool') ? null : assignee! })
      return print(run, { ...done, outcome: done.task.for ? 'assigned' : 'unassigned' }, () => (done.task.for ? `assigned  #${done.task.id}  for ${done.task.for}` : `unassigned  #${done.task.id}`))
    }
    case 'drop-workspace': {
      const done = await run.team.taskDropWorkspace({ id: id(target, 'a task') })
      return print(run, { ...done, outcome: done.changed ? 'dropped' : 'unchanged' }, () => `${done.changed ? 'dropped' : 'unchanged'}  #${done.task.id}  ${done.changed ? 'may complete without its task workspace\'s branch' : 'had no workspace mark'}`)
    }
    case 'needs': {
      const needs = on(parsed.flags, 'none') ? [] : parsed.positionals.slice(2).map((need) => id(need, 'a task'))
      if (needs.length === 0 && !on(parsed.flags, 'none')) throw misuse('invalid_needs', 'Name what it waits for, or --none.')
      const done = await run.team.taskNeeds({ id: id(target, 'a task'), needs })
      return print(run, { ...done, outcome: 'set' }, () => outcomeLine(run, 'set', done.task, now()))
    }
    case 'run':
      return runTask(run, parsed, target, me)
    case 'plan': {
      if (target === undefined || parsed.positionals.length > 2) throw misuse('invalid_plan', 'Give one staged plan: mu tasks plan - with its JSON on stdin, or mu tasks plan <file>.')
      let source: string
      try {
        source = target === '-' ? run.io.stdin() : readFileSync(target, 'utf8')
      } catch (error) {
        throw misuse('invalid_plan', `Couldn't read the plan at ${target}: ${(error as NodeJS.ErrnoException).code === 'ENOENT' ? 'no such file' : (error as Error).message}.`)
      }
      let staged: StagedPlan
      try {
        staged = JSON.parse(source) as StagedPlan
      } catch {
        throw misuse('invalid_plan', `${target === '-' ? 'What came on stdin' : target} isn't JSON, so it isn't a staged plan.`, 'A staged plan is { "channel", "note", "stages": [[{ "title", "body", "labels", "assignee" }]] }.')
      }
      // A keyed plan is a list; a staged one is an object. Each has its own command.
      if (Array.isArray(staged)) throw misuse('invalid_plan', 'That is a plan of keyed tasks, not of stages.', `Queue it with mu tasks create <channel> --file ${target === '-' ? '-' : target}, or write { "channel", "note", "stages" }.`)
      const made = await run.team.taskPlanStages({ ...staged, ...key(parsed.flags) })
      return print(run, made, () =>
        [
          ...(made.note ? [`note     ${run.paint.dim(`#${made.note.id}`)}  #${made.note.channel}`] : []),
          ...made.stages.flatMap((stage, at) => stage.map((task) => `created  ${run.paint.dim(`#${task.id}`)}  ${run.paint.state(task.state)}${' '.repeat(Math.max(1, 9 - task.state.length))}stage ${at + 1}`)),
        ].join('\n'),
      )
    }
  }
}
