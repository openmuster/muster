import { spawn, execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { spawnWorker } from '../src/daemon/runs.ts'
import { workersDir, workersOf } from '../src/daemon/worker-lock.ts'
import { cli, tempDir, WINDOWS } from './helpers.ts'

/** A process of the test's own that runs until it is told to end: what holds a lock while it runs. */
function holder() {
  const child = spawn(process.execPath, ['-e', 'process.stdin.resume(); process.stdin.on("end", () => process.exit(0))'], { stdio: ['pipe', 'ignore', 'ignore'] })
  const ended = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  const started = new Promise<void>((resolve) => child.once('spawn', () => resolve()))
  return {
    pid: () => child.pid!,
    started,
    /** Ends it, and settles once it has. */
    end: async () => {
      child.stdin!.end()
      await ended
    },
  }
}

const lock = (dir: string, channel: string, pid: number, env: Record<string, string> = {}) => cli(dir, ['workflow', 'lock', channel, '--pid', String(pid), '--json'], { env })
const reasonOf = (stderr: string) => JSON.parse(stderr).error.reason as string

describe("a run's worker lock", () => {
  it('two boards on one host with the same channel each hold their own', async () => {
    const [a, b] = [holder(), holder()]
    await Promise.all([a.started, b.started])
    try {
      const one = tempDir()
      const two = tempDir()
      expect((await lock(one, 'cards/card-7', a.pid())).code).toBe(0)
      expect((await lock(two, 'cards/card-7', b.pid())).code).toBe(0)
      // Two boards in one folder are two boards too.
      const other = await cli(one, ['workflow', 'lock', 'cards/card-7', '--pid', String(b.pid()), '--board', 'other', '--json'])
      expect(other.code).toBe(0)
    } finally {
      await Promise.all([a.end(), b.end()])
    }
  })

  it('refuses a second holder on the same board and channel while the first runs, and takes it once the first lets go', async () => {
    const [a, b] = [holder(), holder()]
    await Promise.all([a.started, b.started])
    try {
      const dir = tempDir()
      const first = await lock(dir, 'cards/card-7', a.pid())
      expect(first.code).toBe(0)
      expect(JSON.parse(first.stdout)).toEqual({ channel: 'cards/card-7', pid: a.pid(), held: true })
      const second = await lock(dir, 'cards/card-7', b.pid())
      expect(second.code).toBe(1)
      expect(JSON.parse(second.stderr).error).toMatchObject({ reason: 'worker_running', data: { pid: a.pid() } })
      // Another channel of the same board is free.
      expect((await lock(dir, 'cards/card-8', b.pid())).code).toBe(0)
      // Taken again by its own holder, it is still held.
      expect((await lock(dir, 'cards/card-7', a.pid())).code).toBe(0)
      // Only its holder lets it go.
      expect((await cli(dir, ['workflow', 'unlock', 'cards/card-7', '--pid', String(b.pid())])).code).toBe(0)
      expect(reasonOf((await lock(dir, 'cards/card-7', b.pid())).stderr)).toBe('worker_running')
      expect((await cli(dir, ['workflow', 'unlock', 'cards/card-7', '--pid', String(a.pid())])).stdout).toBe('unlocked  cards/card-7\n')
      expect((await lock(dir, 'cards/card-7', b.pid())).code).toBe(0)
    } finally {
      await Promise.all([a.end(), b.end()])
    }
  })

  it('takes over a lock whose holder ended without letting it go', async () => {
    const [gone, next] = [holder(), holder()]
    await Promise.all([gone.started, next.started])
    try {
      const dir = tempDir()
      expect((await lock(dir, 'cards/card-7', gone.pid())).code).toBe(0)
      await gone.end()
      const taken = await lock(dir, 'cards/card-7', next.pid())
      expect([taken.code, taken.stderr]).toEqual([0, ''])
    } finally {
      await next.end()
    }
  })

  // Windows: a pid alone names a process there, so a pid given to another process since isn't told apart.
  it.skipIf(WINDOWS)('takes over a lock whose pid the system has given to another process since', async () => {
    const next = holder()
    await next.started
    try {
      const dir = tempDir()
      const channel = workersDir(join(dir, 'board', 'main.db'), 'cards/card-7')
      expect((await lock(dir, 'cards/card-7', next.pid())).code).toBe(0)
      expect((await cli(dir, ['workflow', 'unlock', 'cards/card-7', '--pid', String(next.pid())])).code).toBe(0)
      // This test's own pid, alive, but recorded with a start time that isn't its own: some earlier process's.
      writeFileSync(join(channel, 'lock'), `${JSON.stringify({ pid: process.pid, start: 'Thu Jan  1 00:00:00 1970' })}\n`)
      expect((await lock(dir, 'cards/card-7', next.pid())).code).toBe(0)
    } finally {
      await next.end()
    }
  })

  // Windows has no Unix file modes.
  it.skipIf(WINDOWS)("keeps the lock in an owner-only folder beside the board's file", async () => {
    const a = holder()
    await a.started
    try {
      const dir = tempDir()
      expect((await lock(dir, 'cards/card-7', a.pid())).code).toBe(0)
      const channel = workersDir(join(dir, 'board', 'main.db'), 'cards/card-7')
      expect(existsSync(join(dir, 'board', 'main.workers'))).toBe(true)
      for (const path of [join(dir, 'board', 'main.workers'), channel]) expect((statSync(path).mode & 0o777).toString(8)).toBe('700')
      expect(readdirSync(channel)).toEqual(['lock'])
      expect((statSync(join(channel, 'lock')).mode & 0o777).toString(8)).toBe('600')
    } finally {
      await a.end()
    }
  })

  it('refuses a pid that is no process, and a board at a URL', async () => {
    const dir = tempDir()
    const gone = holder()
    await gone.started
    const pid = gone.pid()
    await gone.end()
    expect(reasonOf((await lock(dir, 'cards/card-7', pid)).stderr)).toBe('invalid_pid')
    expect(reasonOf((await cli(dir, ['workflow', 'lock', 'cards/card-7', '--json'])).stderr)).toBe('invalid_pid')
    const remote = await lock(dir, 'cards/card-7', process.pid, { MUSTER_URL: 'http://127.0.0.1:9', MUSTER_TOKEN: 'a_token' })
    expect(reasonOf(remote.stderr)).toBe('board_elsewhere')
  })

  // The stand-in workers are #!/bin/sh scripts, which Windows can't run by their paths.
  it.skipIf(WINDOWS)("the workers the daemon started hold their run while they run, and only their own board's", async () => {
    const dir = tempDir()
    const where = join(dir, 'board', 'main.db')
    const a = holder()
    await a.started
    // Each worker: a program that runs until the test writes to its own pipe.
    const pipes: string[] = []
    try {
      // A crew of two on one run: neither waits on the other.
      for (const name of ['agent-1', 'agent-2']) {
        const pipe = join(dir, `${name}.pipe`)
        execFileSync('mkfifo', [pipe])
        writeFileSync(join(dir, name), `#!/bin/sh\nread line < ${pipe}\n`)
        chmodSync(join(dir, name), 0o755)
        const saved = process.env.MUSTER_BIN
        process.env.MUSTER_BIN = join(dir, name)
        try {
          await spawnWorker({ name, argv: ['run', '--ready', 'cards/card-7', '--loop'], lock: { where, channel: 'cards/card-7' } })
          pipes.push(pipe)
        } finally {
          if (saved === undefined) delete process.env.MUSTER_BIN
          else process.env.MUSTER_BIN = saved
        }
      }
      expect(readdirSync(workersDir(where, 'cards/card-7')).filter((name) => name.startsWith('worker-'))).toHaveLength(2)
      // Checked from a shell in another time zone and language than the daemon's.
      const refused = await lock(dir, 'cards/card-7', a.pid(), { TZ: 'Pacific/Auckland', LANG: 'de_DE.UTF-8', LC_ALL: 'de_DE.UTF-8' })
      expect(reasonOf(refused.stderr)).toBe('worker_running')
      // Another board on this machine, with a run of the same name, isn't held up by it.
      expect((await lock(tempDir(), 'cards/card-7', a.pid())).code).toBe(0)
      // The workers end: the daemon takes them off the run, and the run is free.
      for (const pipe of pipes.splice(0)) writeFileSync(pipe, 'done\n')
      await vi.waitFor(() => expect(readdirSync(workersDir(where, 'cards/card-7'))).toEqual([]), { timeout: 10_000 })
      expect((await lock(dir, 'cards/card-7', a.pid())).code).toBe(0)
    } finally {
      // Whatever failed, no worker of this test is left waiting.
      for (const pipe of pipes) writeFileSync(pipe, 'done\n')
      await a.end()
    }
  })

  // Linux and containers read the start from /proc, which no PATH change takes away; Windows has no ps at all.
  it.skipIf(WINDOWS || existsSync('/proc/self/stat'))('keeps the record of a running worker whose start it cannot read, and clears a dead one', async () => {
    const [live, gone] = [holder(), holder()]
    await Promise.all([live.started, gone.started])
    const where = join(tempDir(), 'board', 'main.db')
    const dir = workersDir(where, 'cards/card-7')
    mkdirSync(dir, { recursive: true })
    const record = (pid: number) => writeFileSync(join(dir, `worker-${pid}`), `${JSON.stringify({ pid, start: 'Thu Jan  1 00:00:00 1970' })}\n`)
    const path = process.env.PATH
    try {
      const gonePid = gone.pid()
      await gone.end()
      record(live.pid())
      record(gonePid)
      // No ps on PATH: no start can be read from any process.
      process.env.PATH = tempDir()
      const found = workersOf(where, 'cards/card-7')
      expect(found.map((each) => each.pid)).toEqual([live.pid()])
      expect(readdirSync(dir)).toEqual([`worker-${live.pid()}`])
    } finally {
      process.env.PATH = path
      await live.end()
    }
  })
})
