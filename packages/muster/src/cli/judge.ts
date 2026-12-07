// `mu judge`: a judge for a task's check (`--judge 'mu judge'`) that asks a model. It speaks the judge
// contract (runner/verify.ts): a judge input on stdin, one verdict line on stdout, with what the call used.
// Whatever goes wrong, a task never passes because of it: when the model couldn't be asked, it answers
// unavailable, and the runner holds the task; when the model answered but not with a verdict, it fails.
import { keepSecret, redact } from '../config/redact.ts'
import { misuse } from '../failure.ts'
import { ModelError, usageOf, type ModelErrorKind, type Usage } from '../llm/anthropic.ts'
import { JUDGE_MAX_INPUT_TOKENS, JUDGE_MAX_TOKENS, JUDGE_MODEL, judgeWithModel } from '../llm/judge.ts'
import type { Message } from '../model.ts'
import type { JudgeInput, JudgeVerdict } from '../runner/verify.ts'
import { duration, str, type Parsed, type Spec } from './args.ts'
import type { Io } from './context.ts'
import { openBoard, whereOf } from './open.ts'

export const JUDGE_SPEC: Spec = { value: ['model', 'max-tokens', 'max-input-tokens', 'criteria', 'key-env', 'timeout'] }

const isInt = (value: unknown) => Number.isInteger(value)

/** The judge input on stdin, or null when it isn't one this version reads. */
export function judgeInput(text: string): JudgeInput | null {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  const input = value as Partial<JudgeInput> | null
  if (!input || typeof input !== 'object' || input.version !== 1) return null
  const { task, check } = input
  if (!task || !isInt(task.id) || typeof task.channel !== 'string' || typeof task.text !== 'string' || !(task.result === null || typeof task.result === 'string')) return null
  if (!check || !isInt(check.attempt) || !isInt(check.attempts)) return null
  return input as JudgeInput
}

function count(flags: Parsed['flags'], name: string, fallback: number): number {
  const given = str(flags, name)
  if (given === undefined) return fallback
  if (!/^[1-9][0-9]*$/.test(given)) throw misuse('invalid_judge', `--${name} takes a whole number of tokens.`)
  return Number(given)
}

/**
 * The task's replies, read from the board the environment names, when it is the one the runner worked on:
 * the thread's root must be the task the input names, in the same channel, with the same text. A board that
 * can't be read, or isn't that one, gives no replies, and the judge goes on with the input alone.
 */
async function threadOf(io: Io, parsed: Parsed, input: JudgeInput): Promise<{ replies: Message[]; note?: string }> {
  const named = ['board', 'dir', 'url'].some((flag) => str(parsed.flags, flag) !== undefined)
  // A runner says which task it works on; a judge run by hand reads a board only when told which.
  if (!named && io.env.MUSTER_TASK !== String(input.task.id)) return { replies: [] }
  let team: ReturnType<typeof openBoard> | null = null
  try {
    team = openBoard(whereOf(parsed.flags, io.env))
    const thread = await team.readThread({ id: input.task.id })
    if (thread.message.channel !== input.task.channel || thread.message.text !== input.task.text) return { replies: [], note: `the board's #${input.task.id} isn't the task on stdin, so its thread was left out` }
    return { replies: thread.replies.filter((reply) => !reply.deleted) }
  } catch (error) {
    return { replies: [], note: `couldn't read the task's thread (${redact(error instanceof Error ? error.message : String(error))}), so it was left out` }
  } finally {
    team?.close()
  }
}

/**
 * The failures where the model ran and answered, but not with a verdict: those fail the check, as any answer
 * would. Every other kind means it never judged (no key, no network, the API down or refusing the request,
 * the input over the cap), and is answered unavailable, so the work isn't sent back for it.
 */
const ANSWERED: ReadonlySet<ModelErrorKind> = new Set(['declined', 'truncated', 'invalid_answer'])

const usageLine = (asked: string, model: string, usage: Usage) => `judge: ${asked}${model !== asked ? ` (answered by ${model})` : ''}, ${usage.input} input and ${usage.output} output tokens`

export async function judgeCommand(io: Io, parsed: Parsed): Promise<number> {
  if (parsed.positionals.length) throw misuse('invalid_judge', 'mu judge takes no arguments: it reads a judge input on stdin.', "Give it to a task as its check: mu tasks create <channel> <text> --judge 'mu judge'.")
  const model = str(parsed.flags, 'model') ?? JUDGE_MODEL
  const maxTokens = count(parsed.flags, 'max-tokens', JUDGE_MAX_TOKENS)
  const maxInputTokens = count(parsed.flags, 'max-input-tokens', JUDGE_MAX_INPUT_TOKENS)
  const timeout = str(parsed.flags, 'timeout')
  const criteria = str(parsed.flags, 'criteria')
  const keyEnv = str(parsed.flags, 'key-env')
  if (keyEnv !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(keyEnv)) throw misuse('invalid_judge', `--key-env takes the name of an environment variable, and "${keyEnv}" isn't one.`)
  const answer = (verdict: JudgeVerdict) => {
    io.out(JSON.stringify({ pass: verdict.pass, reason: redact(verdict.reason), ...(verdict.unavailable ? { unavailable: true } : {}), ...(verdict.usage ? { usage: verdict.usage } : {}) }))
    return 0
  }
  // The board token it may read the thread with is a secret too, whether or not the thread is read.
  keepSecret(io.env.MUSTER_TOKEN)
  const input = judgeInput(io.stdin())
  if (!input) return answer({ pass: false, unavailable: true, reason: 'judge error: stdin is not a judge input of version 1' })
  const { replies, note } = await threadOf(io, parsed, input)
  if (note) io.err(`judge: ${note}`)
  try {
    const judged = await judgeWithModel(
      input,
      replies,
      { model, maxTokens, maxInputTokens, ...(criteria ? { criteria } : {}) },
      { env: io.env, signal: io.stop, ...(keyEnv ? { keyEnv } : {}), ...(timeout !== undefined ? { timeoutMs: duration(timeout, 'timeout') * 1000 } : {}) },
    )
    io.err(usageLine(model, judged.model, judged.usage))
    if (judged.leftOut) io.err(`judge: the ${judged.leftOut} oldest ${judged.leftOut === 1 ? 'reply' : 'replies'} didn't fit in --max-input-tokens and were left out`)
    // Tokens only: muster keeps no price table, so it never guesses at dollars.
    return answer({ ...judged.answer, usage: { model: judged.model, ...judged.usage } })
  } catch (error) {
    if (!(error instanceof ModelError)) throw error
    const used = usageOf(error)
    if (used) io.err(usageLine(model, model, used))
    io.err(`judge: ${error.kind}: ${error.message}`)
    return answer({ pass: false, reason: `judge error: ${error.message}`, ...(ANSWERED.has(error.kind) ? {} : { unavailable: true }), ...(used ? { usage: { model, ...used } } : {}) })
  }
}
