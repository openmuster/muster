import { hostname } from 'node:os'
import { Failure } from '../failure.ts'
import type { Board } from '../handle.ts'
import { holdLease, LEASE_TTL, type Held, type Leases } from '../daemon/lease.ts'
import { fileType, type Caller } from '../model.ts'
import { jittered, rate, type Rate } from './rate.ts'
import { DROPPED_LABEL, itemFile, itemKey, itemText, type CheckedSource, type SourceApi, type SourceItem } from './source.ts'

/** The longest a source that keeps failing waits before it is started again. */
export const SOURCE_PAUSE_MAX = 300_000
/** How long a source must have run before it fails for a failure in a row to start over: one that ran this long was working. */
export const SOURCE_STEADY = 60_000
/** How long a source that failed once waits before it is started again; each failure in a row doubles it. */
export const SOURCE_PAUSE = 1000

/** A sleep that a stop cuts short. */
const sleeper = (stop: AbortSignal) => (ms: number) =>
  new Promise<void>((resolve) => {
    if (stop.aborted) return resolve()
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      stop.removeEventListener('abort', done)
      resolve()
    }
    stop.addEventListener('abort', done)
  })

/** Resolves once `signal` aborts. */
const stopped = (signal: AbortSignal) => new Promise<void>((resolve) => (signal.aborted ? resolve() : signal.addEventListener('abort', () => resolve(), { once: true })))

/** This machine's name, as a source's `on` is compared with it. */
export const thisHost = () => hostname()

/**
 * The caller a source writes as: `source:<name>`, holding post in its one channel and nothing else, marked as
 * writing for that source, so what it writes is marked as from outside, mentions nobody and is 0 hops. Made by
 * the host here, never by a request: no token can say it writes for a source.
 */
export const sourceCaller = (source: Pick<CheckedSource, 'name' | 'channel'>): Caller => ({ principal: `source:${source.name}`, profile: null, can: { [source.channel]: ['post'] }, meter: '', source: source.name })

/**
 * Writes one item, once per key: a message, or a task (held unless the module said `ready`). `dropped` is how many
 * items were dropped over `perMinute` before this one, said on it as the label `dropped`. A file the item carries is
 * stored first, as the source: one the board won't store is a failure with the code `attach`, and nothing is written.
 */
export async function write(team: Board, source: CheckedSource, item: unknown, dropped = 0): Promise<{ id: number }> {
  const checked = itemText(source.name, item)
  const { key, text } = checked
  const labels = dropped > 0 ? { ...checked.labels, [DROPPED_LABEL]: String(dropped) } : checked.labels
  const caller = sourceCaller(source)
  const file = itemFile(source.name, item as SourceItem)
  let attachments = {}
  if (file) {
    try {
      attachments = { attachments: [await team.backend.filePut(caller, { name: file.name, type: file.type ?? fileType(file.name), data: Buffer.from(file.data.buffer, file.data.byteOffset, file.data.byteLength).toString('base64') })] }
    } catch (error) {
      throw Object.assign(new Error(`couldn't put ${file.name} on the board: ${error instanceof Error ? error.message : String(error)}`), { code: 'attach' })
    }
  }
  // An item emitted again answers with what it wrote the first time, whatever its text says now: nothing is written twice.
  const request = { channel: source.channel, text, labels, ...attachments, idempotencyKey: itemKey(source.name, key), idempotencyMatch: 'shape' as const }
  if (source.creates === 'message') return { id: (await team.backend.post(caller, request)).id }
  // Held unless the owner said otherwise: its brief is words from outside, and somebody looks before an agent works on it.
  const hold = source.ready ? {} : { hold: { kind: 'source', reason: `From the source "${source.name}".` } }
  return { id: (await team.backend.taskCreate(caller, { ...request, ...(source.for ? { for: source.for } : {}), ...hold })).message.id }
}

/** A short, fixed word for why a source failed, safe in the log: its own code, a muster reason, or `error`. Never its words. */
export function failureCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code === 'string' && /^[a-z][a-z0-9_]{0,31}$/.test(code)) return code
  if (error instanceof Failure) return error.reason
  return 'error'
}

