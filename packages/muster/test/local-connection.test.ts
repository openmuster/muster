import { expect, it } from 'vitest'
import { http } from '../src/backend/http.ts'

it('avoids reusing stale local board sockets across long clone operations', async () => {
  for (const url of ['http://127.0.0.1:4313/api/board', 'https://example.org']) {
    let connection: string | null = null
    const backend = http({ url, token: 'test', fetch: async (_url, init) => {
      connection = new Headers(init?.headers).get('connection')
      return Response.json({ ok: {} })
    } })
    await backend.self(null)
    expect(connection).toBe(url.startsWith('http:') ? 'close' : null)
  }
})
