import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { isEnv, nameOf, type Env } from '../config/env.ts'
import { keepSecret } from '../config/redact.ts'
import { Failure, misuse } from '../failure.ts'
import { channelPath, labelKey, LIMITS } from '../model.ts'

/**
 * An inbound webhook, as a board module declares it: a URL on `mu serve` that another system POSTs to, and
 * what the board writes when it does. Like an outgoing hook it is the owner's code, never read from a board,
 * and what it writes is fixed by it: the channel, whether it is a message or a task, and which fields of the
 * payload go where. The payload gives text, never a channel, a label key or anything to run.
 */
export type InboundOptions = {
  /** The environment variable that holds the shared secret: `env('ALERTS_SECRET')`. Read when the board starts. */
  secret: Env
  /** Where it writes. One channel, by its full name. */
  channel: string
  /** What a delivery makes: a message (the default) or a task. */
  creates?: 'message' | 'task'
  /** A task it makes is held, as `inbound`, until someone unblocks it. `ready: true` makes it claimable at once. */
  ready?: boolean
  /** Which fields of the payload go where, each a path of keys and list positions: `alert.name`, `alerts.0.id`. */
  map: { title: string; body?: string; labels?: Record<string, string> }
  /** How a sender proves it holds the secret: an HMAC-SHA256 signature (the default), or the secret as a bearer token. */
  auth?: 'signature' | 'bearer'
  /**
   * Whether a signed delivery must carry `muster-timestamp`. Default: `required`, so a recorded request can't be
   * sent again later. `optional` is weaker: it is for a sender that can't say when it sent, and is checked when sent.
   */
  timestamp?: 'optional' | 'required'
  /**
   * Whether a delivery must carry `muster-delivery`, the ID a retry is told apart by. Default: `required`. `optional`
   * is weaker: a delivery without one is written each time it is sent.
   */
  delivery?: 'optional' | 'required'
  /** How many seconds a timestamp may be from the board's clock. Default 300. */
  window?: number
}

/** An inbound webhook as `board()` checked it, with its secret by the name of its variable. */
export type InboundWebhook = {
  name: string
  secret: string
  channel: string
  creates: 'message' | 'task'
  ready: boolean
  map: { title: string; body: string | null; labels: Record<string, string> }
  auth: 'signature' | 'bearer'
  timestamp: 'optional' | 'required'
  delivery: 'optional' | 'required'
  window: number
}

/** Where a module's inbound webhooks are, as their errors say. */
const IN_CODE = 'board({ inbound })'
/** The most a delivery's body may be: read before anything says who sent it, so it is held well under what a token's request gets. */
export const INBOUND_MAX = 256 * 1024
/** The fewest characters an inbound webhook's secret may have: `mu serve` refuses a shorter one. */
export const MIN_SECRET = 16
// No "." in a name, a delivery ID or a time: "." joins the parts of what is signed, so each part has one reading.
const NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/
const DELIVERY = /^[A-Za-z0-9_-]{1,128}$/
const TIMESTAMP = /^\d{1,12}$/
const PATH = /^[^.\s]{1,64}(\.[^.\s]{1,64}){0,15}$/
const KEYS = new Set(['secret', 'channel', 'creates', 'ready', 'map', 'auth', 'timestamp', 'delivery', 'window'])
const MAP_KEYS = new Set(['title', 'body', 'labels'])
/** The label every message it writes carries, with the webhook's name: set by the board, after the mapped ones. */
const SOURCE = 'source'

/**
 * Checks the inbound webhooks given to `board()` when it is called, so a bad one is the module's mistake,
 * said once with its name. `taken` is every other name the module gives: one name is one thing. `secrets` is
 * the variables its outgoing hooks sign with: a secret signs for one webhook, so a request signed for one
 * can't be sent to another.
 */
