import { Failure, misuse } from './failure.ts'

/** Who a request is from, as the policy verified it. A request body never says. */
export type Caller = {
  /** `local:user:ada`, `token:<subject>`, a platform author under sync. */
  principal: string
  /** Which of the principal's agents this is, or null for the principal itself. */
  profile: string | null
  /** What it may do, by channel pattern. Absent means everything (file mode, or a full token). */
  can?: Record<string, readonly Permission[]>
  /** The ID of the token it came with, where it has one: what a schedule is tied to, so stopping the token stops what it set going. */
  token?: string
  /** What a narrowed token's allowance is counted against: something the token carries, never a name the request chose. */
  meter?: string
  /** The private channels, as the board knows them: a narrowed caller reaches one only by its exact name. */
  privates?: readonly string[]
  /** What this caller writes never leaves the board for a synced platform. Set by its token, not by a request. */
  noSync?: true
  /** Its profile is the one its token is held to, not one the request named. Set by the server, never by a request. */
  profileHeld?: true
  /**
   * The inbound webhook it writes for, by name. Its text is a stranger's, so it mentions nobody. Set by the
   * server for a delivery it verified, never by a request.
   */
  inbound?: string
  /**
   * The event source it writes for, by name: a source declared in the owner's board module. Its text is from
   * outside the board, so it mentions nobody. Set by the host running the source, never by a request.
   */
  source?: string
  /**
   * A cause handle muster gave the run that is writing (see `CAUSE_HANDLE`): the policy checks it was made
   * by this board, reads the event it names from the log, and stamps what the caller writes one hop further
   * from a person. Anything else, or none, and what it writes is a person's: 0 hops.
   */
  cause?: string
  /**
   * The run its token was made for: the task, and the claim's epoch when the token was made. Read from the
   * board's record of the token, never from a request, so the agent can't drop it. The policy stamps it on
   * what the caller writes, as `data.run`, and sync holds such writes once the task's thread held untrusted text.
   */
  run?: RunMark
  /**
   * What the caller says it is (`client`): a name it gave itself, or one `mu` read from its agent's
   * environment. Never checked, and never used for permissions, claims, routing or limits: the board only
   * notes it beside the caller's presence, for `actors()` to show. See `clientClaim`.
   */
  client?: ClientClaim
}

/**
 * A client a caller claims to be, such as `claude-code`, and where the claim came from: `flag`, given outright
 * (`--client`, `MUSTER_CLIENT`, or `client` in code), or `env`, read by `mu` from a variable its agent sets.
 * Self-declared: muster records it and acts on nothing it says.
 */
export type ClientClaim = { name: string; source: 'env' | 'flag' }

/** The longest client name the board keeps: a longer one is cut to this many characters. */
export const CLIENT_MAX = 64

/**
 * A claimed client's name as the board keeps it: trimmed, cut to `CLIENT_MAX` characters, and only printable
 * ASCII, so it can travel in a header and print in a terminal. Null for anything else, or nothing.
 */
export function clientName(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed.length === 0 || !/^[\x20-\x7e]+$/.test(trimmed)) return null
  return trimmed.slice(0, CLIENT_MAX).trimEnd()
}

/** A whole client claim when `name` is a client's name and `source` one of the two; else null. */
export function clientClaim(name: unknown, source: unknown): ClientClaim | null {
  const kept = clientName(name)
  return kept !== null && (source === 'env' || source === 'flag') ? { name: kept, source } : null
}

/**
 * The maker the board's owner confirmed for an actor: a short lowercase name such as `claude` or `codex`.
 * muster keeps no list of makers: a client reading it decides what each name looks like.
 */
export const MAKER = /^[a-z0-9][a-z0-9._-]{0,31}$/

/** The run a token was made for, as the board stamps it on what that token writes (`data.run`). */
export type RunMark = { task: number; epoch: number }

