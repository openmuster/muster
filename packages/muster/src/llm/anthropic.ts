// The one place muster calls a model itself, over the Claude Messages API, with `fetch` and nothing else.
// It is off unless an operator turns on a feature that uses it (`mu judge`, a watcher's triage), and reads
// its key from the environment by name. This file is the adapter that names the vendor's variables, as
// runner/agents.ts does for agent CLIs (AGENTS.md, "No favourite agent").
import { keepSecret, redact } from '../config/redact.ts'

/** Where the key is read from unless the operator names another variable. */
export const KEY_ENV = 'ANTHROPIC_API_KEY'
/** Where a test or a proxy points the calls instead: https, or this machine. */
export const BASE_ENV = 'ANTHROPIC_BASE_URL'
const BASE_DEFAULT = 'https://api.anthropic.com'
const API_VERSION = '2026-10-21'
/** Models that take server-side fallback on a refusal, in its `default` form. */
const FALLBACK_MODELS = new Set(['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-opus-5', 'claude-fable-5-1', 'claude-fable-5-2'])
const FALLBACK_BETA = 'server-side-fallback-2026-07-01'

/** Why a call gave no answer. Each one is a failure the caller turns into its own safe outcome. */
export type ModelErrorKind =
  | 'no_key' // the variable that holds the key isn't set
  | 'bad_url' // the base URL isn't https or this machine
  | 'too_large' // the input is over the per-call cap: nothing was sent
  | 'timeout' // no answer within the timeout
  | 'network' // couldn't reach the API, after retries
  | 'rate_limited' // 429, after retries
  | 'unavailable' // 5xx or overloaded, after retries
  | 'rejected' // any other HTTP error: a bad key, a bad request, a model that doesn't exist
  | 'declined' // the model refused
  | 'truncated' // the answer ran past max_tokens
  | 'invalid_answer' // the answer isn't JSON that fits the schema
  | 'stopped' // the caller stopped it

export class ModelError extends Error {
  readonly kind: ModelErrorKind
  constructor(kind: ModelErrorKind, message: string) {
    super(redact(message))
    this.kind = kind
    this.name = 'ModelError'
  }
}

/** A JSON schema of the subset structured outputs takes: objects with every key required and no others. */
export type Schema =
  | { type: 'object'; properties: Record<string, Schema>; required: string[]; additionalProperties: false; description?: string }
  | { type: 'string'; enum?: string[]; description?: string }
  | { type: 'boolean'; description?: string }

/** Whether `value` is exactly what `schema` describes: no key missing, none extra, every type and enum right. */
export function fits(schema: Schema, value: unknown): boolean {
  switch (schema.type) {
    case 'boolean':
      return typeof value === 'boolean'
    case 'string':
      return typeof value === 'string' && (schema.enum === undefined || schema.enum.includes(value))
    case 'object': {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
      const keys = Object.keys(value)
      if (keys.some((key) => !Object.hasOwn(schema.properties, key))) return false
      return schema.required.every((key) => Object.hasOwn(value, key)) && keys.every((key) => fits(schema.properties[key]!, (value as Record<string, unknown>)[key]))
    }
  }
}

export type Usage = { input: number; output: number }

export type Ask = {
  model: string
  /** The operator's instructions: never anything a task, a thread or an agent wrote. */
  system: string
  /** The user turn: operator text and the untrusted data, each piece already in its block (`dataBlock`). */
  prompt: string
  schema: Extract<Schema, { type: 'object' }>
  maxTokens: number
  /** The most input tokens one call may send, estimated before it is sent: over it, nothing is sent. */
  maxInputTokens: number
  effort?: 'low' | 'medium' | 'high'
}

export type Connection = {
  env: NodeJS.ProcessEnv
  /** The variable that holds the key. Default `ANTHROPIC_API_KEY`. */
  keyEnv?: string
  /** How long one try may take. Default 120 seconds. */
  timeoutMs?: number
  /** How many times a 429, a 5xx or a dropped connection is tried again. Default 2. */
  retries?: number
  signal?: AbortSignal
  fetch?: typeof fetch
  sleep?: (ms: number) => Promise<void>
}

