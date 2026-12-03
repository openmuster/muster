import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { backToDisk, board, conformance, file, http, listen, memoryFiles, mint, type FileStore } from '../src/index.ts'
import { reason, tempDir } from './helpers.ts'

const data = (text: string) => Buffer.from(text).toString('base64')

/** A store that says what it was asked, and can be made to fail or to lie. */
function watched(name = 's3://acme-board/files') {
  const inner = memoryFiles({ name })
  const asked: string[] = []
  const mode = { down: false, lies: false }
  const store: FileStore = {
    name,
    put: async (id, bytes) => {
      asked.push(`put ${id.slice(0, 8)}`)
      if (mode.down) throw new Error('connect ECONNREFUSED')
      await inner.put(id, bytes)
    },
    get: async (id) => {
      asked.push(`get ${id.slice(0, 8)}`)
      if (mode.down) throw new Error('connect ECONNREFUSED')
      return mode.lies ? Buffer.from('something else') : inner.get(id)
    },
  }
  return { store, asked, mode }
}

describe('a store for files', () => {
  it("keeps a board's files in the store, not beside the board, and reads them back through a message", async () => {
    const dir = tempDir()
    const { store, asked } = watched()
    const team = board({ dir, files: store })
    const stored = await team.filePut({ name: 'notes.txt', data: data('hello') })
    const message = await team.post({ channel: 'dev', text: 'see', attachments: [stored] })
    expect(Buffer.from((await team.fileGet({ message: message.id, id: stored.id })).data, 'base64').toString()).toBe('hello')
    expect(existsSync(join(dir, 'main.files'))).toBe(false)
    expect(asked).toEqual([`put ${stored.id.slice(0, 8)}`, `get ${stored.id.slice(0, 8)}`])
    await team.close()
  })

  it('sends a store nothing the board would refuse', async () => {
    const { store, asked } = watched()
    const team = board({ memory: true, files: store })
    expect(await reason(team.filePut({ name: '', data: data('x') }))).toBe('invalid_file')
    expect(await reason(team.filePut({ name: 'big.bin', data: Buffer.alloc(25 * 1024 * 1024 + 1).toString('base64') }))).toBe('file_too_large')
    expect(asked).toEqual([])
    await team.close()
  })

  it("says a store that can't be reached, or gives back other bytes, and never that the file is gone", async () => {
    const { store, mode } = watched()
    const team = board({ memory: true, files: store })
    const stored = await team.filePut({ name: 'notes.txt', data: data('hello') })
    const message = await team.post({ channel: 'dev', text: 'see', attachments: [stored] })
    mode.down = true
    expect(await reason(team.fileGet({ message: message.id, id: stored.id }))).toBe('files_unreachable')
    mode.down = false
    mode.lies = true
    expect(await reason(team.fileGet({ message: message.id, id: stored.id }))).toBe('file_corrupt')
    await team.close()
  })

  it('a process opened on the board with no store, or another one, is refused files, and one that says it replaces the store takes over', async () => {
    const dir = tempDir()
    // Stored in the folder before any store: still read from there afterwards.
    const before = board({ dir })
    const old = await before.filePut({ name: 'old.txt', data: data('from before') })
    const oldMessage = await before.post({ channel: 'dev', text: 'old', attachments: [old] })
    await before.close()
    const first = watched('s3://first')
    const host = board({ dir, files: first.store })
    const kept = await host.filePut({ name: 'new.txt', data: data('in the store') })
    const message = await host.post({ channel: 'dev', text: 'new', attachments: [kept] })
    expect(Buffer.from((await host.fileGet({ message: oldMessage.id, id: old.id })).data, 'base64').toString()).toBe('from before')
    await host.close()

    // mu post --attach, run with no module: it would put the file where the host never looks.
    const plain = board({ dir })
    expect(await reason(plain.filePut({ name: 'x.txt', data: data('x') }))).toBe('files_elsewhere')
    expect(await reason(plain.fileGet({ message: message.id, id: kept.id }))).toBe('files_elsewhere')
    // What is in the folder is still there for it.
    expect((await plain.fileGet({ message: oldMessage.id, id: old.id })).name).toBe('old.txt')
    await plain.close()

    const other = board({ dir, files: memoryFiles({ name: 's3://second' }) })
    expect(await reason(other.filePut({ name: 'x.txt', data: data('x') }))).toBe('files_elsewhere')
    await other.close()

    // Copied across, and said so: the board keeps the new store from then on.
    const second = memoryFiles({ name: 's3://second', replaces: 's3://first' })
    await second.put(kept.id, (await first.store.get(kept.id))!)
    const moved = board({ dir, files: second })
    expect(Buffer.from((await moved.fileGet({ message: message.id, id: kept.id })).data, 'base64').toString()).toBe('in the store')
    await moved.close()
    expect(await reason(board({ dir, files: memoryFiles({ name: 's3://first' }) }).filePut({ name: 'x.txt', data: data('x') }))).toBe('files_elsewhere')

    // And back to the folder, once the files are copied there.
    const back = board({ dir, files: backToDisk('s3://second') })
    expect(await reason(back.fileGet({ message: message.id, id: kept.id }))).toBe('not_found')
    await back.close()
    expect((await board({ dir }).filePut({ name: 'y.txt', data: data('y') })).name).toBe('y.txt')
  })

  it("a file the board's notes of the store lost is still attachable once a message has it", async () => {
    const dir = tempDir()
    const { store } = watched()
    const team = board({ dir, files: store })
    const stored = await team.filePut({ name: 'notes.txt', data: data('hello') })
    await team.post({ channel: 'dev', text: 'first', attachments: [stored] })
    await team.close()
    // The notes are bookkeeping, not the log: a board rebuilt from its log has none, nor which store it keeps.
    const raw = new DatabaseSync(join(dir, 'main.db'))
    raw.exec('delete from stored_files; delete from file_store')
    raw.close()
    const again = board({ dir, files: store })
    expect((await again.post({ channel: 'dev', text: 'again', attachments: [stored] })).attachments).toEqual([stored])
    const unknown = { ...stored, id: 'f'.repeat(64) }
    expect(await reason(again.post({ channel: 'dev', text: 'never stored', attachments: [unknown] }))).toBe('unknown_file')
    await again.close()
  })

  it("tells a caller over HTTP only that the store wasn't reached; what the store said is for the owner's output", async () => {
    const { store, mode } = watched('s3://acme-internal-bucket/files')
    const backend = file({ memory: true, principal: 'local:user:ada', files: store })
    const owner = board({ backend })
    const stored = await owner.filePut({ name: 'notes.txt', data: data('hello') })
    const message = await owner.post({ channel: 'dev', text: 'see', attachments: [stored] })
    const key = randomBytes(32)
    const lines: string[] = []
    const server = await listen({ backend, key, log: (line) => lines.push(line) })
    const token = mint(key, { sub: 'local:user:ada', profile: null, exp: Math.floor(Date.now() / 1000) + 600 })
    mode.down = true
    const answer = await fetch(`${server.url}/fileGet`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ args: [{ message: message.id, id: stored.id }] }) })
    const said = JSON.stringify(await answer.json())
    expect(said).toContain('files_unreachable')
    expect(said).not.toContain('acme-internal-bucket')
    expect(said).not.toContain('ECONNREFUSED')
    expect(lines.join('\n')).toContain('s3://acme-internal-bucket/files: connect ECONNREFUSED')
    await server.close()
  })

  it('passes the conformance checks, in a file and served over HTTP', async () => {
    const backend = file({ memory: true, principal: 'local:user:ada', files: memoryFiles({ name: 's3://conformance' }) })
    for (const check of await conformance(board({ backend }))) expect(check, check.name).toMatchObject({ ok: true })
    const key = randomBytes(32)
    const server = await listen({ backend, key })
    const token = mint(key, { sub: 'local:user:ada', profile: null, exp: Math.floor(Date.now() / 1000) + 600 })
    for (const check of await conformance(board({ backend: http({ url: server.url, token }) }))) expect(check, check.name).toMatchObject({ ok: true })
    await server.close()
  })
})
