// `source.exec()`: a command run every so often, each line it prints an item. The commands are small Node scripts,
// so the tests run the same on every platform CI has; the board is a real one in a folder.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { board, source } from '../src/index.ts'
import { follow, look, lookAfter, LOOK_BACKOFF_MAX, OUTPUT_MAX } from '../src/sources/exec.ts'
import { sourceApi } from '../src/sources/host.ts'
import type { CheckedExec, CheckedSource } from '../src/sources/source.ts'
import { tempDir } from './helpers.ts'

/**
 * A command that prints a file. What the file says can also make it fail: `EXIT <code> <words>` exits with that
 * code, saying the words on stderr; `SLEEP <pidfile>` writes its pid there and waits; `FLOOD` prints too much.
 */
const PRINT = `
const { readFileSync, writeFileSync } = require('node:fs')
const text = readFileSync(process.argv[2], 'utf8')
const [first, ...rest] = text.split('\\n')[0].split(' ')
if (first === 'EXIT') { process.stderr.write(rest.slice(1).join(' ') + '\\n'); process.exit(Number(rest[0])) }
if (first === 'SLEEP') { writeFileSync(rest[0], String(process.pid)); setInterval(() => {}, 1000) }
else if (first === 'FLOOD') process.stdout.write('x'.repeat(${OUTPUT_MAX + 10}))
else process.stdout.write(text)
`

function setup(more: { creates?: 'task' } = {}) {
  const dir = tempDir()
  const script = join(dir, 'print.cjs')
  writeFileSync(script, PRINT)
  const file = join(dir, 'out.txt')
  writeFileSync(file, '')
  const open = () => board({ dir: join(dir, 'board'), principal: 'local:user:ada' })
  let team = open()
  const lines: string[] = []
  const spec = (run: string[] = [process.execPath, script, file], timeout = 10_000): CheckedExec => ({ name: 'feed', run, follow: false, every: 1000, timeout, env: [] })
  const checked: CheckedSource = { name: 'feed', kind: 'exec', channel: 'ops/feed', creates: more.creates ?? 'message', ready: false, for: null, on: null, perMinute: 60, enabled: true, start: () => {} }
  const once = async (run?: string[], timeout?: number, signal = new AbortController().signal) => look(spec(run, timeout), sourceApi(team, checked, signal, (line) => lines.push(line)))
  const texts = async () => (await team.readChannel({ channel: 'ops/feed' })).threads.map((thread) => thread.message.text).reverse()
  const reopen = () => {
    team.close()
    team = open()
  }
  return { dir, script, file, once, texts, lines, reopen, spec, get team() {
    return team
  } }
}

