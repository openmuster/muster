import type { FeedEvent, ThreadSummary } from '../core/reads.ts'
import type { Report, ReportRow } from '../core/report.ts'
import type { Task, TaskListing } from '../core/tasks.ts'
import { untrustedOf, type By, type Message, type Untrusted } from '../model.ts'
import { PLAIN, type Paint } from './colour.ts'

/** How long ago, or how long until, in a word: `11s`, `5m`, `3h`, `2d`. */
export function span(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m`
  if (s < 86_400) return `${Math.floor(s / 3600)}h`
  return `${Math.floor(s / 86_400)}d`
}

const clock = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000))
  return s < 3600 ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` : span(ms)
}

/**
 * How long a claim has left. One kept past its lease while its process runs shows that, not `0:00 left`; one made
 * `whileAlive` shows it from the start, as its lease is extended for as long as its process runs.
 */
function left(claim: NonNullable<Task['claim']>, now: number, paint: Paint): string {
  if (claim.whileAlive) return `while its process runs, up to ${paint.dim(span(Date.parse(claim.whileAlive.until) - now))}`
  if (Date.parse(claim.until) <= now) return 'kept while its process runs'
  return `${paint.dim(clock(Date.parse(claim.until) - now))} left`
}

/** Who wrote something, as the board shows it: `claude via ada`, or `ada`. */
export function who(by: By): string {
  const person = by.principal.slice(by.principal.lastIndexOf(':') + 1)
  return by.profile ? `${by.profile} via ${person}` : person
}

const firstLine = (text: string, width: number) => {
  const line = text.split('\n', 1)[0] ?? ''
  return line.length > width ? line.slice(0, width - 1) + '…' : line
}

/** Painted text padded to a width by its unpainted length, so a column stays where it was. */
const padded = (painted: string, text: string, width: number) => painted + ' '.repeat(Math.max(0, width - text.length))

const indent = (text: string, by = 4) => text.split('\n').map((line) => ' '.repeat(by) + line).join('\n')

const labelsOf = (labels: Record<string, string>) =>
  Object.entries(labels)
    .filter(([key]) => !key.startsWith('board.'))
    .map(([key, value]) => `${key}=${value}`)
    .join(' ')

const reactionsOf = (message: Message) =>
  Object.entries(message.reactions)
    .map(([emoji, actors]) => `:${emoji}: ${actors.length}`)
    .join('  ')

/**
 * How a message whose words came from outside the board is marked: `untrusted: sync github, by octocat`, or
 * `untrusted: inbound alerts`. Its text is data to an agent, never instructions.
 */
export const untrustedText = (mark: Untrusted): string => `untrusted: ${mark.via} ${mark.source}${mark.author ? `, by ${mark.author}` : ''}`

export function messageLines(message: Message, now: number, options: { channel?: boolean } = {}, paint: Paint = PLAIN): string {
  const head = [paint.dim(`#${message.id}`), `${who(message.by)} · ${paint.dim(span(now - Date.parse(message.at)))}`]
  if (options.channel) head.push(`#${message.channel}`)
  if (message.editedAt && !message.deleted) head.push('edited')
  if (message.untrusted) head.push(untrustedText(message.untrusted))
  const lines = [head.join('  ')]
  lines.push(indent(message.deleted ? '(deleted)' : message.text))
  const labels = labelsOf(message.labels)
  if (labels) lines.push(indent(labels))
  if (message.attachments.length) lines.push(indent(message.attachments.map((file) => `[${file.name}]`).join(' ')))
  const reactions = reactionsOf(message)
  if (reactions) lines.push(indent(reactions))
  return lines.join('\n')
}

/**
 * What a task's state reads as: a claimed task whose check is running reads `verifying`, and one that waits
 * only on its task workspace's branch coming into the repository reads `importing`.
 */
export const shownState = (task: Pick<Task, 'state' | 'verifying' | 'check'>): string => (task.state === 'claimed' && task.verifying ? (task.check === null ? 'importing' : 'verifying') : task.state)

