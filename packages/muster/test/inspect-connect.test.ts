import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { inspect } from '../src/inspect/server.ts'
import { board, file, http, listen, mint } from '../src/index.ts'
import type { Backend } from '../src/backend/types.ts'
import { reason } from './helpers.ts'

const BUNDLE = fileURLToPath(new URL('./helpers.ts', import.meta.url))
const DAY = 86_400

/**
 * A board in memory with `mu serve`'s server in front, for the agent, and the inspector, as its owner: on the board's
 * file, as `mu inspect` is on a board in a file, or with `served` over HTTP, as it is with MUSTER_URL set.
 */
async function connected(options: { served?: boolean; insecure?: boolean } = {}) {
  const key = randomBytes(32)
  const backend = file({ memory: true, principal: 'local:user:ada', key })
  const server = await listen({ backend, key })
  const through: Backend = options.served ? http({ url: server.url, token: mint(key, { sub: 'local:user:ada', profile: null, exp: Math.floor(Date.now() / 1000) + 3600 }) }) : backend
  const serving = await inspect({ backend: through, bundle: BUNDLE, ...(options.insecure ? { insecure: true } : {}) })
  const call = (route: string, args: unknown[] = [], init: { token?: string; origin?: string; method?: string } = {}) =>
    fetch(`${serving.url}/board/${route}`, {
      method: init.method ?? 'POST',
      headers: { 'content-type': 'application/json', ...(init.token === '' ? {} : { 'x-muster-inspect': init.token ?? serving.token }), origin: init.origin ?? serving.url },
      ...(init.method === 'GET' ? {} : { body: JSON.stringify({ args }) }),
    })
  const answer = async (route: string, args: unknown[] = []) => {
    const response = await call(route, args)
    return { status: response.status, ...((await response.json()) as { ok?: any; error?: { reason: string; message: string } }) }
  }
  const tokens = async () => (await backend.tokens.list()).tokens
  return {
    backend,
    server,
    serving,
    call,
    answer,
    tokens,
    close: async () => {
      await serving.close()
      await server.close()
    },
  }
}

/** The variables the prompt gives the agent: the board, the token and the name, as it puts them in front of each command. */
const envOf = (prompt: string) => Object.fromEntries([...prompt.matchAll(/^ {4}(MUSTER_[A-Z_]+)=(\S+)$/gm)].map((match) => [match[1]!, match[2]!]))

