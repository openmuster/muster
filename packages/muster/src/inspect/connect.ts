import type { Backend } from '../backend/types.ts'
import { connect, CONNECT_TTL } from '../connect.ts'
import { Failure, misuse } from '../failure.ts'
import { profileName } from '../model.ts'

/** What the page is sent of a connection: the token is in the prompt, once, and nowhere else. */
export type Connected = { id: string; profile: string; channel: string; url: string; exp: number; prompt: string }

/**
 * The inspector's Connect: what `mu connect` does, asked for from the page. The page names the channel, the name the
 * agent writes as and where it reaches the board; the token is made as you, through the board's own tokens, so
 * `mu token list` shows it and `mu token revoke` stops it. The page may revoke only a token this inspector made.
 */
export function connecting(backend: Backend, insecure: boolean) {
  const made = new Set<string>()
  const mode = backend.kind === 'file' ? ('file' as const) : ('serve' as const)
  return {
    /**
     * Where an agent reaches the board, as far as the inspector knows: the URL it opened the board at, when it is a
     * served one. A board in a file keeps no record of a `mu serve` in front of it, so then nothing, and the page asks.
     */
    url: (): string | null => (backend.kind === 'http' ? backend.where : null),

    async connect(request: unknown): Promise<Connected> {
      const { channel, name, url } = (request ?? {}) as { channel?: unknown; name?: unknown; url?: unknown }
      if (typeof channel !== 'string' || channel === '') throw misuse('invalid_channel', 'Say which channel the agent joins.')
      if (typeof name !== 'string' || name === '') throw misuse('missing_profile', 'Say the name the agent writes as.')
      // The token writes as this name, so it is one the board would take as a profile, or nothing is made.
      const me = await backend.self(profileName(name))
      const done = await connect({ whoami: async () => ({ profile: me.profile, mode, where: backend.where }), backend }, { channel, url: typeof url === 'string' && url !== '' ? url : undefined, ttl: CONNECT_TTL[mode], insecure })
      made.add(done.id)
      return { id: done.id, profile: done.profile, channel: done.channel, url: done.url, exp: done.exp, prompt: done.prompt }
    },

    async revoke(request: unknown): Promise<{ revoked: string }> {
      const id = (request as { id?: unknown } | null)?.id
      if (typeof id !== 'string' || !made.has(id)) throw new Failure('not_found', 'No such token: the page revokes only a token it made.', { hint: 'mu token list shows the rest, and mu token revoke stops one.' })
      return backend.tokens.revoke({ id })
    },
  }
}
