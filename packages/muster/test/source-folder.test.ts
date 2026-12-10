// `source.folder()`: a folder on this machine, each file that appears or changes an item. The folder is a real one in a
// temporary folder and the board a real one beside it; the clock a look reads is injected, so settling takes no waiting.
import { appendFileSync, mkdirSync, renameSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { FILE_MAX } from '../src/core/files.ts'
import { board, source } from '../src/index.ts'
import { folderStart, look, matches, type FolderState } from '../src/sources/folder.ts'
import { sourceApi } from '../src/sources/host.ts'
import type { CheckedFolder, CheckedSource } from '../src/sources/source.ts'
import { tempDir } from './helpers.ts'

function setup() {
  const root = tempDir()
  const dir = join(root, 'inbox')
  mkdirSync(dir)
  let team = board({ dir: join(root, 'board'), principal: 'local:user:ada' })
  const lines: string[] = []
  const checked: CheckedSource = { name: 'inbox', kind: 'folder', channel: 'ops/inbox', creates: 'message', ready: false, for: null, on: null, perMinute: 60, enabled: true, start: () => {} }
  let clock = 1_000_000
  let state: FolderState = { pending: new Map() }
  const spec = (more: Partial<CheckedFolder> = {}): CheckedFolder => ({ name: 'inbox', dir, mask: [], ignore: [], recursive: false, settle: 2000, attach: false, every: 60_000, ...more })
  const api = (signal = new AbortController().signal) => sourceApi(team, checked, signal, (line) => lines.push(line))
  const once = (more: Partial<CheckedFolder> = {}) => look(spec(more), api(), state, () => clock)
  /** A look, the settle later, and another: what a file left alone that long writes. */
  const settled = async (more: Partial<CheckedFolder> = {}) => {
    await once(more)
    clock += 2000
    return once(more)
  }
  let mtime = Date.UTC(2026, 0, 1) / 1000
  /** Writes a file, its time a second on from the last, so a rewrite of the same size is a change. */
  const put = (path: string, content: string | Buffer = 'x') => {
    const at = join(dir, path)
    mkdirSync(dirname(at), { recursive: true })
    writeFileSync(at, content)
    mtime += 1
    utimesSync(at, mtime, mtime)
    return at
  }
  const messages = async () => (await team.readChannel({ channel: 'ops/inbox' })).threads.map((thread) => thread.message).reverse()
  const titles = async () => (await messages()).map((message) => message.text.split('\n')[0])
  return {
    root,
    dir,
    get team() {
      return team
    },
    lines,
    spec,
    api,
    once,
    settled,
    put,
    messages,
    titles,
    tick: (ms: number) => (clock += ms),
    /** As if the host stopped and started: the board opened again, nothing kept in memory. */
    restart: () => {
      team.close()
      team = board({ dir: join(root, 'board'), principal: 'local:user:ada' })
      state = { pending: new Map() }
    },
  }
}

const codeOf = (promise: Promise<unknown>) => promise.then(
  () => null,
  (error: unknown) => [(error as { code?: string }).code, (error as Error).message],
)

describe('source.folder in the board module', () => {
  it('is checked when board() is called: the folder, the globs, how long it waits', () => {
    const bad = (options: Record<string, unknown>, why: RegExp) => expect(() => board({ memory: true, sources: { inbox: source.folder({ to: { channel: 'ops/inbox' }, dir: '/srv/inbox', ...options } as never) } })).toThrow(why)
    bad({ dir: '' }, /the folder to watch/)
    bad({ dir: 42 }, /the folder to watch/)
    bad({ dir: 'inbox' }, /isn't a full path/)
    bad({ mask: '' }, /isn't a glob it takes/)
    bad({ mask: [] }, /a glob, or a list of them/)
    bad({ mask: ['/abs/*.pdf'] }, /doesn't start with \//)
    bad({ ignore: ['a/../b'] }, /no empty, "\." or "\.\." parts/)
    bad({ ignore: ['a**'] }, /\*\* is a whole part/)
    bad({ mask: [7] }, /isn't a glob it takes: it is not text/)
    bad({ recursive: 'yes' }, /"recursive" .* is true or false/)
    bad({ attach: 1 }, /"attach" .* is true or false/)
    bad({ settle: '2 hours' }, /"settle"/)
    bad({ settle: '2h' }, /from 0 to an hour/)
    bad({ every: '500ms' }, /from a second to 7 days/)
    bad({ every: '8d' }, /from a second to 7 days/)
    bad({ timeout: '1m' }, /has "timeout", which it doesn't take/)
    const team = board({ memory: true, sources: { inbox: source.folder({ to: { channel: 'ops/inbox' }, dir: '~/Scans/', settle: 0, mask: '*.pdf' }) } })
    expect(team.sources[0]).toMatchObject({ kind: 'folder', folder: { dir: join(homedir(), 'Scans'), every: 60_000 } })
  })
})

describe('source.folder', () => {
  it('takes its first look as the baseline and writes nothing, then writes one item for one save', async () => {
    const s = setup()
    s.put('old.pdf')
    expect(await s.once()).toEqual({ written: 0, baseline: true })
    expect(s.lines.some((line) => /first look: 1 file in .* seen, none written/.test(line))).toBe(true)
    expect(await s.once()).toEqual({ written: 0, baseline: false })
    s.put('scan.pdf', 'hello')
    expect(await s.settled()).toEqual({ written: 1, baseline: false })
    expect(await s.titles()).toEqual(['scan.pdf'])
    const [message] = await s.messages()
    expect(message!.text).toBe(`scan.pdf\n\nNew: 5 bytes, in ${s.dir}.`)
    expect(message!.labels).toMatchObject({ source: 'inbox' })
    expect(message!.untrusted).toMatchObject({ via: 'source', source: 'inbox' })
    // Looked at again and again, it is written once.
    s.tick(10_000)
    expect(await s.once()).toEqual({ written: 0, baseline: false })
    expect(await s.titles()).toEqual(['scan.pdf'])
    s.team.close()
  })

  it('waits for a growing file until its size and time stay the same for settle', async () => {
    const s = setup()
    await s.once()
    const at = s.put('download.iso', 'a')
    expect((await s.once())!.written).toBe(0)
    s.tick(1500)
    appendFileSync(at, 'more')
    expect((await s.once())!.written).toBe(0)
    // Two seconds since it was first seen, but not since it last grew.
    s.tick(1000)
    expect((await s.once())!.written).toBe(0)
    s.tick(1000)
    expect((await s.once())!.written).toBe(1)
    expect((await s.messages())[0]!.text).toContain('New: 5 bytes')
    s.team.close()
  })

  it('never writes a partial download, a dotfile or an Office lock file, and writes the download once it is renamed', async () => {
    const s = setup()
    await s.once({ recursive: true })
    s.put('movie.mp4.part', 'partial')
    s.put('report.pdf.crdownload', 'partial')
    s.put('upload.tmp')
    s.put('.DS_Store')
    s.put('~$budget.xlsx')
    s.put('.cache/thing.pdf')
    await s.settled({ recursive: true })
    s.tick(5000)
    expect(await s.once({ recursive: true })).toEqual({ written: 0, baseline: false })
    renameSync(join(s.dir, 'movie.mp4.part'), join(s.dir, 'movie.mp4'))
    await s.settled({ recursive: true })
    expect(await s.titles()).toEqual(['movie.mp4'])
    s.team.close()
  })

  it('writes a changed file again and an unchanged one never, across a restart', async () => {
    const s = setup()
    await s.once()
    s.put('notes.txt', 'one')
    s.put('same.txt', 'stays')
    await s.settled()
    expect(await s.titles()).toEqual(['notes.txt', 'same.txt'])
    s.restart()
    // A new process: nothing pending in memory, the cursor on the board.
    expect(await s.settled()).toEqual({ written: 0, baseline: false })
    s.put('notes.txt', 'two')
    expect(await s.settled()).toEqual({ written: 1, baseline: false })
    expect(await s.titles()).toEqual(['notes.txt', 'same.txt', 'notes.txt'])
    expect((await s.messages())[2]!.text).toContain('Changed: 3 bytes')
    // A change made while nothing ran is found by the first look after.
    s.restart()
    s.put('same.txt', 'changed')
    await s.settled()
    expect(await s.titles()).toEqual(['notes.txt', 'same.txt', 'notes.txt', 'same.txt'])
    s.team.close()
  })

  it('takes a new baseline when the globs change, rather than writing every file they now match', async () => {
    const s = setup()
    s.put('a.txt')
    s.put('b.pdf')
    await s.once({ mask: ['*.pdf'] })
    expect(await s.once()).toEqual({ written: 0, baseline: true })
    expect(await s.settled()).toEqual({ written: 0, baseline: false })
    expect(await s.titles()).toEqual([])
    s.team.close()
  })

  it('writes only the files mask matches and ignore leaves in, at any depth', async () => {
    const s = setup()
    const spec = { recursive: true, mask: ['*.pdf', 'csv/**'], ignore: ['drafts/**', 'secret-*'] }
    await s.once(spec)
    s.put('a.pdf')
    s.put('b.txt')
    s.put('sub/deeper/c.pdf')
    s.put('drafts/d.pdf')
    s.put('secret-e.pdf')
    s.put('csv/2026/f.csv')
    await s.settled(spec)
    expect(await s.titles()).toEqual(['a.pdf', 'sub/deeper/c.pdf', 'csv/2026/f.csv'])
    // Without recursive, only what is in the folder itself.
    const flat = setup()
    await flat.once()
    flat.put('top.pdf')
    flat.put('inner/low.pdf')
    await flat.settled()
    expect(await flat.titles()).toEqual(['top.pdf'])
    s.team.close()
    flat.team.close()
  })

  it('matches globs as documented', () => {
    expect(matches(['*.pdf'], 'a/b/c.pdf')).toBe(true)
    expect(matches(['a/*.pdf'], 'a/b/c.pdf')).toBe(false)
    expect(matches(['a/**/*.pdf'], 'a/c.pdf')).toBe(true)
    expect(matches(['a/**/*.pdf'], 'a/b/c/d.pdf')).toBe(true)
    expect(matches(['**/x'], 'x')).toBe(true)
    expect(matches(['a/**'], 'a/b/c')).toBe(true)
    expect(matches(['a/**'], 'ab/c')).toBe(false)
    expect(matches(['file?.txt'], 'file1.txt')).toBe(true)
    expect(matches(['file?.txt'], 'file10.txt')).toBe(false)
    expect(matches(['(a).txt'], '(a).txt')).toBe(true)
    expect(matches(['*'], 'a/b')).toBe(true)
  })

  it('never follows a link, to a file or a folder outside it', async () => {
    const s = setup()
    const outside = join(s.root, 'outside')
    mkdirSync(join(outside, 'deep'), { recursive: true })
    writeFileSync(join(outside, 'secret.txt'), 'not yours')
    writeFileSync(join(outside, 'deep', 'more.txt'), 'nor this')
    const spec = { recursive: true, attach: true }
    await s.once(spec)
    symlinkSync(join(outside, 'secret.txt'), join(s.dir, 'secret.txt'))
    symlinkSync(join(outside, 'deep'), join(s.dir, 'deep'), 'dir')
    s.put('real.txt', 'mine')
    await s.settled(spec)
    expect(await s.titles()).toEqual(['real.txt'])
    expect(JSON.stringify(await s.messages())).not.toContain('secret')
    s.team.close()
  })

  it('says source.failing with code dir when the folder goes, and source.recovered when it comes back', async () => {
    const s = setup()
    s.put('kept.txt')
    await s.once()
    rmSync(s.dir, { recursive: true })
    expect(await codeOf(s.once())).toEqual(['dir', `${s.dir} isn't there`])
    const stop = new AbortController()
    const running = folderStart(s.spec({ every: 1000, settle: 0 }), () => 0.5)(s.api(stop.signal))
    const types = async () => (await s.team.events({ after: 0, filter: { types: ['source.failing', 'source.recovered'] } })).events.map((event) => [event.type, event.data.error ?? null])
    await vi.waitFor(async () => expect(await types()).toEqual([['source.failing', 'dir']]), { timeout: 8000 })
    mkdirSync(s.dir)
    await vi.waitFor(async () => expect(await types()).toEqual([['source.failing', 'dir'], ['source.recovered', null]]), { timeout: 8000 })
    // Back, it is the same folder: no new baseline, and what was in it before is new when it comes again.
    s.put('kept.txt')
    await vi.waitFor(async () => expect(await s.titles()).toEqual(['kept.txt']), { timeout: 8000 })
    expect(s.lines.filter((line) => line.includes('first look'))).toHaveLength(1)
    stop.abort()
    await running
    s.team.close()
  }, 20_000)

  it('puts the file on the board with attach, and writes a file over the board limit without it', async () => {
    const s = setup()
    await s.once({ attach: true })
    s.put('scan.pdf', Buffer.from('%PDF-1.7 scanned'))
    await s.settled({ attach: true })
    const [message] = await s.messages()
    expect(message!.attachments).toEqual([expect.objectContaining({ name: 'scan.pdf', type: 'application/pdf', size: 16 })])
    const got = await s.team.fileGet({ message: message!.id, id: message!.attachments[0]!.id })
    expect(Buffer.from(got.data, 'base64').toString()).toBe('%PDF-1.7 scanned')
    // Sparse: over the limit at once, with no 25 MB written.
    const big = s.put('huge.bin')
    truncateSync(big, FILE_MAX + 1)
    utimesSync(big, 2_000_000_000, 2_000_000_000)
    await s.settled({ attach: true })
    const huge = (await s.messages())[1]!
    expect(huge.text).toBe(`huge.bin\n\nNew: 25.0 MB, in ${s.dir}.\nNot attached: it is over the board's 25 MB for one file.`)
    expect(huge.attachments).toEqual([])
    s.team.close()
  })

  it('fails with code size when the folder has more files than it keeps track of', async () => {
    const s = setup()
    // The cap counts files that count: past it, nothing is written and the cursor stays.
    for (let n = 0; n <= 10_000; n++) writeFileSync(join(s.dir, `f${n}`), '')
    expect(await codeOf(s.once())).toEqual(['size', expect.stringMatching(/more than 10,000 files/)])
    expect(await s.once({ mask: ['f1*'] })).toEqual({ written: 0, baseline: true })
    s.team.close()
  }, 30_000)

  it('is woken by the system when a file appears, long before its next full look', async () => {
    const s = setup()
    mkdirSync(join(s.dir, 'sub'))
    const stop = new AbortController()
    const running = folderStart(s.spec({ every: 3_600_000, settle: 100, recursive: true }), () => 0.5)(s.api(stop.signal))
    await vi.waitFor(() => expect(s.lines.some((line) => line.includes('first look'))).toBe(true), { timeout: 10_000 })
    writeFileSync(join(s.dir, 'sub', 'hello.txt'), 'hi')
    await vi.waitFor(async () => expect(await s.titles()).toEqual(['sub/hello.txt']), { timeout: 20_000, interval: 200 })
    stop.abort()
    await running
    s.team.close()
  }, 30_000)
})