describe("the inspector's Connect", () => {
  it('makes a token that writes as the agent in its channel only, with the prompt that brings it in, and revokes it', async () => {
    const { server, answer, tokens, close } = await connected()
    const made = await answer('connect', [{ channel: 'work', name: 'helper', url: server.url }])
    expect(made.status).toBe(200)
    // The token is in the prompt, once, and nowhere else in what the page is sent.
    expect(Object.keys(made.ok).sort()).toEqual(['channel', 'exp', 'id', 'profile', 'prompt', 'url'])
    expect(made.ok).toMatchObject({ profile: 'helper', channel: 'work', url: server.url })
    const env = envOf(made.ok.prompt)
    expect(env).toEqual({ MUSTER_URL: server.url, MUSTER_TOKEN: expect.stringMatching(/^mu1\./), MUSTER_PROFILE: 'helper' })
    expect(JSON.stringify(made.ok).split(env.MUSTER_TOKEN!).length - 1).toBe(1)
    // A week, as `mu connect` gives on the board's machine, and on the board's own list.
    expect(made.ok.exp - Math.floor(Date.now() / 1000)).toBeGreaterThan(7 * DAY - 60)
    expect(await tokens()).toMatchObject([{ id: made.ok.id, profile: 'helper', can: { work: ['read', 'post', 'react', 'label'] }, revoked: false }])
    const agent = board({ backend: http({ url: env.MUSTER_URL!, token: env.MUSTER_TOKEN! }) })
    expect((await agent.post({ channel: 'work', text: 'helper is here' })).by.profile).toBe('helper')
    expect(await reason(agent.post({ channel: 'general', text: 'hello?' }))).toBe('not_found')
    // Revoke stops it at once.
    expect(await answer('connectRevoke', [{ id: made.ok.id }])).toEqual({ status: 200, ok: { revoked: made.ok.id } })
    expect(await reason(agent.post({ channel: 'work', text: 'still here?' }))).toBe('unauthorized')
    expect((await tokens())[0]!.revoked).toBe(true)
    await close()
  })

  it("revokes only a token it made: not one made elsewhere, whatever its ID", async () => {
    const { backend, answer, tokens, close } = await connected()
    // As `mu token create` makes one, on the same board.
    const { record } = await backend.tokens.create({ profile: 'other', can: { work: ['read'] }, ttl: 3600 })
    expect(await answer('connectRevoke', [{ id: record.id }])).toMatchObject({ status: 404, error: { reason: 'not_found' } })
    expect(await answer('connectRevoke', [{}])).toMatchObject({ status: 404, error: { reason: 'not_found' } })
    expect(await tokens()).toMatchObject([{ id: record.id, revoked: false }])
    await close()
  })

  it("refuses, in muster's own words, a name that isn't a profile, a board in a file with no URL, and plain http to another host, and makes no token", async () => {
    const { server, answer, tokens, close } = await connected()
    expect(await answer('connect', [{ channel: 'work', name: 'Helper Bot', url: server.url }])).toMatchObject({ status: 400, error: { reason: 'invalid_profile', message: '"Helper Bot" isn\'t a profile name.' } })
    expect(await answer('connect', [{ channel: 'work', name: '', url: server.url }])).toMatchObject({ status: 400, error: { reason: 'missing_profile' } })
    const unserved = await answer('connect', [{ channel: 'work', name: 'helper' }])
    expect(unserved).toMatchObject({ status: 400, error: { reason: 'not_served' } })
    expect(unserved.error!.message).toMatch(/^A board in a file has no address to give an agent\./)
    expect(await answer('connect', [{ channel: 'work', name: 'helper', url: 'http://board.example:4000' }])).toMatchObject({ status: 400, error: { reason: 'insecure_url', message: "A token for a board goes over https: http://board.example:4000 isn't." } })
    expect(await answer('connect', [{ channel: 'not a channel', name: 'helper', url: server.url }])).toMatchObject({ status: 400, error: { reason: 'invalid_channel' } })
    expect(await tokens()).toEqual([])
    await close()
  })

  it('gives plain http to another host when the inspector was started with MUSTER_INSECURE_HTTP=1, and tells the agent the same', async () => {
    const { answer, tokens, close } = await connected({ insecure: true })
    const made = await answer('connect', [{ channel: 'work', name: 'helper', url: 'http://board.example:4000' }])
    expect(made.status).toBe(200)
    expect(envOf(made.ok.prompt)).toMatchObject({ MUSTER_URL: 'http://board.example:4000', MUSTER_INSECURE_HTTP: '1' })
    expect(await tokens()).toHaveLength(1)
    await close()
  })

  it('refuses to connect or revoke without the page token, or from another origin, and makes nothing', async () => {
    const { server, call, answer, tokens, close } = await connected()
    const request = [{ channel: 'work', name: 'helper', url: server.url }]
    expect((await call('connect', request, { token: '' })).status).toBe(401)
    expect((await call('connect', request, { token: 'x'.repeat(32) })).status).toBe(401)
    expect((await call('connect', request, { origin: 'https://evil.example' })).status).toBe(403)
    expect((await call('connect', request, { method: 'GET' })).status).toBe(404)
    expect((await call('connectUrl', [], { token: '' })).status).toBe(401)
    expect(await tokens()).toEqual([])
    const made = await answer('connect', request)
    expect((await call('connectRevoke', [{ id: made.ok.id }], { token: '' })).status).toBe(401)
    expect((await call('connectRevoke', [{ id: made.ok.id }], { origin: 'https://evil.example' })).status).toBe(403)
    expect((await tokens())[0]!.revoked).toBe(false)
    await close()
  })

  it('knows where an agent reaches a served board, and gives that URL with a token for a day; on a board in a file it knows none', async () => {
    const onFile = await connected()
    expect(await onFile.answer('connectUrl')).toEqual({ status: 200, ok: null })
    await onFile.close()
    const { server, answer, tokens, close } = await connected({ served: true })
    expect(await answer('connectUrl')).toEqual({ status: 200, ok: server.url })
    const made = await answer('connect', [{ channel: 'work', name: 'helper' }])
    expect(made).toMatchObject({ status: 200, ok: { url: server.url, profile: 'helper' } })
    expect(envOf(made.ok.prompt).MUSTER_URL).toBe(server.url)
    expect(made.ok.exp - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(DAY)
    expect(await tokens()).toMatchObject([{ id: made.ok.id, profile: 'helper' }])
    expect(await answer('connectRevoke', [{ id: made.ok.id }])).toEqual({ status: 200, ok: { revoked: made.ok.id } })
    await close()
  })
})