export function checkInbound(inbound: unknown, taken: ReadonlySet<string>, secrets: ReadonlySet<string> = new Set()): InboundWebhook[] {
  if (inbound === undefined) return []
  const fail = (why: string) => new Failure('invalid_inbound', why, { exit: 2 })
  if (inbound === null || typeof inbound !== 'object' || Array.isArray(inbound)) throw fail("`inbound` is an object of webhooks by name: { alerts: { secret: env('NAME'), channel, map: { title } } }.")
  const used = new Map([...secrets].map((secret) => [secret, 'an outgoing hook']))
  return Object.entries(inbound).map(([name, entry]: [string, unknown]) => {
    if (!NAME.test(name)) throw fail(`"${name}" in ${IN_CODE} isn't a webhook name: lowercase letters, numbers, "_" and "-", up to 64, starting with a letter or number.`)
    if (taken.has(name)) throw fail(`"${name}" in ${IN_CODE} is also the name of a watcher, a hook or a sync. Rename one: a name is one thing.`)
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) throw fail(`Webhook "${name}" in ${IN_CODE} is not an object: { secret, channel, map }.`)
    const given = entry as Record<string, unknown>
    for (const key of Object.keys(given)) if (!KEYS.has(key)) throw fail(`Webhook "${name}" in ${IN_CODE} has "${key}", which it doesn't take. It takes ${[...KEYS].join(', ')}.`)
    if (!isEnv(given.secret)) throw fail(`"secret" of webhook "${name}" in ${IN_CODE} names an environment variable with env(): secret: env('NAME'). The secret itself is never in the module.`)
    const secret = nameOf(given.secret)
    const other = used.get(secret)
    if (other) throw fail(`Webhook "${name}" in ${IN_CODE} signs with ${secret}, which ${other} uses too. Give each its own secret, so what is signed for one is refused by the other.`)
    used.set(secret, `webhook "${name}"`)
    if (typeof given.channel !== 'string' || given.channel.endsWith('/')) throw fail(`Webhook "${name}" in ${IN_CODE} needs a "channel": one channel by its full name, such as "ops/alerts".`)
    let channel: string
    try {
      channel = channelPath(given.channel)
    } catch {
      throw fail(`"${given.channel}" of webhook "${name}" in ${IN_CODE} isn't a channel name.`)
    }
    const creates = given.creates ?? 'message'
    if (creates !== 'message' && creates !== 'task') throw fail(`"creates" of webhook "${name}" in ${IN_CODE} is "message" or "task".`)
    if (given.ready !== undefined && (typeof given.ready !== 'boolean' || creates !== 'task')) throw fail(`"ready" of webhook "${name}" in ${IN_CODE} is true or false, and only for creates: 'task'.`)
    const auth = given.auth ?? 'signature'
    if (auth !== 'signature' && auth !== 'bearer') throw fail(`"auth" of webhook "${name}" in ${IN_CODE} is "signature" or "bearer".`)
    const timestamp = given.timestamp ?? (auth === 'bearer' ? 'optional' : 'required')
    if (timestamp !== 'optional' && timestamp !== 'required') throw fail(`"timestamp" of webhook "${name}" in ${IN_CODE} is "optional" or "required".`)
    const delivery = given.delivery ?? 'required'
    if (delivery !== 'optional' && delivery !== 'required') throw fail(`"delivery" of webhook "${name}" in ${IN_CODE} is "optional" or "required".`)
    // A bearer secret signs nothing, so a timestamp beside it proves nothing: anyone who saw a request can send it with a new one.
    if (auth === 'bearer' && (given.timestamp !== undefined || given.window !== undefined)) throw fail(`Webhook "${name}" in ${IN_CODE} takes a bearer secret, which signs no timestamp: "timestamp" and "window" go with auth: 'signature'.`)
    const window = given.window ?? 300
    if (typeof window !== 'number' || !Number.isInteger(window) || window < 1 || window > 86_400) throw fail(`"window" of webhook "${name}" in ${IN_CODE} is a whole number of seconds from 1 to 86400.`)
    return { name, secret, channel, creates, ready: given.ready === true, map: checkMap(name, given.map, fail), auth, timestamp, delivery, window }
  })
}

