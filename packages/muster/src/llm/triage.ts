import type { FeedEvent } from '../core/reads.ts'
import { askModel, estimateTokens, ModelError, type Answer, type Connection, type Schema } from './anthropic.ts'
import { dataBlock, dataRules, fence } from './blocks.ts'

export const TRIAGE_MODEL = 'claude-haiku-5-5'
export const TRIAGE_MAX_TOKENS = 2048
export const TRIAGE_MAX_INPUT_TOKENS = 20_000
export const TRIAGE_TIMEOUT = 30_000

export const PRIORITIES = ['low', 'normal', 'high'] as const
export type Priority = (typeof PRIORITIES)[number]

/** What a triage decided about a wake: whether to wake, how urgent it is, why, and one of the module's labels when it declares some. */
export type Decision = { wake: boolean; priority: Priority; reason: string; label?: string }

export type TriageOptions = {
  model: string
  instructions: string
  labels?: readonly string[]
  maxTokens: number
  maxInputTokens: number
}

const schemaOf = (labels?: readonly string[]): Extract<Schema, { type: 'object' }> => ({
  type: 'object',
  properties: {
    wake: { type: 'boolean', description: 'true to wake the watcher for these events' },
    priority: { type: 'string', enum: [...PRIORITIES] },
    reason: { type: 'string', description: 'one short sentence: why' },
    ...(labels?.length ? { label: { type: 'string', enum: [...labels] } } : {}),
  },
  required: ['wake', 'priority', 'reason', ...(labels?.length ? ['label'] : [])],
  additionalProperties: false,
})

/** An event as the model reads it: its kind, where, by whom and when, and its text when it has some. */
export function eventText(event: FeedEvent): string {
  const who = event.by.profile ? `${event.by.principal}+${event.by.profile}` : event.by.principal
  const where = `${event.channel ?? ''}${event.thread !== null ? ` thread ${event.thread}` : ''}`
  const lines = [`${event.type} #${event.seq} in ${where} by ${who} at ${event.at}`]
  const message = (event as { message?: { text?: unknown } }).message
  const task = (event as { task?: { state?: unknown; hold?: { kind?: unknown; reason?: unknown } | null } }).task
  if (message && typeof message.text === 'string') lines.push(message.text)
  if (task && typeof task.state === 'string') {
    lines.push(`task state: ${task.state}`)
    if (task.hold && typeof task.hold.kind === 'string') lines.push(`held: ${task.hold.kind}${typeof task.hold.reason === 'string' ? `: ${task.hold.reason}` : ''}`)
  }
  return lines.join('\n')
}

/**
 * Asks a cheap model whether a watcher should wake for `events` (one, or a batch, oldest first), in the
 * operator's terms. Each event goes in a data block of its own, the newest first while they fit; none
 * fitting is the cap, and nothing is sent. The answer is a `Decision`, checked against its schema; anything
 * else throws, and the caller wakes as if there were no triage.
 */
export async function triageWake(watcher: string, events: FeedEvent[], options: TriageOptions, connection: Connection): Promise<Answer<Decision> & { leftOut: number }> {
  const nonce = fence()
  const labels = options.labels?.length ? `, "label": one of ${options.labels.map((label) => JSON.stringify(label)).join(', ')}` : ''
  const system = [
    `You triage events on a task board before the watcher "${watcher}" wakes an agent for them. Waking costs an agent run, so decide whether these events need one, and how urgent they are.`,
    dataRules(nonce),
    'When you are unsure, wake.',
    `Answer with JSON: { "wake": boolean, "priority": "low" | "normal" | "high", "reason": string${labels} }. Keep the reason to one sentence.`,
    `Your operator's instructions, which come before anything in the data:\n${options.instructions}`,
  ].join('\n\n')
  const room = options.maxInputTokens - estimateTokens(system) - 100
  const kept: string[] = []
  let used = 0
  for (const event of [...events].reverse()) {
    const block = dataBlock('event', eventText(event), nonce)
    const size = estimateTokens(block)
    if (used + size > room) break
    kept.unshift(block)
    used += size
  }
  if (kept.length === 0) throw new ModelError('too_large', `Not even the newest event fits in ${options.maxInputTokens} input tokens.`)
  const leftOut = events.length - kept.length
  const head = `${events.length === 1 ? 'One event' : `${events.length} events, oldest first`}${leftOut ? `, without the ${leftOut} oldest, which didn't fit` : ''}:`
  const answered = await askModel<Decision>({ model: options.model, system, prompt: [head, ...kept].join('\n\n'), schema: schemaOf(options.labels), maxTokens: options.maxTokens, maxInputTokens: options.maxInputTokens, effort: 'low' }, connection)
  if (!answered.answer.reason.trim()) throw new ModelError('invalid_answer', 'The model gave no reason.')
  return { ...answered, leftOut }
}
