import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { delimiter, join, sep } from 'node:path'
import { describe, expect, it } from 'vitest'
import { claude, codex } from '../src/runner/agents.ts'
import { runLogFolder } from '../src/runner/transcripts.ts'
import { inspect, TRANSCRIPT_BYTES } from '../src/inspect/server.ts'
import { board, file, http, listen, mint } from '../src/index.ts'
import { ABSOLUTE_PATH, BIN, cli, tempDir, WINDOWS, workFolder } from './helpers.ts'

/** Commands on the agent's PATH, `mu` among them, written as shell scripts. */
function fakes(dir: string, scripts: Record<string, string>) {
  // Beside the board's folder, not in it: mu run refuses an agent CLI found inside the folder it works in (program_in_tree).
  const bin = `${dir}-bin`
  mkdirSync(bin, { recursive: true })
  // Quoted, with forward slashes, so a Windows path reaches sh (Git's, there) as it is.
  const posix = (path: string) => `'${path.split(sep).join('/')}'`
  for (const [name, body] of Object.entries({ mu: `exec ${posix(process.execPath)} ${posix(BIN)} "$@"`, ...scripts })) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`)
    chmodSync(join(bin, name), 0o755)
  }
  return { PATH: `${bin}${delimiter}${ABSOLUTE_PATH}` }
}

const json = (ran: { stdout: string }) => JSON.parse(ran.stdout)
const failure = (ran: { stderr: string }) => JSON.parse(ran.stderr).error as { reason: string; message: string }
const labelsOf = async (dir: string, id: number) => json(await cli(dir, ['read', String(id), '--json'])).message.labels as Record<string, string>

/** Claude Code's last line, as it prints it: two models, the main one first by tokens, each with its own cost. */
const RESULT = {
  type: 'result',
  subtype: 'success',
  is_error: false,
  session_id: 'sess-1',
  total_cost_usd: 0.12,
  modelUsage: {
    'claude-haiku-4-5': { inputTokens: 300, outputTokens: 20, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.002 },
    'claude-opus-4-5': { inputTokens: 1000, outputTokens: 400, cacheReadInputTokens: 5000, cacheCreationInputTokens: 600, costUSD: 0.118 },
  },
}

/** Claude Code as a run sees it: it says something, settles the task, and prints its result. */
const claudeAgent = (result: object = RESULT, said = 'working on it') =>
  [
    'cat >/dev/null',
    `echo '${JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-1', model: 'claude-opus-4-5' })}'`,
    `echo '${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: said }] } })}'`,
    'echo "a warning on stderr" >&2',
    'mu tasks complete $MUSTER_TASK done >/dev/null',
    `echo '${JSON.stringify(result)}'`,
  ].join('\n')

describe('the model a run reports', () => {
  it("is read from Claude Code's per-model usage, each model with its tokens and cost, the one that used the most first", () => {
    const parsed = claude.parse(`${JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-opus-4-5' })}\n${JSON.stringify(RESULT)}\n`)
    expect(parsed.models).toEqual([
      { model: 'claude-opus-4-5', input: 6600, output: 400, cost: 0.118 },
      { model: 'claude-haiku-4-5', input: 300, output: 20, cost: 0.002 },
    ])
  })

  it('is none when Claude Code reports no per-model usage, even if it named a model when it started', () => {
    const started = JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-opus-4-5' })
    expect(claude.parse(`${started}\n${JSON.stringify({ type: 'result', subtype: 'success', usage: { input_tokens: 5, output_tokens: 1 } })}\n`).models).toBeUndefined()
    // A run cut short prints no result at all.
    expect(claude.parse(`${started}\n`).models).toBeUndefined()
  })

  it("leaves out a smaller model whose key isn't shaped like a model's ID, and records none when the biggest isn't", () => {
    const smaller = claude.parse(JSON.stringify({ type: 'result', modelUsage: { 'claude opus; rm -rf': { inputTokens: 1, outputTokens: 1 }, 'claude-sonnet-4-5': { inputTokens: 2, outputTokens: 1 } } }))
    expect(smaller.models?.map((model) => model.model)).toEqual(['claude-sonnet-4-5'])
    // The model that did the work can't be named: a helper that used less is not recorded in its place.
    const biggest = claude.parse(JSON.stringify({ type: 'result', modelUsage: { 'claude-opus-4-5[1m]': { inputTokens: 9000, outputTokens: 900 }, 'claude-haiku-4-5': { inputTokens: 20, outputTokens: 5 } } }))
    expect(biggest.models).toBeUndefined()
    const fractional = claude.parse(JSON.stringify({ type: 'result', modelUsage: { 'claude-opus-4-5': { inputTokens: 9000.5, outputTokens: 900 }, 'claude-haiku-4-5': { inputTokens: 20, outputTokens: 5 } } }))
    expect(fractional.models).toBeUndefined()
  })

  it('is read from Codex when its thread or a turn names one, with the turn usage, and is none when nothing does', () => {
    const turn = { type: 'turn.completed', usage: { input_tokens: 120, cached_input_tokens: 20, output_tokens: 30 } }
    const named = codex.parse([{ type: 'thread.started', thread_id: 't-1', model: 'gpt-5-codex' }, turn].map((event) => JSON.stringify(event)).join('\n'))
    expect(named.models).toEqual([{ model: 'gpt-5-codex', input: 120, output: 30 }])
    const silent = codex.parse([{ type: 'thread.started', thread_id: 't-1' }, turn].map((event) => JSON.stringify(event)).join('\n'))
    expect(silent.models).toBeUndefined()
    expect(silent.usage).toEqual({ input: 120, output: 30 })
  })
})