export type Answer<T> = { answer: T; usage: Usage; model: string }

/**
 * Input tokens as an estimate made before sending: a UTF-8 byte in three. English runs about four
 * characters a token and CJK one, three bytes each, so this errs high for the first and about right for
 * the second. It is what the per-call cap is held to; the API's own count is what is reported after.
 */
export const estimateTokens = (text: string) => Math.ceil(Buffer.byteLength(text, 'utf8') / 3)

/** The key, from the variable named, remembered as a secret so nothing muster writes repeats it. */
export function keyFrom(env: NodeJS.ProcessEnv, name = KEY_ENV): string {
  const key = env[name]
  if (!key) throw new ModelError('no_key', `${name} isn't set, so there is no key to call the model with.`)
  keepSecret(key)
  return key
}

function baseUrl(env: NodeJS.ProcessEnv): string {
  const given = env[BASE_ENV] || BASE_DEFAULT
  let url: URL
  try {
    url = new URL(given)
  } catch {
    throw new ModelError('bad_url', `${BASE_ENV} isn't a URL.`)
  }
  // The key goes in a header: never in the clear, but to this machine.
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) throw new ModelError('bad_url', `${BASE_ENV} is ${url.protocol}//${url.host}: the key goes over https, or to this machine.`)
  return url.href.replace(/\/+$/, '')
}

const RETRY_AFTER_MAX_MS = 30_000

/** How long to wait before try `attempt` (1, 2, ...): what the API asked for, or 1s, 2s, 4s. */
function backoff(attempt: number, retryAfter: string | null): number {
  const asked = retryAfter === null ? NaN : Number(retryAfter)
  if (Number.isFinite(asked) && asked >= 0) return Math.min(asked * 1000, RETRY_AFTER_MAX_MS)
  return Math.min(1000 * 2 ** (attempt - 1), RETRY_AFTER_MAX_MS)
}

const realSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    signal?.addEventListener('abort', done)
  })

type ApiMessage = {
  model?: unknown
  stop_reason?: unknown
  stop_details?: { category?: unknown } | null
  content?: unknown
  usage?: { input_tokens?: unknown; output_tokens?: unknown }
}

/**
 * One question to the model, answered as JSON that fits `ask.schema`, or a `ModelError` saying why not.
 * The request is the Messages API's: no sampling settings and no forced tool, so any current model takes
 * it, and structured output for the answer, which is checked again here before it is believed. A 429, a
 * 5xx and a dropped connection are tried again with backoff; a timeout is not, so a caller's own limit
 * holds. The system prompt and the prompt have every secret this process knows cut out before they
 * are sent.
 */
