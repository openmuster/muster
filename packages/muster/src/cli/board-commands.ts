// The commands about the board itself rather than its messages: workflows, labels, attachments, budget and report, the schemas and
// the conformance suite; backup, `board`, completion, docs and skills; schedule and sync; the demo and the inspector. Their entries in
// the commands table are spread from here (main.ts), in the order they have there.
import { readFileSync } from 'node:fs'
import { Failure, misuse } from '../failure.ts'
import { board } from '../handle.ts'
import { duration, id, list, on, pairs, str, distance } from './args.ts'
import { findPage, pageText, readPages, searchDocs } from './docs.ts'
import { reportText, span } from './format.ts'
import { loadWorkflows, workflowsPath } from '../daemon/workflows.ts'
import { hasFolder, releaseLock, takeLock } from '../daemon/worker-lock.ts'
import { configDir } from './claims.ts'
import { SHELLS, completion, type Shell } from './completion.ts'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { conformance } from '../conformance.ts'
import { cpSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { basename } from 'node:path'
import { inspect } from '../inspect/server.ts'
import { spawn as spawnProcess } from 'node:child_process'
import { systemProgram } from '../runner/program.ts'
import { resolve as resolvePath } from 'node:path'
import { fileName, INVISIBLE } from '../model.ts'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { key, print, sleep, textOf, type Command, type Run } from './context.ts'

/** `mu board cursors` as text: a line per cursor, in columns, the furthest behind first. */
function cursorLines(cursors: { name: string; owner: string | null; seq: number; behind: number; since: string | null }[], now: number): string {
  if (cursors.length === 0) return 'no cursors'
  const rows = cursors.map((cursor) => [
    cursor.name,
    cursor.owner ?? 'board',
    String(cursor.seq),
    cursor.since === null ? 'at the head' : `${cursor.behind} behind`,
    cursor.since === null ? '' : `since ${cursor.since.slice(0, 10)} (${Math.max(0, Math.floor((now - Date.parse(cursor.since)) / 86_400_000))} days)`,
  ])
  const widths = rows[0]!.map((_, at) => Math.max(...rows.map((row) => row[at]!.length)))
  return rows.map((row) => row.map((cell, at) => (at === row.length - 1 ? cell : cell.padEnd(widths[at]!))).join('  ').trimEnd()).join('\n')
}

/** Where the skills that ship with muster are: beside the package once built, or at the repo's root from source. */
function skillsDir(): string {
  const here = fileURLToPath(new URL('.', import.meta.url))
  const found = [join(here, 'skills'), join(here, '..', 'skills'), join(here, '..', '..', '..', '..', 'skills')].find((path) => existsSync(join(path, 'board', 'SKILL.md')))
  if (!found) throw new Failure('no_skills', "This install doesn't carry the skills.", { hint: 'They are in the repository under skills/.' })
  return found
}

/**
 * Opens the inspector's link in your browser, with `open` found as `launchctl` is (`systemProgram`): one an agent left in the
 * folder `mu` runs in would be handed the link, and what after its `#` lets a page act as you. When there is no other, it is said,
 * and the link is printed already.
 */
function openLink(run: Run, link: string) {
  let open: string
  try {
    open = systemProgram('open')
  } catch (error) {
    run.io.err(`warning  not opened: ${error instanceof Error ? error.message : String(error)}`)
    return
  }
  spawnProcess(open, [link], { stdio: 'ignore', detached: true }).unref()
}

export const boardCommands: Record<string, Command> = {
  workflow: {
    spec: { value: ['on', 'pid'], many: ['arg'] },
    async run(run, parsed) {
      const verb = parsed.positionals[0]
      if (verb === 'list') {
        const workflows = loadWorkflows()
        return print(run, { workflows }, () =>
          workflows.length === 0
            ? `no workflows in ${workflowsPath()}`
            : workflows.map((workflow) => `${workflow.name.padEnd(20)}  ${workflow.description}  who: ${workflow.who.join(', ')}  channels: ${workflow.channels.join(', ')}${workflow.mode === 'suggest' ? '  suggest only' : ''}`).join('\n'),
        )
      }
      if (verb === 'run') {
        const name = parsed.positionals[1]
        if (name === undefined) throw misuse('invalid_workflow', 'Name the workflow: mu workflow run release --on 812.')
        const target = id(str(parsed.flags, 'on'), 'the thread to run it on (--on <id>)')
        const sent = await run.team.workflowRequest({ name, on: target, args: pairs(list(parsed.flags, 'arg'), 'arg') })
        return print(run, sent, () => `requested  ${name}  on #${target}  (seq ${sent.seq})`)
      }
      if (verb === 'lock' || verb === 'unlock') {
        const channel = parsed.positionals[1]
        if (channel === undefined) throw misuse('invalid_channel', `Name the run's channel: mu workflow ${verb} cards/card-12 --pid $$.`)
        const pid = Number(str(parsed.flags, 'pid'))
        if (!Number.isInteger(pid) || pid <= 0) throw misuse('invalid_pid', `mu workflow ${verb} needs --pid: the process that holds the lock while it runs.`, 'In a shell script, --pid $$.')
        // Kept beside the board's file: what works a run on this machine, of this board and no other.
        const where = run.team.backend.where
        if (run.team.backend.kind !== 'file' || !hasFolder(where)) throw new Failure('board_elsewhere', `The board at ${where} keeps no worker locks here.`, { hint: 'Run it on the machine the board\'s file is on, as mu serve does.' })
        if (verb === 'unlock') {
          releaseLock(where, channel, pid)
          return print(run, { channel, pid, held: false }, () => `unlocked  ${channel}`)
        }
        const other = takeLock(where, channel, pid)
        if (other !== null) throw new Failure('worker_running', `A worker of ${channel} is still going on this board: pid ${other.pid}.`, { hint: 'It takes the run\'s ready tasks: leave them to it.', data: { pid: other.pid } })
        return print(run, { channel, pid, held: true }, () => `locked  ${channel}  for pid ${pid}`)
      }
      throw misuse('invalid_workflow', 'Use: mu workflow list, mu workflow run <name> --on <id> [--arg k=v]..., or mu workflow lock|unlock <channel> --pid <pid>')
    },
  },

  label: {
    spec: { many: ['unset', 'if', 'if-unset'], value: ['idempotency-key'] },
    async run(run, parsed) {
      const message = await run.team.label({
        id: id(parsed.positionals[0], 'the message to label'),
        set: pairs(parsed.positionals.slice(1), 'label'),
        unset: list(parsed.flags, 'unset'),
        ...(list(parsed.flags, 'if').length ? { if: pairs(list(parsed.flags, 'if'), 'if') } : {}),
        ...(list(parsed.flags, 'if-unset').length ? { ifUnset: list(parsed.flags, 'if-unset') } : {}),
        ...key(parsed.flags),
      })
      print(run, { message }, () => {
        const labels = Object.entries(message.labels).map(([k, v]) => `${k}=${v}`)
        return `labeled  #${message.id}  ${labels.length ? labels.join(' ') : '(no labels)'}`
      })
    },
  },

  download: {
    spec: { value: ['to'] },
    async run(run, parsed) {
      const wanted = id(parsed.positionals[0], 'a message')
      const thread = await run.team.readThread({ id: wanted })
      const message = [thread.message, ...thread.replies].find((candidate) => candidate.id === wanted)
      if (!message || message.attachments.length === 0) throw new Failure('no_files', `Message ${wanted} carries no files.`)
      const to = resolvePath(str(parsed.flags, 'to') ?? '.')
      mkdirSync(to, { recursive: true })
      const saved: { name: string; path: string; size: number }[] = []
      for (const file of message.attachments) {
        const got = await run.team.fileGet({ message: wanted, id: file.id })
        // Only a file's own name is used, so nothing a message says can write outside the folder. And the
        // name is the sender's choice, so it never replaces a file that is already there, and it is never saved
        // as a dotfile or under characters that hide what it is: a message from before the board refused those
        // can still name one.
        // A name with nothing left is saved as the file's hash, and only a hash: a board at a URL says what the ID is.
        const saveAs = fileName(file.name).replace(INVISIBLE, '').replace(/^[.\s]+/, '') || (/^[0-9a-f]{64}$/.test(file.id) ? file.id : 'file')
        const path = join(to, basename(saveAs))
        try {
          writeFileSync(path, Buffer.from(got.data, 'base64'), { flag: 'wx' })
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
          throw new Failure('exists', `There is already a file at ${path}.`, { hint: 'Download into another folder with --to: a download never writes over a file.', data: { saved } })
        }
        saved.push({ name: file.name, path, size: file.size })
      }
      print(run, { files: saved }, () => saved.map((file) => `saved  ${file.path}`).join('\n'))
    },
  },

  budget: {
    spec: { bool: ['none'] },
    async run(run, parsed) {
      const channel = parsed.positionals[0]
      if (channel === undefined) {
        const found = await run.team.budgets()
        return print(run, found, () => (found.budgets.length === 0 ? 'no budgets' : found.budgets.map((budget) => `#${budget.channel.padEnd(28)}  $${budget.spent.toFixed(2)} of $${budget.usd.toFixed(2)}`).join('\n')))
      }
      const amount = parsed.positionals[1]
      if (amount === undefined && !on(parsed.flags, 'none')) throw misuse('invalid_budget', 'Say how much: mu budget work 25, or --none to lift it.')
      const set = await run.team.budgetSet({ channel, usd: on(parsed.flags, 'none') ? null : Number(amount) })
      print(run, set, () => (set.usd === null ? `no budget  #${set.channel}` : `budget  #${set.channel}  $${set.spent.toFixed(2)} of $${set.usd.toFixed(2)}`))
    },
  },

  report: {
    spec: { value: ['since'] },
    async run(run, parsed) {
      const channel = parsed.positionals[0]
      const since = new Date(Date.now() - duration(str(parsed.flags, 'since') ?? '30d', 'since') * 1000).toISOString()
      const found = await run.team.taskReport({ ...(channel !== undefined ? { channel } : {}), since })
      print(run, found, () => reportText(found))
    },
  },

  schemas: {
    spec: { value: ['file'] },
    async run(run, parsed) {
      if (parsed.positionals[0] === 'add') {
        const name = parsed.positionals[1]
        const file = str(parsed.flags, 'file')
        if (name === undefined || file === undefined) throw misuse('invalid_schema', 'Use: mu schemas add <name>@<version> --file <schema.json>.')
        let schema: unknown
        try {
          schema = JSON.parse(file === '-' ? run.io.stdin() : readFileSync(file, 'utf8'))
        } catch (error) {
          throw misuse('invalid_schema', `Couldn't read the schema: ${(error as Error).message}`)
        }
        const made = await run.team.schemaAdd({ name, schema })
        return print(run, made, () => `${made.created ? 'registered' : 'unchanged '}  ${made.name}`)
      }
      const found = await run.team.schemaList()
      print(run, found, () => (found.schemas.length === 0 ? 'no schemas' : found.schemas.map((schema) => schema.name).join('\n')))
    },
  },

  conformance: {
    spec: {},
    async run(run) {
      const checks = await conformance(run.team)
      const failed = checks.filter((check) => !check.ok)
      print(run, { checks, passed: checks.length - failed.length, failed: failed.length }, () =>
        [...checks.map((check) => `${check.ok ? 'pass' : 'FAIL'}  ${check.name}${check.detail ? `\n      ${check.detail}` : ''}`), '', `${checks.length - failed.length} of ${checks.length} passed`].join('\n'),
      )
      return failed.length ? 1 : 0
    },
  },

  // A judge for a task's check that asks a model: it opens a board only to read the task's thread.
}

export const adminCommands: Record<string, Command> = {
  backup: {
    spec: {},
    async run(run, parsed) {
      const to = parsed.positionals[0]
      if (to === undefined) throw misuse('missing_path', 'Name the file to write: mu backup ./board-backup.db.')
      const made = await run.team.backend.backup(to)
      print(run, made, () => [`backed up  ${made.path}`, ...(made.files ? [`files      ${made.files}`] : [])].join('\n'))
    },
  },

  board: {
    spec: { value: ['older-than', 'of'], bool: ['no-archive'] },
    async run(run, parsed) {
      const verb = parsed.positionals[0]
      if (verb === 'cursors') {
        const listed = await run.team.backend.cursors()
        return print(run, listed, () => cursorLines(listed.cursors, Date.now()))
      }
      if (verb === 'drop-cursor') {
        const name = parsed.positionals[1]
        if (name === undefined) throw misuse('missing_cursor', 'Name the cursor to drop: mu board drop-cursor <name>. mu board cursors lists them.')
        const of = str(parsed.flags, 'of')
        const profile = str(parsed.flags, 'as') ?? (run.io.env.MUSTER_PROFILE || undefined)
        const done = await run.team.backend.dropCursor(await run.team.backend.self(profile ?? null), { name, ...(of !== undefined ? { of } : {}) })
        return print(run, done, () => `dropped  cursor ${done.dropped.name}${done.dropped.owner ? ` of ${done.dropped.owner}` : ''}, at ${done.dropped.seq} (event ${done.seq})`)
      }
      if (verb !== 'compact') throw misuse('unknown_command', verb === undefined ? 'Say what to do with the board: mu board compact.' : `Unknown board command "${verb}".`, 'One of: compact, cursors, drop-cursor.')
      const given = str(parsed.flags, 'older-than')
      const days = given === undefined ? undefined : /^[0-9]+d?$/.test(given) ? Number(given.replace(/d$/, '')) : NaN
      if (days !== undefined && !(Number.isInteger(days) && days >= 1)) throw misuse('invalid_days', '--older-than takes a whole number of days, at least 1: --older-than 30.')
      const done = await run.team.backend.compact({ ...(days !== undefined ? { days } : {}), archive: !on(parsed.flags, 'no-archive') })
      print(run, done, () =>
        [
          done.removed === 0 ? 'removed     nothing' : `removed     ${done.removed} events, ${done.from} to ${done.to}`,
          ...(done.checkpoint !== null ? [`checkpoint  ${done.checkpoint}`] : []),
          ...(done.archive ? [`archive     ${done.archive}`] : []),
          `held by     ${done.held.by}`,
        ].join('\n'),
      )
    },
  },

  completion: {
    spec: {},
    board: false,
    async run(run, parsed) {
      const shell = parsed.positionals[0]
      if (shell === undefined) throw misuse('missing_shell', 'Name a shell: mu completion zsh, bash or fish.')
      if (!(SHELLS as readonly string[]).includes(shell)) {
        const meant = SHELLS.find((known) => distance(shell.toLowerCase(), known) <= 2)
        throw misuse('unknown_shell', `mu completion has no script for "${shell}".`, meant ? `Did you mean mu completion ${meant}?` : 'One of: zsh, bash, fish.')
      }
      const script = completion(shell as Shell)
      print(run, { shell, script }, () => script)
    },
  },

  docs: {
    spec: { value: ['limit'] },
    board: false,
    async run(run, parsed) {
      const pages = readPages()
      const [topic, ...rest] = parsed.positionals
      if (topic === 'search') {
        const query = rest.join(' ')
        if (!query.trim()) throw misuse('missing_query', 'Say what to look for: mu docs search <words>.')
        const limit = str(parsed.flags, 'limit')
        if (limit !== undefined && !/^[1-9][0-9]*$/.test(limit)) throw misuse('invalid_limit', '--limit takes a whole number above 0.')
        const results = searchDocs(pages, query, limit === undefined ? 10 : Number(limit))
        const width = Math.max(0, ...results.map((found) => found.topic.length))
        return print(run, { results }, () => (results.length === 0 ? 'nothing found' : results.map((found) => `${found.topic.padEnd(width)}  ${found.heading}`).join('\n')))
      }
      if (topic === undefined) {
        const width = Math.max(...pages.map((page) => page.topic.length))
        return print(run, { topics: pages.map(({ topic, path, title, description }) => ({ topic, path, title, description })) }, () => pages.map((page) => `${page.topic.padEnd(width)}  ${page.title}`).join('\n'))
      }
      const page = findPage(pages, topic)
      print(run, { topic: page.topic, path: page.path, title: page.title, description: page.description, markdown: page.markdown }, () => pageText(page))
    },
  },

  skills: {
    spec: { value: ['to'] },
    async run(run, parsed) {
      const source = skillsDir()
      const verb = parsed.positionals[0] ?? 'path'
      if (verb === 'path') return print(run, { path: source }, () => source)
      if (verb !== 'install') throw misuse('unknown_command', `Unknown skills command "${verb}".`, 'One of: path, install.')
      const to = str(parsed.flags, 'to')
      if (to === undefined) throw misuse('missing_path', 'Say where your agent keeps skills: mu skills install --to ~/.claude/skills.')
      const target = resolvePath(to)
      const installed = readdirSync(source, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => {
          cpSync(join(source, entry.name), join(target, entry.name), { recursive: true })
          return join(target, entry.name)
        })
      print(run, { installed }, () => installed.map((path) => `installed  ${path}`).join('\n'))
    },
  },
}

export const syncCommands: Record<string, Command> = {
  schedule: {
    spec: { value: ['in', 'at', 'every', 'cron', 'tz', 'times', 'until', 'file'], bool: ['no-sync'] },
    async run(run, parsed) {
      const verb = parsed.positionals[0]
      if (verb === 'list' || verb === undefined) {
        const found = await run.team.scheduleList()
        return print(run, found, () =>
          found.schedules.length === 0
            ? 'no schedules'
            : found.schedules.map((schedule) => `${String(schedule.id).padEnd(6)}  next ${schedule.next}  ${schedule.every ? `every ${span(schedule.every * 1000)}  ` : ''}${schedule.cron ? `cron '${schedule.cron}' ${schedule.tz}  ` : ''}${schedule.thread ? `#${schedule.thread}` : `#${schedule.channel}`}`).join('\n'),
        )
      }
      if (verb === 'cancel') {
        const schedule = await run.team.scheduleCancel({ id: id(parsed.positionals[1], 'a schedule') })
        return print(run, { schedule }, () => `canceled  ${schedule.id}`)
      }
      const flag = (name: string) => str(parsed.flags, name)
      const within = flag('in')
      const at = flag('at') ?? (within !== undefined ? new Date(Date.now() + duration(within, 'in') * 1000).toISOString() : undefined)
      const every = flag('every')
      const cron = flag('cron')
      if (at === undefined && every === undefined && cron === undefined) throw misuse('invalid_schedule', "Say when: --in 30m, --at <time>, --every 30m, or --cron '0 9 * * MON-FRI'.")
      const schedule = await run.team.scheduleCreate({
        ...(/^#?[1-9][0-9]*$/.test(verb) ? { thread: id(verb) } : { channel: verb }),
        text: textOf(parsed, 1, run.io),
        ...(at !== undefined ? { at } : {}),
        ...(every !== undefined ? { every: duration(every, 'every') } : {}),
        // Read in this machine's zone unless --tz says otherwise, and kept with the schedule, wherever the board is.
        ...(cron !== undefined ? { cron, tz: flag('tz') ?? new Intl.DateTimeFormat().resolvedOptions().timeZone } : flag('tz') !== undefined ? { tz: flag('tz')! } : {}),
        ...(flag('times') !== undefined ? { times: Number(flag('times')) } : {}),
        ...(flag('until') !== undefined ? { until: flag('until')! } : {}),
        ...(on(parsed.flags, 'no-sync') ? { noSync: true } : {}),
      })
      print(run, { schedule }, () => `scheduled  ${schedule.id}  next ${schedule.next}`)
    },
  },

  sync: {
    spec: { value: ['revision'], bool: [] },
    async run(run, parsed) {
      const verb = parsed.positionals[0]
      if (verb === 'held' || verb === undefined) {
        const found = await run.team.syncHeld()
        return print(run, found, () =>
          found.held.length === 0
            ? 'nothing held'
            : found.held
                .map((each) => `#${String(each.id).padEnd(6)} ${each.key.padEnd(10)} ${each.kind.padEnd(8)} ${each.reason}  #${each.channel}  revision ${each.revision}${each.released ? '  released, sending' : ''}\n    ${each.deleted ? '(deleted)' : JSON.stringify(each.text)}`)
                .join('\n'),
        )
      }
      if (verb === 'release') {
        const message = id(parsed.positionals[1], 'a message')
        const revision = str(parsed.flags, 'revision')
        if (revision === undefined || !/^[0-9]+$/.test(revision)) throw misuse('invalid_revision', 'Name the revision you read: mu sync held shows it.', `mu sync release ${message} --revision <n>`)
        const done = await run.team.syncRelease({ id: message, revision: Number(revision) })
        return print(run, done, () => done.released.map((each) => `released  #${message}  ${each.key}  ${each.kind}`).join('\n'))
      }
      throw misuse('unknown_command', `Unknown sync command "${verb}".`, 'One of: held, release.')
    },
  },
}

export const demoCommands: Record<string, Command> = {
  demo: {
    spec: { value: ['port', 'pace'], bool: ['no-open', 'once'] },
    async run(run, parsed) {
      // A scratch board of its own: the demo never touches yours.
      const dir = mkdtempSync(join(tmpdir(), 'muster-demo-'))
      const demo = board({ dir, principal: 'local:user:maya' })
      const pace = duration(str(parsed.flags, 'pace') ?? '3s', 'pace') * 1000
      const port = str(parsed.flags, 'port')
      const serving = await inspect({ backend: demo.backend, ...(port ? { port: Number(port) } : {}), title: 'muster demo', log: (line) => run.io.err(line) })
      run.io.out(`inspector  ${serving.link}`)
      run.io.out(`board      ${join(dir, 'main.db')}`)
      if (!on(parsed.flags, 'no-open') && process.platform === 'darwin') openLink(run, serving.link)
      const lead = demo.as('lead')
      const step = async (name: string, what: string, play: () => Promise<unknown>) => {
        if (run.io.stop.aborted) return
        await sleep(pace, run.io.stop)
        await play()
        run.io.out(`${name.padEnd(16)}${what}`)
      }
      let wal = 0
      let recovery = 0
      let ship = 0
      let held = ''
      await step('1 request', 'a person posts what they need', () => demo.post({ channel: 'db/general', text: 'We need a storage engine with a write-ahead log.' }))
      await step('2 planning', 'the lead queues the plan, each task after what it needs', async () => {
        const plan = await lead.taskPlan({
          channel: 'db/storage',
          tasks: [
            { key: 'wal', text: 'Write-ahead log', labels: { group: 'storage', part: 'wal' } },
            { key: 'recovery', text: 'Crash recovery', labels: { group: 'storage' }, needs: [{ key: 'wal' }] },
            { key: 'ship', text: 'Ship the storage engine', needs: [{ key: 'wal' }, { key: 'recovery' }] },
          ],
        })
        ;[wal, recovery, ship] = plan.tasks.map((task) => task.id) as [number, number, number]
      })
      await step('3 work claimed', 'an agent takes what is ready, under a lease, and logs its work', async () => {
        held = (await demo.as('ada').taskClaim({ ready: 'db/' })).token
        await demo.as('ada').reply({ to: wal, text: 'plan: append-only segments, fsync per batch' })
      })
      await step('4 approval', 'it holds the task for a person, who answers and unblocks it', async () => {
        await demo.as('ada').taskBlock({ id: wal, token: held, reason: 'fsync per batch or per write?', kind: 'awaiting_approval' })
        await sleep(pace, run.io.stop)
        await demo.reply({ to: wal, text: 'per batch' })
        await lead.taskUnblock({ id: wal })
      })
      await step('5 test fails', 'the tests fail, so the task fails; its owner reopens it and the fix passes', async () => {
        held = (await demo.as('ada').taskClaim({ id: wal })).token
        await demo.as('ada').taskFail({ id: wal, token: held, reason: 'exited 1: 2 of 40 tests failed' })
        await sleep(pace, run.io.stop)
        await lead.taskReopen({ id: wal })
        held = (await demo.as('ada').taskClaim({ id: wal })).token
        await demo.as('ada').taskComplete({ id: wal, token: held, result: '40 of 40 tests pass' })
      })
      await step('6 ready to ship', 'the last thing it needed completes, and the ship task is ready', async () => {
        const claim = await demo.as('cy').taskClaim({ id: recovery })
        await demo.as('cy').taskComplete({ id: recovery, token: claim.token, result: 'recovers from a torn write' })
      })
      const end = await demo.task(ship)
      run.io.out(`ship task        #${ship} is ${end?.state}`)
      if (!on(parsed.flags, 'once')) await new Promise<void>((resolve) => (run.io.stop.aborted ? resolve() : run.io.stop.addEventListener('abort', () => resolve())))
      await serving.close()
      demo.close()
      return 0
    },
  },

  inspect: {
    spec: { value: ['port'], bool: ['no-open'] },
    async run(run, parsed) {
      const port = str(parsed.flags, 'port')
      const serving = await inspect({ backend: run.team.backend, ...(port ? { port: Number(port) } : {}), runs: join(configDir(), 'runs'), insecure: run.io.env.MUSTER_INSECURE_HTTP === '1', log: (line) => run.io.err(line) })
      // The part after the # is what lets a page act as you: a browser keeps it, and nothing else on this machine is told it.
      run.io.out(`inspector  ${serving.link}`)
      run.io.out('reads and writes as you; stop it with ctrl-c')
      if (!on(parsed.flags, 'no-open') && process.platform === 'darwin') openLink(run, serving.link)
      await new Promise<void>((resolve) => (run.io.stop.aborted ? resolve() : run.io.stop.addEventListener('abort', () => resolve())))
      await serving.close()
      return 0
    },
  },
}
