import { randomBytes } from 'node:crypto'
import { Failure, misuse } from '../failure.ts'
import { profileName, runMarkOf, WORKFLOWS_PROFILE, type Permission, type RunMark } from '../model.ts'
import type { Db } from '../store/sqlite.ts'
import { mint, type Claims } from './token.ts'

/** What the board remembers of a token it made: enough to list it and to stop it, never the token itself. */
export type TokenRecord = { id: string; profile: string | null; can: Record<string, Permission[]> | null; exp: number; at: number; revoked: boolean; run?: RunMark }

/** The tokens a board has made. */
export type Registry = {
  record(token: TokenRecord): void
  revoke(id: string): boolean
  /** Whether a token with this ID is to be refused: it was stopped, or the board has no record of making it. */
  revoked(id: string): boolean
  /** Whether the board's owner stopped this token. One that only ran out wasn't stopped. */
  stopped(id: string): boolean
  list(now: number): TokenRecord[]
  /**
   * The run a token was made for, as the board recorded it when it made the token: what the server stamps on
   * everything the token writes. Null for any other token. A registry without it records no runs.
   */
  run?(id: string): RunMark | null
}

/** A registry that lives as long as the process, for tests and for a board in memory. */
export function memoryRegistry(): Registry {
  const tokens = new Map<string, TokenRecord>()
  return {
    record: (token) => void tokens.set(token.id, token),
    revoke(id) {
      const found = tokens.get(id)
      if (found) found.revoked = true
      return found !== undefined
    },
    revoked: (id) => tokens.get(id)?.revoked !== false,
    stopped: (id) => tokens.get(id)?.revoked === true,
    list: (now) => [...tokens.values()].filter((token) => token.exp * 1000 > now),
    run: (id) => tokens.get(id)?.run ?? null,
  }
}

/**
 * The registry for a board: a table in the board's own file. The store already writes one
 * transaction at a time and never half a row, so a revocation can't be lost to another writer or to
 * a crash, and there is no file of ours to lock, mend or tidy.
 */
export function dbRegistry(db: Db, clock: () => number = () => Date.now()): Registry {
  type Row = { id: string; profile: string | null; can: string | null; exp: number; at: number; revoked: number; run: string | null }
  const runOf = (text: string | null) => (text === null ? null : runMarkOf(JSON.parse(text)))
  const view = (row: Row): TokenRecord => {
    const run = runOf(row.run)
    return { id: row.id, profile: row.profile, can: row.can ? (JSON.parse(row.can) as Record<string, Permission[]>) : null, exp: row.exp, at: row.at, revoked: row.revoked === 1, ...(run ? { run } : {}) }
  }
  return {
    record(token) {
      db.write(() => {
        const now = Math.floor(clock() / 1000)
        // What ran out opens nothing, so it is forgotten as new ones are made. One the owner stopped is kept:
        // a schedule it made is canceled by the ticker when it next comes due, which may be long after the
        // token would have run out, and forgetting the row would let that schedule go on.
        db.raw.prepare('delete from tokens where exp <= ? and revoked = 0').run(now)
        const live = (db.raw.prepare('select count(*) as n from tokens where revoked = 0').get() as { n: number }).n
        if (live >= TOKENS_MAX) throw new Failure('too_many_tokens', `This board has ${TOKENS_MAX} live tokens, which is the most it keeps.`, { hint: 'Revoke some with mu token revoke, or wait for them to run out.' })
        db.raw.prepare('insert into tokens (id, profile, can, exp, at, revoked, run) values (?, ?, ?, ?, ?, 0, ?)').run(token.id, token.profile, token.can ? JSON.stringify(token.can) : null, token.exp, token.at, token.run ? JSON.stringify(token.run) : null)
      })
    },
    revoke(id) {
      return db.write(() => (db.raw.prepare('update tokens set revoked = 1 where id = ? returning id').get(id) as { id: string } | undefined) !== undefined)
    },
    // Every token with an ID was written here when it was made. One the board has no record of (a board
    // restored from before it, or a row removed) can't be vouched for, so it is treated as stopped.
    revoked: (id) => (db.raw.prepare('select revoked from tokens where id = ?').get(id) as { revoked: number } | undefined)?.revoked !== 0,
    stopped: (id) => (db.raw.prepare('select revoked from tokens where id = ?').get(id) as { revoked: number } | undefined)?.revoked === 1,
    list: (now) => (db.raw.prepare('select * from tokens where exp > ? order by at, id').all(Math.floor(now / 1000)) as Row[]).map(view),
    run: (id) => runOf((db.raw.prepare('select run from tokens where id = ?').get(id) as { run: string | null } | undefined)?.run ?? null),
  }
}

/** How many tokens that still work a board keeps at once. A run's token lives minutes, so this is far more than a team needs. */
export const TOKENS_MAX = 1000

export const PERMISSIONS: Permission[] = ['read', 'post', 'react', 'label', 'manage']
/** The longest a token made over HTTP lives. One for a person, made on the board's machine, has no such cap. */
export const REMOTE_TTL_MAX = 24 * 3600

export type MintRequest = {
  profile?: string | null
  can?: Record<string, string[]>
  ttl: number
  noSync?: boolean
  sandbox?: boolean
  /**
   * The run the token is for: a task, and the epoch of the claim its maker holds on it, under the token's profile.
   * The board records it with the token and stamps it on what the token writes, so sync can hold that.
   */
  run?: RunMark
}

/** Who holds a task's live claim, and at what epoch: what a run's token is checked against. */
export type LiveClaim = { principal: string; profile: string | null; epoch: number }