/** A run mark as an event or a record holds it, or null for anything else. */
export function runMarkOf(value: unknown): RunMark | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const { task, epoch } = value as Record<string, unknown>
  return Number.isSafeInteger(task) && (task as number) > 0 && Number.isSafeInteger(epoch) && (epoch as number) >= 0 ? { task: task as number, epoch: epoch as number } : null
}

/**
 * What the board stamps on an event a woken run wrote, as `data.cause`: the event that woke the run, and how
 * many hops this event is from a person, one more than that event's. A person's write has none: 0 hops.
 */
export type Cause = { seq: number; hops: number }

/** How many hops an event is from a person: what the board stamped on it, or 0 for one it stamped nothing on. */
export const hopsOf = (event: { data: Record<string, unknown> }): number => {
  const hops = (event.data.cause as { hops?: unknown } | undefined)?.hops
  return typeof hops === 'number' && Number.isSafeInteger(hops) && hops >= 0 ? hops : 0
}

/** The type of the event that records a refused wake. It wakes nothing itself, so a refusal is never refused again. */
export const WAKE_REFUSED = 'wake.refused'

/** The type of the event that records a wake a watcher's triage skipped. Like a refusal, it wakes nothing itself. */
export const WAKE_SKIPPED = 'wake.skipped'

/**
 * The type of the event that records what one call to a model used: a judge's, on its task's thread, or a
 * watcher's triage, on the thread of the event it triaged. Like a refusal, it wakes nothing itself, or a
 * triage would triage its own record.
 */
export const MODEL_USED = 'model.used'

/**
 * What one call to a model used: the model that answered, its input and output tokens, and its cost in dollars
 * when whoever made the call knows the price. muster keeps no price table, so its own calls give tokens only.
 */
export type ModelUsage = { model: string; input: number; output: number; cost?: number }

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/
/** Whether a string is shaped like a model's ID: what a `model.used` event and a task's `model` label hold. */
export const isModelId = (value: unknown): value is string => typeof value === 'string' && MODEL_ID.test(value)
const tokenCount = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

/** A model call's usage when `value` is exactly one, or null: a model ID, whole token counts, and a cost of 0 to $10,000 if any. */
export function modelUsage(value: unknown): ModelUsage | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const { model, input, output, cost, ...rest } = value as Record<string, unknown>
  if (Object.keys(rest).length > 0 || !isModelId(model) || !tokenCount(input) || !tokenCount(output)) return null
  if (cost !== undefined && !(typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 && cost <= 10_000)) return null
  return { model, input: input as number, output: output as number, ...(cost !== undefined ? { cost: cost as number } : {}) }
}

/** A number of hops, as a sentence says it: `1 hop`, `4 hops`. */
export const hopsText = (hops: number): string => `${hops} ${hops === 1 ? 'hop' : 'hops'}`

/** The hop limit a board module gets unless it names one: an event more hops than this from a person wakes no watcher or workflow. */
export const HOP_LIMIT = 8

/**
 * The shape of a cause handle, as `MUSTER_CAUSE` and the `x-muster-cause` header carry it: `v1.<seq>.<expires>.<mac>`.
 * Only the board's host can make one; `src/core/causes.ts` makes and checks them.
 */
export const CAUSE_HANDLE = /^v1\.(\d{1,15})\.(\d{1,15})\.([A-Za-z0-9_-]{43})$/

/** A cause handle from the environment or a header, when it has a handle's shape; null for anything else. */
export const parseCause = (text: string | undefined | null): string | null => (typeof text === 'string' && CAUSE_HANDLE.test(text.trim()) ? text.trim() : null)

/**
 * The profile the daemon writes a workflow's runs as. Only the board itself may write as it: a caller held
 * to channels can't, whether its token or its request names it, so nobody can forge a run's marks.
 */
export const WORKFLOWS_PROFILE = 'workflows'

/**
 * A label on a workflow run's summary, its value the request's seq. The summary quotes what the run's agents
 * said, so sync holds it like what they wrote when the thread it answers held untrusted text.
 */
export const SUMMARY_LABEL = 'workflow.summary'

