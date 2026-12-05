import { file } from '../backend/file.ts'
import { http } from '../backend/http.ts'
import { Failure } from '../failure.ts'
import { board, type Board } from '../handle.ts'
import { str, type Flags } from './args.ts'
import { parseCause, type Cause } from '../model.ts'

/** Where a board is and who opens it, as the flags and the environment name it. */
export type Where = { url?: string | undefined; token?: string | undefined; insecure?: boolean; dir?: string | undefined; name?: string | undefined; as?: string | undefined; cause?: Cause | null }

/** Where the flags and the environment say the board is: what every command that opens one opens. */
export const whereOf = (flags: Flags, env: NodeJS.ProcessEnv): Where => ({
  url: str(flags, 'url') ?? env.MUSTER_URL,
  token: env.MUSTER_TOKEN,
  insecure: env.MUSTER_INSECURE_HTTP === '1',
  dir: str(flags, 'dir') ?? env.MUSTER_DIR,
  name: str(flags, 'board') ?? env.MUSTER_BOARD,
  as: str(flags, 'as') ?? (env.MUSTER_PROFILE || undefined),
  cause: parseCause(env.MUSTER_CAUSE),
})

/** The board at a URL, with a token, or the file board in a folder: how the CLI opens one no board module chose. */
export function openBoard(where: Where): Board {
  if (where.url) {
    if (!where.token) throw new Failure('unauthorized', `The board at ${where.url} needs a token.`, { hint: 'Set MUSTER_TOKEN to one from mu token create.' })
    return board({ backend: http({ url: where.url, token: where.token, ...(where.insecure ? { insecure: true } : {}) }), as: where.as ?? null, cause: where.cause ?? null })
  }
  return board({ backend: file({ ...(where.dir ? { dir: where.dir } : {}), ...(where.name ? { name: where.name } : {}) }), as: where.as ?? null, cause: where.cause ?? null })
}

/**
 * The board the environment names, opened as its profile: what `mu` with no flags opens. A run a watcher or
 * a workflow woke has `MUSTER_CAUSE`, so what it writes is stamped one hop further from a person.
 */
export const boardFromEnv = (env: NodeJS.ProcessEnv): Board =>
  openBoard({ url: env.MUSTER_URL, token: env.MUSTER_TOKEN, insecure: env.MUSTER_INSECURE_HTTP === '1', dir: env.MUSTER_DIR, name: env.MUSTER_BOARD, as: env.MUSTER_PROFILE || undefined, cause: parseCause(env.MUSTER_CAUSE) })