export async function askModel<T>(ask: Ask, connection: Connection): Promise<Answer<T>> {
  const key = keyFrom(connection.env, connection.keyEnv)
  const base = baseUrl(connection.env)
  const estimated = estimateTokens(ask.system) + estimateTokens(ask.prompt)
  if (estimated > ask.maxInputTokens) throw new ModelError('too_large', `the input is about ${estimated} tokens, over the cap of ${ask.maxInputTokens} a call may send: nothing was sent.`)
  const fallback = FALLBACK_MODELS.has(ask.model)
  // Each piece is redacted as text, before JSON escapes anything a secret might contain.
  const body = JSON.stringify({
    model: ask.model,
    max_tokens: ask.maxTokens,
    system: redact(ask.system),
    messages: [{ role: 'user', content: redact(ask.prompt) }],
    output_config: { format: { type: 'json_schema', schema: ask.schema }, ...(ask.effort ? { effort: ask.effort } : {}) },
    ...(fallback ? { fallbacks: 'default' } : {}),
  })
  const headers: Record<string, string> = { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': API_VERSION, ...(fallback ? { 'anthropic-beta': FALLBACK_BETA } : {}) }
  const send = connection.fetch ?? fetch
  const sleep = connection.sleep ?? ((ms: number) => realSleep(ms, connection.signal))
  const retries = connection.retries ?? 2
  const timeoutMs = connection.timeoutMs ?? 120_000
  for (let attempt = 0; ; attempt++) {
    if (connection.signal?.aborted) throw new ModelError('stopped', 'stopped before the model answered.')
    const timer = new AbortController()
    const timeout = setTimeout(() => timer.abort(), timeoutMs)
    const signal = connection.signal ? AbortSignal.any([timer.signal, connection.signal]) : timer.signal
    let response: Response
    let text: string
    try {
      response = await send(`${base}/v1/messages`, { method: 'POST', headers, body, signal })
      text = await response.text()
    } catch (error) {
      if (connection.signal?.aborted) throw new ModelError('stopped', 'stopped before the model answered.')
      if (timer.signal.aborted) throw new ModelError('timeout', `the model didn't answer within ${Math.round(timeoutMs / 1000)}s.`)
      if (attempt < retries) {
        await sleep(backoff(attempt + 1, null))
        continue
      }
      throw new ModelError('network', `couldn't reach the model: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      clearTimeout(timeout)
    }
    if (response.status === 429 || response.status >= 500) {
      if (attempt < retries) {
        await sleep(backoff(attempt + 1, response.headers.get('retry-after')))
        continue
      }
      const kind = response.status === 429 ? 'rate_limited' : 'unavailable'
      throw new ModelError(kind, `the model API answered ${response.status} ${apiMessage(text)} after ${retries + 1} tries.`.replace(/ +/g, ' '))
    }
    if (!response.ok) throw new ModelError('rejected', `the model API answered ${response.status} ${apiMessage(text)}`.trim())
    return parseAnswer<T>(text, ask)
  }
}

/** The API's own words for an error, when it gave some. */
function apiMessage(text: string): string {
  try {
    const message = (JSON.parse(text) as { error?: { message?: unknown } }).error?.message
    return typeof message === 'string' ? `(${message.slice(0, 300)})` : ''
  } catch {
    return ''
  }
}

function parseAnswer<T>(text: string, ask: Ask): Answer<T> {
  let message: ApiMessage
  try {
    message = JSON.parse(text) as ApiMessage
  } catch {
    throw new ModelError('invalid_answer', "the model API's answer isn't JSON.")
  }
  const count = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0)
  const usage = { input: count(message.usage?.input_tokens), output: count(message.usage?.output_tokens) }
  const model = typeof message.model === 'string' ? message.model : ask.model
  // How it stopped comes before what it said: a refusal or a cut-off answer may not fit the schema.
  if (message.stop_reason === 'refusal') {
    const category = message.stop_details?.category
    throw Object.assign(new ModelError('declined', `the model declined to answer${typeof category === 'string' ? ` (${category})` : ''}.`), { usage })
  }
  if (message.stop_reason === 'max_tokens') throw Object.assign(new ModelError('truncated', `the answer ran past max tokens (${ask.maxTokens}).`), { usage })
  const all = Array.isArray(message.content) ? (message.content as { type?: unknown; text?: unknown }[]) : []
  // A model that declined mid-answer and handed over to a fallback: only what came after the hand-over is the answer.
  const blocks = all.slice(all.findLastIndex((block) => block?.type === 'fallback') + 1)
  // Thinking comes first on current models: only text blocks are the answer.
  const said = blocks.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text as string).join('')
  let answer: unknown
  try {
    answer = JSON.parse(said)
  } catch {
    throw Object.assign(new ModelError('invalid_answer', "the model's answer isn't JSON."), { usage })
  }
  if (!fits(ask.schema, answer)) throw Object.assign(new ModelError('invalid_answer', "the model's answer doesn't fit the schema."), { usage })
  return { answer: answer as T, usage, model }
}

/** The tokens a failed call still used, when the API said. */
export const usageOf = (error: unknown): Usage | null => (error instanceof ModelError && 'usage' in error ? (error as ModelError & { usage: Usage }).usage : null)