function checkMap(name: string, map: unknown, fail: (why: string) => Failure): InboundWebhook['map'] {
  const where = `"map" of webhook "${name}" in ${IN_CODE}`
  if (map === null || typeof map !== 'object' || Array.isArray(map)) throw fail(`Webhook "${name}" in ${IN_CODE} needs a "map": { title: 'path.to.title' }.`)
  const given = map as Record<string, unknown>
  for (const key of Object.keys(given)) if (!MAP_KEYS.has(key)) throw fail(`${where} has "${key}": it takes title, body and labels.`)
  const path = (value: unknown, what: string) => {
    if (typeof value !== 'string' || !PATH.test(value)) throw fail(`${where} gives ${what} as ${JSON.stringify(value)}: a path is keys and list positions joined by ".", such as "alert.name" or "alerts.0.id".`)
    return value
  }
  const labels: Record<string, string> = {}
  if (given.labels !== undefined) {
    if (given.labels === null || typeof given.labels !== 'object' || Array.isArray(given.labels)) throw fail(`"labels" in ${where} is an object of label keys to paths: { severity: 'alert.severity' }.`)
    for (const [key, value] of Object.entries(given.labels)) {
      try {
        labelKey(key)
      } catch {
        throw fail(`"${key}" in the labels of ${where} isn't a label key you can set: lowercase letters, numbers, ".", "_" and "-", not under "board.".`)
      }
      if (key === SOURCE) throw fail(`${where} maps "${SOURCE}", which the board sets to the webhook's name.`)
      labels[key] = path(value, `the label "${key}"`)
    }
    if (Object.keys(labels).length >= LIMITS.labels) throw fail(`${where} maps ${Object.keys(labels).length} labels: a message carries at most ${LIMITS.labels}, one of them "${SOURCE}".`)
  }
  return { title: path(given.title, 'the title'), body: given.body === undefined ? null : path(given.body, 'the body'), labels }
}

/** An inbound webhook with its secret read from the environment: what the server checks a delivery with. */
export type ArmedInbound = InboundWebhook & { key: Buffer }

/**
 * Reads every inbound webhook's secret. One that is missing or short is a config error: the board takes nothing it
 * can't check. So is one value under two variables, an inbound webhook's or an outgoing hook's (`outgoing`, by
 * variable): a secret signs for one webhook only. The error names variables, never a value.
 */
export function armInbound(hooks: readonly InboundWebhook[], env: NodeJS.ProcessEnv = process.env, outgoing: readonly string[] = []): ArmedInbound[] {
  const seen = new Map<string, string>()
  for (const name of outgoing) {
    const value = env[name]
    if (value) seen.set(value, `${name}, an outgoing hook's secret`)
  }
  return hooks.map((hook) => {
    const key = env[hook.secret]
    if (!key) throw new Failure('invalid_config', `${hook.secret} isn't set, and inbound webhook "${hook.name}" in ${IN_CODE} checks deliveries with it.`)
    if (Buffer.byteLength(key) < MIN_SECRET) throw new Failure('invalid_config', `${hook.secret} is too short: inbound webhook "${hook.name}" needs a secret of ${MIN_SECRET} characters or more.`)
    const other = seen.get(key)
    if (other) throw new Failure('invalid_config', `${hook.secret} holds the same value as ${other}: inbound webhook "${hook.name}" in ${IN_CODE} needs a secret of its own.`)
    seen.set(key, `${hook.secret}, inbound webhook "${hook.name}"'s secret`)
    keepSecret(key)
    return { ...hook, key: Buffer.from(key) }
  })
}

/** Whether a name is one a webhook could have: only such a name is ever written to the owner's log. */
export const isInboundName = (name: string) => NAME.test(name)

/**
 * What a delivery to a name the module doesn't declare is checked against: a webhook with a key nobody holds, so
 * the board does the same work for that name as for one it has, and refuses it the same way.
 */
export const decoyInbound = (key: Buffer): ArmedInbound => ({
  name: 'undeclared',
  secret: '',
  channel: '',
  creates: 'message',
  ready: false,
  map: { title: '', body: null, labels: {} },
  auth: 'signature',
  timestamp: 'required',
  delivery: 'required',
  window: 300,
  key,
})

/**
 * Checks the shape of a delivery's ID and time before its signature is: each is a part of what is signed, and
 * must not contain the "." that joins the parts. A bad one is refused as the sender's mistake, before any secret is used.
 */
export function checkHeaders(headers: Readonly<Record<string, string | string[] | undefined>>): void {
  const delivery = header(headers, 'muster-delivery')
  if (delivery !== undefined && delivery !== '' && !DELIVERY.test(delivery)) throw misuse('invalid_delivery', 'muster-delivery is 1 to 128 letters, digits, "_" and "-".')
  const timestamp = header(headers, 'muster-timestamp')
  if (timestamp !== undefined && !TIMESTAMP.test(timestamp)) throw misuse('invalid_timestamp', 'muster-timestamp is the time in whole seconds since 1970, in digits.')
}

/**
 * The signature a sender sends: HMAC-SHA256, in hex, over what it is for (`muster-inbound.v1` and the webhook's
 * name), the delivery's ID, its time and the exact bytes of the body, an ID or time not sent being empty. Naming
 * the webhook means a request signed for one is refused by every other, and by nothing else muster checks.
 */
