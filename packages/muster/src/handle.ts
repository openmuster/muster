import { file, type FileOptions } from './backend/file.ts'
import type { Backend } from './backend/types.ts'
import { CAUSE_HANDLE, clientClaim, HOP_LIMIT, parseCause, type Caller, type ClientClaim } from './model.ts'
import { mount, type MountOptions } from './serve/fetch.ts'
import { deliver, start, type Delivered, type Host, type StartOptions, type WatchState } from './watch/host.ts'
import { checkWatchers, type Watch } from './watch/watch.ts'
import { commandWords } from './watch/command.ts'
import { checkSync, envNames, resolveSync } from './sync/declare.ts'
import { checkHooks, IN_CODE, type Hook, type HookOptions } from './daemon/hooks.ts'
import { checkInbound, type InboundOptions, type InboundWebhook } from './serve/inbound.ts'
import { checkSources, type CheckedSource, type Source } from './sources/source.ts'
import { Failure, misuse } from './failure.ts'
import type { Filter } from './core/reads.ts'
import { VERSION } from './version.ts'

/**
 * This copy of muster, on every handle it makes under `Symbol.for('muster.copy')`. A process should hold
 * one copy: a board from another throws another `Failure` class, and `instanceof` checks (a 404 for
 * `not_found`) stop holding. `mu` refuses a board module whose board carries another.
 */
/** The handle `board()` returned, from any handle made from it with `as()`: what `start()` runs on. For `mu`, not public. */
export const ROOT = Symbol.for('muster.root')

export const COPY: { readonly version: string; readonly url: string } = Object.freeze({ version: VERSION, url: import.meta.url })

/** A watcher a handle declares, as anyone may read it: its name, what it listens for, and the profile it writes as. */
export type DeclaredWatcher = {
  readonly name: string
  readonly tail: Filter
  readonly as: string | null
  /** The words its `run` starts, when it is `command([...])` with a list; null for a function, or words made from each event. */
  readonly runs: readonly string[] | null
}

/** A platform a handle syncs with, as anyone may read it: its name, its type, and the variables it reads when it starts. */
export type DeclaredSync = { readonly key: string; readonly type: string; readonly env: readonly string[] }
/** An outgoing webhook a handle declares: its secret by the name of its variable, never its value. */
export type DeclaredHook = Readonly<Hook>
/** An inbound webhook a handle declares: its secret by the name of its variable, never its value. */
export type DeclaredInbound = Readonly<InboundWebhook>
/** An event source a handle declares, as anyone may read it: its name, kind, where it writes and what it makes there. */
export type DeclaredSource = Readonly<Omit<CheckedSource, 'start'>>

export type BoardOptions = FileOptions & {
  /** Where the board lives. Default: `file()` with the options beside it. */
  backend?: Backend
  /** The profile this handle writes as. Default: `MUSTER_PROFILE`, or the principal itself. */
  as?: string | null
  /**
   * Watchers by name: what to listen for and what to do. Declaring them starts nothing: `start()` does,
   * in the process you choose.
   */
  watch?: Record<string, Watch>
  /**
   * Outgoing webhooks: signed POSTs of what matches each `tail`, with the secret named by `env()`. Declaring them reads nothing: `start()` reads each secret, and sends.
   */
  hooks?: HookOptions[]
  /**
   * Inbound webhooks by name: a signed POST to `/api/board/inbound/<name>` on `mu serve` or `fetch` posts a message
   * or makes a task in one channel, with the secret named by `env()`. Declaring them reads nothing.
   */
  inbound?: Record<string, InboundOptions>
  /**
   * Event sources by name: what happens outside the board, written onto it as messages or held tasks in one
   * channel, marked as from outside. Declaring them starts nothing: `start()` runs each, under its own lease.
   */
  sources?: Record<string, Source>
  /** How `fetch` serves the board: the path it is mounted at, and the host names it answers for. */
  serve?: MountOptions
  /**
   * How many hops from a person an event may be and still wake a watcher, be sent to an outgoing webhook or
   * start a workflow. A person's write is 0 hops; what a run woken by it writes is 1, and so on. Default 8.
   * Loop protection, not access control. A watcher or hook can set its own, `Infinity` for one that takes every event.
   */
  hopLimit?: number
  /**
   * The cause handle muster gave the run this handle writes for: what it writes is stamped one hop further
   * from a person than the event that woke it. Default: `MUSTER_CAUSE`, which a watcher's `command()` and a
   * workflow's workers are started with. Only a handle the board made counts.
   */
  cause?: string | null
  /**
   * What client this handle says it is, for `actors()` to show beside its actor: `{ name: 'my-bot', source: 'flag' }`.
   * Self-declared and never checked: muster uses it for no permission, claim, route or limit. Default: none. `board()`
   * reads no environment for it; `mu` does (`--client`, `MUSTER_CLIENT`, or a variable its agent sets).
   */
  client?: ClientClaim | null
}