describe('mu run records the model', () => {
  // The stand-in agent CLI is a #!/bin/sh script started by name, which Windows can't do.
  it.skipIf(WINDOWS)('as the task\'s model label, in its --json document, and in mu report, from what the agent printed and not from --model', async () => {
    const dir = tempDir()
    const work = workFolder(dir)
    const env = fakes(dir, { claude: claudeAgent() })
    await cli(dir, ['tasks', 'create', 'work', 'fix it'])
    const ran = await cli(dir, ['run', '1', '--agent', 'claude', '--cwd', work, '--model', 'asked-for-this', '--json'], { env })
    expect(ran.code).toBe(0)
    const document = json(ran)
    expect(document.model).toBe('claude-opus-4-5')
    expect(document.models.map((model: { model: string }) => model.model)).toEqual(['claude-opus-4-5', 'claude-haiku-4-5'])
    expect(await labelsOf(dir, 1)).toMatchObject({ model: 'claude-opus-4-5', agent: 'claude' })

    const report = json(await cli(dir, ['report', '--json']))
    expect(report.agents).toMatchObject([{ key: 'claude', models: ['claude-opus-4-5'] }])
    const text = (await cli(dir, ['report'])).stdout.split('\n')
    expect(text[1]).toMatch(/per task  model$/)
    expect(text[2]).toMatch(/  claude-opus-4-5$/)
  }, 30_000)

  // The stand-in agent CLI is a #!/bin/sh script started by name, which Windows can't do.
  it.skipIf(WINDOWS)('as none for an agent that names no model, and an earlier run\'s model is removed, not kept as a guess', async () => {
    const dir = tempDir()
    const env = fakes(dir, { quiet: 'cat >/dev/null; mu tasks complete $MUSTER_TASK done >/dev/null' })
    await cli(dir, ['tasks', 'create', 'work', 'fix it', '--label', 'model=claude-opus-4-5'])
    const ran = await cli(dir, ['run', '1', '--cwd', dir, '--json', '--', 'quiet'], { env })
    expect(ran.code).toBe(0)
    expect(json(ran).model).toBeUndefined()
    expect((await labelsOf(dir, 1)).model).toBeUndefined()
    // The report says nothing about models, and keeps to its columns.
    expect(json(await cli(dir, ['report', '--json'])).agents[0].models).toEqual([])
    expect((await cli(dir, ['report'])).stdout).not.toContain('model')
  }, 30_000)

  it("leaves out of mu report a model label that isn't shaped like a model's ID: anyone who may label can write one", async () => {
    const dir = tempDir()
    await cli(dir, ['tasks', 'create', 'work', 'a', '--label', 'agent=claude', '--label', 'model=claude-opus-4-5'])
    await cli(dir, ['tasks', 'create', 'work', 'b', '--label', 'agent=claude', '--label', 'model=<b>not a model</b>'])
    await cli(dir, ['tasks', 'create', 'work', 'c', '--label', 'agent=claude', '--label', 'model=claude-opus-4-5'])
    await cli(dir, ['tasks', 'create', 'work', 'd', '--label', 'agent=claude', '--label', 'model=claude-sonnet-4-5'])
    expect(json(await cli(dir, ['report', '--json'])).agents).toMatchObject([{ key: 'claude', tasks: 4, models: ['claude-opus-4-5', 'claude-sonnet-4-5'] }])
  }, 30_000)
})

