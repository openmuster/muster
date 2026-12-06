import { describe, expect, it } from 'vitest'
import { activity, IDLE_DEFAULT_MS, idleTimeout, idleWatch, type Timers } from '../src/runner/idle.ts'
import { claude, codex, generic } from '../src/index.ts'
import { loadWorkflows } from '../src/daemon/workflows.ts'
import { workerArgv } from '../src/daemon/runs.ts'
import { spawn } from 'node:child_process'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { delimiter, join, sep } from 'node:path'
import { BIN, cli, tempDir, WINDOWS } from './helpers.ts'

/** Timers on a clock the test moves. */
function fakeTimers() {
  let now = 0
  let next = 0
  const due = new Map<number, { at: number; run: () => void }>()
  const timers: Timers = {
    now: () => now,
    setTimeout: (run, ms) => (due.set(++next, { at: now + ms, run }), next),
    clearTimeout: (handle) => void due.delete(handle as number),
  }
  const advance = (ms: number) => {
    const until = now + ms
    for (;;) {
      const first = [...due.entries()].sort((a, b) => a[1].at - b[1].at)[0]
      if (!first || first[1].at > until) break
      due.delete(first[0])
      now = first[1].at
      first[1].run()
    }
    now = until
  }
  return { timers, advance }
}

const MIN = 60_000

describe('idle output', () => {
  it('a finished line with text in it is progress; a spinner redrawing its line is not', () => {
    const moved = activity()
    expect(moved('{"type":"assistant"}\n')).toBe(true)
    expect(moved('\r⠋ Working')).toBe(false)
    expect(moved('\r⠙ Working')).toBe(false)
    expect(moved('\x1b[2K\r\x1b[32m⠹\x1b[0m Working')).toBe(false)
    expect(moved('|\b/\b-\b\\\b')).toBe(false)
    expect(moved('\n')).toBe(false)
    // A line that comes in pieces counts once it is finished.
    expect(moved('compiling')).toBe(false)
    expect(moved(' 12 files\r\n')).toBe(true)
    // What a carriage return wrote over is gone; what it wrote last is the line.
    expect(moved('\r50%\r100% done\n')).toBe(true)
    expect(moved('\x1b[1A\x1b[2K\n')).toBe(false)
  })

  it('warns once at 80%, then calls it idle at the timeout', () => {
    const { timers, advance } = fakeTimers()
    const seen: string[] = []
    idleWatch({ idleMs: 30 * MIN, timers, onWarn: (silent) => seen.push(`warn ${silent / MIN}m`), onIdle: () => seen.push('idle') })
    advance(23 * MIN)
    expect(seen).toEqual([])
    advance(1 * MIN)
    expect(seen).toEqual(['warn 24m'])
    advance(5 * MIN)
    expect(seen).toEqual(['warn 24m'])
    advance(1 * MIN)
    expect(seen).toEqual(['warn 24m', 'idle'])
    advance(60 * MIN)
    expect(seen).toEqual(['warn 24m', 'idle'])
  })

  it('output that shows progress starts the wait again, and a new silence gets its own warning', () => {
    const { timers, advance } = fakeTimers()
    const seen: string[] = []
    const watch = idleWatch({ idleMs: 10 * MIN, timers, onWarn: () => seen.push('warn'), onIdle: () => seen.push('idle') })
    advance(9 * MIN)
    watch.saw('ran the tests: 40 passed\n')
    advance(9 * MIN)
    expect(seen).toEqual(['warn', 'warn'])
    // A spinner all the while keeps nothing alive.
    for (let i = 0; i < 10; i++) {
      watch.saw(`\r${'⠋⠙⠹'[i % 3]} waiting`)
      advance(6_000)
    }
    expect(seen).toEqual(['warn', 'warn', 'idle'])
  })

  it('a warning that throws loses only the warning: the agent is still stopped at the timeout', () => {
    const { timers, advance } = fakeTimers()
    const seen: string[] = []
    idleWatch({ idleMs: 10 * MIN, timers, onWarn: () => {
      seen.push('warn')
      throw new Error('write EPIPE')
    }, onIdle: () => seen.push('idle') })
    advance(8 * MIN)
    expect(seen).toEqual(['warn'])
    advance(2 * MIN)
    expect(seen).toEqual(['warn', 'idle'])
  })

  it('stops watching once stopped', () => {
    const { timers, advance } = fakeTimers()
    const seen: string[] = []
    const watch = idleWatch({ idleMs: MIN, timers, onWarn: () => seen.push('warn'), onIdle: () => seen.push('idle') })
    watch.stop()
    advance(10 * MIN)
    expect(seen).toEqual([])
  })
})