/**
 * Makes a token. `maker` is who asks: null on the board's own machine, where the owner may make any
 * token, or the claims of the token a remote caller holds. A remote caller gets less: only a token
 * narrower than their own, held to a profile and to named channels, short-lived, and never from a
 * token that was itself made this way, so a token can't be used to make more. A `workload` is a job that
 * signed in with its platform's token: what it gets is the owner's own configuration, checked when it was
 * loaded, and is marked as made from another, so it makes no tokens and answers no requests to join.
 */
export function mintToken(key: Buffer, registry: Registry, maker: { principal: string; claims: Claims | null; workload?: true; run?: RunMark | null; claimOf?: (task: number) => LiveClaim | null }, request: MintRequest, now: number): { token: string; record: TokenRecord } {
  const remote = maker.claims !== null
  const can: Record<string, Permission[]> = {}
  for (const [pattern, permissions] of Object.entries(request.can ?? {})) {
    if (!Array.isArray(permissions) || permissions.length === 0) throw misuse('invalid_permission', `"${pattern}" needs at least one permission.`)
    for (const permission of permissions) if (!PERMISSIONS.includes(permission as Permission)) throw misuse('invalid_permission', `"${permission}" isn't a permission.`, 'One of: read, post, react, label, manage.')
    can[pattern] = permissions as Permission[]
  }
  const profile = request.profile ? profileName(request.profile) : null
  if (profile === WORKFLOWS_PROFILE) throw misuse('invalid_profile', `"${WORKFLOWS_PROFILE}" is the daemon's own profile: no token is made for it.`, 'Use another profile.')
  if (!Number.isFinite(request.ttl) || request.ttl < 60) throw misuse('invalid_ttl', 'A token lives at least a minute.')
  let exp = Math.floor(now / 1000 + request.ttl)
  if (maker.workload) {
    // The owner's file was checked when it was read. This is the last place a token is made, so it checks again.
    if (profile === null || Object.keys(can).length === 0 || Object.keys(can).includes('*') || Object.values(can).some((permissions) => permissions.includes('manage')) || request.ttl > 3600) {
      throw new Failure('forbidden', "A workload's token is held to a profile and to named channels, can't manage one, and lives an hour at most.")
    }
  }
  // A token a run's token made wouldn't carry the run's mark, so what the run wrote through it would go out unheld.
  if (maker.run) throw new Failure('forbidden', "A run's token can't make tokens.", { hint: 'Ask whoever runs the board.' })
  if (remote) {
    const held = maker.claims!
    if (held.can || held.minted) throw new Failure('forbidden', "A token that is held to channels, or was made from another, can't make tokens.", { hint: 'Ask whoever runs the board.' })
    if (profile === null) throw misuse('invalid_token', 'A token made this way is held to a profile: say which.')
    // A maker that is itself held to a profile speaks only as that one, so it can't make a token that speaks as another.
    if (held.profile !== null && profile !== held.profile) throw new Failure('forbidden', `This token writes as ${held.profile}, so it can only make a token for ${held.profile}.`)
    if (Object.keys(can).length === 0) throw misuse('invalid_token', 'A token made this way is held to channels: name them.')
    if (Object.keys(can).includes('*')) throw misuse('invalid_token', "A token made this way can't reach every channel.")
    if (Object.values(can).some((permissions) => permissions.includes('manage'))) throw misuse('invalid_token', "A token made this way can't manage a channel.")
    if (request.ttl > REMOTE_TTL_MAX) throw misuse('invalid_ttl', 'A token made this way lives a day at most.')
    exp = Math.min(exp, held.exp)
  }
  // A run's token is made only by whoever holds that run's claim, as the profile it is held to, at that epoch: a
  // mark can't be put on a run that isn't going, and one run's mark can't be put on another's token.
  let run: RunMark | null = null
  if (request.run !== undefined && request.run !== null) {
    run = runMarkOf(request.run)
    if (run === null) throw misuse('invalid_run', 'A run is { "task": <id>, "epoch": <n> }: the task and the epoch of your claim on it.')
    const held = maker.workload ? null : (maker.claimOf?.(run.task) ?? null)
    if (held === null || held.principal !== maker.principal || held.profile !== profile || held.epoch !== run.epoch) {
      throw new Failure('run_not_held', `A token for a run on task ${run.task} is made only by whoever holds its claim now, as ${profile ?? 'the profile it is held to'}, at epoch ${run.epoch}.`, { hint: 'Claim the task first, and make the token for the profile that claimed it.' })
    }
  }
  // An ID is a word on a command line (`mu token revoke <id>`), where one that starts with `--` reads as a
  // flag. So one that starts with "-" is drawn again: every other 12 characters of base64url stay as likely
  // as each other, which changing the first character would not keep.
  let id = randomBytes(9).toString('base64url')
  while (id.startsWith('-')) id = randomBytes(9).toString('base64url')
  const claims: Claims = { sub: maker.principal, profile, ...(Object.keys(can).length ? { can } : {}), exp, jti: id, ...(remote || maker.workload ? { minted: true } : {}), ...(request.noSync || maker.claims?.noSync ? { noSync: true } : {}), ...(request.sandbox === true ? { sandbox: true } : {}) }
  const record: TokenRecord = { id, profile, can: Object.keys(can).length ? can : null, exp, at: Math.floor(now / 1000), revoked: false, ...(run ? { run } : {}) }
  registry.record(record)
  return { token: mint(key, claims), record }
}