describe('mu run log', () => {
  // The stand-in agent CLI is a #!/bin/sh script started by name, which Windows can't do.
  it.skipIf(WINDOWS)("prints what the agent printed in the task's latest run, lists the runs, and picks an earlier one", async () => {
    const dir = tempDir()
    const work = workFolder(dir)
    await cli(dir, ['tasks', 'create', 'work', 'fix it'])
    await cli(dir, ['run', '1', '--agent', 'claude', '--cwd', work], { env: fakes(dir, { claude: claudeAgent(RESULT, 'first try') }) })
    const reopened = await cli(dir, ['tasks', 'reopen', '1', '--round'])
    const again = await cli(dir, ['run', '1', '--agent', 'claude', '--cwd', work], { env: fakes(`${dir}-again`, { claude: claudeAgent(RESULT, 'second try') }) })
    expect([reopened.code, reopened.stderr, again.code, again.stderr]).toEqual([0, '', 0, ''])

    const latest = await cli(dir, ['run', 'log', '1'])
    expect(latest.code).toBe(0)
    expect(latest.stdout).toContain('second try')
    expect(latest.stdout).not.toContain('first try')
    expect(latest.stdout).toContain('--- stderr\na warning on stderr\n')

    const earlier = await cli(dir, ['run', 'log', '#1', '--run', '2'])
    expect(earlier.stdout).toContain('first try')

    const listed = await cli(dir, ['run', 'log', '1', '--list'])
    expect(listed.stdout.trimEnd().split('\n').map((line) => line.trim().split(/\s{2,}/).slice(0, 3).map((cell) => cell.trim()))).toEqual([
      ['1', expect.stringMatching(/^\d{4}-\d\d-\d\dT/), 'claude'],
      ['2', expect.stringMatching(/^\d{4}-\d\d-\d\dT/), 'claude'],
    ])

    const document = json(await cli(dir, ['run', 'log', '1', '--json']))
    expect(document).toMatchObject({ task: 1, run: 1, runs: 2, agent: 'claude', cut: false, models: [{ model: 'claude-opus-4-5' }, { model: 'claude-haiku-4-5' }] })
    expect(document.stdout).toContain('second try')
    expect(document.folder).toBeUndefined()
  }, 60_000)

  it('says no_run_log, exit 1, for a task this machine never ran, a run it has not got, and a log removed after 30 days', async () => {
    const dir = tempDir()
    const work = workFolder(dir)
    await cli(dir, ['tasks', 'create', 'work', 'one'])
    await cli(dir, ['tasks', 'create', 'work', 'two'])
    const never = await cli(dir, ['run', 'log', '1', '--json'])
    expect([never.code, failure(never).reason]).toEqual([1, 'no_run_log'])
    expect(never.stdout).toBe('')

    const env = fakes(dir, { claude: claudeAgent() })
    await cli(dir, ['run', '1', '--agent', 'claude', '--cwd', work], { env })
    const past = await cli(dir, ['run', 'log', '1', '--run', '2', '--json'])
    expect([past.code, failure(past).reason]).toEqual([1, 'no_run_log'])
    expect(failure(past).message).toContain('one run')

    // The next run removes logs older than 30 days, as it always has.
    const runs = join(dir, 'config', 'runs')
    const [folder] = readdirSync(runs)
    const old = new Date(Date.now() - 31 * 86_400_000)
    utimesSync(join(runs, folder!), old, old)
    await cli(dir, ['run', '3', '--agent', 'claude', '--cwd', work], { env })
    expect(existsSync(join(runs, folder!))).toBe(false)
    const pruned = await cli(dir, ['run', 'log', '1'])
    expect(pruned.code).toBe(1)
    expect(pruned.stderr).toContain('This machine has no log of a run of task 1.')
    expect((await cli(dir, ['run', 'log', '3'])).code).toBe(0)
  }, 60_000)

  it("reads only this board's logs: another board's task with the same ID has none here", async () => {
    const dir = tempDir()
    const work = workFolder(dir)
    const env = fakes(dir, { claude: claudeAgent() })
    await cli(dir, ['tasks', 'create', 'work', 'fix it'])
    await cli(dir, ['run', '1', '--agent', 'claude', '--cwd', work], { env })
    const other = { MUSTER_DIR: join(dir, 'other-board') }
    await cli(dir, ['tasks', 'create', 'work', 'another board, the same ID'], { env: other })
    const ran = await cli(dir, ['run', 'log', '1', '--json'], { env: other })
    expect([ran.code, failure(ran).reason]).toEqual([1, 'no_run_log'])
    expect((await cli(dir, ['run', 'log', '1'])).code).toBe(0)
  }, 60_000)

  it("takes a task ID and nothing shaped like a path, and doesn't follow a link out of the runs folder", async () => {
    const dir = tempDir()
    await cli(dir, ['tasks', 'create', 'work', 'fix it'])
    for (const args of [['../../etc/passwd'], ['1/../../x'], ['1', '--run', '../2'], ['1', '--run', '0'], ['1', '--agent', 'claude'], []]) {
      const ran = await cli(dir, ['run', 'log', ...args, '--json'])
      expect([args.join(' '), ran.code]).toEqual([args.join(' '), 2])
    }
    expect(failure(await cli(dir, ['run', 'log', '../../etc/passwd', '--json'])).reason).toBe('invalid_id')
    expect(failure(await cli(dir, ['run', 'log', '1', '--run', '../2', '--json'])).reason).toBe('invalid_run')
    expect(failure(await cli(dir, ['run', '1', '--list', '--json'])).reason).toBe('unknown_flag')

    // A folder outside, made to look like a run of this task on this board, and linked into the runs folder.
    const where = json(await cli(dir, ['whoami', '--json'])).where as string
    const outside = runLogFolder(join(dir, 'outside'), { task: 1, board: where, agent: 'claude' })
    writeFileSync(join(outside, 'stdout.log'), 'secret from outside\n')
    const runs = join(dir, 'config', 'runs')
    mkdirSync(runs, { recursive: true })
    symlinkSync(outside, join(runs, `1-${Date.now()}`))
    const linkedFolder = await cli(dir, ['run', 'log', '1', '--json'])
    expect([linkedFolder.code, failure(linkedFolder).reason]).toEqual([1, 'no_run_log'])

    // A real run folder whose stdout.log is a link to a file outside: the run is listed, the file isn't read.
    const real = runLogFolder(runs, { task: 1, board: where, agent: 'claude' }, Date.now() + 1000)
    symlinkSync(join(outside, 'stdout.log'), join(real, 'stdout.log'))
    const linkedFile = await cli(dir, ['run', 'log', '1', '--json'])
    expect(linkedFile.code).toBe(0)
    expect(linkedFile.stdout).not.toContain('secret from outside')
  }, 60_000)

  it("shows a log's control characters as text, never as terminal controls", async () => {
    const dir = tempDir()
    await cli(dir, ['tasks', 'create', 'work', 'fix it'])
    const folder = runLogFolder(join(dir, 'config', 'runs'), { task: 1, board: json(await cli(dir, ['whoami', '--json'])).where, agent: 'claude' })
    writeFileSync(join(folder, 'stdout.log'), 'before \x1b]0;retitled\x07\x1b[2J after\n')
    const ran = await cli(dir, ['run', 'log', '1'])
    expect(ran.stdout).not.toContain('\x1b')
    expect(ran.stdout).toContain('before')
  }, 30_000)
})