describe('the idle timeout', () => {
  it('is 30 minutes for Claude Code and Codex, off for any other command, and a flag or MUSTER_IDLE_TIMEOUT changes it', () => {
    expect(idleTimeout(undefined, undefined, claude, 'local')).toBe(IDLE_DEFAULT_MS)
    expect(idleTimeout(undefined, undefined, codex, 'local')).toBe(30 * MIN)
    expect(idleTimeout(undefined, undefined, generic('./agent'), 'local')).toBe(0)
    expect(idleTimeout(undefined, '10m', generic('./agent'), 'local')).toBe(10 * MIN)
    expect(idleTimeout('45m', '10m', claude, 'local')).toBe(45 * MIN)
    expect(idleTimeout('off', undefined, claude, 'local')).toBe(0)
    expect(idleTimeout(undefined, '0', claude, 'local')).toBe(0)
    expect(() => idleTimeout('0.5s', undefined, claude, 'local')).toThrow(/1s or more/)
    expect(() => idleTimeout('10m', undefined, claude, 'e2b')).toThrow(/this machine/)
    expect(idleTimeout(undefined, '10m', claude, 'e2b')).toBe(0)
  })
})

describe("a workflow's idle timeout", () => {
  const workflow = (workers: Record<string, unknown>) => ({ name: 'fix', description: 'd', who: ['lead'], channels: ['work/'], steps: [{ key: 'a', text: 't' }], workers: { count: 1, agent: 'claude', as: 'w', cwd: '/srv/app', ...workers } })
  const load = (workers: Record<string, unknown>) => {
    const path = join(tempDir(), 'workflows.json')
    writeFileSync(path, JSON.stringify({ workflows: [workflow(workers)] }))
    return loadWorkflows(path)[0]!
  }

  it('is passed to each local worker as --idle-timeout', () => {
    const loaded = load({ idleTimeout: '20m' })
    expect(workerArgv(loaded, 'run-1', 7, 1, 'local:user:ada')).toEqual(expect.arrayContaining(['--idle-timeout', '20m']))
    expect(workerArgv(load({ idleTimeout: 'off' }), 'run-1', 7, 1, 'local:user:ada')).toEqual(expect.arrayContaining(['--idle-timeout', 'off']))
    expect(workerArgv(load({}), 'run-1', 7, 1, 'local:user:ada')).not.toContain('--idle-timeout')
  })

  it('is refused when it is not a duration, or for cloud workers', () => {
    expect(() => load({ idleTimeout: 'soon' })).toThrow(/idleTimeout/)
    expect(() => load({ idleTimeout: '20m', runner: 'e2b', cwd: undefined, repo: 'https://github.com/a/b' })).toThrow(/on this machine/)
  })
})

