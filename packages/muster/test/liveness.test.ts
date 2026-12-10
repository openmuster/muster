import { createHmac } from 'node:crypto'
import { spawn, execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { board, file } from '../src/index.ts'
import { isAncestor, parentOf, processStart, startFromProc, startFromPs } from '../src/process.ts'
import { programFor } from '../src/runner/program.ts'
import { ABSOLUTE_PATH, BIN, cli, cliStart, reason, systemEnv, tempDir, WINDOWS } from './helpers.ts'

/** A process of the test's own that runs until it is told to end. */
function holder() {
  const child = spawn(process.execPath, ['-e', 'process.stdin.resume(); process.stdin.on("end", () => process.exit(0))'], { stdio: ['pipe', 'ignore', 'ignore'] })
  const ended = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  const started = new Promise<void>((resolve) => child.once('spawn', () => resolve()))
  return {
    pid: () => child.pid!,
    started,
    end: async () => {
      child.stdin!.end()
      await ended
    },
  }
}

/** Where the person who started a run is: not where the daemon that later looks at its claim is. */
const ELSEWHERE = { TZ: 'Asia/Tokyo', LANG: 'de_DE.UTF-8', LC_ALL: 'de_DE.UTF-8', LC_TIME: 'de_DE.UTF-8' }

describe('whether a claim\'s process is still the one running', () => {
  // Windows has no mkfifo to hold the run open with.
  it.skipIf(WINDOWS)('keeps a lapsed claim of a live `mu tasks run` started in another time zone and language than the one that looks', async () => {
    const dir = tempDir()
    const pipe = join(dir, 'go.pipe')
    execFileSync('mkfifo', [pipe])
    const created = board({ backend: file({ dir: join(dir, 'board'), principal: 'local:user:ada' }) })
    const { task } = await created.taskCreate({ channel: 'work', text: 'a slow model call' })
    const run = cliStart(dir, ['tasks', 'run', String(task.id), '--lease', '60', '--', 'sh', '-c', `read line < ${pipe}`], ELSEWHERE)
    try {
      await vi.waitFor(async () => expect((await created.task(task.id))?.state).toBe('claimed'), { timeout: 20_000 })
      // Ten minutes on: the lease lapsed, and the board, looked at from this process (UTC, English), finds the run still going.
      const later = new Date(Date.now() + 10 * 60_000)
      const looking = board({ backend: file({ dir: join(dir, 'board'), principal: 'local:user:ada', now: () => later }) })
      expect((await looking.task(task.id))?.state).toBe('claimed')
      expect(await reason(looking.as('other').taskClaim({ ready: 'work' }))).toBe('nothing_ready')
    } finally {
      writeFileSync(pipe, 'done\n')
      await run.done
    }
  })

  // Windows: a pid alone names a process there, so a pid given to another process since isn't told apart.
  it.skipIf(WINDOWS)('hands out a lapsed claim whose pid now names another process', async () => {
    const live = holder()
    await live.started
    try {
      // When some other process started: the first one, at boot, long before this test's own.
      const earlier = processStart(1)
      expect(earlier).not.toBeNull()
      let now = Date.parse('2026-01-01T00:00:00.000Z')
      const team = board({ backend: file({ memory: true, principal: 'local:user:ada', now: () => new Date(now) }) })
      const { task } = await team.taskCreate({ channel: 'work', text: 't' })
      // The live process's pid, recorded with an earlier process's start time: the pid was given to another since.
      await team.taskClaim({ id: task.id, lease: 60, pid: live.pid(), pidStart: earlier! })
      now += 2 * 60_000
      expect((await team.task(task.id))?.state).toBe('ready')
      // The same pid with its own start time is still the holder.
      await team.taskClaim({ id: task.id, lease: 60, pid: live.pid(), pidStart: processStart(live.pid())! })
      now += 2 * 60_000
      expect((await team.task(task.id))?.state).toBe('claimed')
    } finally {
      await live.end()
    }
  })

  it('names a running process the same from any time zone or language, and an ended one not at all', async () => {
    const live = holder()
    await live.started
    try {
      const here = processStart(live.pid())
      expect(here).not.toBeNull()
      const there = execFileSync(process.execPath, ['--input-type=module', '-e', `import { processStart } from ${JSON.stringify(new URL('../src/process.ts', import.meta.url).href)}; console.log(processStart(${live.pid()}))`], {
        encoding: 'utf8',
        env: { ...systemEnv(tempDir()), PATH: process.env.PATH, ...ELSEWHERE },
      }).trim()
      expect(there).toBe(here)
    } finally {
      await live.end()
    }
    expect(processStart(live.pid())).toBeNull()
  })

  it('on Windows, names a running process by its pid alone, and an ended one not at all', async () => {
    const live = holder()
    await live.started
    try {
      expect(processStart(live.pid(), 'win32')).toBe('running')
    } finally {
      await live.end()
    }
    expect(processStart(live.pid(), 'win32')).toBeNull()
  })
})

/**
 * A process that runs `mu` with `args` and `--while-alive` naming itself, as an agent's harness runs each call,
 * then keeps running until it is told to end. What the call printed, and its exit code, come back once it has.
 */
function harness(dir: string, args: string[]) {
  const script = `const { spawnSync } = require('node:child_process')
const ran = spawnSync(process.execPath, [...JSON.parse(process.argv[1]), '--while-alive', String(process.pid)], { encoding: 'utf8' })
process.stdout.write(JSON.stringify({ code: ran.status, stdout: ran.stdout, stderr: ran.stderr }) + '\\n')
process.stdin.resume()
process.stdin.on('end', () => process.exit(0))`
  const env = { ...systemEnv(dir), PATH: ABSOLUTE_PATH, HOME: dir, MUSTER_DIR: join(dir, 'board'), MUSTER_CONFIG: join(dir, 'config'), USER: 'ada', LOGNAME: 'ada' }
  const child = spawn(process.execPath, ['-e', script, JSON.stringify([BIN, ...args])], { env, stdio: ['pipe', 'pipe', 'inherit'] })
  const ended = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  let out = ''
  const ran = new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    child.stdout!.on('data', (chunk) => {
      out += chunk
      if (out.endsWith('\n')) resolve(JSON.parse(out))
    })
  })
  return {
    pid: () => child.pid!,
    ran,
    end: async () => {
      child.stdin!.end()
      await ended
    },
  }
}

