import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Failure, misuse } from '../failure.ts'
import { fileName, fileNameProblem, type Attachment, type Caller } from '../model.ts'
import { allowed, messageFor, type Context } from './context.ts'
import { DISK, type FileStore } from '../store/files.ts'

/** The largest file a board takes in one request. */
export const FILE_MAX = 25 * 1024 * 1024

/** Where a board's files live: a folder beside its file, each named by the hash of what it holds. */
export const filesDir = (ctx: Context) => (ctx.db.path === ':memory:' ? null : ctx.db.path.replace(/\.db$/, '') + '.files')

const memory = new WeakMap<object, Map<string, Buffer>>()
const held = (ctx: Context) => {
  let map = memory.get(ctx.db.raw)
  if (!map) memory.set(ctx.db.raw, (map = new Map()))
  return map
}

/** What a narrowed token may store in a day. A full caller is the board's owner, and has no allowance to run out. */
export const FILE_ALLOWANCE = 100 * 1024 * 1024

const spent = new WeakMap<object, Map<string, { day: number; bytes: number }>>()
/** Counts a narrowed caller's bytes for the day, in this process: enough to stop one token filling the disk. */
function spend(ctx: Context, caller: Caller, bytes: number) {
  let map = spent.get(ctx.db.raw)
  if (!map) spent.set(ctx.db.raw, (map = new Map()))
  const key = `${caller.principal}+${caller.meter ?? caller.profile ?? ''}`
  const day = Math.floor(ctx.now().getTime() / 86_400_000)
  const used = map.get(key)?.day === day ? map.get(key)!.bytes : 0
  if (used + bytes > FILE_ALLOWANCE) throw new Failure('file_allowance', "This token has stored its day's allowance of files (100 MB).", { hint: 'Attach less, or ask whoever runs the board to store it.' })
  map.set(key, { day, bytes: used + bytes })
}

/** Stores a file and returns the record a message carries. The same bytes stored twice are one file. */
export function filePut(ctx: Context, caller: Caller, request: { name: string; type?: string; data: string }): Attachment {
  const { record, bytes } = fileCheck(ctx, caller, request)
  return fileKept(ctx, caller, record, bytes, null)
}

/**
 * Everything that may refuse a file, before its bytes go anywhere: a store over a network is never sent what
 * the board would refuse. Spends the caller's allowance.
 */
export function fileCheck(ctx: Context, caller: Caller, request: { name: string; type?: string; data: string }): { record: Attachment; bytes: Buffer } {
  if (typeof request.name !== 'string') throw misuse('invalid_file', 'A file needs a name of at most 255 characters.')
  const name = fileName(request.name)
  const problem = fileNameProblem(name)
  if (problem) throw misuse('invalid_file', problem, 'Rename it: env.example, not .env.example.')
  // A file is only ever carried by a message, so a caller who may post nowhere has no use for storing one.
  if (caller.can && !Object.values(caller.can).some((permissions) => permissions.includes('post') || permissions.includes('manage'))) {
    throw new Failure('forbidden', "This token can't post, so it can't store a file.")
  }
  const bytes = Buffer.from(request.data, 'base64')
  if (bytes.length > FILE_MAX) throw new Failure('file_too_large', `${name} is over 25 MB.`, { hint: 'Compress it, or link to it.' })
  if (caller.can) spend(ctx, caller, bytes.length)
  return { record: { id: fileId(bytes), name, type: request.type ?? 'application/octet-stream', size: bytes.length }, bytes }
}

/**
 * Records a checked file as the board's: its bytes go to the folder beside the board, or, with `store`, were put
 * there already and are noted as held. Either way, who stored it is noted (see `putter`).
 */
export function fileKept(ctx: Context, caller: Caller, record: Attachment, bytes: Buffer, store: FileStore | null): Attachment {
  const token = putter(caller)
  if (store === null && token === undefined) {
    storeBytes(ctx, bytes)
    return record
  }
  ctx.db.write(() => {
    if (store === null) storeBytes(ctx, bytes)
    else noteStored(ctx, record.id)
    if (token !== undefined) {
      ensurePuts(ctx)
      ctx.db.raw.prepare('insert or ignore into file_puts (id, jti) values (?, ?)').run(record.id, token)
    }
  })
  return record
}

/** A file's ID: the sha256 of its bytes, in hex. */
export const fileId = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

/**
 * Which files a store holds, so a message's write can ask, with no network, whether a file is there. Bookkeeping,
 * like `file_puts`: losing it loses nothing, as a file on any message is still known (see `fileKnown`).
 */