describe('mu run --idle-timeout', () => {
  const settled = async (dir: string) => JSON.parse((await cli(dir, ['tasks', '--state', 'all', '--json'])).stdout).tasks[0]
  const replies = async (dir: string) => JSON.parse((await cli(dir, ['read', '1', '--json'])).stdout).replies.map((reply: { text: string }) => reply.text)

  // Windows has no process groups: stopping the agent's sh leaves its sleep, which holds the agent's output open.
  it.skipIf(WINDOWS)('warns, then stops an agent that prints nothing, and fails its task with kind idle_timeout, said in its thread', async () => {
    const dir = tempDir()
    await cli(dir, ['tasks', 'create', 'work', 't'])
    const started = Date.now()
    const ran = await cli(dir, ['run', '1', '--idle-timeout', '2s', '--json', '--', 'sh', '-c', 'cat >/dev/null; echo started; sleep 60'])
    expect(Date.now() - started).toBeLessThan(20_000)
    expect(ran.code).toBe(1)
    expect(JSON.parse(ran.stdout)).toMatchObject({ outcome: 'failed', kind: 'idle_timeout' })
    expect(ran.stderr).toMatch(/warning {2}#1 {2}sh has printed nothing for [12]s: it is stopped at 2s/)
    expect(await settled(dir)).toMatchObject({ state: 'failed', failKind: 'idle_timeout' })
    expect(await replies(dir)).toEqual(["the agent printed nothing for 2s, so it was taken to be stuck and stopped (idle_timeout). Its log is on the runner's machine."])
  })

  it('a spinner is not progress: an agent that only redraws its line is stopped too', async () => {
    const dir = tempDir()
    await cli(dir, ['tasks', 'create', 'work', 't'])
    const ran = await cli(dir, ['run', '1', '--idle-timeout', '2s', '--json', '--', 'sh', '-c', 'cat >/dev/null; while true; do printf "\\r- working"; sleep 0.2; printf "\\r| working"; sleep 0.2; done'])
    expect(JSON.parse(ran.stdout)).toMatchObject({ outcome: 'failed', kind: 'idle_timeout' })
  })

  // Windows has no process groups: stopping the agent's sh leaves its sleep, which holds the agent's output open.
  it.skipIf(WINDOWS)('a runner whose stdout and stderr nobody reads any more still stops a silent agent and fails its task', async () => {
    const dir = tempDir()
    await cli(dir, ['tasks', 'create', 'work', 't'])
    const child = spawn(process.execPath, [BIN, 'run', '1', '--idle-timeout', '2s', '--', 'sh', '-c', 'cat >/dev/null; sleep 60'], {
      env: { PATH: process.env.PATH, HOME: dir, MUSTER_DIR: join(dir, 'board'), MUSTER_CONFIG: join(dir, 'config'), USER: 'ada', LOGNAME: 'ada' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const exited = new Promise<number | null>((done) => child.on('exit', (code) => done(code)))
    // As when the terminal or the process that started it goes away: the warning at 80% has nowhere to go.
    child.stdout.destroy()
    child.stderr.destroy()
    expect(await exited).toBe(1)
    expect(JSON.parse((await cli(dir, ['tasks', '--state', 'all', '--json'])).stdout).tasks[0]).toMatchObject({ state: 'failed', failKind: 'idle_timeout' })
  })

  it('an agent that keeps printing lines is never stopped for it', async () => {
    const dir = tempDir()
    await cli(dir, ['tasks', 'create', 'work', 't'])
    // Twice as long as the idle timeout in all, a line every 0.4s, and on while it settles: settling takes a node
    // start, which a loaded runner can stretch past the warning at 80% of the timeout.
    const agent = 'cat >/dev/null; i=0; while [ $i -lt 20 ]; do echo step $i; i=$((i+1)); sleep 0.4; done; mu tasks complete $MUSTER_TASK done >/dev/null & while kill -0 $! 2>/dev/null; do echo settling; sleep 0.4; done; wait $!'
    const ran = await cli(dir, ['run', '1', '--idle-timeout', '4s', '--json', '--', 'sh', '-c', agent], { env: { PATH: `${muBin()}${delimiter}${process.env.PATH}` } })
    expect(JSON.parse(ran.stdout)).toMatchObject({ outcome: 'completed', kind: 'ok' })
    expect(ran.stderr).not.toContain('printed nothing')
  })
})

/** A folder with a `mu` the agent can call. */
function muBin() {
  const bin = join(tempDir(), 'bin')
  mkdirSync(bin, { recursive: true })
  // Quoted, with forward slashes, so a Windows path reaches sh (Git's, there) as it is.
  const posix = (path: string) => `'${path.split(sep).join('/')}'`
  writeFileSync(join(bin, 'mu'), `#!/bin/sh\nexec ${posix(process.execPath)} ${posix(BIN)} "$@"\n`)
  chmodSync(join(bin, 'mu'), 0o755)
  return bin
}