describe('source.exec in the board module', () => {
  it('is checked when board() is called: the command, how often, how long, what it is passed', () => {
    const bad = (options: Record<string, unknown>, why: RegExp) => expect(() => board({ memory: true, sources: { feed: source.exec({ to: { channel: 'ops/feed' }, run: ['true'], every: '5m', ...options } as never) } })).toThrow(why)
    bad({ run: 'gh release list' }, /the command as its words/)
    bad({ run: [] }, /the command as its words/)
    bad({ every: '0.5s' }, /at least a second/)
    bad({ every: 'often' }, /how often it runs/)
    bad({ timeout: 'long' }, /how long one run may take/)
    bad({ env: ['NOT OK'] }, /environment variable names/)
    bad({ start: () => {} }, /has "start", which it doesn't take/)
    expect(() => board({ memory: true, sources: { feed: { [Symbol.for('muster.source')]: true, kind: 'carrier-pigeon', options: {} } as never } })).toThrow(/kind "carrier-pigeon", which this muster doesn't run/)
    const team = board({ memory: true, sources: { feed: source.exec({ to: { channel: 'ops/feed' }, run: ['gh', 'release', 'list'], every: '5m' }) } })
    expect(team.sources).toEqual([{ name: 'feed', kind: 'exec', channel: 'ops/feed', creates: 'message', ready: false, for: null, on: null, perMinute: 60, enabled: true, exec: { run: ['gh', 'release', 'list'], follow: false, every: 300_000, env: [] } }])
  })
})

describe('a look', () => {
  it('takes its first look as the baseline, then writes each line the look before did not have, once', async () => {
    const s = setup()
    writeFileSync(s.file, 'v1.0.0\nv1.1.0\n')
    expect(await s.once()).toEqual({ written: 0, baseline: true })
    expect(await s.texts()).toEqual([])
    expect(s.lines.at(-1)).toMatch(/first look: 2 seen, none written/)
    // Nothing new: nothing written.
    expect(await s.once()).toEqual({ written: 0, baseline: false })
    appendFileSync(s.file, 'v1.2.0\n\n  \n')
    expect(await s.once()).toEqual({ written: 1, baseline: false })
    expect(await s.texts()).toEqual(['v1.2.0'])
    // A line that went and came back was written once already: the board's record of its key keeps it from twice.
    writeFileSync(s.file, 'v1.0.0\n')
    await s.once()
    writeFileSync(s.file, 'v1.0.0\nv1.2.0\n')
    expect(await s.once()).toEqual({ written: 1, baseline: false })
    expect(await s.texts()).toEqual(['v1.2.0'])
  })

  it('reads a line that is a JSON object as an item, its key the line unless it gives one', async () => {
    const s = setup()
    await s.once()
    writeFileSync(s.file, ['{"key":"r-9","title":"Release 9","body":"notes","labels":{"kind":"release"}}', '{"title":"no key"}', 'plain {not json'].join('\n'))
    expect(await s.once()).toEqual({ written: 3, baseline: false })
    const { threads } = await s.team.readChannel({ channel: 'ops/feed' })
    expect(threads.map((thread) => [thread.message.text, thread.message.labels]).reverse()).toEqual([
      ['Release 9\n\nnotes', { kind: 'release', source: 'feed' }],
      ['no key', { source: 'feed' }],
      ['plain {not json', { source: 'feed' }],
    ])
    // The same key with other words is the same item: not new, so nothing is written.
    writeFileSync(s.file, '{"key":"r-9","title":"Release 9, edited"}')
    expect(await s.once()).toEqual({ written: 0, baseline: false })
    expect((await s.texts()).filter((text) => text.startsWith('Release 9'))).toEqual(['Release 9\n\nnotes'])
  })

  it('cuts a long plain line to a title, with the whole line as its body', async () => {
    const s = setup()
    await s.once()
    const long = 'a'.repeat(300)
    writeFileSync(s.file, `${long}\n`)
    await s.once()
    const [text] = await s.texts()
    expect(text!.split('\n\n')[0]).toHaveLength(200)
    expect(text!.split('\n\n')[1]).toBe(long)
  })

  it('skips a line the board will not take, says so, and counts it as seen', async () => {
    const s = setup()
    await s.once()
    writeFileSync(s.file, ['{"title":"bad","labels":{"source":"x"}}', `{"title":"${'b'.repeat(10_001)}"}`, 'fine'].join('\n'))
    expect(await s.once()).toEqual({ written: 1, baseline: false })
    expect(s.lines.filter((line) => line.includes('skipped a line'))).toHaveLength(2)
    expect(await s.once()).toEqual({ written: 0, baseline: false })
    expect(s.lines.filter((line) => line.includes('skipped a line'))).toHaveLength(2)
  })

  it('keeps its cursor on the board: after a reopen, what it printed before is not new', async () => {
    const s = setup()
    writeFileSync(s.file, 'a\nb\n')
    await s.once()
    s.reopen()
    expect(await s.once()).toEqual({ written: 0, baseline: false })
    appendFileSync(s.file, 'c\n')
    s.reopen()
    expect(await s.once()).toEqual({ written: 1, baseline: false })
  })

  it('takes a new baseline when its command changes', async () => {
    const s = setup()
    writeFileSync(s.file, 'a\n')
    await s.once()
    const other = join(s.dir, 'other.txt')
    writeFileSync(other, 'x\ny\n')
    expect(await s.once([process.execPath, s.script, other])).toEqual({ written: 0, baseline: true })
    expect(await s.texts()).toEqual([])
  })

  it('a run that fails writes nothing and leaves the cursor: the next good look writes only what is new', async () => {
    const s = setup()
    writeFileSync(s.file, 'a\nb\n')
    await s.once()
    writeFileSync(s.file, 'EXIT 3 token expired\n')
    await expect(s.once()).rejects.toThrow(/ended with exit 3: token expired/)
    writeFileSync(s.file, 'a\nb\nc\n')
    expect(await s.once()).toEqual({ written: 1, baseline: false })
    expect(await s.texts()).toEqual(['c'])
  })

  it('a command that cannot start is a failed look', async () => {
    const s = setup()
    await expect(s.once([join(s.dir, 'no-such-program')])).rejects.toThrow(/couldn't start/)
  })

  it('a run that prints too much is a failed look, never a cut one', async () => {
    const s = setup()
    await s.once()
    writeFileSync(s.file, 'FLOOD\n')
    await expect(s.once()).rejects.toThrow(/printed more than 1 MiB/)
    expect(await s.texts()).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('a run still going at its timeout is stopped, and nothing it started is left running', async () => {
    const s = setup()
    const pidFile = join(s.dir, 'pid')
    writeFileSync(s.file, `SLEEP ${pidFile}\n`)
    await expect(s.once(undefined, 1000)).rejects.toThrow(/took longer than 1s, and was stopped/)
    const pid = Number(readFileSync(pidFile, 'utf8'))
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 8000 })
  })

  it.skipIf(process.platform === 'win32')('a run stopped by the source stopping looks at nothing and keeps nothing', async () => {
    const s = setup()
    writeFileSync(s.file, 'a\n')
    await s.once()
    const pidFile = join(s.dir, 'pid')
    writeFileSync(s.file, `SLEEP ${pidFile}\n`)
    const stop = new AbortController()
    const looking = s.once(undefined, 10_000, stop.signal)
    await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 5000 })
    stop.abort()
    expect(await looking).toBeNull()
    writeFileSync(s.file, 'a\nb\n')
    expect(await s.once()).toEqual({ written: 1, baseline: false })
  })
})

describe('how long an exec source waits between looks', () => {
  it('waits every; after failures in a row, every doubled with each, up to 15 minutes, give or take a tenth', () => {
    const mid = () => 0.5
    expect(lookAfter(60_000, 0, mid)).toBe(60_000)
    expect([1, 2, 3].map((failures) => lookAfter(60_000, failures, mid))).toEqual([120_000, 240_000, 480_000])
    expect(lookAfter(60_000, 10, mid)).toBe(LOOK_BACKOFF_MAX)
    expect([lookAfter(60_000, 1, () => 0), lookAfter(60_000, 1, () => 0.999999)]).toEqual([108_000, 132_000])
    // A source that looks less often than that waits its every, never less.
    expect(lookAfter(3_600_000, 1, mid)).toBe(3_600_000)
  })
})

describe('an exec source the host runs', () => {
  it('looks every so often under its lease, and writes what is new', async () => {
    const dir = tempDir()
    const script = join(dir, 'print.cjs')
    writeFileSync(script, PRINT)
    const file = join(dir, 'out.txt')
    writeFileSync(file, 'old\n')
    const team = board({ dir: join(dir, 'board'), principal: 'local:user:ada', sources: { feed: source.exec({ to: { channel: 'ops/feed' }, run: [process.execPath, script, file], every: '1s' }) } })
    const lines: string[] = []
    const host = team.start({ log: (line) => lines.push(line) })
    await vi.waitFor(() => expect(lines.some((line) => line.includes('first look: 1 seen'))).toBe(true), { timeout: 8000 })
    appendFileSync(file, 'new\n')
    await vi.waitFor(async () => expect((await team.readChannel({ channel: 'ops/feed' })).threads.map((thread) => thread.message.text)).toEqual(['new']), { timeout: 8000 })
    const message = (await team.readChannel({ channel: 'ops/feed' })).threads[0]!.message
    expect([message.by.principal, message.untrusted]).toEqual(['source:feed', { via: 'source', source: 'feed' }])
    host.stop()
    await host.done
    team.close()
  })
})

/**
 * A followed command: writes its pid beside the file, then prints what is added to the file as it comes, until a
 * line `END <code>` makes it exit with that code.
 */
const TAIL = `
const { readFileSync, writeFileSync } = require('node:fs')
const file = process.argv[2]
writeFileSync(file + '.pid', String(process.pid))
let at = 0
setInterval(() => {
  const text = readFileSync(file, 'utf8')
  const fresh = text.slice(at)
  at = text.length
  const end = /^END (\\d+)$/m.exec(fresh)
  if (!end) return process.stdout.write(fresh)
  process.stdout.write(fresh.slice(0, end.index))
  process.stderr.write('told to end\\n')
  process.stdout.end(() => process.exit(Number(end[1])))
}, 20)
`

function following() {
  const dir = tempDir()
  const script = join(dir, 'tail.cjs')
  writeFileSync(script, TAIL)
  const file = join(dir, 'events.txt')
  writeFileSync(file, '')
  const team = board({ dir: join(dir, 'board'), principal: 'local:user:ada' })
  const lines: string[] = []
  const spec: CheckedExec = { name: 'feed', run: [process.execPath, script, file], follow: true, every: 0, timeout: 0, env: [] }
  const checked: CheckedSource = { name: 'feed', kind: 'exec', channel: 'ops/feed', creates: 'message', ready: false, for: null, on: null, perMinute: 60, enabled: true, start: () => {} }
  const stop = new AbortController()
  const api = sourceApi(team, checked, stop.signal, (line) => lines.push(line))
  const texts = async () => (await team.readChannel({ channel: 'ops/feed' })).threads.map((thread) => thread.message.text).reverse()
  const pid = () => Number(readFileSync(`${file}.pid`, 'utf8'))
  return { dir, script, file, team, lines, spec, api, stop, texts, pid }
}

describe('source.exec with follow: true', () => {
  it('is checked: no "every" or "timeout" beside it, and "every" is needed without it', () => {
    const make = (options: Record<string, unknown>) => () => board({ memory: true, sources: { feed: source.exec({ to: { channel: 'ops/feed' }, run: ['kubectl', 'get', 'events', '-w'], ...options } as never) } })
    expect(make({ follow: true, every: '5m' })).toThrow(/"every" and "timeout" are for a command run every so often/)
    expect(make({ follow: true, timeout: '5m' })).toThrow(/"every" and "timeout" are for a command run every so often/)
    expect(make({ follow: 'yes' })).toThrow(/"follow" of source "feed" .* is true or false/)
    expect(make({})).toThrow(/Or follow: true/)
    expect(make({ follow: true })).not.toThrow()
  })

  it('writes each line as it comes, in order: a plain line every time it comes, a keyed JSON line once', async () => {
    const f = following()
    const running = follow(f.spec, f.api)
    await vi.waitFor(() => expect(existsSync(`${f.file}.pid`)).toBe(true), { timeout: 5000 })
    appendFileSync(f.file, 'build failed\n{"key":"deploy-7","title":"deploy 7 started"}\n')
    await vi.waitFor(async () => expect(await f.texts()).toHaveLength(2), { timeout: 5000 })
    appendFileSync(f.file, 'build failed\n{"key":"deploy-7","title":"deploy 7 started"}\n{"title":"no key"}\n{"title":"no key"}\n')
    await vi.waitFor(async () => expect(await f.texts()).toEqual(['build failed', 'deploy 7 started', 'build failed', 'no key', 'no key']), { timeout: 5000 })
    f.stop.abort()
    await running
    f.team.close()
  })

  it.skipIf(process.platform === 'win32')('stops its command when the source stops, and leaves nothing running', async () => {
    const f = following()
    const running = follow(f.spec, f.api)
    await vi.waitFor(() => expect(existsSync(`${f.file}.pid`)).toBe(true), { timeout: 5000 })
    const pid = f.pid()
    f.stop.abort()
    await running
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 8000 })
    f.team.close()
  })

  it('a command that ends, even with exit 0, fails, after what it printed is written', async () => {
    const f = following()
    const running = follow(f.spec, f.api)
    await vi.waitFor(() => expect(existsSync(`${f.file}.pid`)).toBe(true), { timeout: 5000 })
    appendFileSync(f.file, 'last words\nEND 0\n')
    await expect(running).rejects.toThrow(/ended with exit 0: told to end/)
    expect(await f.texts()).toEqual(['last words'])
    f.team.close()
  })

  it('skips a line the board will not take, and drops one too long to keep, saying so', async () => {
    const f = following()
    const running = follow(f.spec, f.api)
    await vi.waitFor(() => expect(existsSync(`${f.file}.pid`)).toBe(true), { timeout: 5000 })
    appendFileSync(f.file, `{"title":"x","labels":{"source":"y"}}\n${'z'.repeat(70 * 1024)}\nafter\n`)
    await vi.waitFor(async () => expect(await f.texts()).toEqual(['after']), { timeout: 5000 })
    expect(f.lines.some((line) => line.includes('skipped a line'))).toBe(true)
    expect(f.lines.some((line) => line.includes('dropped a line longer than 64 KiB'))).toBe(true)
    f.stop.abort()
    await running
    f.team.close()
  })

  it('the host starts a command that ended again, after a pause', async () => {
    const dir = tempDir()
    const script = join(dir, 'tail.cjs')
    writeFileSync(script, TAIL)
    const file = join(dir, 'events.txt')
    writeFileSync(file, '')
    const team = board({ dir: join(dir, 'board'), principal: 'local:user:ada', sources: { feed: source.exec({ to: { channel: 'ops/feed' }, run: [process.execPath, script, file], follow: true }) } })
    const lines: string[] = []
    const host = team.start({ log: (line) => lines.push(line) })
    await vi.waitFor(() => expect(existsSync(`${file}.pid`)).toBe(true), { timeout: 8000 })
    const first = Number(readFileSync(`${file}.pid`, 'utf8'))
    appendFileSync(file, 'one\nEND 1\n')
    await vi.waitFor(() => expect(lines.some((line) => /^error +feed {2}.*ended with exit 1.*\(starts again in 1s\)$/.test(line))).toBe(true), { timeout: 8000 })
    // Started again: a new process, reading the file from its start, so "one" comes again and is written again.
    await vi.waitFor(() => expect(Number(readFileSync(`${file}.pid`, 'utf8'))).not.toBe(first), { timeout: 8000 })
    host.stop()
    await host.done
    expect((await team.readChannel({ channel: 'ops/feed' })).threads.map((thread) => thread.message.text)).toContain('one')
    team.close()
  })
})