const ensureStored = (ctx: Context) => ctx.db.raw.exec('create table if not exists stored_files (id text primary key) without rowid')

/** Notes a file a store now holds. Inside a write. */
export function noteStored(ctx: Context, id: string) {
  ensureStored(ctx)
  ctx.db.raw.prepare('insert or ignore into stored_files (id) values (?)').run(id)
}

/** The board's record of where its files are: one row, or none for the folder beside it. */
const ensureKept = (ctx: Context) => ctx.db.raw.exec('create table if not exists file_store (only integer primary key check (only = 1), name text not null)')

/** Where the board says its files are, without changing anything: what a write in progress may ask. */
export function keptStore(ctx: Context): string {
  ensureKept(ctx)
  return (ctx.db.raw.prepare('select name from file_store where only = 1').get() as { name: string } | undefined)?.name ?? DISK
}

/**
 * The store this process should use for the board's files, or null for the folder beside it. The first store
 * a board is given is the one it keeps; another, or none, is refused (`files_elsewhere`), so a process never
 * looks in the wrong place, until one names the kept store as the one it `replaces`. Not inside a write.
 */
export function storeOf(ctx: Context): FileStore | null {
  const given = ctx.files
  const wanted = given?.name ?? DISK
  const kept = keptStore(ctx)
  if (kept === wanted) return wanted === DISK ? null : given!
  if (given && (kept === DISK || given.replaces === kept)) {
    ctx.db.write(() => {
      if (wanted === DISK) ctx.db.raw.prepare('delete from file_store').run()
      else ctx.db.raw.prepare('insert into file_store (only, name) values (1, ?) on conflict (only) do update set name = excluded.name').run(wanted)
    })
    return wanted === DISK ? null : given
  }
  // Which stores, by name, is for whoever runs the board: a caller over HTTP is told only that they differ.
  throw Object.assign(
    new Failure('files_elsewhere', given ? 'This board keeps its files in another store than the one this process was given.' : "This board keeps its files in a store this process wasn't given.", {
      hint: given
        ? "If you copied them across, give the new store `replaces` with the old one's name; whoever runs the board can see both in its output."
        : 'Use the board through the server that has the store (MUSTER_URL), or open it with the module that names it.',
    }),
    { cause: new Error(`the board keeps its files in ${kept}; this process was given ${wanted}`) },
  )
}

/**
 * A stored file's bytes, for the board's own use and for `fileGet` once it has said who may read them: from
 * the folder beside the board first, which holds what was stored before a store, then from the store. Null
 * when the board has none. Throws when the store can't be reached, or what it gave isn't the file.
 */
export async function readBytes(ctx: Context, id: string): Promise<Buffer | null> {
  const here = fileBytes(ctx, id)
  if (here) return here
  const store = storeOf(ctx)
  if (store === null || !/^[0-9a-f]{64}$/.test(id)) return null
  let got: Uint8Array | null
  try {
    got = await store.get(id)
  } catch (error) {
    // What the store said can name its endpoint or bucket: it goes to whoever runs the board, as the failure's
    // cause, which is never sent to a caller. The caller is told only that the store wasn't reached.
    throw Object.assign(new Failure('files_unreachable', "The board couldn't reach where it keeps its files.", { hint: 'Try again. Whoever runs the board can see why in its output.' }), {
      cause: new Error(`${store.name}: ${error instanceof Error ? error.message : String(error)}`),
    })
  }
  if (got === null) return null
  const bytes = Buffer.from(got)
  if (fileId(bytes) !== id) {
    throw Object.assign(new Failure('file_corrupt', "The board's file store gave back other bytes for that file.", { hint: 'Whoever runs the board can see which in its output.' }), {
      cause: new Error(`${store.name} gave back bytes that are not file ${id}`),
    })
  }
  return bytes
}

/**
 * Which token stored which bytes, so the token that uploaded a file may attach it before any message has it.
 * Bookkeeping, like `sync_files`: not a board fact, so not an event. The log says what happened on the board,
 * and an upload happens to no channel and is seen by no one until a message has it; the `message.posted`
 * event is the fact. Losing this table only stops a token from attaching what it stored and has not yet
 * attached, so a fold of the log needs none of it. Made here, for a board made before it existed.
 */
const ensurePuts = (ctx: Context) => ctx.db.raw.exec('create table if not exists file_puts (id text not null, jti text not null, primary key (id, jti)) without rowid')

