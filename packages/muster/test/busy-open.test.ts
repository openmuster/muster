// Opening a board waits while another process holds its file. The CLI waits in its thread, as it has nothing
// else to do. A server waits without blocking it, so it goes on answering everything that needs no board.
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { board, file, listen, mint } from '../src/index.ts'
import { STORE_VERSION } from '../src/store/schema.ts'
import { cliStart, tempDir } from './helpers.ts'

/**
 * A board one step behind this muster, so opening it has a step to run and needs the write lock, held by another
 * connection, as another process upgrading or writing it holds it. Returns how to let go.
 */
async function heldBehind(dir: string) {
  const made = board({ dir, principal: 'local:user:ada' })
  await made.head()
  made.close()
  const holder = new DatabaseSync(join(dir, 'main.db'))
  holder.exec(`pragma user_version = ${STORE_VERSION - 1}`)
  holder.exec('begin immediate')
  return () => {
    holder.exec('commit')
    holder.close()
  }
}

describe('opening a board another process holds', () => {
  it('mu serve answers its health check while it waits to open the board, and the request that needed it once it is free', async () => {
    const dir = tempDir()
    const release = await heldBehind(dir)
    const key = randomBytes(32)
    const server = await listen({ backend: file({ dir, principal: 'local:user:ada', key }), key })
    const token = mint(key, { sub: 'local:user:ada', profile: null, exp: Math.floor(Date.now() / 1000) + 600 })
    let answered = false
    const head = fetch(`${server.url}/head`, { method: 'POST', headers: { authorization: `Bearer ${token}` } }).then((response) => {
      answered = true
      return response
    })
    // The request that needs the board is waiting on the lock. Health needs none, and is answered meanwhile.
    const health = await fetch(`${server.url}/health`)
    expect(health.status).toBe(200)
    expect(answered).toBe(false)
    release()
    const opened = await head
    expect(opened.status).toBe(200)
    expect((await opened.json()).ok).toBe(0)
    await server.close()
  })

  it('mu serve listens and answers its health check while another process holds the board, and prints its token once it is free', async () => {
    const dir = tempDir()
    const release = await heldBehind(join(dir, 'board'))
    const serving = cliStart(dir, ['serve', '--port', '0', '--print-token'])
    try {
      while (!/url +(\S+)/.test(serving.output())) {
        if (serving.child.exitCode !== null) throw new Error(serving.output())
        await new Promise((resolve) => serving.child.stdout!.once('data', resolve))
      }
      const url = /url +(\S+)/.exec(serving.output())![1]!
      expect((await fetch(`${url}/health`)).status).toBe(200)
      expect(serving.output()).not.toContain('MUSTER_TOKEN=')
      release()
      while (!serving.output().includes('MUSTER_TOKEN=')) await new Promise((resolve) => serving.child.stdout!.once('data', resolve))
    } finally {
      serving.child.kill('SIGTERM')
      await serving.done
    }
  })
})