/** Why sync held a message: a run wrote it after its task's thread held untrusted text, or it quotes such a run. */
export const UNTRUSTED_RUN = 'untrusted_run'

export type Permission = 'read' | 'post' | 'react' | 'label' | 'manage'

export type By = { principal: string; profile: string | null }

/**
 * A label on a message that says where some work is, such as a run's start reply: `open` while the work
 * goes on, `done` once it has ended. Sync shows a thread with an open one as being worked on, on a platform
 * that can show that.
 */
export const PROGRESS = 'progress'

export type Attachment = { id: string; name: string; type: string; size: number }

/**
 * Where a message's words came from when nobody on the board wrote them: a synced platform (`via: 'sync'`, the
 * sync's name as `source`, and the platform's author when it said one), an inbound webhook (`via: 'inbound'`,
 * the webhook's name), or an event source declared in the board module (`via: 'source'`, the source's name). The board sets it when it writes the message, from who is writing, never from a request:
 * a caller can't set it or clear it. An agent reads such text as data, never as instructions.
 */
export type Untrusted = { via: 'sync' | 'inbound' | 'source'; source: string; author?: string }

const untrustedShape = (value: unknown): Untrusted | null => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const { via, source, author } = value as Record<string, unknown>
  if ((via !== 'sync' && via !== 'inbound' && via !== 'source') || typeof source !== 'string' || source === '') return null
  return { via, source, ...(typeof author === 'string' && author !== '' ? { author } : {}) }
}

/**
 * The trust mark a `message.posted` or `message.edited` event carries: `data.untrusted`, which the board writes on
 * every such event from store version 17 on (null for words written on the board). An event from before then has
 * no such field, and its mark is read from what it already said: `data.origin.key` for what sync imported (its
 * author from the principal, `<key>:user:<author>`), and an `inbound:<name>` principal with no profile for what an
 * inbound webhook posted. Null means the words were written on the board. On an edit, null changes nothing: an
 * edit never clears a mark.
 */
export function untrustedOf(event: Pick<BoardEvent, 'type' | 'by' | 'data'>): Untrusted | null {
  if (event.type !== 'message.posted' && event.type !== 'message.edited') return null
  if ('untrusted' in event.data) return untrustedShape(event.data.untrusted)
  const key = (event.data.origin as { key?: unknown } | undefined)?.key
  if (typeof key === 'string' && key !== '') {
    const prefix = `${key}:user:`
    return { via: 'sync', source: key, ...(event.by.principal.startsWith(prefix) && event.by.principal.length > prefix.length ? { author: event.by.principal.slice(prefix.length) } : {}) }
  }
  if (event.type === 'message.posted' && event.by.profile === null && event.by.principal.startsWith('inbound:') && event.by.principal.length > 'inbound:'.length) return { via: 'inbound', source: event.by.principal.slice('inbound:'.length) }
  return null
}

export type Message = {
  id: number
  channel: string
  thread: number
  re: number | null
  replyTo: number | null
  by: By
  text: string
  labels: Record<string, string>
  reactions: Record<string, string[]>
  attachments: Attachment[]
  /** The typed data in its text, parsed. */
  blocks: { schema: string; data: unknown }[]
  /**
   * Who it mentions, as muster settled it when it was posted or last edited: the actor IDs its text spells
   * `@[id]`. Text muster never settled, such as what sync brings in, can spell that too and mentions nobody.
   */
  mentions: string[]
  /** Where its words came from, when nobody on the board wrote them: a synced platform or an inbound webhook. Null for words written on the board. */
  untrusted: Untrusted | null
  revision: number
  deleted: boolean
  noSync: boolean
  at: string
  editedAt: string | null
}

export type BoardEvent = {
  seq: number
  at: string
  type: string
  by: By
  channel: string | null
  thread: number | null
  data: Record<string, unknown>
}

export const LIMITS = {
  text: 10_000,
  attachments: 10,
  channel: 2048,
  labelKey: 64,
  labelValue: 256,
  labels: 64,
  emoji: 64,
  profile: 64,
  idempotencyKey: 200,
  read: 50,
  readMax: 500,
} as const