const inboundSignature = (key: Buffer | string, name: string, delivery: string, timestamp: string, body: Buffer) =>
  createHmac('sha256', key).update(`muster-inbound.v1.${name}.${delivery}.${timestamp}.`).update(body).digest('hex')

const header = (headers: Readonly<Record<string, string | string[] | undefined>>, name: string) => {
  const value = headers[name]
  return Array.isArray(value) ? value[0] : value
}

/** Equal in time that doesn't depend on where they differ. Both sides are hashed first, so their lengths match. */
const same = (given: Buffer, wanted: Buffer) => timingSafeEqual(createHash('sha256').update(given).digest(), createHash('sha256').update(wanted).digest())

/**
 * Whether a delivery proves it holds the webhook's secret, and was sent recently enough when it says when:
 * null when it does, and otherwise why not, which is for the owner's log and never the sender's answer.
 * The signature and the bearer secret are both computed and compared before anything is decided, whatever the
 * webhook takes and whatever the request left out, so how long a refusal takes says nothing of either.
 */
export function refusal(hook: ArmedInbound, headers: Readonly<Record<string, string | string[] | undefined>>, body: Buffer, now: number): string | null {
  const delivery = header(headers, 'muster-delivery') ?? ''
  const timestamp = header(headers, 'muster-timestamp')
  const signature = header(headers, 'muster-signature')
  const bearer = header(headers, 'authorization')
  const wanted = Buffer.from(`v1=${inboundSignature(hook.key, hook.name, delivery, timestamp ?? '', body)}`)
  const signs = same(Buffer.from((signature ?? '').trim()), wanted)
  const holds = same(Buffer.from(bearer?.startsWith('Bearer ') ? bearer.slice(7) : ''), hook.key)
  if (delivery === '' && hook.delivery === 'required') return 'no muster-delivery, which this webhook requires'
  if (hook.auth === 'bearer') {
    if (!bearer?.startsWith('Bearer ')) return 'no bearer secret'
    return holds ? null : 'the bearer secret is not this webhook\'s'
  }
  if (signature === undefined) return 'no muster-signature'
  if (timestamp === undefined && hook.timestamp === 'required') return 'no muster-timestamp, which this webhook requires'
  if (!signs) return 'the signature does not match'
  // Checked once the signature holds, so only someone with the secret learns how far off their clock is.
  if (timestamp !== undefined) {
    const off = Math.abs(now / 1000 - Number(timestamp))
    if (off > hook.window) return `muster-timestamp is ${Math.round(off)} seconds from the board's clock, past the ${hook.window} the webhook allows`
  }
  return null
}

/** What is at a path in a payload: own keys and list positions only, so nothing inherited is ever read. */
function pick(payload: unknown, path: string): unknown {
  let at = payload
  for (const part of path.split('.')) {
    if (Array.isArray(at)) {
      if (!/^\d+$/.test(part)) return undefined
      at = at[Number(part)]
    } else if (at !== null && typeof at === 'object' && Object.hasOwn(at, part)) at = (at as Record<string, unknown>)[part]
    else return undefined
  }
  return at
}

/** Text from a payload: a string, number or boolean. Anything else, an object or a list among them, is not there. */
function textAt(payload: unknown, path: string): string | null {
  const value = pick(payload, path)
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return null
}

/** The message a delivery's payload makes: its title, a blank line and its body, and its labels, with the webhook's name last. */
export function written(hook: InboundWebhook, payload: unknown): { text: string; labels: Record<string, string> } {
  const title = textAt(payload, hook.map.title)?.trim()
  if (!title) throw new Failure('missing_field', `The payload has no text at "${hook.map.title}", which webhook "${hook.name}" takes its title from.`, { exit: 2, hint: 'Send it, or ask whoever runs the board to map the title from another field.' })
  const body = hook.map.body === null ? null : textAt(payload, hook.map.body)?.trim()
  const labels: Record<string, string> = {}
  for (const [key, path] of Object.entries(hook.map.labels)) {
    const value = textAt(payload, path)
    if (value !== null) labels[key] = value
  }
  return { text: body ? `${title}\n\n${body}` : title, labels: { ...labels, [SOURCE]: hook.name } }
}

/** The idempotency key a delivery's ID becomes: hashed, so an ID of any length or shape is one key. */
export const deliveryKey = (delivery: string) => `inbound:${createHash('sha256').update(delivery).digest('hex')}`
