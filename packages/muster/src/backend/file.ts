import { randomBytes } from 'node:crypto'
import { chmodSync, cpSync, existsSync, mkdirSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { join, resolve } from 'node:path'
import type { Context } from '../core/context.ts'
import { messageFor } from '../core/context.ts'
import * as blocks from '../core/blocks.ts'
import * as compaction from '../core/compact.ts'
import { causeKeyFrom } from '../core/causes.ts'
import * as deliveries from '../core/deliveries.ts'
import * as files from '../core/files.ts'
import type { FileStore } from '../store/files.ts'
import * as leases from '../core/leases.ts'
import * as makers from '../core/makers.ts'
import * as messages from '../core/messages.ts'
import * as presence from '../core/presence.ts'
import * as reads from '../core/reads.ts'
import * as report from '../core/report.ts'
import * as schedules from '../core/schedules.ts'
import * as sourceState from '../core/source-state.ts'
import * as tasks from '../core/tasks.ts'
import * as workflows from '../core/workflows.ts'
import { Failure, misuse } from '../failure.ts'
import { profileName, type Caller } from '../model.ts'
import { sameProcess } from '../process.ts'
import { ensureSchema, settle } from '../store/schema.ts'
import { isBusyFailure, openDb, ownerOnly, type Db } from '../store/sqlite.ts'
import { catchUp, deliverPending, holdCatchUp, importPending, outages, readPending, receive, type Sync } from '../sync/engine.ts'
import { workingPending } from '../sync/working.ts'
import { heldList, release as releaseHeld } from '../sync/holds.ts'
import { resolveSync } from '../sync/declare.ts'
import { fetchFiles } from '../sync/files.ts'
import { boardKey, retiredKeys } from '../serve/token.ts'
import { configDir } from '../cli/claims.ts'
import { appendProofs, compactProofs, readProofs } from './proofs.ts'
import { dbRegistry, mintToken, type Registry } from '../serve/tokens.ts'
import { dbJoins } from '../serve/joins.ts'
import { ROUTES } from '../serve/routes.ts'
import type { Backend } from './types.ts'

export type FileOptions = {
  /** The folder the board's file is in. Default: `MUSTER_DIR`, or `~/.muster`. */
  dir?: string
  /** The board's name: `<dir>/<name>.db`. Default `main`. */
  name?: string
  /** The key tokens are signed with, and the list of tokens made. Default: the ones kept for this board in the config folder. */
  key?: Buffer
  tokens?: Registry
  /** How a long-lived process pauses between tries to open a board another process holds. For tests. */
  wait?: (ms: number) => Promise<void>
  /** Keeps the board in memory: nothing is written, and it's gone with the process. For tests. */
  memory?: boolean
  now?: () => Date
  alive?: (pid: number, start: string) => boolean
  /** Who a caller with no token is. Default: this OS user. */
  principal?: string
  /** The platforms this board syncs with: secrets named with `env()` are read on first use. */
  sync?: Sync
  /**
   * Whether sync holds what a run's agent writes once its task's thread held untrusted text, until a person
   * releases it (`mu sync release`). Default true. False sends it as any other write, replies to synced
   * threads included, without waiting for a person.
   */
  holdUntrustedSync?: boolean
  fetch?: typeof fetch
  /**
   * Where the board keeps its files' bytes. Default: the folder beside its file. The board remembers the first
   * store it is given, and refuses files to a process with none, or another; see `FileStore`.
   */
  files?: FileStore
  /**
   * The folder of the board's proof record (see `backend/proofs.ts`). Default: `proofs/` in muster's config
   * folder. A process that can't write it, as a confined agent can't, writes the board all the same, unrecorded.
   */
  proofs?: string
}

const BOARD_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/

export function boardPath(options: { dir?: string; name?: string } = {}): string {
  const name = options.name ?? process.env.MUSTER_BOARD ?? 'main'
  if (!BOARD_NAME.test(name)) throw misuse('invalid_board', `"${name}" isn't a board name.`, 'A board name is lowercase letters, numbers, "-" and "_".')
  const dir = options.dir ?? process.env.MUSTER_DIR ?? join(homedir(), '.muster')
  return join(resolve(dir), `${name}.db`)
}

/** A board in a SQLite file, answered in this process. Every process that opens it is one trust domain. */
export function file(options: FileOptions = {}): Backend {
  let resolved: string | null = null
  // Worked out on first use, so a bad name is that call's failure, like any other.
  const where = () => (resolved ??= options.memory ? ':memory:' : boardPath(options))
  let db: Db | null = null
  let checkpointed = 0
  let ticked = 0
  let held = false
  let synced: Sync | null = null
  /** The sync with its env() secrets read, the first time it is needed. A variable that isn't set is refused each time, by name. */
  const syncOf = () => (synced ??= resolveSync(options.sync ?? {}))
  /** Once per process, before the first webhook or catch-up: where catching up starts is what was received before. */
  const hold = () => {
    if (held) return
    const sync = syncOf()
    held = true
    holdCatchUp(ctx(), sync)
  }
  const open = (): Db => {
    if (db) return db
    const path = where()
    const opened = openDb(path)
    try {
      ensureSchema(opened)
    } catch (error) {
      opened.close()
      if (String((error as Error).message).startsWith('store_too_new')) {
        throw new Failure('store_too_new', `The board at ${path} was made by a newer muster.`, { hint: 'Update muster.' })
      }
      throw error
    }
    db = opened
    return opened
  }
  // A long-lived process waits for a busy file without blocking its thread, then opens it as above.
  let readying: Promise<void> | null = null
  const ready = (): Promise<void> => {
    if (db || options.memory) return Promise.resolve()
    readying ??= settle(where(), options.wait ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))))
      .then(
        () => void open(),
        (error) => {
          // Still busy: the next caller tries again. Anything else is said as opening it says it.
          if (isBusyFailure(error)) throw error
          open()
        },
      )
      .catch((error) => {
        // Whatever failed, the next caller starts again rather than being handed this failure for good.
        readying = null
        throw error
      })
    return readying
  }
  const ctx = (): Context => {
    const c: Context = { db: open(), now: options.now ?? (() => new Date()), alive: options.alive ?? sameProcess, causeKey, causeKeys, ...(options.files ? { files: options.files } : {}) }
    seal(c)
    return c
  }
  // The proof record is sealed by the first process that opens the board and can write it: see `tasks.proofSeal`.
  // Asked once per process: a seal anywhere in the record counts. A process that can't write it, as a confined agent, tries once.
  let sealAsked = false
  const seal = (c: Context) => {
    if (sealAsked || options.memory) return
    sealAsked = true
    // Quiet, as the record is everywhere: a seal that fails leaves the record unsealed, which proves nothing, and the
    // next process asks again. It never fails the write or read this process opened the board for.
    try {
      const entries = readProofs(proofsDir(), where())
      if (!entries.some((entry) => entry.kind === 'sealed')) appendProofs(proofsDir(), where(), tasks.proofSeal(c, entries))
    } catch {
      // Unsealed: see above.
    }
  }
  // Cause handles are made and checked with a key of their own, from the board's signing key, so the processes a
  // host wakes on this machine check them too. It is read each time, never kept, so a host and what it wakes
  // agree after the key is rotated; a handle made just before checks with the retired key. A board in memory
  // with no key given is this process's alone.
  const memoryKey = options.memory && !options.key ? randomBytes(32) : null
  const causeKey = () => memoryKey ?? causeKeyFrom(signingKey())
  const causeKeys = () => (memoryKey ? [memoryKey] : [causeKeyFrom(signingKey()), ...oldKeys().map(causeKeyFrom)])
  /** The board's list of the tokens it made: a table in the board itself. */
  const signingKey = () => options.key ?? boardKey(where())
  const oldKeys = () => (options.key ? [] : retiredKeys(where()))
  // Told of every token this process revokes, whichever way it is asked: what ends a served board's open feeds at once.
  const revokers = new Set<(id: string) => void>()
  const registry = (): Registry => {
    const kept = options.tokens ?? dbRegistry(open(), () => (options.now ?? (() => new Date()))().getTime())
    return {
      ...kept,
      revoke(id) {
        const done = kept.revoke(id)
        if (done) {
          for (const listener of [...revokers]) {
            try {
              listener(id)
            } catch {
              // The token is revoked: a listener that fails is its own problem.
            }
          }
        }
        return done
      },
    }
  }
  const principal = options.principal ?? `local:user:${userInfo().username.toLowerCase().replace(/[^a-z0-9_.-]/g, '-')}`

  // A caller held to some channels is told which are private, so the rules can keep it out of them.
  const narrowed = (c: Context, caller: Caller): Caller =>
    caller.can ? { ...caller, privates: (c.db.raw.prepare('select path from channels where private = 1').all() as { path: string }[]).map((row) => row.path) } : caller

  const op =
    <R, T>(fn: (ctx: Context, caller: Caller, request: R) => T) =>
    async (caller: Caller, request: R): Promise<T> => {
      const c = ctx()
      return fn(c, narrowed(c, caller), request)
    }

  // The proof record: appended to after a write commits, by whoever can write the config folder. A board in memory keeps none.
  const proofsDir = () => options.proofs ?? join(configDir(), 'proofs')
  const record = (entries: (tasks.ProofEntry | null)[]) => {
    if (options.memory) return
    const kept = entries.filter((entry): entry is tasks.ProofEntry => entry !== null)
    // Quiet by design: a confined agent can't write it, and its own board write must go on as if nothing were there.
    if (kept.length) appendProofs(proofsDir(), where(), kept)
  }
  /** The `spec` of each task the write made: one answered again under an idempotency key made none, and is left as recorded. */
  const specs = (list: readonly tasks.Task[], before: number) => {
    const c = ctx()
    return list.filter((task) => task.id > before).map((task) => tasks.proofSpec(c, task.id))
  }
  const lastId = () => (ctx().db.raw.prepare('select coalesce(max(id), 0) as id from tasks').get() as { id: number }).id
  const claimEntry = (task: tasks.Task, workspace: boolean): tasks.ProofEntry => ({ kind: 'claim', task: task.id, epoch: task.claim!.epoch, check: task.check ? tasks.checkHash(task.check) : null, workspace })

  const backend: Backend = {
    kind: 'file',
    get where() {
      return where()
    },
    ready,
    async self(profile) {
      return { principal, profile: profile === null ? null : profileName(profile) }
    },
    registry,
    signingKey,
    retiredKeys: oldKeys,
    leases: {
      take: async (request) => leases.take(ctx(), request),
      renew: async (request) => leases.renew(ctx(), request),
      release: async (request) => leases.release(ctx(), request),
      holder: async (name) => leases.holder(ctx(), name),
    },
    sourceState: {
      get: async (name) => sourceState.get(ctx(), name),
      set: async (name, value) => sourceState.set(ctx(), name, value, ctx().now().getTime()),
      health: async (name) => sourceState.health(ctx(), name),
      failing: async (where, error, message) => sourceState.failing(ctx(), where, error, message),
      working: async (where) => sourceState.working(ctx(), where),
      dropped: async (where, count, why) => sourceState.dropped(ctx(), where, count, why),
      declare: async (sources) => sourceState.declare(ctx(), sources),
    },
    deliveries: {
      read: async (request) => deliveries.read(ctx(), request),
      begin: async (request) => deliveries.begin(ctx(), request),
      finish: async (request) => deliveries.finish(ctx(), request),
      advance: async (caller, request) => deliveries.advance(ctx(), caller, request),
      refuse: async (request) => deliveries.refuse(ctx(), request),
      skip: async (request) => deliveries.skip(ctx(), request),
      used: async (request) => deliveries.used(ctx(), request),
      usedSince: async (request) => deliveries.usedSince(ctx(), request),
      cause: async (request) => deliveries.cause(ctx(), request),
    },
    onAppend: (listener) => open().onAppend(listener),
    onRevoke(listener) {
      revokers.add(listener)
      return () => revokers.delete(listener)
    },
    joinStore: () => dbJoins(open(), () => (options.now ?? (() => new Date()))().getTime()),
    // On the board's own machine the caller is its owner: they answer requests to join.
    joins: {
      ask: async (request) => dbJoins(open(), () => (options.now ?? (() => new Date()))().getTime()).ask(request),
      poll: async (request) => dbJoins(open(), () => (options.now ?? (() => new Date()))().getTime()).poll(request.code, request.secret),
      list: async () => ({ joins: dbJoins(open(), () => (options.now ?? (() => new Date()))().getTime()).list() }),
      approve: async (request) => {
        const joins = dbJoins(open(), () => (options.now ?? (() => new Date()))().getTime())
        const join = joins.pending(request.code)
        if (Object.keys(request.can ?? {}).length === 0) throw misuse('invalid_token', 'Say what the agent may do: --can <channel>=read,post.')
        const made = mintToken(signingKey(), registry(), { principal, claims: null }, { profile: join.profile, can: request.can, ttl: request.ttl, ...(request.noSync ? { noSync: true } : {}) }, (options.now ?? (() => new Date()))().getTime())
        return { join: joins.answer(join.code, made.token), record: made.record }
      },
      deny: async (request) => ({ join: dbJoins(open(), () => (options.now ?? (() => new Date()))().getTime()).answer(request.code, null) }),
    },
    // On the board's own machine the caller is its owner, who may make any token.
    tokens: {
      create: async (request) => mintToken(signingKey(), registry(), { principal, claims: null, claimOf: (task) => tasks.liveClaim(ctx(), task) }, request, (options.now ?? (() => new Date()))().getTime()),
      list: async () => ({ tokens: registry().list((options.now ?? (() => new Date()))().getTime()) }),
      revoke: async (request) => {
        if (!registry().revoke(request.id)) throw new Failure('not_found', 'No such token.')
        return { revoked: request.id }
      },
      exchange: async () => {
        throw new Failure('exchange_closed', 'A board on this machine needs no token.', { hint: "A workload's token is exchanged at a served board: pass --url or set MUSTER_URL." })
      },
    },
    post: op(messages.post),
    reply: op(messages.reply),
    edit: op(messages.edit),
    remove: op(messages.remove),
    label: op(messages.label),
    react: op(messages.react),
    createChannel: op(messages.createChannel),
    workflowRequest: op(workflows.request),
    readChannel: op(reads.readChannel),
    readThread: op(reads.readThread),
    events: op(reads.events),
    channels: async (caller, request) => {
      const c = ctx()
      return reads.channels(c, narrowed(c, caller), request)
    },
    search: op(reads.search),
    actors: async (caller) => {
      const c = ctx()
      return reads.actors(c, narrowed(c, caller))
    },
    actorMaker: op(makers.confirmMaker),
    presence: async (caller, request) => presence.presence(ctx(), caller, request),
    head: async () => reads.head(ctx()),
    cursorGet: async (caller, name) => reads.cursorGet(ctx(), caller, name),
    cursorSet: async (caller, name, seq) => reads.cursorSet(ctx(), caller, name, seq),
    taskCreate: async (caller, request) => {
      const before = lastId()
      const made = await op(tasks.create)(caller, request)
      const claimed = made.token !== undefined && request.claim?.verifier !== undefined && made.task.claim ? [claimEntry(made.task, false)] : []
      record([...specs([made.task], before), ...claimed])
      return made
    },
    taskPlan: async (caller, request) => {
      const before = lastId()
      const made = await op(tasks.plan)(caller, request)
      record(specs(made.tasks, before))
      return made
    },
    taskPlanStages: async (caller, request) => {
      const before = lastId()
      const made = await op(tasks.planStages)(caller, request)
      record(specs(made.stages.flat(), before))
      return made
    },
    taskClaim: async (caller, request) => {
      const claimed = await op(tasks.claim)(caller, request)
      // A runner's claim: it keeps a verifier, for the task's check or its workspace's import.
      if (request.verifier !== undefined && claimed.task.claim) record([claimEntry(claimed.task, request.workspace === true)])
      return claimed
    },
    taskRenew: op(tasks.renew),
    taskRelease: op(tasks.release),
    taskComplete: op(tasks.complete),
    taskFail: op(tasks.fail),
    taskVerdict: async (caller, request) => {
      const before = tasks.findTask(ctx(), request.id)
      const answered = await op(tasks.verdict)(caller, request)
      // Only a verdict that completed the task, under the claim it was answered for.
      if (answered.task.state === 'completed' && before?.claim) {
        record([{ kind: 'pass', task: before.id, epoch: before.claim.epoch, check: before.check ? tasks.checkHash(before.check) : null, result: tasks.resultHash(answered.task.result) }])
      }
      return answered
    },
    taskBlock: op(tasks.block),
    taskUnblock: async (caller, request) => {
      // Only a person's explicit vouch is recorded, from the record's own proof: never the board's hold, which an
      // agent can write. And only what they were shown: the unblock's own write checks the board still gives their token.
      const entries = request.vouch !== undefined && !options.memory ? readProofs(proofsDir(), where()) : undefined
      const done = await op((c: Context, who: Caller, req: typeof request) => tasks.unblock(c, who, req, entries))(caller, request)
      if (done.vouched) record(done.vouched.entries)
      return done
    },
    vouchPreview: options.memory ? undefined : async (id: number) => tasks.proofVouch(ctx(), id, readProofs(proofsDir(), where())),
    taskAnswer: op(tasks.answer),
    taskReopen: async (caller, request) => {
      const done = await op(tasks.reopen)(caller, request)
      // No earlier verdict stands for it now; its check and needs stay as the record has them.
      if (done.changed) record([{ kind: 'reopened', task: done.task.id }])
      return done
    },
    taskCancel: op(tasks.cancel),
    taskAssign: op(tasks.assign),
    taskDropWorkspace: async (caller, request) => {
      const done = await op(tasks.dropWorkspace)(caller, request)
      if (done.changed) record([{ kind: 'dropped', task: done.task.id }])
      return done
    },
    taskNeeds: async (caller, request) => {
      const done = await op(tasks.setNeeds)(caller, request)
      // The needs this person gave, beside the check the record has: never the board's, which an agent may have changed.
      if (!options.memory) record([tasks.proofNeeds(ctx(), done.task.id, request.needs, readProofs(proofsDir(), where()))])
      return done
    },
    proof: options.memory ? undefined : async (id: number) => tasks.proof(ctx(), id, readProofs(proofsDir(), where())),
    taskList: async (caller, request) => {
      const c = ctx()
      return tasks.list(c, narrowed(c, caller), request)
    },
    task: async (caller, id) => {
      const c = ctx()
      messageFor(c, narrowed(c, caller), id)
      return tasks.findTask(c, id)
    },
    taskReport: async (caller, request) => {
      const c = ctx()
      return report.report(c, narrowed(c, caller), request)
    },
    budgetSet: op(tasks.setBudget),
    budgets: async (caller) => {
      const c = ctx()
      return tasks.budgets(c, narrowed(c, caller))
    },
    // The bytes go to a store outside any write, between what may refuse them and the record that keeps them.
    filePut: async (caller, request) => {
      const c = ctx()
      const who = narrowed(c, caller)
      const store = files.storeOf(c)
      if (store === null) return files.filePut(c, who, request)
      const { record, bytes } = files.fileCheck(c, who, request)
      await store.put(record.id, bytes)
      return files.fileKept(c, who, record, bytes, store)
    },
    fileGet: async (caller, request) => {
      const c = ctx()
      return files.fileGet(c, narrowed(c, caller), request)
    },
    schemaAdd: op(blocks.schemaAdd),
    schemaList: async () => blocks.schemaList(ctx()),
    scheduleCreate: op(schedules.create),
    scheduleCancel: op(schedules.cancel),
    sourceList: async (caller) => {
      const c = ctx()
      // A private channel is known to a narrowed token only by name: as every read here, it is told which ones are.
      return sourceState.list(c, narrowed(c, caller))
    },
    scheduleList: async (caller) => {
      const c = ctx()
      return schedules.list(c, narrowed(c, caller))
    },
    scheduleTick: async () => {
      const c = ctx()
      // The ticker also keeps the write-ahead log from growing while readers hold it open.
      const now = c.now().getTime()
      // Ticks come every second. A long gap between two means the machine slept: leases get that time back.
      if (ticked !== 0 && now - ticked > 60_000) tasks.grace(c, now - ticked, ticked)
      ticked = now
      if (now - checkpointed >= 300_000) {
        checkpointed = now
        try {
          c.db.raw.exec('pragma wal_checkpoint(passive)')
        } catch {
          // A busy checkpoint is tried again next time.
        }
      }
      return schedules.tick(c, (token) => registry().stopped(token))
    },
    backup: async (path) => {
      const target = resolve(path)
      if (existsSync(target)) throw new Failure('exists', `There is already a file at ${target}.`, { hint: 'Name a new file: a backup never writes over one.' })
      const filesTo = target.replace(/\.db$/, '') + '.files'
      if (existsSync(filesTo)) throw new Failure('exists', `There is already something at ${filesTo}.`, { hint: 'Name a new file: a backup never writes over one.' })
      // A copy of every message, wherever it is put: made empty and its owner's alone to read before
      // SQLite writes into it, so it is never readable by others, not even while it is written.
      ownerOnly(target)
      ctx().db.raw.exec(`vacuum into '${target.replaceAll("'", "''")}'`)
      // Files are stored by what they hold and never change, so copying them after the database is enough:
      // every file the copy names is there, and one stored since is harmless.
      const from = files.filesDir(ctx())
      if (from && existsSync(from)) {
        mkdirSync(filesTo, { mode: 0o700 })
        chmodSync(filesTo, 0o700)
        cpSync(from, filesTo, { recursive: true })
        return { path: target, files: filesTo }
      }
      return { path: target }
    },
    compact: async (request) => {
      const c = ctx()
      // Beside the board, named for the events it holds, so a run again after a crash writes the same file.
      const archive = request.archive === false || c.db.path === ':memory:' ? null : ({ from, to }: { from: number; to: number }) => `${c.db.path.replace(/\.db$/, '')}.events-${from}-${to}.jsonl`
      const compacted = compaction.compact(c, { ...(request.days !== undefined ? { days: request.days } : {}), archive })
      // The proof record, past its size bound, keeps only what a proof still reads.
      if (!options.memory) compactProofs(proofsDir(), where())
      return compacted
    },
    cursors: async () => compaction.cursors(ctx()),
    dropCursor: async (caller, request) => compaction.dropCursor(ctx(), caller, request),
    syncs: Object.freeze(Object.keys(options.sync ?? {})),
    syncCheck: () => void syncOf(),
    syncOutages: async () => outages(ctx()),
    syncHeld: async (caller) => heldList(ctx(), caller),
    syncRelease: op(releaseHeld),
    liveClaim: async (task) => tasks.liveClaim(ctx(), task),
    syncReceive: async (key, received) => {
      hold()
      return receive(ctx(), syncOf(), key, received)
    },
    syncTick: async () => {
      const sync = syncOf()
      if (Object.keys(sync).length === 0) return { imported: 0, delivered: 0, failed: 0 }
      // What the platforms sent while nothing here was listening: noted once per process, read on every tick until
      // a read gets to the end, so one that was refused or cut short, or noted by `mu serve`, is still read.
      hold()
      const caught = await catchUp(ctx(), sync, options.fetch ?? fetch)
      // What a webhook only pointed at is read here, and files that came with one, or a catch-up read, are
      // fetched here: not while the platform waits for its answer.
      await readPending(ctx(), sync, options.fetch ?? fetch)
      await fetchFiles(ctx(), sync, options.fetch ?? fetch)
      const inbound = importPending(ctx(), sync)
      const outbound = await deliverPending(ctx(), sync, options.fetch ?? fetch, options.holdUntrustedSync !== false)
      // After what was said has gone out, so a run's summary is there before the thread stops showing as worked on.
      await workingPending(ctx(), sync, options.fetch ?? fetch, options.holdUntrustedSync !== false)
      const skipped = [...caught.skipped, ...inbound.stale, ...outbound.stale]
      return { imported: inbound.imported, delivered: outbound.delivered, failed: inbound.failed + outbound.failed, ...(skipped.length ? { skipped } : {}) }
    },
    close() {
      db?.close()
      db = null
    },
  }
  // Who is listening: every call a caller makes is noted, at most once in 15 seconds, once it is answered, so
  // `mu serve` notes its callers too. A board that couldn't be opened notes nothing, and a note never fails the call.
  for (const route of ROUTES) {
    if (route === 'presence') continue
    const answer = backend[route] as (caller: Caller, ...rest: unknown[]) => Promise<unknown>
    ;(backend as Record<string, unknown>)[route] = async (caller: Caller, ...rest: unknown[]) => {
      try {
        return await answer(caller, ...rest)
      } finally {
        if (db) presence.heard(ctx(), caller)
      }
    }
  }
  return backend
}