describe("the inspector's transcript", () => {
  async function served(options: { runs?: boolean; can?: Record<string, ('read' | 'post' | 'react' | 'label' | 'manage')[]> } = {}) {
    const runs = join(tempDir(), 'runs')
    const backend = file({ memory: true, principal: 'local:user:ada' })
    const team = board({ backend })
    const { task: mine } = await team.taskCreate({ channel: 'work', text: 'fix it' })
    const { task: hidden } = await team.taskCreate({ channel: 'private', text: 'not yours to read' })
    for (const task of [mine.id, hidden.id]) {
      const folder = runLogFolder(runs, { task, board: backend.where, agent: 'claude' })
      writeFileSync(join(folder, 'stdout.log'), `<script>window.ran = true</script><img src=x onerror="window.ran = true">\n${JSON.stringify(RESULT)}\n`)
      writeFileSync(join(folder, 'stderr.log'), '')
    }
    let through = backend
    let server: { close(): Promise<void> } | null = null
    if (options.can) {
      const key = randomBytes(32)
      const listening = await listen({ backend, key })
      server = listening
      through = http({ url: listening.url, token: mint(key, { sub: 'eve', profile: null, can: options.can, exp: Math.floor(Date.now() / 1000) + 3600 }) }) as unknown as typeof backend
    }
    // The page's board is reached as the served one is: its `where` is its URL, so the logs are named for that.
    if (options.can) for (const task of [mine.id, hidden.id]) writeFileSync(join(runLogFolder(runs, { task, board: through.where, agent: 'claude' }, Date.now() + 5), 'stdout.log'), 'over http\n')
    const serving = await inspect({ backend: through, bundle: new URL('./helpers.ts', import.meta.url).pathname, ...(options.runs === false ? {} : { runs }) })
    const ask = (body: unknown, init: { token?: string; origin?: string; method?: string } = {}) =>
      fetch(`${serving.url}/board/transcript`, {
        method: init.method ?? 'POST',
        headers: { 'content-type': 'application/json', 'x-muster-inspect': init.token ?? serving.token, origin: init.origin ?? serving.url },
        ...(init.method === 'GET' ? {} : { body: JSON.stringify(body) }),
      })
    return { ask, runs, mine: mine.id, hidden: hidden.id, close: async () => (await serving.close(), await server?.close()) }
  }

  it("sends the end of the latest run's log as JSON text, with the agent and the model, behind the page's token and origin", async () => {
    const page = await served()
    const answer = await page.ask({ args: [{ id: page.mine }] })
    expect(answer.status).toBe(200)
    expect(answer.headers.get('content-type')).toBe('application/json')
    const { ok } = await answer.json()
    expect(ok).toMatchObject({ task: page.mine, agent: 'claude', runs: 1, cut: false, limit: TRANSCRIPT_BYTES, models: ['claude-opus-4-5', 'claude-haiku-4-5'] })
    // The log as it was written: the page puts it in the page as text.
    expect(ok.stdout).toContain('<script>window.ran = true</script>')

    expect((await page.ask({ args: [{ id: page.mine }] }, { token: 'wrong' })).status).toBe(401)
    expect((await page.ask({ args: [{ id: page.mine }] }, { token: '' })).status).toBe(401)
    expect((await page.ask({ args: [{ id: page.mine }] }, { origin: 'http://evil.example' })).status).toBe(403)
    expect((await page.ask(undefined, { method: 'GET' })).status).toBe(404)
    await page.close()
  })

  it('answers null for a task this machine has no log of, and for every task when the inspector was given no runs folder', async () => {
    const page = await served()
    rmSync(page.runs, { recursive: true })
    expect(await (await page.ask({ args: [{ id: page.mine }] })).json()).toEqual({ ok: null })
    await page.close()
    const none = await served({ runs: false })
    expect(await (await none.ask({ args: [{ id: none.mine }] })).json()).toEqual({ ok: null })
    await none.close()
  })

  it('refuses anything but a task ID: nothing the page sends becomes a path', async () => {
    const page = await served()
    for (const id of ['../1', '1', -1, 1.5, null]) {
      const answer = await page.ask({ args: [{ id }] })
      expect([id, answer.status, (await answer.json()).error?.reason]).toEqual([id, 400, 'invalid_id'])
    }
    expect((await page.ask({ args: [] })).status).toBe(400)
    await page.close()
  })

  it('shows a log only for a task the page may read: a token held to one channel gets none for another', async () => {
    const page = await served({ can: { work: ['read'] } })
    expect((await (await page.ask({ args: [{ id: page.mine }] })).json()).ok.stdout).toBe('over http\n')
    expect(await (await page.ask({ args: [{ id: page.hidden }] })).json()).toEqual({ ok: null })
    await page.close()
  })

  it('sends at most its limit, from the first whole line in it, and says it was cut', async () => {
    const page = await served()
    const folder = join(page.runs, readdirSync(page.runs).find((name) => name.startsWith(`${page.mine}-`))!)
    const line = `${'x'.repeat(99)}\n`
    writeFileSync(join(folder, 'stdout.log'), `first line\n${line.repeat(2000)}last line\n`)
    const { ok } = await (await page.ask({ args: [{ id: page.mine }] })).json()
    expect(ok.cut).toBe(true)
    expect(ok.bytes).toBeGreaterThan(TRANSCRIPT_BYTES)
    expect(Buffer.byteLength(ok.stdout)).toBeLessThanOrEqual(TRANSCRIPT_BYTES)
    expect(ok.stdout.startsWith('x')).toBe(true)
    expect(ok.stdout.endsWith('last line\n')).toBe(true)
    expect(ok.stdout).not.toContain('first line')
    await page.close()
  })
})