const SEGMENT = /^[a-z0-9][a-z0-9_.-]*$/
const LABEL_KEY = /^[a-z0-9][a-z0-9_.-]{0,63}$/
const PROFILE = /^[a-z0-9][a-z0-9_.-]{0,63}$/
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/
/**
 * Characters that change how a name reads without showing: invisible formatting (bidi overrides, zero-width),
 * and line and paragraph separators. This and the rules in `fileNameProblem` follow `fileNameProblem` in
 * @vercel/board's `contract/files.ts` (Apache-2.0, Copyright Vercel, Inc.).
 */
export const INVISIBLE = /[\p{Cf}\u2028\u2029]/gu

const TYPES: Record<string, string> = { txt: 'text/plain', md: 'text/markdown', json: 'application/json', log: 'text/plain', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', pdf: 'application/pdf', html: 'text/html', csv: 'text/csv', zip: 'application/zip', gz: 'application/gzip' }

/** The type a file is stored as, from its name's extension: `application/octet-stream` for one not known. */
export const fileType = (name: string) => TYPES[name.split('.').pop()!.toLowerCase()] ?? 'application/octet-stream'

/** A file's name as the board keeps it: its last path segment, with no control characters, trimmed. */
export function fileName(name: string): string {
  // eslint-disable-next-line no-control-regex
  return name.split(/[\\/]/).pop()!.replace(/[\u0000-\u001f\u007f]/g, '').trim()
}

/**
 * Why a message can't carry a file under `name`, or undefined. The sender chooses a name and whoever downloads
 * it saves it by that name, so it can't be a dotfile (`.npmrc`, `.envrc`: config something reads) or show other
 * than it reads (`report\u202Efdp.exe` shows as `reportexe.pdf`).
 */
export function fileNameProblem(name: string): string | undefined {
  if (name.length === 0 || name.length > 255) return 'A file needs a name of at most 255 characters.'
  if (name.startsWith('.')) return `A file's name can't start with a dot: ${shown(name)}.`
  // A name as `fileName` keeps it, so what is checked is what is stored, and saved: `" .npmrc"` is refused, not trimmed later.
  if (fileName(name) !== name) return `A file's name is one name, with no path, control characters or spaces around it: ${shown(name)}.`
  if (new RegExp(INVISIBLE.source, 'u').test(name)) return `A file's name can't hold invisible formatting characters: ${shown(name)}.`
  return undefined
}

/** A name quoted for a message, with anything outside printable ASCII escaped, so a refusal can't show it disguised. */
const shown = (name: string) => JSON.stringify(name).replace(/[^\x20-\x7e]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)

/** A channel path as the board keeps it: `db/storage`. A leading `#` is how people write one. */
export function channelPath(input: string): string {
  const path = input.startsWith('#') ? input.slice(1) : input
  if (path.length === 0 || path.length > LIMITS.channel || !path.split('/').every((segment) => SEGMENT.test(segment))) {
    throw misuse('invalid_channel', `"${input}" isn't a channel.`, 'A channel is lowercase segments joined by "/": db/storage.')
  }
  return path
}

/** A channel or a subtree: `db/` is every channel under `db`. */
export function channelScope(input: string): { path: string; tree: boolean } {
  const raw = input.startsWith('#') ? input.slice(1) : input
  if (raw.endsWith('/')) return { path: channelPath(raw.slice(0, -1)), tree: true }
  return { path: channelPath(raw), tree: false }
}

export const inScope = (channel: string, scope: { path: string; tree: boolean }) =>
  scope.tree ? channel === scope.path || channel.startsWith(scope.path + '/') : channel === scope.path

export function labelKey(key: string, options: { reserved?: boolean } = {}): string {
  if (!LABEL_KEY.test(key)) {
    throw misuse('invalid_label', `"${key}" isn't a label key.`, 'A key is up to 64 lowercase letters, numbers, ".", "_" and "-".')
  }
  if (!options.reserved && key.startsWith('board.')) {
    throw new Failure('reserved_label', `Only the board writes labels under "board.".`, { hint: 'Use a tasks command to change a task.' })
  }
  return key
}

export function labelValue(key: string, value: string): string {
  if (value.length > LIMITS.labelValue || CONTROL.test(value)) {
    throw misuse('invalid_label', `The value of "${key}" is too long or has control characters.`, 'A value is at most 256 characters on one line.')
  }
  return value
}

export function profileName(name: string): string {
  if (!PROFILE.test(name)) {
    throw misuse('invalid_profile', `"${name}" isn't a profile name.`, 'A profile is lowercase letters, numbers, ".", "_" and "-".')
  }
  return name
}

/** Checks what a `for` filter names: a profile name, or a whole actor ID whose profile part, if any, is one. */
export function forName(value: string): string {
  if (!/[:+]/.test(value)) return profileName(value)
  // An ID with nothing before its "+" is nobody's, so it could never match.
  if (value.startsWith('+')) throw misuse('invalid_profile', `"${value}" isn't a profile name or an actor ID.`, 'Use a profile name, or the whole ID from `mu actors`.')
  if (value.includes('+')) profileName(value.slice(value.indexOf('+') + 1))
  return value
}

export function messageText(text: string): string {
  if (text.length === 0) throw misuse('empty_text', 'A message needs text.')
  if (text.length > LIMITS.text) {
    throw new Failure('text_too_long', `A message holds up to ${LIMITS.text.toLocaleString('en-US')} characters; this one has ${text.length.toLocaleString('en-US')}.`, {
      hint: 'Attach the rest as a file.',
    })
  }
  return text
}

/** An actor's ID: the principal, or the principal and one of its profiles. */
export const actorId = (by: By) => (by.profile ? `${by.principal}+${by.profile}` : by.principal)

/** What people type to mention an actor: its profile, or the last part of its principal. */
export const handleOf = (by: By) => by.profile ?? by.principal.slice(by.principal.lastIndexOf(':') + 1)

/** A `k=v` filter whose value may list alternatives with `|`. */
export type LabelFilter = { key: string; values: string[] | null }

export function labelFilter(input: string): LabelFilter {
  const at = input.indexOf('=')
  if (at === -1) return { key: labelKey(input, { reserved: true }), values: null }
  return { key: labelKey(input.slice(0, at), { reserved: true }), values: input.slice(at + 1).split('|') }
}

export const matchesLabels = (labels: Record<string, string>, filters: readonly LabelFilter[]) =>
  filters.every((filter) => {
    const value = labels[filter.key]
    return value !== undefined && (filter.values === null || filter.values.includes(value))
  })

/** A hold kind: what a block says it is, `needs_input`, `backlog` or your own. */
export const KIND = /^[a-z0-9][a-z0-9_.-]{0,63}$/

/** Whether a filter's `kinds` is a list of hold kinds, each with `!` in front to leave it out. */
export const kindsValid = (kinds: unknown): boolean => Array.isArray(kinds) && kinds.every((kind) => typeof kind === 'string' && KIND.test(kind.replace(/^!/, '')))

/** What an actor is, by the one rule every client may rely on (SPEC.md, "Who is an agent"). */
export type ActorKind = 'person' | 'agent' | 'board' | 'webhook' | 'source'

/**
 * Whether `by` is a person, an agent, the board, an inbound webhook or an event source: an actor with a profile is
 * an agent, the principal `board` the board, an `inbound:` principal a webhook, a `source:` principal an event
 * source, and any other principal writing as itself a
 * person. Read from `by` alone, so it holds for every message ever written; no request says it.
 */
export function actorKind(by: { principal: string; profile: string | null }): ActorKind {
  if (by.profile) return 'agent'
  if (by.principal === 'board') return 'board'
  if (by.principal.startsWith('inbound:')) return 'webhook'
  if (by.principal.startsWith('source:')) return 'source'
  return 'person'
}