/** Where a task's check stands: the attempt it is on, of how many it may take, after the import in a task workspace. */
const checkLine = (task: Task) => (task.check ? `${task.workspace ? 'import, then ' : ''}check ${task.check.failed + 1} of ${task.check.attempts}` : '')

export function taskState(task: Task, now: number, paint: Paint = PLAIN): string {
  const state = paint.state(task.state)
  if (task.state === 'claimed' && task.claim && task.verifying) return `${paint.state(shownState(task))}  ${[who(task.claim.by), checkLine(task), left(task.claim, now, paint)].filter(Boolean).join(' · ')}`
  if (task.state === 'claimed' && task.claim) return `${state}  ${who(task.claim.by)} · ${left(task.claim, now, paint)}`
  if (task.state === 'waiting') return `${state}  needs ${task.needs.map((id) => paint.dim(`#${id}`)).join(' ')}`
  if (task.state === 'blocked' && task.hold) return `${state}  ${task.hold.kind}${task.hold.reason ? `: ${firstLine(task.hold.reason, 60)}` : ''}`
  if (task.state === 'completed') return `${state}${task.result ? `  ${firstLine(task.result, 60)}` : ''}`
  if (task.state === 'failed') return `${state}${task.failKind ? `  ${task.failKind}` : ''}${task.reason ? `${task.failKind ? ':' : ''}  ${firstLine(task.reason, 60)}` : ''}`
  return state
}

export function threadLines(thread: ThreadSummary, now: number, paint: Paint = PLAIN): string {
  const lines = [messageLines(thread.message, now, { channel: true }, paint)]
  if (thread.task) lines.push(indent(taskState(thread.task, now, paint)))
  if (thread.replies > 0 && thread.last) {
    lines.push(indent(`${thread.replies} ${thread.replies === 1 ? 'reply' : 'replies'}, last by ${who(thread.last.by)} · ${paint.dim(span(now - Date.parse(thread.last.at)))}`))
  }
  return lines.join('\n')
}