/** What a source's `start` is given: writes and a cursor, both refused once `signal` is aborted, and a log line with its name. */
export function sourceApi(team: Board, source: CheckedSource, signal: AbortSignal, log: (line: string) => void, limit: Rate = rate(source.perMinute)): SourceApi {
  const state = () => {
    if (!team.backend.sourceState) throw new Failure('invalid_source', `Source "${source.name}" keeps its cursor in the board's file, and this board is at a URL.`)
    return team.backend.sourceState
  }
  const where = { name: source.name, channel: source.channel }
  return {
    name: source.name,
    signal,
    emit: async (item) => {
      // Stopped here: what a timer it left behind emits is nothing, never an error nobody catches.
      if (signal.aborted) return { id: null }
      // A bad item is the source's mistake, said at once: it takes no slot and drops nothing.
      itemText(source.name, item)
      itemFile(source.name, item)
      const slot = limit.take()
      if (slot === null) {
        if (limit.logNow()) log(`${'dropped'.padEnd(9)} ${source.name}  over ${source.perMinute} a minute: what it emits is dropped until there is room`)
        return { id: null }
      }
      let written: { id: number }
      try {
        written = await write(team, source, item, slot.dropped)
      } catch (error) {
        slot.undo()
        throw error
      }
      // The drops it carried are said on the board as well, at most once a minute, summed.
      const said = limit.report(slot.dropped)
      if (said !== null) await state().dropped(where, said, 'rate').catch((error) => log(`error     ${source.name}  while saying what it dropped: ${(error as Error).message}`))
      return written
    },
    log: (line) => log(`${'source'.padEnd(9)} ${source.name}  ${line}`),
    cursor: {
      get: () => state().get(source.name),
      set: async (value) => {
        if (signal.aborted) return
        await state().set(source.name, value)
      },
    },
    failing: async (error) => {
      if (signal.aborted) return
      const message = error instanceof Error ? error.message : String(error)
      log(`${'failing'.padEnd(9)} ${source.name}  ${message}`)
      await state().failing(where, failureCode(error), message)
    },
    working: async () => {
      if (signal.aborted) return
      if (await state().working(where)) log(`${'working'.padEnd(9)} ${source.name}  works again`)
    },
  }
}

/**
 * Runs one source in this process, under its own lease, `source:<name>`, so one host runs it however many run the
 * module, and another takes over within a lease once this one stops renewing. A source with `on` runs only on that
 * machine. A start that throws is said in the log and started again after a pause that doubles with each failure
 * in a row. Nothing it meets ends this but a stop.
 */
export async function sourceLoop(team: Board, leases: Leases, source: CheckedSource, stop: AbortSignal, options: { lease?: { ttl?: number; every?: number; wait?: number }; host?: string; steady?: number; random?: () => number }, log: (line: string) => void): Promise<void> {
  if (!source.enabled) {
    log(`disabled  ${source.name}  enabled: false in the board module`)
    return
  }
  const here = options.host ?? thisHost()
  if (source.on !== null && source.on !== here) {
    log(`elsewhere ${source.name}  runs on ${source.on}, not ${here}`)
    return
  }
  const sleep = sleeper(stop)
  // One minute's count for the source in this process, kept across its restarts here: a start that fails is no way round it.
  const limit = rate(source.perMinute)
  const ttl = options.lease?.ttl ?? LEASE_TTL
  let failing = 0
  // Whether its last start failed: it works again only once a start stays up.
  let startFailed = false
  while (!stop.aborted) {
    let held: Held | null = null
    // Aborted when this host stops or loses the lease: the source stops looking, and its emits are refused.
    const run = new AbortController()
    const end = () => run.abort()
    stop.addEventListener('abort', end, { once: true })
    try {
      held = await holdLease(leases, `source:${source.name}`, { ...options.lease, sleep, stop, onLost: end })
    } catch (error) {
      log(`error     ${source.name}  ${(error as Error).message}`)
      stop.removeEventListener('abort', end)
      await sleep(SOURCE_PAUSE)
      continue
    }
    if (!held) {
      stop.removeEventListener('abort', end)
      // Another host runs it. Look again once its lease could have lapsed.
      await sleep(ttl)
      continue
    }
    const api = sourceApi(team, source, run.signal, log, limit)
    try {
      log(`started   ${source.name}`)
      let cleanup: void | (() => void) = undefined
      const began = Date.now()
      // After a start that failed, a source works again once it has stayed up a while: a command that prints a
      // line and dies is still failing, however many lines it got out.
      const steady = startFailed ? setTimeout(() => void api.working().then(() => (startFailed = false), () => {}), options.steady ?? SOURCE_STEADY) : null
      try {
        cleanup = await source.start(api)
        failing = 0
        await stopped(run.signal)
      } catch (error) {
        if (steady) clearTimeout(steady)
        if (!run.signal.aborted) {
          startFailed = true
          await api.failing(error).catch((noted) => log(`error     ${source.name}  while noting a failure: ${(noted as Error).message}`))
        }
        // A source that ran a good while and then failed (a followed command that ended) was working: it starts over at the shortest pause.
        if (Date.now() - began >= (options.steady ?? SOURCE_STEADY)) failing = 0
        failing += 1
        const pause = jittered(Math.min(SOURCE_PAUSE_MAX, SOURCE_PAUSE * 2 ** (failing - 1)), options.random)
        log(`error     ${source.name}  ${(error as Error).message}  (starts again in ${Math.round(pause / 1000)}s)`)
        run.abort()
        await sleep(pause)
      } finally {
        if (steady) clearTimeout(steady)
        try {
          if (typeof cleanup === 'function') cleanup()
        } catch (error) {
          log(`error     ${source.name}  while stopping: ${(error as Error).message}`)
        }
      }
      if (held.lost()) log(`lost      ${source.name}  another host runs it now`)
    } finally {
      stop.removeEventListener('abort', end)
      // Drops not yet said are said before the lease goes: another host starts with none to say.
      const owed = limit.flush()
      if (owed > 0) await team.backend.sourceState?.dropped({ name: source.name, channel: source.channel }, owed, 'rate').catch(() => {})
      await held.release()
    }
  }
}
