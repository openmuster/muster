import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Failure, misuse } from '../failure.ts'
import { fileName, fileNameProblem, type Attachment, type Caller } from '../model.ts'
import { allowed, messageFor, type Context } from './context.ts'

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
  const token = caller.token
  const id =
    token === undefined
      ? storeBytes(ctx, bytes)
      : ctx.db.write(() => {
          ensurePuts(ctx)
          const stored = storeBytes(ctx, bytes)
          ctx.db.raw.prepare('insert or ignore into file_puts (id, jti) values (?, ?)').run(stored, token)
          return stored
        })
  return { id, name, type: request.type ?? 'application/octet-stream', size: bytes.length }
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
  const id = createHash('sha256').update(bytes).digest('hex')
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
export function fileGet(ctx: Context, caller: Caller, request: { message: number; id: string }): Attachment & { data: string } {
  const message = messageFor(ctx, caller, request.message)
  const record = message.attachments.find((file) => file.id === request.id)
  if (!record || !/^[0-9a-f]{64}$/.test(request.id)) throw new Failure('not_found', `Message ${request.message} carries no such file.`)
  const bytes = fileBytes(ctx, request.id)
  if (!bytes) throw new Failure('not_found', `The board no longer has ${record.name}.`)
  return { ...record, data: bytes.toString('base64') }
}

/** Whether the board has a file. */
function fileKnown(ctx: Context, id: string): boolean {
  const dir = filesDir(ctx)
  return /^[0-9a-f]{64}$/.test(id) && (dir === null ? held(ctx).has(id) : existsSync(join(dir, id)))
}

/**
 * Whether `caller` may put a file on a message by its ID. The board's owner may attach any file the board has.
 * A caller held to channels may attach only bytes its own token stored, or a file on a message it may read
 * that isn't deleted: the same messages `fileGet` would give it the file through. Otherwise an ID, which is
 * only the hash of the bytes, would open any file to a token that knew or guessed it.
 */
export function fileAttachable(ctx: Context, caller: Caller, id: string): boolean {
  if (!caller.can) return fileKnown(ctx, id)
  // Whether the bytes exist is asked last, so bytes the board holds and bytes it doesn't are refused after the same work.
  return (storedBy(ctx, caller.token, id) || onReadable(ctx, caller, id)) && fileKnown(ctx, id)
}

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