type Bound<F> = F extends (caller: Caller, ...rest: infer A) => infer T ? (...rest: A) => T : never
type Methods = Omit<Backend, 'kind' | 'where' | 'self' | 'close'>

/** A board, as one caller: every read and write the CLI, a UI, or your code makes. */
export type Board = { [K in keyof Methods]: Bound<Methods[K]> } & {
  backend: Backend
  /** The watchers this handle declares, in the order given. Declared, not running: `start()` runs them. */
  readonly watchers: readonly DeclaredWatcher[]
  /** The platforms this handle syncs with, by name. Their secrets are read by `start()`, or `fetch`'s first request. */
  readonly sync: readonly DeclaredSync[]
  /** The outgoing webhooks this handle declares, in the order given. `start()` sends them. */
  readonly hooks: readonly DeclaredHook[]
  /** The inbound webhooks this handle declares. `mu serve` and `fetch` take their deliveries. */
  readonly inbound: readonly DeclaredInbound[]
  /** The event sources this handle declares, in the order given. `start()` runs them. */
  readonly sources: readonly DeclaredSource[]
  /** The same board, writing as one of your profiles. */
  as(profile: string | null): Board
  /**
   * The same board, writing for a run muster woke, with the cause handle it was given (`MUSTER_CAUSE`, or
   * a watcher's `context.cause`): each write is stamped one hop further from a person. Null writes as a person.
   */
  causedBy(cause: string | null): Board
  /** How many hops from a person an event may be and still wake a watcher, be sent to a hook or start a workflow: the module's `hopLimit`. */
  readonly hopLimit: number
  whoami(): Promise<{ principal: string; profile: string | null; mode: 'file' | 'serve'; where: string }>
  /**
   * Runs the watchers, the sync and the hooks in this process until stopped, and returns at once. Never await
   * `done` in a server's startup. Throws, naming it, if a variable a sync or a hook names with `env()` isn't set.
   */
  start(options?: StartOptions): Host
  /** Runs each watcher once on what it has not had yet, and says what happened. For tests. */
  deliver(): Promise<Delivered>
  /**
   * What `mu serve` serves for this board, as a web `Request → Response` handler: its routes, the live feed,
   * webhooks for its sync, every request held to a token. `export const GET = team.fetch, POST = team.fetch`.
   */
  fetch(request: Request): Promise<Response>
  close(): void
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Marks a check set from inside a run as the run's: `mu run` and `mu tasks run` start what they run with
 * `MUSTER_TASK`. A runner runs such a check only when its operator says to (`--trust-check`), as it is the
 * agent's code. This is only a hint the client adds: the board marks a check itself while its maker's
 * principal holds a live claim, and ignores a client that says a check isn't a run's, so a process that
 * drops the variable is marked all the same.
 */
function fromRun(name: string, args: unknown[]): unknown[] {
  if (!process.env.MUSTER_TASK) return args
  const [request, ...rest] = args
  if (!isObject(request)) return args
  const mark = (task: unknown) => (isObject(task) && isObject(task.check) ? { ...task, check: { ...task.check, fromRun: true } } : task)
  if (name === 'taskCreate') return [mark(request), ...rest]
  if (name === 'taskPlan' && Array.isArray(request.tasks)) return [{ ...request, tasks: request.tasks.map(mark) }, ...rest]
  if (name === 'taskPlanStages' && Array.isArray(request.stages)) return [{ ...request, stages: request.stages.map((stage: unknown) => (Array.isArray(stage) ? stage.map(mark) : stage)) }, ...rest]
  return args
}

const METHODS = [
  'post', 'reply', 'edit', 'remove', 'label', 'react', 'createChannel', 'workflowRequest',
  'readChannel', 'readThread', 'events', 'channels', 'search', 'actors', 'actorMaker', 'presence', 'head', 'cursorGet', 'cursorSet',
  'taskCreate', 'taskPlan', 'taskPlanStages', 'taskClaim', 'taskRenew', 'taskRelease', 'taskComplete', 'taskFail', 'taskVerdict', 'taskBlock',
  'taskUnblock', 'taskAnswer', 'taskReopen', 'taskCancel', 'taskAssign', 'taskDropWorkspace', 'taskNeeds', 'taskList', 'task', 'taskReport',
  'scheduleCreate', 'scheduleCancel', 'scheduleList', 'scheduleTick', 'sourceList', 'schemaAdd', 'schemaList', 'filePut', 'fileGet', 'budgetSet', 'budgets',
  'syncHeld', 'syncRelease',
] as const satisfies readonly (keyof Methods)[]

/** A cause handle given in code: the text muster gave the run, as it gave it. */
function checkCause(cause: string): string {
  if (typeof cause !== 'string' || !CAUSE_HANDLE.test(cause)) throw misuse('invalid_cause', "A cause is the handle muster gave the run, as MUSTER_CAUSE or a watcher's context.cause has it.")
  return cause
}

/** A client claim given in code, kept as the board keeps it (`clientClaim`), or a misuse. */
function checkClient(given: ClientClaim | null | undefined): ClientClaim | null {
  if (given === undefined || given === null) return null
  const claim = isObject(given) ? clientClaim(given.name, given.source) : null
  if (!claim) throw misuse('invalid_client', 'A client is { name, source }: a name of printable characters, and a source of "flag" or "env".', "client: { name: 'my-bot', source: 'flag' }")
  return claim
}

/** A handle on a board: `board()` is the default board in `~/.muster`, as you. */
export function board(options: BoardOptions = {}): Board {
  const { backend: given, as: profile, watch, hooks: hookOptions, inbound: inboundOptions, sources: sourceOptions, serve, hopLimit: limit, cause: givenCause, client: givenClient, ...fileOptions } = options
  const client = checkClient(givenClient)
  const hopLimit = limit ?? HOP_LIMIT
  if (!Number.isSafeInteger(hopLimit) || hopLimit < 0) throw misuse('invalid_hop_limit', '`hopLimit` is a whole number of hops, 0 or more: how far from a person an event may be and still wake something.')
  // Checked now, so a bad watcher is the module's mistake, said once. Nothing is opened or started.
  const watchers = checkWatchers(watch)
  const sync = checkSync(fileOptions.sync)
  if (given && Object.keys(sync).length) throw misuse('invalid_sync', 'board() was given a backend and a sync: the sync would go nowhere.', 'Give the sync to the backend: file({ sync }).')
  const syncs: readonly DeclaredSync[] = Object.freeze(Object.entries(sync).map(([key, provider]) => Object.freeze({ key, type: provider.type, env: Object.freeze([...envNames(provider)]) })))
  // Read when the board starts or takes its first request, never on import: a module is read where its secrets aren't.
  const ready = () => void resolveSync(sync)
  const hooks = checkHooks(hookOptions)
  // `mu daemon check` takes either by name, and each name is one cursor.
  const both = hooks.find((hook) => watchers.some((watcher) => watcher.name === hook.name))
  if (both) throw new Failure('invalid_hook', `A watcher and a hook in ${IN_CODE} are both named "${both.name}".`, { exit: 2, hint: 'Rename one: a name is one watcher or hook.' })
  const declaredHooks: readonly DeclaredHook[] = Object.freeze(hooks.map((hook) => Object.freeze({ ...hook, tail: structuredClone(hook.tail) })))
  // One name is one thing: a source label and an author name the webhook, and must not be mistaken for anything else.
  const inbound: readonly DeclaredInbound[] = Object.freeze(
    checkInbound(inboundOptions, new Set([...watchers.map((watcher) => watcher.name), ...hooks.map((hook) => hook.name), ...Object.keys(sync)]), new Set(hooks.map((hook) => hook.secret))).map((hook) =>
      Object.freeze({ ...hook, map: Object.freeze({ ...hook.map, labels: Object.freeze({ ...hook.map.labels }) }) }),
    ),
  )
  // An event source's name is on the same `source` label as an inbound webhook's, and is its principal's last part.
  const sources = checkSources(sourceOptions, new Set([...watchers.map((watcher) => watcher.name), ...hooks.map((hook) => hook.name), ...Object.keys(sync), ...inbound.map((hook) => hook.name)]))
  const declaredSources: readonly DeclaredSource[] = Object.freeze(sources.map(({ start: _start, ...declared }) => Object.freeze(declared)))
  // Where each watcher's reading has got to, shared by start() and deliver() on this handle.
  const states = new Map<string, WatchState>()
  const declared: readonly DeclaredWatcher[] = Object.freeze(watchers.map((watcher) => Object.freeze({ name: watcher.name, tail: structuredClone(watcher.tail), as: watcher.as ?? null, runs: commandWords(watcher.run) })))
  const backend = given ?? file(fileOptions)
  // Opens nothing until its first request.
  const served = mount(backend, { ...serve, inbound, outgoing: hooks.map((hook) => hook.secret), ...(fileOptions.now ? { now: fileOptions.now } : {}) })
  let root: Board
  const make = (as: string | null, cause: string | null): Board => {
    let caller: Promise<Caller> | null = null
    const who = () => (caller ??= backend.self(as).then((me) => ({ ...me, ...(cause ? { cause } : {}), ...(client ? { client } : {}) })))
    const handle = {
      backend,
      watchers: declared,
      sync: syncs,
      hooks: declaredHooks,
      inbound,
      sources: declaredSources,
      hopLimit,
      as: (next: string | null) => make(next, cause),
      causedBy: (next: string | null) => make(as, next === null ? null : checkCause(next)),
      async whoami() {
        const me = await who()
        return { principal: me.principal, profile: me.profile, mode: backend.kind === 'file' ? ('file' as const) : ('serve' as const), where: backend.where }
      },
      start: (startOptions?: StartOptions) => {
        if (syncs.length) ready()
        return start(root, watchers, states, startOptions, syncs.length > 0, hooks, sources)
      },
      deliver: () => deliver(root, watchers, states),
      fetch: served,
      close: () => backend.close(),
      [Symbol.for('muster.copy')]: COPY,
      // The module's sign-in, for `mu serve` to serve the board with: under a shared symbol, as the module may hold another copy of muster.
      [Symbol.for('muster.authenticate')]: serve?.authenticate,
      [ROOT]: () => root,
    } as Record<string | symbol, unknown>
    for (const name of METHODS) {
      handle[name] = async (...args: unknown[]) => (backend[name] as (caller: Caller, ...rest: unknown[]) => unknown)(await who(), ...fromRun(name, args))
    }
    return handle as unknown as Board
  }
  const fromEnv = process.env.MUSTER_PROFILE
  const cause = givenCause !== undefined ? (givenCause === null ? null : checkCause(givenCause)) : parseCause(process.env.MUSTER_CAUSE)
  root = make(profile !== undefined ? profile : fromEnv && fromEnv.length > 0 ? fromEnv : null, cause)
  return root
}
