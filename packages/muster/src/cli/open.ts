import { file } from '../backend/file.ts'
import { http } from '../backend/http.ts'
import { clientFromEnv } from '../config/clients.ts'
import { Failure, misuse } from '../failure.ts'
import { board, type Board } from '../handle.ts'
import { str, type Flags } from './args.ts'
import { clientName, parseCause, type ClientClaim } from '../model.ts'

/** Where a board is and who opens it, as the flags and the environment name it. */
export type Where = { url?: string | undefined; token?: string | undefined; insecure?: boolean; dir?: string | undefined; name?: string | undefined; as?: string | undefined; cause?: string | null; client?: ClientClaim | null }

/** Where the flags and the environment say the board is: what every command that opens one opens. */
export const whereOf = (flags: Flags, env: NodeJS.ProcessEnv): Where => ({
  url: str(flags, 'url') ?? env.MUSTER_URL,
  token: env.MUSTER_TOKEN,
  insecure: env.MUSTER_INSECURE_HTTP === '1',
  dir: str(flags, 'dir') ?? env.MUSTER_DIR,
  name: str(flags, 'board') ?? env.MUSTER_BOARD,
  as: str(flags, 'as') ?? (env.MUSTER_PROFILE || undefined),
  cause: parseCause(env.MUSTER_CAUSE),
  client: clientOf(flags, env),
})

/**
 * What client this `mu` call says it is: `--client`, else `MUSTER_CLIENT`, both given outright (`flag`); else the
 * client a documented variable names (`env`, see config/clients.ts); else none. The board notes it for `actors()`
 * and acts on nothing it says. A name given outright that the board wouldn't keep is refused, so it isn't lost unseen.
 */
function clientOf(flags: Flags, env: NodeJS.ProcessEnv): ClientClaim | null {
  const flag = str(flags, 'client')
  const given = flag ?? (env.MUSTER_CLIENT || undefined)
  if (given !== undefined) {
    const name = clientName(given)
    if (name === null) throw misuse('invalid_client', `${flag !== undefined ? '--client' : 'MUSTER_CLIENT'} is a name of printable characters, such as codex.`, 'mu actors shows it beside you; it decides nothing on the board.')
    return { name, source: 'flag' }
  }
  return clientFromEnv(env)
}

/** The board at a URL, with a token, or the file board in a folder: how the CLI opens one no board module chose. */
export function openBoard(where: Where): Board {
  if (where.url) {
    if (!where.token) throw new Failure('unauthorized', `The board at ${where.url} needs a token.`, { hint: 'Set MUSTER_TOKEN to one from mu token create.' })
    return board({ backend: http({ url: where.url, token: where.token, ...(where.insecure ? { insecure: true } : {}) }), as: where.as ?? null, cause: where.cause ?? null, client: where.client ?? null })
  }
  return board({ backend: file({ ...(where.dir ? { dir: where.dir } : {}), ...(where.name ? { name: where.name } : {}) }), as: where.as ?? null, cause: where.cause ?? null, client: where.client ?? null })
}

/**
 * The board the environment names, opened as its profile: what `mu` with no flags opens. A run a watcher or
 * a workflow woke has `MUSTER_CAUSE`, so what it writes is stamped one hop further from a person.
 */
export const boardFromEnv = (env: NodeJS.ProcessEnv): Board =>
  openBoard({ url: env.MUSTER_URL, token: env.MUSTER_TOKEN, insecure: env.MUSTER_INSECURE_HTTP === '1', dir: env.MUSTER_DIR, name: env.MUSTER_BOARD, as: env.MUSTER_PROFILE || undefined, cause: parseCause(env.MUSTER_CAUSE), client: clientOf({}, env) })
