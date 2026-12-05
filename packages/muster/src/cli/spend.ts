import { randomBytes } from 'node:crypto'
import { Failure } from '../failure.ts'
import type { Board } from '../handle.ts'

/** What one run of an agent on a task spent: the dollars it reported, when it did, and its tokens. */
export type Spend = { cost?: number; tokens?: number }

/** Answers after which a write may have landed or not: sent again under its key, it lands once. */
const UNSURE = new Set(['network_error', 'busy', 'bad_answer', 'internal'])
const TRIES = 8

/** A spend label's value as a number: one that isn't a non-negative number counts as nothing. */
const amount = (value: string | undefined) => {
  const parsed = Number(value)
  return value !== undefined && Number.isFinite(parsed) && parsed >= 0 ? parsed : 0
}

/**
 * Adds what a run spent to its task's `cost` and `tokens` labels, so they hold what every run of the task
 * spent, and the budgets that sum `cost` see all of it. The labels are written back only if nobody changed
 * them since they were read, and read again if somebody did. The write goes under a key of its own, so one
 * sent again after its answer was lost is counted once. A run that gave no dollar figure leaves `cost` alone.
 */
export async function addSpend(team: Board, id: number, spend: Spend, options: { key?: string } = {}): Promise<void> {
  const names = (['cost', 'tokens'] as const).filter((name) => spend[name] !== undefined)
  if (names.length === 0) return
  const key = options.key ?? `spend-${randomBytes(12).toString('base64url')}`
  for (let tried = 1; ; tried++) {
    const labels = (await team.readThread({ id })).message.labels
    const set: Record<string, string> = {}
    if (spend.cost !== undefined) set.cost = (amount(labels.cost) + spend.cost).toFixed(4)
    if (spend.tokens !== undefined) set.tokens = String(Math.round(amount(labels.tokens) + spend.tokens))
    const had = names.filter((name) => labels[name] !== undefined)
    const unset = names.filter((name) => labels[name] === undefined)
    try {
      await team.label({
        id,
        set,
        ...(had.length ? { if: Object.fromEntries(had.map((name) => [name, labels[name]!])) } : {}),
        ...(unset.length ? { ifUnset: unset } : {}),
        idempotencyKey: key,
        idempotencyMatch: 'shape',
      })
      return
    } catch (error) {
      if (tried >= TRIES || !(error instanceof Failure && (error.reason === 'label_conflict' || UNSURE.has(error.reason)))) throw error
    }
  }
}
