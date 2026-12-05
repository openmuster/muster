import { Failure } from '../failure.ts'
import { keepSecret } from '../config/redact.ts'
import type { Board } from '../handle.ts'
import type { FeedEvent } from '../core/reads.ts'
import { BASE_ENV, ModelError, usageOf } from '../llm/anthropic.ts'
import { triageWake, type Decision } from '../llm/triage.ts'
import type { Batch, Watcher } from './watch.ts'

/** What a watcher's triage needs to call the model, read once when its host starts: the key and where to send it. */
export type Armed = Map<string, NodeJS.ProcessEnv>

/**
 * Reads each triaging watcher's key from the environment now, so a key that isn't set stops the host at
 * its start, named, and never turns into a triage that quietly wakes for everything.
 */
export function armTriage(watchers: readonly Watcher[], from: NodeJS.ProcessEnv = process.env): Armed {
  const armed: Armed = new Map()
  for (const watcher of watchers) {
    if (!watcher.triage) continue
    const key = from[watcher.triage.key]
    if (!key) throw new Failure('invalid_config', `${watcher.triage.key} isn't set, and watcher "${watcher.name}" triages with it.`, { hint: 'Set it where the host starts, or take "triage" off the watcher.' })
    keepSecret(key)
    armed.set(watcher.name, { [watcher.triage.key]: key, ...(from[BASE_ENV] ? { [BASE_ENV]: from[BASE_ENV] } : {}) })
  }
  return armed
}

/**
 * What a triage remembers between passes in this process: its answers by wake, and its spend today, read from
 * the board's `model.used` records when the day (or this process) starts, then added to as it calls.
 */
export type TriageState = { answers: Map<string, Said>; day: string; spent: number; capped: string }

/** Where a triage records what each call used, and reads back what it used today. */
export type UsageStore = Pick<NonNullable<Board['backend']['deliveries']>, 'used' | 'usedSince'>

export const triageState = (): TriageState => ({ answers: new Map(), day: '', spent: 0, capped: '' })

/** What the triage said about one wake: skip it, wake with this, or no answer (wake as if there were no triage). */
export type Said = { decision: Decision; model: string; usage: { input: number; output: number } } | null

/** The most answers kept: one per wake waiting to be tried again, so this is plenty. */
const KEPT = 1000

/** The events one run would stand for, as the watcher reads them. */
async function eventsOf(me: Board, watcher: Watcher, event: FeedEvent, seqs: number[], batch?: Batch): Promise<FeedEvent[]> {
  if (!batch) return [event]
  const wanted = new Set(seqs)
  const found: FeedEvent[] = []
  let after = batch.first - 1
  while (after < batch.last) {
    const page = await me.events({ after, through: batch.last, filter: watcher.tail, limit: 500 })
    for (const each of page.events) if (wanted.has(each.seq)) found.push(each)
    if (page.cursor <= after) break
    after = page.cursor
  }
  return found.length > 0 ? found : [event]
}

/**
 * Asks the model about one wake, once: an answer, or no answer, is kept for the wake, so a run that fails and is
 * tried again doesn't pay for the same question. Each call that says what it used is recorded on the board as a
 * `model.used` event, a skip, a wake or no answer alike. Past the day's cap, counted from those records, it asks
 * nothing. Never throws.
 */
export async function triageOnce(
  me: Board,
  store: UsageStore,
  watcher: Watcher,
  unit: { event: FeedEvent; key: FeedEvent; seqs: number[]; batch?: Batch },
  env: NodeJS.ProcessEnv,
  state: TriageState,
  now: number,
  halt: AbortSignal,
  log: (line: string) => void,
): Promise<Said> {
  const triage = watcher.triage!
  const id = `${unit.key.seq}:${unit.event.seq}`
  if (state.answers.has(id)) return state.answers.get(id)!
  const day = new Date(now).toISOString().slice(0, 10)
  if (state.day !== day) {
    // What this watcher used today, by the board's records: a host that restarts doesn't start the count again.
    const read = await store.usedSince({ name: watcher.name, since: `${day}T00:00:00.000Z` }).catch(() => null)
    state.day = day
    state.spent = read?.tokens ?? 0
  }
  const record = async (model: string, usage: { input: number; output: number }) => {
    state.spent += usage.input + usage.output
    await store.used({ name: watcher.name, seq: unit.key.seq, model, usage }).catch(() => {})
  }
  const keep = (said: Said) => {
    if (state.answers.size >= KEPT) state.answers.clear()
    state.answers.set(id, said)
    return said
  }
  if (triage.dailyTokens !== undefined && state.spent >= triage.dailyTokens) {
    if (state.capped !== day) log(`triage    ${watcher.name}  used ${state.spent} of its ${triage.dailyTokens} tokens today: waking without triage until tomorrow (UTC)`)
    state.capped = day
    return null
  }
  try {
    const events = await eventsOf(me, watcher, unit.event, unit.seqs, unit.batch)
    const options = { model: triage.model, instructions: triage.instructions, maxTokens: triage.maxTokens, maxInputTokens: triage.maxInputTokens, ...(triage.labels ? { labels: triage.labels } : {}) }
    const got = await triageWake(watcher.name, events, options, { env, keyEnv: triage.key, timeoutMs: triage.timeout, retries: 1, signal: halt })
    await record(got.model, got.usage)
    // A skip stands for every event in the wake: one the model didn't read, past the cap, wakes it.
    if (!got.answer.wake && got.leftOut > 0) {
      log(`triage    ${watcher.name}  at ${unit.key.seq}  said skip without reading the ${got.leftOut} oldest events, which didn't fit: waking without triage`)
      return keep(null)
    }
    const { wake, priority, label } = got.answer
    log(`triage    ${watcher.name}  at ${unit.key.seq}  ${wake ? 'wake' : 'skip'}  ${priority}${label ? `  ${label}` : ''}  ${got.usage.input} input and ${got.usage.output} output tokens`)
    return keep({ decision: got.answer, model: got.model, usage: got.usage })
  } catch (error) {
    const used = usageOf(error)
    if (used) await record(triage.model, used)
    if (halt.aborted) return null
    const kind = error instanceof ModelError ? error.kind : 'error'
    log(`triage    ${watcher.name}  at ${unit.key.seq}  no answer (${kind}: ${(error as Error).message}): waking without triage`)
    return keep(null)
  }
}

/** Forgets what was said about a wake once it is settled. */
export const settle = (state: TriageState, unit: { key: FeedEvent; event: FeedEvent }) => state.answers.delete(`${unit.key.seq}:${unit.event.seq}`)