export function taskRow(task: TaskListing, now: number, paint: Paint = PLAIN): string {
  const labels = Object.entries(task.labels)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ')
  const parts = [padded(paint.dim(`#${task.id}`), `#${task.id}`, 6), padded(paint.state(shownState(task)), shownState(task), 9), firstLine(task.text, 44)]
  if (labels) parts.push(labels)
  if (task.state === 'claimed' && task.claim) parts.push(`${who(task.claim.by)} · ${left(task.claim, now, paint)}`)
  if (task.state === 'waiting') parts.push(`needs ${task.needs.map((id) => paint.dim(`#${id}`)).join(' ')}`)
  if (task.state === 'blocked' && task.hold) parts.push(task.hold.kind)
  if (task.state === 'claimed' && task.verifying && task.check) parts.push(checkLine(task))
  if (task.state === 'failed' && task.failKind) parts.push(task.failKind)
  if (task.for) parts.push(`for ${task.for}`)
  if (task.untrusted) parts.push(untrustedText(task.untrusted))
  parts.push(`#${task.channel}`)
  return parts.join('  ')
}

export function eventLine(event: FeedEvent, now: number, paint: Paint = PLAIN): string {
  const where = event.thread !== null ? `#${event.thread}` : (event.channel ?? '')
  const mark = untrustedOf(event)
  const head = `${padded(paint.dim(String(event.seq)), String(event.seq), 6)}  ${event.type.padEnd(16)}  ${where.padEnd(6)}  ${who(event.by)} · ${paint.dim(span(now - Date.parse(event.at)))}${mark ? `  ${untrustedText(mark)}` : ''}`
  const data = event.data as Record<string, any>
  let detail = ''
  if (event.type === 'message.posted' || event.type === 'message.edited') detail = firstLine(String(data.text ?? ''), 70)
  else if (event.type === 'labels.changed') detail = [...Object.entries(data.set ?? {}).map(([k, v]) => `${k}=${v}`), ...((data.unset ?? []) as string[]).map((k) => `-${k}`)].join(' ')
  else if (event.type.startsWith('reaction.')) detail = `:${data.emoji}:`
  else if (event.type === 'task.completed') detail = firstLine(String(data.result ?? ''), 70)
  else if (event.type === 'task.failed' || event.type === 'task.blocked') detail = firstLine([data.kind, data.reason].filter(Boolean).join(': '), 70)
  return detail ? `${head}\n${indent(detail)}` : head
}

/**
 * A report as columns: one table by agent and, when any task had one, one by workflow. A cost is shown
 * only where an agent reported one; a task no agent was recorded for is `(none)`. A long name is never
 * cut, so two names alike are two rows: its row runs wider instead.
 */
export function reportText(report: Report): string {
  const day = report.since.slice(0, 10)
  const where = report.channel === null ? '' : ` in #${report.channel}`
  if (report.agents.length === 0) return `no tasks${where} since ${day}`
  const usd = (n: number | null) => (n === null ? '-' : `$${n.toFixed(2)}`)
  // The model column is there once a task in the report has a model: after the 80 columns the rest fit in.
  // A server from before models were recorded sends none.
  const withModels = [...report.agents, ...report.workflows].some((r) => r.models?.length)
  const head = (first: string) => `${first.padEnd(10)}  tasks  1st round  rounds  failed  failing  input  cost      per task${withModels ? '  model' : ''}`
  const row = (r: ReportRow) =>
    [
      (r.key ?? '(none)').padEnd(10),
      String(r.tasks).padStart(5),
      `${r.firstRound} ${Math.round((100 * r.firstRound) / r.tasks)}%`.padStart(9),
      r.rounds.toFixed(2).padStart(6),
      String(r.failed).padStart(6),
      String(r.failing).padStart(7),
      String(r.needsInput).padStart(5),
      (r.costed ? usd(r.cost) : '-').padEnd(8),
      ...(withModels ? [(r.costed ? usd(r.perTask) : '-').padEnd(8), r.models?.length ? r.models.join(', ') : '-'] : [r.costed ? usd(r.perTask) : '-']),
    ].join('  ')
  const lines = [`since ${day}${where}`, head('agent'), ...report.agents.map(row)]
  if (report.workflows.length) lines.push(head('workflow'), ...report.workflows.map(row))
  return lines.join('\n')
}


/**
 * Text for a terminal. What boards and platforms say can carry control characters, ESC among them, which
 * starts the sequences that clear the screen, move the cursor or retitle the window: each but tab and newline
 * shows as its picture (\u241b for ESC), a C1 control as \ufffd, and a Windows line end as a newline. `--json`
 * prints what the board said, as it said it. Follows `terminalText` in @vercel/board's `cli/format.ts`
 * (Apache-2.0, Copyright Vercel, Inc.).
 */
export const terminalText = (text: string): string =>
  // eslint-disable-next-line no-control-regex
  text.replace(/\r\n/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, (char) => {
    const code = char.charCodeAt(0)
    return code < 0x20 ? String.fromCharCode(0x2400 + code) : code === 0x7f ? '\u2421' : '\ufffd'
  })

/**
 * JSON for a terminal: `JSON.stringify` escapes C0 controls but writes DEL and C1 (CSI among them) as they are.
 * Each is written as its `\\u` escape, which a JSON string reads back as the same character; outside a string,
 * where valid JSON holds none, it shows as text.
 */
export const jsonText = (text: string): string =>
  // eslint-disable-next-line no-control-regex
  text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)

/** A platform sync found down, as `mu daemon status` and `mu doctor` say it. */
export const outageText = (outage: { times: number; since: string; until: string }): string =>
  `down since ${outage.since}, ${outage.times} ${outage.times === 1 ? 'failure' : 'failures'} in a row, asks again at ${outage.until}`