/** Stores bytes by their hash and returns it. Callers check size and permission first. */
export function storeBytes(ctx: Context, bytes: Buffer): string {
  const id = fileId(bytes)
  const dir = filesDir(ctx)
  if (dir === null) held(ctx).set(id, bytes)
  else {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (!existsSync(join(dir, id))) writeFileSync(join(dir, id), bytes, { mode: 0o600 })
  }
  return id
}

/** A stored file's bytes by its ID, or null. For the board's own use: a caller reads through `fileGet`. */
export function fileBytes(ctx: Context, id: string): Buffer | null {
  if (!/^[0-9a-f]{64}$/.test(id)) return null
  const dir = filesDir(ctx)
  if (dir === null) return held(ctx).get(id) ?? null
  try {
    return readFileSync(join(dir, id))
  } catch {
    return null
  }
}

/** A file, for a caller who can read the message that carries it. A file's ID alone opens nothing. */
export async function fileGet(ctx: Context, caller: Caller, request: { message: number; id: string }): Promise<Attachment & { data: string }> {
  const record = fileFind(ctx, caller, request)
  const bytes = await readBytes(ctx, request.id)
  if (!bytes) throw new Failure('not_found', `The board no longer has ${record.name}.`)
  return { ...record, data: bytes.toString('base64') }
}

/** The record of a file on a message the caller can read: asked before any bytes are looked for. */
export function fileFind(ctx: Context, caller: Caller, request: { message: number; id: string }): Attachment {
  const message = messageFor(ctx, caller, request.message)
  const record = message.attachments.find((file) => file.id === request.id)
  if (!record || !/^[0-9a-f]{64}$/.test(request.id)) throw new Failure('not_found', `Message ${request.message} carries no such file.`)
  return record
}

/**
 * Whether the board has a file, asked inside a message's write, with no network: in the folder beside it, or,
 * with a store, noted as stored there or on any message, which a store never loses a file from.
 */
function fileKnown(ctx: Context, id: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(id)) return false
  const dir = filesDir(ctx)
  if (dir === null ? held(ctx).has(id) : existsSync(join(dir, id))) return true
  // A store the board keeps, or one this process was given: a board rebuilt from its log has no record of either.
  if (keptStore(ctx) === DISK && (ctx.files === undefined || ctx.files.name === DISK)) return false
  ensureStored(ctx)
  if (ctx.db.raw.prepare('select 1 from stored_files where id = ?').get(id)) return true
  return ctx.db.raw.prepare("select 1 from messages m, json_each(m.attachments) a where instr(m.attachments, ?) > 0 and json_extract(a.value, '$.id') = ? limit 1").get(id, id) !== undefined
}

/**
 * Whether `caller` may put a file on a message by its ID. The board's owner may attach any file the board has.
 * A caller held to channels may attach only bytes it stored itself, or a file on a message it may read
 * that isn't deleted: the same messages `fileGet` would give it the file through. Otherwise an ID, which is
 * only the hash of the bytes, would open any file to a token that knew or guessed it.
 */
export function fileAttachable(ctx: Context, caller: Caller, id: string): boolean {
  if (!caller.can) return fileKnown(ctx, id)
  // Whether the bytes exist is asked last, so bytes the board holds and bytes it doesn't are refused after the same work.
  return (storedBy(ctx, putter(caller), id) || onReadable(ctx, caller, id)) && fileKnown(ctx, id)
}

/**
 * Whose upload a file is, in `file_puts`: the caller's token, or, for someone who signed in through the module's
 * `authenticate` and holds none, who they are (`sso:<id>`), or, for an event source, which one (`source:<name>`, a
 * caller only the host running it makes). A token's ID is base64url, with no ":", so they never meet.
 */
const putter = (caller: Caller) => caller.token ?? (caller.principal.startsWith('sso:') || caller.source !== undefined ? caller.principal : undefined)

const storedBy = (ctx: Context, token: string | undefined, id: string) => {
  if (token === undefined) return false
  ensurePuts(ctx)
  return ctx.db.raw.prepare('select 1 from file_puts where id = ? and jti = ?').get(id, token) !== undefined
}

const onReadable = (ctx: Context, caller: Caller, id: string) => {
  const channels = ctx.db.raw
    .prepare("select distinct m.channel from messages m, json_each(m.attachments) a where m.deleted = 0 and instr(m.attachments, ?) > 0 and json_extract(a.value, '$.id') = ?")
    .all(id, id) as { channel: string }[]
  return channels.some((row) => allowed(caller, row.channel, 'read'))
}