describe('mu tasks claim --while-alive', () => {
  it('holds the claim while the process it runs under runs, past its lease and the hour, and lets it go once that process has ended', async () => {
    const dir = tempDir()
    expect((await cli(dir, ['tasks', 'create', 'work', 'waits on a long build'])).code).toBe(0)
    const live = harness(dir, ['tasks', 'claim', '1', '--lease', '1m', '--as', 'claude'])
    try {
      const claimed = await live.ran
      if (WINDOWS) {
        // A pid alone there can't tell a process from a later one given its pid.
        expect(claimed.code).toBe(2)
        expect(claimed.stderr).toContain('Windows')
        return
      }
      expect(claimed.stdout).toMatch(/^#1 {2}yours while its process runs, up to 1[12]h {2}#work\n$/)
      const at = (minutes: number) => board({ backend: file({ dir: join(dir, 'board'), principal: 'local:user:ada', now: () => new Date(Date.now() + minutes * 60_000) }) })
      expect((await at(90).task(1))?.state).toBe('claimed')
      expect(await reason(at(90).as('other').taskClaim({ ready: 'work' }))).toBe('nothing_ready')
      // `mu tasks` says how it is held, not a lease run down to 0:00.
      expect((await cli(dir, ['tasks'])).stdout).toMatch(/^#1 +claimed +waits on a long build {2}claude via \S+ · while its process runs, up to 1[12]h {2}#work\n/)
    } finally {
      await live.end()
    }
    if (WINDOWS) return
    const later = board({ backend: file({ dir: join(dir, 'board'), principal: 'local:user:ada', now: () => new Date(Date.now() + 4 * 60 * 60_000) }) })
    expect((await later.task(1))?.state).toBe('ready')
  })

  it('refuses a pid that is no process, no running one, pid 1, or a process this mu does not run under', async () => {
    const dir = tempDir()
    await cli(dir, ['tasks', 'create', 'work', 't'])
    const ended = holder()
    await ended.started
    const pid = ended.pid()
    await ended.end()
    // A process of the test's own that runs beside the call, not above it: it would hold the task for as long as it happens to run.
    const beside = holder()
    await beside.started
    try {
      for (const value of ['abc', '0', String(pid), '1', String(beside.pid())]) {
        const refused = await cli(dir, ['tasks', 'claim', '1', '--while-alive', value, '--json'])
        expect([value, refused.code, JSON.parse(refused.stderr).error.reason]).toEqual([value, 2, 'invalid_pid'])
      }
    } finally {
      await beside.end()
    }
    expect((await cli(dir, ['tasks', '--json'])).stdout).toContain('"ready"')
  })

  // The test's own process runs every `mu` it starts. Windows refuses the flag, as above.
  it.skipIf(WINDOWS)('takes the next ready task with --ready, and says it is held while its process runs', async () => {
    const dir = tempDir()
    await cli(dir, ['tasks', 'create', 'work', 'waits on a long build'])
    const claimed = await cli(dir, ['tasks', 'claim', '--ready', 'work', '--while-alive', String(process.pid), '--as', 'claude', '--json'])
    expect(JSON.parse(claimed.stdout)).toMatchObject({ outcome: 'claimed', task: { id: 1, claim: { by: { profile: 'claude' }, whileAlive: { until: expect.any(String) } } } })
  })

  it.skipIf(WINDOWS)('says how a claim already held under the token a run brings is held, not what the flag asked for', async () => {
    const dir = tempDir()
    await cli(dir, ['tasks', 'create', 'work', 'held with a lease'])
    const env = { MUSTER_CLAIM_TOKEN: createHmac('sha256', 'run-secret').update('run-7').digest('base64url') }
    expect((await cli(dir, ['tasks', 'claim', '1'], { env })).stdout).toMatch(/^#1 {2}yours for 1[45]m {2}#work\n$/)
    // Asked for again with --while-alive, under the same token: the claim it holds is a lease, and the line says so.
    const again = await cli(dir, ['tasks', 'claim', '1', '--while-alive', String(process.pid)], { env })
    expect(again.stdout).toMatch(/^#1 {2}yours for 1[45]m {2}#work\n$/)
  })
})

describe('reading a start time from ps', () => {
  const saved = { ...process.env }
  afterEach(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
  })

  /** A stand-in `ps` that writes what a real one writes: the time in its caller's zone and language. */
  function standInPs() {
    const bin = tempDir()
    writeFileSync(
      join(bin, 'ps'),
      `#!/bin/sh
# Called as: ps -o lstart= -p <pid>. Only pid 4242 is running.
[ "$4" = 4242 ] || exit 1
if [ "$LC_ALL" = C ] && [ "$TZ" = UTC ]; then echo 'Sat Dec  5 04:11:20 2026    '
elif [ "$TZ" = UTC ]; then echo 'Sa.  5 Dez. 04:11:20 2026   '
else echo 'Sa.  5 Dez. 13:11:20 2026   '; fi
`,
    )
    chmodSync(join(bin, 'ps'), 0o755)
    return bin
  }

  // The stand-in ps is a #!/bin/sh script, which Windows can't run by its path; nor does muster ask ps there.
  it.skipIf(WINDOWS)('reads it in UTC and the C locale, whatever the caller\'s', () => {
    process.env.PATH = `${standInPs()}:${saved.PATH}`
    Object.assign(process.env, ELSEWHERE)
    const recorded = startFromPs(4242)
    for (const key of Object.keys(ELSEWHERE)) delete process.env[key]
    process.env.TZ = 'UTC'
    expect(startFromPs(4242)).toBe(recorded)
    expect(recorded).toBe('Sat Dec  5 04:11:20 2026')
    expect(startFromPs(4243)).toBeNull()
  })

  /** A `ps` in `bin` that notes each run in `log`, then does what `then` says. */
  function logging(bin: string, log: string, then: string) {
    mkdirSync(bin, { recursive: true })
    writeFileSync(join(bin, 'ps'), `#!/bin/sh\necho "$*" >> '${log}'\n${then}\n`)
    chmodSync(join(bin, 'ps'), 0o755)
  }
  const ran = (log: string) => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : [])

  // An agent's `node_modules/.bin`, first on PATH in the folder mu runs in, as direnv, mise and npx put it.
  it.skipIf(WINDOWS)('never asks a ps in the folder mu runs in: it would run as you, with your environment', () => {
    const worked = tempDir()
    const planted = join(worked, 'node_modules', '.bin')
    const log = join(tempDir(), 'planted')
    logging(planted, log, `echo 'Thu Jan  1 00:00:00 1970'`)
    const before = process.cwd()
    let found: string | null = null
    let alone: string | null = 'unread'
    try {
      process.chdir(worked)
      process.env.PATH = [planted, standInPs(), saved.PATH].join(delimiter)
      found = startFromPs(4242)
      // When the agent's is the only ps, the start can't be read.
      process.env.PATH = planted
      alone = startFromPs(4242)
    } finally {
      process.chdir(before)
    }
    expect(ran(log)).toEqual([])
    expect(found).toBe('Sat Dec  5 04:11:20 2026')
    expect(alone).toBeNull()
  })

  // Where there is a /proc, a board reads a start from there and never asks ps.
  it.runIf(!WINDOWS && !existsSync('/proc/self/stat'))('a board in a file keeps a lapsed claim by asking your ps, never one in the folder mu runs in', async () => {
    const real = programFor('ps', [])
    if (!('path' in real)) throw new Error('this test needs ps on PATH')
    const worked = tempDir()
    const planted = join(worked, 'node_modules', '.bin')
    const plantedLog = join(tempDir(), 'planted')
    logging(planted, plantedLog, `exec '${real.path}' "$@"`)
    const yours = join(tempDir(), 'bin')
    const yoursLog = join(tempDir(), 'yours')
    logging(yours, yoursLog, `exec '${real.path}' "$@"`)
    const live = holder()
    await live.started
    const before = process.cwd()
    try {
      let now = Date.parse('2026-01-01T00:00:00.000Z')
      const team = board({ backend: file({ memory: true, principal: 'local:user:ada', now: () => new Date(now) }) })
      const { task } = await team.taskCreate({ channel: 'work', text: 't' })
      await team.taskClaim({ id: task.id, lease: 60, pid: live.pid(), pidStart: processStart(live.pid())! })
      now += 2 * 60_000
      process.chdir(worked)
      process.env.PATH = [planted, yours, saved.PATH].join(delimiter)
      // The lease lapsed: the board asks whether the claim's process still runs, and your ps says it does.
      expect((await team.task(task.id))?.state).toBe('claimed')
      // When the agent's is the only ps, the start can't be read, and the claim ends with its lease.
      process.env.PATH = planted
      expect((await team.task(task.id))?.state).toBe('ready')
      expect(ran(plantedLog)).toEqual([])
      expect(ran(yoursLog)).toContain(`-o lstart= -p ${live.pid()}`)
    } finally {
      process.chdir(before)
      await live.end()
    }
  })
})

describe('reading a start time from /proc', () => {
  /** A /proc with one process in it, `pid`, whose stat line has `comm` and starts at `ticks` since boot `boot`. */
  function proc(pid: number, comm: string, ticks: number, boot = '6f1c0a52-3c4e-4d1b-9a0e-2b7d8f6e5c41') {
    const root = tempDir()
    mkdirSync(join(root, String(pid)))
    // pid (comm) state ppid pgrp session tty tpgid flags minflt cminflt majflt cmajflt utime stime cutime cstime priority nice threads itrealvalue starttime ...
    writeFileSync(join(root, String(pid), 'stat'), `${pid} (${comm}) S 1 ${pid} ${pid} 0 -1 4194560 120 0 0 0 3 1 0 0 20 0 1 0 ${ticks} 8364032 401 18446744073709551615\n`)
    mkdirSync(join(root, 'sys', 'kernel', 'random'), { recursive: true })
    writeFileSync(join(root, 'sys', 'kernel', 'random', 'boot_id'), `${boot}\n`)
    return root
  }

  it('reads the start ticks after the name, whatever the name holds', () => {
    expect(startFromProc(4242, proc(4242, 'node', 51234))).toBe(startFromProc(4242, proc(4242, 'x) S 9 9 (y', 51234)))
    expect(startFromProc(4242, proc(4242, 'node', 51234))).not.toBe(startFromProc(4242, proc(4242, 'node', 51235)))
  })

  it('tells a process from one with the same pid and ticks after a reboot', () => {
    expect(startFromProc(4242, proc(4242, 'node', 51234))).not.toBe(startFromProc(4242, proc(4242, 'node', 51234, '0d9e2a17-77b0-4c1e-8f3a-5e6b7c8d9e0f')))
  })

  it('finds no process where /proc has none', () => {
    expect(startFromProc(4243, proc(4242, 'node', 51234))).toBeNull()
  })

  it("reads a process's parent after the name, whatever the name holds, and none where /proc has no such process", () => {
    expect(parentOf(4242, proc(4242, 'node', 51234))).toBe(1)
    expect(parentOf(4242, proc(4242, 'x) S 9 9 (y', 51234))).toBe(1)
    expect(parentOf(4243, proc(4242, 'node', 51234))).toBeNull()
  })
})

describe('the processes a process runs under', () => {
  it('finds its parent, and the parents above it, but not itself, pid 1 or a process beside it', async () => {
    expect(isAncestor(process.ppid)).toBe(true)
    expect(isAncestor(process.pid)).toBe(false)
    expect(isAncestor(1)).toBe(false)
    const beside = holder()
    await beside.started
    try {
      expect(isAncestor(beside.pid())).toBe(false)
    } finally {
      await beside.end()
    }
  })

  // Two levels up: the test's own process runs a process that runs a `mu`-like child, which asks.
  it.skipIf(WINDOWS)('finds a grandparent, reading each parent from this machine', () => {
    const asked = execFileSync(process.execPath, ['-e', `require('node:child_process').execFileSync(process.execPath, ['--input-type=module', '-e', 'import { isAncestor } from ' + JSON.stringify(${JSON.stringify(new URL('../src/process.ts', import.meta.url).href)}) + '; console.log(isAncestor(${process.pid}))'], { stdio: 'inherit' })`], { encoding: 'utf8' })
    expect(asked.trim()).toBe('true')
  })
})
