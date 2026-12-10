import type * as blocks from '../core/blocks.ts'
import type * as compaction from '../core/compact.ts'
import type { LiveClaim, MintRequest, Registry, TokenRecord } from '../serve/tokens.ts'
import type { JoinRecord, Joins } from '../serve/joins.ts'
import type * as deliveries from '../core/deliveries.ts'
import type * as files from '../core/files.ts'
import type * as leases from '../core/leases.ts'
import type * as sourceState from '../core/source-state.ts'
import type * as makers from '../core/makers.ts'
import type * as messages from '../core/messages.ts'
import type * as presence from '../core/presence.ts'
import type * as reads from '../core/reads.ts'
import type * as report from '../core/report.ts'
import type * as schedules from '../core/schedules.ts'
import type * as tasks from '../core/tasks.ts'
import type * as workflows from '../core/workflows.ts'
import type * as holds from '../sync/holds.ts'
import type { Caller } from '../model.ts'

type Op<F> = F extends (ctx: any, caller: Caller, request: infer R) => infer T ? (caller: Caller, request: R) => Promise<Awaited<T>> : never
type Read<F> = F extends (ctx: any, caller: Caller, request?: infer R) => infer T ? (caller: Caller, request?: R) => Promise<T> : never

/**
 * What a board answers. `file()` answers from the SQLite file in this process; `http()` asks a
 * `mu serve`. The handle calls nothing else, so a new backend is these methods and the conformance suite.
 */
