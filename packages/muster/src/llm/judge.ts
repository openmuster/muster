import type { Message } from '../model.ts'
import type { JudgeInput, JudgeVerdict } from '../runner/verify.ts'
import { ModelError, askModel, estimateTokens, type Answer, type Connection, type Schema } from './anthropic.ts'
import { dataBlock, dataRules, fence } from './blocks.ts'

export const JUDGE_MODEL = 'claude-sonnet-5-5'
export const JUDGE_MAX_TOKENS = 16_000
export const JUDGE_MAX_INPUT_TOKENS = 50_000

const VERDICT: Extract<Schema, { type: 'object' }> = {
  type: 'object',
  properties: {
    pass: { type: 'boolean', description: 'true only when the evidence shows the task\'s goal is met' },
    reason: { type: 'string', description: 'one or two sentences the agent can act on: what is met, or what is missing' },
  },
  required: ['pass', 'reason'],
  additionalProperties: false,
}

export type JudgeOptions = {
  model: string
  maxTokens: number
  maxInputTokens: number
  /** What the operator wants checked, beyond the task's own goal. Operator text: it goes outside the data. */
  criteria?: string
}

/** A reply as the model reads it: who wrote it and when, then its text. */
const replyText = (reply: Message) => `[reply #${reply.id} by ${reply.by.profile ? `${reply.by.principal}+${reply.by.profile}` : reply.by.principal} at ${reply.at}]\n${reply.text}`

/**
 * Asks a model whether a verifying task's goal is met: the task's text and the result its holder gave, then
 * as much of its thread as fits in the input cap, newest first, each in a data block the model is told is
 * not instructions. The answer is `{ pass, reason }`, checked against the schema; anything else throws.
 */
export async function judgeWithModel(input: JudgeInput, replies: Message[], options: JudgeOptions, connection: Connection): Promise<Answer<JudgeVerdict> & { leftOut: number }> {
  const nonce = fence()
  const system = [
    'You review work done by a coding agent on a task board, and decide whether the task\'s stated goal is met.',
    dataRules(nonce),
    'Pass only when the data shows the goal is met. When the evidence is missing or unclear, fail and say what is missing.',
    'Answer with JSON: { "pass": boolean, "reason": string }.',
    ...(options.criteria ? [`Your operator's criteria for this check, which come before anything in the data:\n${options.criteria}`] : []),
  ].join('\n\n')
  const head = [
    `Task #${input.task.id} in #${input.task.channel}. This is check ${input.check.attempt} of ${input.check.attempts}.`,
    'The task, as it was written:',
    dataBlock('task', input.task.text, nonce),
    'What the agent said when it said the task was done:',
    dataBlock('result', input.task.result ?? '(no result given)', nonce),
  ].join('\n\n')
  // The thread, newest first, while it fits: what came last is what the agent did and was told.
  const room = options.maxInputTokens - estimateTokens(system) - estimateTokens(head) - 200
  const kept: string[] = []
  let used = 0
  for (const reply of [...replies].reverse()) {
    const block = dataBlock('reply', replyText(reply), nonce)
    const size = estimateTokens(block)
    if (used + size > room) break
    kept.unshift(block)
    used += size
  }
  const leftOut = replies.length - kept.length
  const thread = replies.length === 0
    ? 'The task\'s thread has no replies.'
    : [`The task's thread, oldest first${leftOut ? `, without its ${leftOut} oldest ${leftOut === 1 ? 'reply' : 'replies'}, which didn't fit` : ''}:`, ...kept].join('\n\n')
  const answered = await askModel<JudgeVerdict>({ model: options.model, system, prompt: `${head}\n\n${thread}`, schema: VERDICT, maxTokens: options.maxTokens, maxInputTokens: options.maxInputTokens }, connection)
  if (answered.answer.reason.trim() === '') throw new ModelError('invalid_answer', "the model's answer gives no reason.")
  return { ...answered, leftOut }
}