export type Backend = {
  kind: 'file' | 'http'
  /** Where the board is, for people: a path or a URL. */
  where: string
  /**
   * Opens the board without blocking this thread, waiting out another process that holds its file: what a
   * long-lived process (`mu serve`, the daemon, a module's host) awaits before it touches the board. Throws `busy`
   * if the file stays held; the next call tries again. A CLI command needn't call it: its first request opens the
   * board, waiting in its own thread. Only a backend that opens a file.
   */
  ready?(): Promise<void>
  /** Who a request with no token is from, on a backend that decides that itself. */
  self(profile: string | null): Promise<Caller>
  /** The board's own list of tokens, where it has one: what `mu serve` checks each request's token against. */
  registry?: () => Registry
  /** The key this board's tokens are signed with, where it keeps one: the one `mu serve` and `team.fetch` check tokens with. */
  signingKey?: () => Buffer
  /** Keys the board signed with before, whose tokens are still good: see `mu token rotate-key`. */
  retiredKeys?: () => Buffer[]
  /** The board's tokens: making one, listing them, stopping one. For the owner, or a token as wide as the owner's: one held to a profile reaches only that profile's. */
  tokens: {
    create(request: MintRequest): Promise<{ token: string; record: TokenRecord }>
    list(): Promise<{ tokens: TokenRecord[] }>
    revoke(request: { id: string }): Promise<{ revoked: string }>
    /** A workload's own token, signed by its platform, for a board token: on a served board whose owner trusts that workload. */
    exchange(request: { token: string }): Promise<{ token: string; record: TokenRecord; trust: string }>
  }
  /**
   * Roles one process at a time holds for this board (the ticker is `tick`), where the board keeps them:
   * only a backend that has the board's file. A board at a URL is ticked by the server it is on.
   */
  leases?: {
    take(request: { name: string; holder: string; ttl: number }): Promise<leases.Taken>
    renew(request: { name: string; holder: string; epoch: number; ttl: number }): Promise<{ held: boolean; expires: number }>
    release(request: { name: string; holder: string; epoch: number }): Promise<void>
    holder(name: string): Promise<ReturnType<typeof leases.holder>>
  }
  /**
   * Where each event source in the board module has got to: what it keeps between looks, by its name. Only a
   * backend that has the board's file: sources run where it is.
   */
  sourceState?: {
    get(name: string): Promise<unknown>
    set(name: string, value: unknown): Promise<void>
    /** Whether the source is failing now, and how; null while it works. */
    health(name: string): Promise<ReturnType<typeof sourceState.health>>
    /** Notes a failure: the first in a row writes `source.failing` in its channel. True when it did. */
    failing(where: { name: string; channel: string }, error: string, message: string): Promise<boolean>
    /** Notes that it works: after failures, writes `source.recovered`. True when it did. */
    working(where: { name: string; channel: string }): Promise<boolean>
    /** Writes `source.dropped`: how many items it dropped, and why. */
    dropped(where: { name: string; channel: string }, count: number, why: 'rate'): Promise<void>
    /** Replaces the sources and inbound webhooks the board lists with the ones a host's module declares. True when they changed. */
    declare(sources: readonly sourceState.Declared[]): Promise<boolean>
  }
  /**
   * Where each watcher declared in code stands: what it delivered above its cursor and what it is
   * trying. Only a backend that has the board's file: watchers run where it is.
   */
  deliveries?: {
    read(request: { watcher: string; after: number }): Promise<ReturnType<typeof deliveries.read>>
    begin(request: Parameters<typeof deliveries.begin>[1]): Promise<ReturnType<typeof deliveries.begin>>
    finish(request: Parameters<typeof deliveries.finish>[1]): Promise<ReturnType<typeof deliveries.finish>>
    advance(caller: Caller, request: Parameters<typeof deliveries.advance>[2]): Promise<ReturnType<typeof deliveries.advance>>
    /** Records, once, that a watcher, hook or workflow didn't wake for an event past the hop limit. */
    refuse(request: Parameters<typeof deliveries.refuse>[1]): Promise<ReturnType<typeof deliveries.refuse>>
    skip(request: Parameters<typeof deliveries.skip>[1]): Promise<ReturnType<typeof deliveries.skip>>
    /** Records what one triage call to a model used, and sums what a watcher's triage used since a time: its daily cap. */
    used(request: Parameters<typeof deliveries.used>[1]): Promise<ReturnType<typeof deliveries.used>>
    usedSince(request: Parameters<typeof deliveries.usedSince>[1]): Promise<ReturnType<typeof deliveries.usedSince>>
    /** A cause handle for a run woken by event `seq`: what the run writes with is stamped one hop further on. */
    cause(request: Parameters<typeof deliveries.cause>[1]): Promise<ReturnType<typeof deliveries.cause>>
  }
  /**
   * Calls `listener` with the newest seq each time a write this backend made appends to the log, once it commits:
   * what `mu serve`'s live feed wakes on. Only a backend that writes the board's file in this process; writes from
   * other processes are found by looking at `head`.
   */
  onAppend?(listener: (seq: number) => void): () => void
  /** Calls `listener` with a token's ID each time this process revokes it, by any path: what ends its open feeds at once. */
  onRevoke?(listener: (id: string) => void): () => void
  /** The board's own requests to join, where it keeps them: what `mu serve` answers them from. */
  joinStore?: () => Joins
  /** Asking to join (no token needed), and answering: listing, approving with what the token may do, refusing. */
  joins: {
    ask(request: { profile: string; note?: string }): Promise<{ code: string; secret: string; expires: number }>
    poll(request: { code: string; secret: string }): Promise<{ state: 'pending' } | { state: 'approved'; token: string } | { state: 'denied' }>
    list(): Promise<{ joins: JoinRecord[] }>
    approve(request: { code: string; can: Record<string, string[]>; ttl: number; noSync?: boolean }): Promise<{ join: JoinRecord; record: TokenRecord }>
    deny(request: { code: string }): Promise<{ join: JoinRecord }>
  }

  post: Op<typeof messages.post>
  reply: Op<typeof messages.reply>
  edit: Op<typeof messages.edit>
  remove: Op<typeof messages.remove>
  label: Op<typeof messages.label>
  react: Op<typeof messages.react>
  createChannel: Op<typeof messages.createChannel>
  workflowRequest: Op<typeof workflows.request>

  readChannel: Op<typeof reads.readChannel>
  readThread: Op<typeof reads.readThread>
  events: Op<typeof reads.events>
  channels: Read<typeof reads.channels>
  search: Op<typeof reads.search>
  actors(caller: Caller): Promise<ReturnType<typeof reads.actors>>
  /** Confirms an actor's maker, or clears it with null: the board's owner only. Recorded, never acted on. */
  actorMaker: Op<typeof makers.confirmMaker>
  /**
   * Says the caller has a wait open for the next `waiting` seconds, or that it closed (null): what `actors()` reads as
   * `waiting`. `mu wait` says both. A board notes every other call by itself, as `seen`.
   */
  presence: Op<typeof presence.presence>
  head(caller: Caller): Promise<number>
  cursorGet(caller: Caller, name: string): Promise<number | null>
  cursorSet(caller: Caller, name: string, seq: number): Promise<void>

  taskCreate: Op<typeof tasks.create>
  taskPlan: Op<typeof tasks.plan>
  taskPlanStages: Op<typeof tasks.planStages>
  taskClaim: Op<typeof tasks.claim>
  taskRenew: Op<typeof tasks.renew>
  taskRelease: Op<typeof tasks.release>
  taskComplete: Op<typeof tasks.complete>
  taskFail: Op<typeof tasks.fail>
  taskVerdict: Op<typeof tasks.verdict>
  taskBlock: Op<typeof tasks.block>
  taskUnblock: Op<typeof tasks.unblock>
  taskAnswer: Op<typeof tasks.answer>
  taskReopen: Op<typeof tasks.reopen>
  taskCancel: Op<typeof tasks.cancel>
  taskAssign: Op<typeof tasks.assign>
  taskDropWorkspace: Op<typeof tasks.dropWorkspace>
  taskNeeds: Op<typeof tasks.setNeeds>
  taskList: Read<typeof tasks.list>
  task(caller: Caller, id: number): Promise<tasks.Task | null>
  taskReport: Op<typeof report.report>

  budgetSet: Op<typeof tasks.setBudget>
  budgets(caller: Caller): Promise<ReturnType<typeof tasks.budgets>>

  filePut: Op<typeof files.filePut>
  fileGet: Op<typeof files.fileGet>

  schemaAdd: Op<typeof blocks.schemaAdd>
  schemaList(caller: Caller): Promise<ReturnType<typeof blocks.schemaList>>

  scheduleCreate: Op<typeof schedules.create>
  scheduleCancel: Op<typeof schedules.cancel>
  scheduleList(caller: Caller): Promise<ReturnType<typeof schedules.list>>
  /** The event sources and inbound webhooks the board module declares, as its hosts said: where each writes, whether one runs it, whether it is failing. */
  sourceList(caller: Caller): Promise<ReturnType<typeof sourceState.list>>
  /** Sends what is due now. Whoever holds the board's `tick` lease calls it. */
  scheduleTick(caller: Caller): Promise<ReturnType<typeof schedules.tick>>

  /**
   * Takes a platform's webhook for the sync named `key`. Only the server that owns the board answers this.
   * `skipped` says what it carried that was late, and not applied.
   */
  syncReceive(key: string, received: { headers: Record<string, string | undefined>; body: string }): Promise<{ status: number; body: string; skipped?: string[] }>
  /** The names of the platforms this board syncs with, as configured: none means a tick has nothing to do. */
  readonly syncs?: readonly string[]
  /** Throws, saying why, when the sync can't run: a secret it names with `env()` isn't set. Said to the owner only. */
  syncCheck?(): void
  /**
   * The platforms this board's sync last found down, by the sync's name: how many answers in a row said so, since
   * when, and when it asks again. Read from the board, so any process sees them; reads no secret.
   */
  syncOutages?(): Promise<{ key: string; times: number; since: string; until: string }[]>
  /** What sync holds back from the platforms that the caller may read: a run's writes after its task's thread held untrusted text. */
  syncHeld(caller: Caller): Promise<ReturnType<typeof holds.heldList>>
  /** Lets what sync holds of a message go out, once, as it stands. A person's, outside any run. */
  syncRelease: Op<typeof holds.release>
  /** Who holds a task's live claim, and at what epoch: what a run's token is checked against when the server makes one. */
  liveClaim?(task: number): Promise<LiveClaim | null>
  /** Imports what is waiting and delivers what is owed. Whoever holds the board's `sync` lease calls it. */
  syncTick(): Promise<{ imported: number; delivered: number; failed: number; skipped?: string[] }>

  /** Writes a consistent copy of the board to `path`, while others keep writing. File boards only. */
  backup(path: string): Promise<{ path: string; files?: string }>

  /**
   * Removes events older than `days` that nothing still needs, after a checkpoint of the tables, and writes
   * them to a file beside the board unless `archive` is false. File boards only.
   */
  compact(request: { days?: number; archive?: boolean }): Promise<compaction.Compacted>

  /** Every stored cursor that holds compaction back: its owner, its place, and how long it has been behind. File boards only. */
  cursors(): Promise<ReturnType<typeof compaction.cursors>>

  /** Forgets a stored cursor, and records that in the log as `cursor.dropped`. File boards only. */
  dropCursor(caller: Caller, request: { name: string; of?: string }): Promise<ReturnType<typeof compaction.dropCursor>>

  /**
   * What this machine's proof record says of a task, for a runner that just claimed it: whether its check is the
   * one recorded, and which tasks it needs were completed without a verdict recorded. File boards only: a served
   * board answers its checks itself, and a runner there asks nothing.
   */
  proof?(id: number): Promise<tasks.Proof>

  /** What a person's vouch for a task would record, and the token `taskUnblock` takes to record exactly that. File boards only. */
  vouchPreview?(id: number): Promise<tasks.VouchPreview | null>

  close(): void
}
