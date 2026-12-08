import { VERSION } from '../version.ts'
import { ask as askForUpdate, checkPath, readChecked, updateNotice } from './update.ts'
import { readFileSync } from 'node:fs'
import { cursorAhead, Failure, misuse } from '../failure.ts'
import { board, type Board } from '../handle.ts'
import { cursor, duration, id, list, on, pairs, parse, str, type Flags, type Parsed, type Spec, distance } from './args.ts'
import { findPage, pageText, readPages, searchDocs } from './docs.ts'
import { eventLine, messageLines, reportText, span, taskState, jsonText, terminalText, threadLines, untrustedText, who } from './format.ts'
import { leftover, refuseRetired } from '../config/retired.ts'
import { chooseModule, endLaunch, loadBoard, loadsModule, refusal } from './module.ts'
import { loadWorkflows, workflowsPath } from '../daemon/workflows.ts'
import { hasFolder, releaseLock, takeLock } from '../daemon/worker-lock.ts'
import { configDir } from './claims.ts'
import { HELP, helpFor, startHelp } from './help.ts'
import { SHELLS, completion, type Shell } from './completion.ts'
import { PLAIN, painter } from './colour.ts'
import { DOCTOR_SPEC, doctor, doctorText } from './doctor.ts'
import { JUDGE_SPEC, judgeCommand } from './judge.ts'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { conformance } from '../conformance.ts'
import { cpSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { basename } from 'node:path'
import { inspect } from '../inspect/server.ts'
import { spawn as spawnProcess } from 'node:child_process'
import { CHECK_UNAVAILABLE } from '../runner/verify.ts'
import { systemProgram } from '../runner/program.ts'
import { resolve as resolvePath } from 'node:path'
import { http } from '../backend/http.ts'
import { openBoard, whereOf } from './open.ts'
import { connect, until } from './connect.ts'
import { dropRetiredKeys, rotateKey } from '../serve/token.ts'
import { actorId, fileName, INVISIBLE, profileName, untrustedOf, type Untrusted } from '../model.ts'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { confinedCwd, refusesIn } from './run-guards.ts'
import { estimate, estimateLine, runAgent, runLog, worktreesCommand } from './run.ts'
import { tasks } from './tasks.ts'
import { FEED, NO_BOARD, WRITE, attach, joined, outages, refuseByWithoutReady, filterOf, key, print, sleep, stopCode, textOf, type Command, type Io, type Module, type Run } from './context.ts'
import { counted, daemonCommands, guardOf, serviceOf } from './daemon-command.ts'
import { sayModuleFailed, serveCommands } from './serve.ts'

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

/**
 * Refuses a cursor past the board's last event: one this board never gave out, most likely because it was
 * restored from a backup since. Read on from it, and everything written until the board caught up would be
 * skipped without a word.
 */
async function notAhead(team: Board, after: number) {
  const head = await team.head()
  if (after > head) throw cursorAhead(after, head)
}

/** Where the skills that ship with muster are: beside the package once built, or at the repo's root from source. */
function skillsDir(): string {
  const here = fileURLToPath(new URL('.', import.meta.url))
  const found = [join(here, 'skills'), join(here, '..', 'skills'), join(here, '..', '..', '..', '..', 'skills')].find((path) => existsSync(join(path, 'board', 'SKILL.md')))
  if (!found) throw new Failure('no_skills', "This install doesn't carry the skills.", { hint: 'They are in the repository under skills/.' })
  return found
}

const commands: Record<string, Command> = joined({
  whoami: {
    spec: {},
    async run(run) {
      const me = await run.team.whoami()
      print(run, me, () =>
        [
          `board  ${me.where}`,
          `you    ${who({ principal: me.principal, profile: me.profile })}`,
          `id     ${me.profile ? `${me.principal}+${me.profile}` : me.principal}`,
          me.mode === 'file'
            ? 'mode   file: every process of this user can read and write this board'
            : 'mode   serve: this token says who you are and what you may do',
        ].join('\n'),
      )
    },
  },

  channels: {
    spec: { bool: ['private'] },
    async run(run, parsed) {
      if (parsed.positionals[0] === 'create') {
        const path = parsed.positionals[1]
        if (path === undefined) throw misuse('invalid_channel', 'Name the channel to create.')
        const made = await run.team.createChannel({ path, private: on(parsed.flags, 'private') })
        return print(run, made, () => (made.created ? `created  #${made.path}` : `exists   #${made.path}`))
      }
      const under = parsed.positionals[0]
      const found = await run.team.channels(under === undefined ? {} : { under })
      print(run, found, () =>
        found.channels.length === 0 ? 'no channels' : found.channels.map((channel) => `#${channel.path.padEnd(28)}  ${channel.threads} ${channel.threads === 1 ? 'thread' : 'threads'}`).join('\n'),
      )
    },
  },

  actors: {
    spec: {},
    async run(run) {
      const found = await run.team.actors()
      print(run, found, () => (found.actors.length === 0 ? 'no one has written here yet' : found.actors.map((actor) => `@${actor.handle.padEnd(20)}  ${actor.id}`).join('\n')))
    },
  },

  read: {
    spec: { value: ['after', 'before', 'limit', 'text', 'cursor', 'mentions'], many: ['label'] },
    async run(run, parsed) {
      const target = parsed.positionals[0]
      if (target === undefined) throw misuse('nothing_to_read', 'Name a channel or a message.', 'mu channels lists the channels.')
      const labels = list(parsed.flags, 'label')
      const after = str(parsed.flags, 'after')
      const mentions = str(parsed.flags, 'mentions')
      if (/^#?[1-9][0-9]*$/.test(target)) {
        const whole = (['mentions', 'text', 'before', 'limit', 'cursor'] as const).find((name) => str(parsed.flags, name) !== undefined)
        if (whole) throw misuse('unknown_flag', `--${whole} is for a channel's threads, and ${target} is one thread.`, 'One thread is read whole, or with --after <id> and --label.')
        const thread = await run.team.readThread({ id: id(target), ...(after ? { after: id(after) } : {}), ...(labels.length ? { labels } : {}) })
        return print(run, thread, () => {
          const now = run.now()
          const lines = [messageLines(thread.message, now, { channel: true }, run.paint)]
          if (thread.task) lines.push('    ' + taskState(thread.task, now, run.paint))
          for (const reply of thread.replies) lines.push('', messageLines(reply, now, {}, run.paint))
          return lines.join('\n')
        })
      }
      const name = str(parsed.flags, 'cursor')
      const stored = name !== undefined && after === undefined ? await run.team.cursorGet(name) : null
      const limit = str(parsed.flags, 'limit')
      const before = str(parsed.flags, 'before')
      const text = str(parsed.flags, 'text')
      const page = await run.team.readChannel({
        channel: target,
        ...(after !== undefined ? { after: cursor(after, 'after') } : stored !== null ? { after: stored } : {}),
        ...(before !== undefined ? { before: cursor(before, 'before') } : {}),
        ...(limit !== undefined ? { limit: Number(limit) } : {}),
        ...(labels.length ? { labels } : {}),
        ...(text !== undefined ? { text } : {}),
        ...(mentions !== undefined ? { mentions } : {}),
      })
      if (name !== undefined) await run.team.cursorSet(name, page.cursor)
      const { more: _more, ...document } = page
      print(run, document, () => {
        const now = run.now()
        const lines = [`cursor ${page.cursor}`]
        if (page.threads.length === 0) lines.push('', after !== undefined || stored !== null ? 'nothing new' : 'no threads')
        for (const thread of page.threads) lines.push('', threadLines(thread, now, run.paint))
        if (page.older !== null) lines.push('', `(older not shown: mu read ${target} --before ${page.older})`)
        return lines.join('\n')
      })
    },
  },

  inbox: {
    spec: { value: ['limit', 'wait'], bool: ['peek'] },
    async run(run, parsed) {
      const profile = str(parsed.flags, 'as') ?? (run.io.env.MUSTER_PROFILE || undefined)
      // The inbox is whoever the caller writes as: the profile asked for, or the one a token is bound to, or the principal.
      const mine = actorId(await run.team.backend.self(profile ?? null))
      const limit = str(parsed.flags, 'limit')
      const wait = str(parsed.flags, 'wait')
      const peek = on(parsed.flags, 'peek')
      if (limit !== undefined && !/^[1-9][0-9]*$/.test(limit)) throw misuse('invalid_limit', '--limit takes a whole number of at least 1.')
      const deadline = wait === undefined ? 0 : Date.now() + duration(wait, 'wait') * 1000
      const stored = await run.team.cursorGet('inbox')
      let after = stored ?? 0
      // Only a wait rides out an outage: a plain inbox answers now or says why it can't.
      const outage = wait === undefined ? null : outages(run, deadline)
      // `self` above reached the board.
      outage?.ok()
      let pause = 100
      for (;;) {
        let page: Awaited<ReturnType<Board['events']>>
        try {
          page = await run.team.events({ after, filter: { for: mine }, limit: limit === undefined ? 50 : Number(limit) })
          outage?.ok()
        } catch (error) {
          if (outage === null) throw error
          await outage.failed(error)
          if (run.io.stop.aborted) return stopCode(run.io.stop)
          continue
        }
        after = page.cursor
        if (page.events.length > 0 || Date.now() >= deadline || run.io.stop.aborted) {
          if (!peek) await run.team.cursorSet('inbox', page.cursor)
          // Stopped with nothing to show: the exit code says so, in either mode.
          if (page.events.length === 0 && run.io.stop.aborted) return stopCode(run.io.stop)
          const items = page.events.map((event) => ({ kind: event.for, event }))
          if (run.json) return print(run, { items, cursor: page.cursor }, () => '')
          if (page.events.length === 0) return 0
          const rows: string[] = []
          for (const event of page.events) {
            const data = event.data as Record<string, any>
            let text = event.message?.text ?? (typeof data.text === 'string' ? data.text : '')
            let mark: Untrusted | null = event.message?.untrusted ?? untrustedOf(event)
            const thread = event.thread ?? event.message?.id ?? event.task?.id ?? event.seq
            // A task assigned later has its words on the thread's first message.
            if (text === '' && event.for === 'assigned') [text, mark] = await run.team.readThread({ id: thread }).then((found) => [found.message.text, found.message.untrusted] as const, () => ['', null] as const)
            const head = `${String(event.for).padEnd(8)}  #${thread}  ${event.channel ?? ''}  ${event.by.profile ?? who(event.by)}${mark ? ` (${untrustedText(mark)})` : ''}:`
            const first = text.split('\n', 1)[0] ?? ''
            rows.push(first ? `${head} ${first.length > 70 ? first.slice(0, 69) + '…' : first}` : head)
          }
          run.io.out(rows.join('\n'))
          return 0
        }
        await sleep(Math.min(pause, Math.max(0, deadline - Date.now())), run.io.stop)
        pause = Math.min(pause * 2, 1000)
      }
    },
  },

  post: {
    spec: WRITE,
    async run(run, parsed) {
      const channel = parsed.positionals[0]
      if (channel === undefined) throw misuse('invalid_channel', 'Name the channel to post in.')
      const labels = pairs(list(parsed.flags, 'label'), 'label')
      const message = await run.team.post({
        channel,
        text: textOf(parsed, 1, run.io),
        ...(Object.keys(labels).length ? { labels } : {}),
        ...(await attach(run, list(parsed.flags, 'attach'))),
        ...(on(parsed.flags, 'no-sync') ? { noSync: true } : {}),
        ...key(parsed.flags),
      })
      print(run, { message }, () => `posted  #${message.id}  #${message.channel}`)
    },
  },

  reply: {
    spec: WRITE,
    async run(run, parsed) {
      const labels = pairs(list(parsed.flags, 'label'), 'label')
      const after = str(parsed.flags, 'after')
      const message = await run.team.reply({
        to: id(parsed.positionals[0], 'the message to reply to'),
        text: textOf(parsed, 1, run.io),
        ...(after !== undefined ? { after: id(after) } : {}),
        ...(Object.keys(labels).length ? { labels } : {}),
        ...(await attach(run, list(parsed.flags, 'attach'))),
        ...(on(parsed.flags, 'no-sync') ? { noSync: true } : {}),
        ...key(parsed.flags),
      })
      print(run, { message }, () => `replied  #${message.id}  in #${message.thread}`)
    },
  },

  edit: {
    spec: WRITE,
    async run(run, parsed) {
      const revision = str(parsed.flags, 'if-revision')
      const message = await run.team.edit({
        id: id(parsed.positionals[0], 'the message to edit'),
        text: textOf(parsed, 1, run.io),
        ...(revision !== undefined ? { ifRevision: Number(revision) } : {}),
        ...key(parsed.flags),
      })
      print(run, { message }, () => `edited  #${message.id}  revision ${message.revision}`)
    },
  },

  delete: {
    spec: WRITE,
    async run(run, parsed) {
      const revision = str(parsed.flags, 'if-revision')
      const message = await run.team.remove({ id: id(parsed.positionals[0], 'the message to delete'), ...(revision !== undefined ? { ifRevision: Number(revision) } : {}), ...key(parsed.flags) })
      print(run, { message }, () => `deleted  #${message.id}`)
    },
  },

  react: {
    spec: { bool: ['remove'], value: ['idempotency-key'] },
    async run(run, parsed) {
      const emoji = parsed.positionals[1]
      if (emoji === undefined) throw misuse('invalid_emoji', 'Name the emoji: mu react 812 eyes.')
      const message = await run.team.react({ id: id(parsed.positionals[0], 'the message to react to'), emoji, remove: on(parsed.flags, 'remove'), ...key(parsed.flags) })
      print(run, { message }, () => `${on(parsed.flags, 'remove') ? 'removed' : 'reacted'}  :${emoji.replace(/^:|:$/g, '')}:  #${message.id}`)
    },
  },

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
  judge: {
    spec: JUDGE_SPEC,
    board: false,
    run: (run, parsed) => judgeCommand(run.io, parsed),
  },

  doctor: {
    spec: DOCTOR_SPEC,
    // It opens the board itself: a board it can't open, such as a URL with no token, is a problem it reports.
    board: false,
    async run(run, parsed) {
      let team: Board | Failure
      try {
        team = openBoard(whereOf(parsed.flags, run.io.env))
      } catch (error) {
        if (!(error instanceof Failure)) throw error
        team = error
      }
      try {
        const report = await doctor({ team, flags: parsed.flags, env: run.io.env, service: (module) => (module ? serviceOf(module) : guardOf(parsed.flags, run.io.env)), refuses: refusesIn, judgeWatcher })
        print(run, report, () => doctorText(report))
        return report.checks.every((check) => check.ok) ? 0 : 1
      } finally {
        if (!(team instanceof Failure)) team.close()
      }
    },
  },

  worktrees: {
    spec: { value: ['cwd', 'worktree-root'], bool: ['force', 'include-gone'] },
    run: (run, parsed) => worktreesCommand(run, parsed),
  },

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

  search: {
    spec: { value: ['in', 'limit'] },
    async run(run, parsed) {
      const text = parsed.positionals.join(' ')
      const channel = str(parsed.flags, 'in')
      const limit = str(parsed.flags, 'limit')
      const found = await run.team.search({ text, ...(channel !== undefined ? { channel } : {}), ...(limit !== undefined ? { limit: Number(limit) } : {}) })
      print(run, found, () => (found.messages.length === 0 ? 'nothing found' : found.messages.map((message) => messageLines(message, run.now(), { channel: true }, run.paint)).join('\n\n')))
    },
  },

  wait: {
    spec: FEED,
    async run(run, parsed) {
      const filter = filterOf(parsed, 0)
      const given = str(parsed.flags, 'after')
      const timeout = duration(str(parsed.flags, 'timeout') ?? '30m', 'timeout') * 1000
      const deadline = Date.now() + timeout
      const outage = outages(run, deadline)
      let after = given !== undefined ? cursor(given, 'after') : await run.team.head()
      if (given === undefined) outage.ok()
      let checked = false
      let pause = 100
      for (;;) {
        let page: Awaited<ReturnType<Board['events']>>
        try {
          if (given !== undefined && !checked) await notAhead(run.team, after)
          checked = true
          page = await run.team.events({ after, filter, limit: 1 })
          outage.ok()
        } catch (error) {
          await outage.failed(error)
          if (run.io.stop.aborted) return stopCode(run.io.stop)
          continue
        }
        after = page.cursor
        const event = page.events[0]
        if (event) {
          const next = `mu wait ${parsed.positionals[0] ?? ''} --after ${page.cursor}`.replace(/\s+/g, ' ')
          print(run, { event, cursor: page.cursor, next }, () => `${eventLine(event, run.now(), run.paint)}\n\nnext: ${next}`)
          return 0
        }
        if (run.io.stop.aborted) return stopCode(run.io.stop)
        if (Date.now() >= deadline) {
          throw new Failure('timeout', `Nothing matched within ${span(timeout)}.`, { hint: "A timeout isn't an answer.", data: { cursor: after }, next: [`mu wait ${parsed.positionals[0] ?? ''} --after ${after}`.replace(/\s+/g, ' ')] })
        }
        await sleep(Math.min(pause, Math.max(0, deadline - Date.now())), run.io.stop)
        pause = Math.min(pause * 2, 1000)
      }
    },
  },

  tail: {
    spec: FEED,
    async run(run, parsed) {
      const filter = filterOf(parsed, 0)
      const given = str(parsed.flags, 'after')
      const last = str(parsed.flags, 'last')
      let after = given !== undefined ? cursor(given, 'after') : await run.team.head()
      if (last !== undefined && given === undefined) {
        const count = Math.min(Number(last), 100)
        const all = await run.team.events({ after: 0, filter, limit: 1000 })
        for (const event of all.events.slice(-count)) run.io.out(run.json ? JSON.stringify(event) : eventLine(event, run.now(), run.paint))
      }
      // Once following, an outage is waited out for as long as the tail runs.
      const outage = outages(run)
      if (given === undefined) outage.ok()
      let checked = false
      let pause = 100
      while (!run.io.stop.aborted) {
        let page: Awaited<ReturnType<Board['events']>>
        try {
          if (given !== undefined && !checked) await notAhead(run.team, after)
          checked = true
          page = await run.team.events({ after, filter })
          outage.ok()
        } catch (error) {
          await outage.failed(error)
          continue
        }
        after = page.cursor
        for (const event of page.events) run.io.out(run.json ? JSON.stringify(event) : eventLine(event, run.now(), run.paint))
        pause = page.events.length ? 100 : Math.min(pause * 2, 1000)
        await sleep(pause, run.io.stop)
      }
      return stopCode(run.io.stop)
    },
  },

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

  run: {
    spec: { value: ['agent', 'cwd', 'worktree', 'branch', 'base', 'worktree-root', 'model', 'timeout', 'idle-timeout', 'lease', 'ready', 'wait', 'resume', 'budget', 'runner', 'repo', 'by', 'template', 'run'], many: ['label', 'from', 'env', 'allow-host'], bool: ['bypass-permissions', 'safe', 'loop', 'fresh', 'full', 'detach', 'no-install', 'push', 'estimate', 'trust-check', 'task-worktree', 'sandbox', 'trust-external', 'list'] },
    async run(run, parsed) {
      if (parsed.positionals[0] === 'log') return runLog(run, parsed)
      if (str(parsed.flags, 'run') !== undefined || on(parsed.flags, 'list')) throw misuse('unknown_flag', '--run and --list are for mu run log.', 'mu run log <id> --list lists the runs of a task logged here.')
      // Checked here, on what was typed: a cloud worker passes its flags on to each task it runs by ID.
      refuseByWithoutReady(parsed)
      if (on(parsed.flags, 'estimate')) {
        if (str(parsed.flags, 'ready') === undefined) throw misuse('nothing_to_claim', '--estimate says what the ready tasks may cost: pass --ready <channel>.')
        const found = await estimate(run, parsed)
        return print(run, found, () => estimateLine(found))
      }
      // Before a worker takes one task after another, what they may cost, from what this channel's cost lately. Said once, never with --json.
      // A board that won't say (a token closed to reports, a server older than the route) costs the worker nothing: it starts as before.
      if (on(parsed.flags, 'loop') && str(parsed.flags, 'ready') !== undefined && !run.json) {
        const found = await estimate(run, parsed).catch((error: unknown) => {
          if (error instanceof Failure && error.exit === 2) throw error
          return null
        })
        if (found) run.io.out(estimateLine(found))
      }
      if (!on(parsed.flags, 'loop')) return runAgent(run, parsed)
      if (str(parsed.flags, 'ready') === undefined) throw misuse('nothing_to_claim', '--loop takes the next ready task each time: pass --ready <channel>.')
      // A cloud worker keeps its own loop here, a sandbox (on Cloudflare, a container) per task.
      const runner = str(parsed.flags, 'runner')
      if (runner !== undefined && runner !== 'local') return runAgent(run, parsed, () => {}, () => {})
      // A worker: one task after another until the queue has nothing for it.
      let done = 0
      let stopped = ''
      let spent = 0
      const budget = str(parsed.flags, 'budget') === undefined ? undefined : Number(str(parsed.flags, 'budget'))
      if (budget !== undefined && !(budget > 0)) throw misuse('invalid_budget', '--budget is an amount in dollars, more than 0.')
      for (;;) {
        try {
          const code = await runAgent(run, parsed, (kind) => (stopped = kind), (cost) => (spent += cost))
          done += 1
          if (code === 130 || code === 143) return code
          // A usage limit or a sign-in error will meet the next task too: stop, and say why.
          if (stopped === 'quota' || stopped === 'auth') {
            if (!run.json) run.io.out(`stopped: the agent hit ${stopped === 'quota' ? 'a usage limit' : 'a sign-in error'} after ${done} ${done === 1 ? 'task' : 'tasks'}`)
            return 1
          }
          // A check that couldn't run (no key, the model's API down) would hold every task after an agent run each.
          if (stopped === CHECK_UNAVAILABLE) {
            if (!run.json) run.io.out(`stopped: a task's check couldn't run after ${done} ${done === 1 ? 'task' : 'tasks'}, and the task is held`)
            return 1
          }
          if (budget !== undefined && spent >= budget) {
            if (!run.json) run.io.out(`stopped: spent $${spent.toFixed(2)} of a $${budget.toFixed(2)} budget after ${done} ${done === 1 ? 'task' : 'tasks'}`)
            return 0
          }
        } catch (error) {
          if (error instanceof Failure && error.reason === 'over_budget') {
            if (!run.json) run.io.out(`stopped: ${error.message}`)
            return 0
          }
          if (error instanceof Failure && (error.reason === 'nothing_ready' || error.reason === 'timeout')) {
            if (!run.json) run.io.out(`nothing more is ready: worked ${done} ${done === 1 ? 'task' : 'tasks'}`)
            return 0
          }
          throw error
        }
        if (run.io.stop.aborted) return stopCode(run.io.stop)
      }
    },
  },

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
      const serving = await inspect({ backend: run.team.backend, ...(port ? { port: Number(port) } : {}), runs: join(configDir(), 'runs'), log: (line) => run.io.err(line) })
      // The part after the # is what lets a page act as you: a browser keeps it, and nothing else on this machine is told it.
      run.io.out(`inspector  ${serving.link}`)
      run.io.out('reads and writes as you; stop it with ctrl-c')
      if (!on(parsed.flags, 'no-open') && process.platform === 'darwin') openLink(run, serving.link)
      await new Promise<void>((resolve) => (run.io.stop.aborted ? resolve() : run.io.stop.addEventListener('abort', () => resolve())))
      await serving.close()
      return 0
    },
  },

  token: {
    spec: { value: ['ttl'], many: ['can'], bool: ['no-sync', 'all', 'sandbox'] },
    async run(run, parsed) {
      const verb = parsed.positionals[0]
      const tokens = run.team.backend.tokens
      if (verb === 'list') {
        const listed = (await tokens.list()).tokens
        print(run, { tokens: listed }, () =>
          listed.length === 0
            ? 'no tokens'
            : listed.map((token) => `${token.id}  ${token.profile ?? '(any profile)'}  ${token.can ? Object.entries(token.can).map(([pattern, permissions]) => `${pattern}=${permissions.join(',')}`).join(' ') : 'everything'}  ${token.revoked ? 'revoked' : `until ${new Date(token.exp * 1000).toISOString().slice(0, 16).replace('T', ' ')}`}`).join('\n'),
        )
        return
      }
      if (verb === 'revoke') {
        const wanted = parsed.positionals[1]
        if (!wanted) throw misuse('invalid_token', 'Use: mu token revoke <id>. mu token list shows the IDs.')
        const done = await tokens.revoke({ id: wanted })
        print(run, done, () => `revoked  ${done.revoked}`)
        return
      }
      if (verb === 'exchange') {
        // The workload's token comes on stdin or from the environment, never as an argument, which other users of the machine can read.
        const given = parsed.positionals[1] === '-' ? run.io.stdin().trim() : (run.io.env.MUSTER_OIDC_TOKEN ?? '').trim()
        if (!given) throw misuse('invalid_token', "Give your platform's token on stdin, as mu token exchange -, or in MUSTER_OIDC_TOKEN.", 'It is the OIDC token a CI job is given, made out to the audience the board\'s owner chose.')
        const made = await tokens.exchange({ token: given })
        print(run, { token: made.token, id: made.record.id, trust: made.trust, claims: { profile: made.record.profile, can: made.record.can, exp: made.record.exp } }, () => made.token)
        return
      }
      if (verb === 'rotate-key' || verb === 'drop-old-keys') {
        // The keys are files on this machine, beside the board: only its owner, here, changes them.
        const me = await run.team.whoami()
        if (me.mode !== 'file') throw new Failure('forbidden', `mu token ${verb} changes the keys of a board on this machine.`)
        if (verb === 'rotate-key') {
          const done = rotateKey(me.where, new Date(run.now()))
          return print(run, done, () => `rotated  new tokens are signed with a new key; ${done.retired} old ${done.retired === 1 ? 'key keeps its' : 'keys keep their'} tokens good. Restart mu serve to use it.\nnext: mu token drop-old-keys, to stop every token an old key signed`)
        }
        const done = dropRetiredKeys(me.where)
        return print(run, done, () => `dropped  ${done.dropped} old ${done.dropped === 1 ? 'key' : 'keys'}: every token ${done.dropped === 1 ? 'it' : 'they'} signed stops once mu serve restarts`)
      }
      if (verb !== 'create') throw misuse('unknown_command', 'Use: mu token create [--as <profile>] --can <channel>=<permissions>... | --all [--ttl 30d], mu token list, mu token revoke <id>, mu token exchange, mu token rotate-key, or mu token drop-old-keys.')
      const can: Record<string, string[]> = {}
      for (const [pattern, permissions] of Object.entries(pairs(list(parsed.flags, 'can'), 'can'))) can[pattern] = permissions.split(',').filter(Boolean)
      // A token held to no channel reaches every one, as its owner does: that is asked for by name, never had by leaving --can out.
      const all = on(parsed.flags, 'all')
      if (all && Object.keys(can).length > 0) throw misuse('invalid_token', '--all is a token with your full access, and --can holds one to channels: pass one or the other.')
      if (!all && Object.keys(can).length === 0) throw misuse('invalid_token', "Name the channels the token reaches with --can <channel>=<permissions>, or pass --all for a token with your full access.", "mu token create --as fixer --can 'work/=read,post,react,label'")
      // One for an agent in a sandbox calls the routes a sandbox may and no others, so it is never one with your full access.
      const sandbox = on(parsed.flags, 'sandbox')
      if (sandbox && all) throw misuse('invalid_token', "--sandbox is a token for an agent in a sandbox, which is held to channels: pass --can, not --all.", "mu token create --as fixer --can 'work/=read,post,react,label' --sandbox")
      const me = await run.team.whoami()
      const ttl = duration(str(parsed.flags, 'ttl') ?? (me.mode === 'file' ? '30d' : '2h'), 'ttl')
      const made = await tokens.create({ profile: me.profile, can, ttl, ...(on(parsed.flags, 'no-sync') ? { noSync: true } : {}), ...(sandbox ? { sandbox: true } : {}) })
      print(run, { token: made.token, id: made.record.id, claims: { profile: made.record.profile, can: made.record.can, exp: made.record.exp, ...(sandbox ? { sandbox: true } : {}) } }, () => made.token)
    },
  },

  join: {
    spec: { value: ['note', 'timeout', 'ttl'], many: ['can'], bool: ['no-sync'] },
    async run(run, parsed) {
      const verb = parsed.positionals[0]
      const joins = run.team.backend.joins
      const at = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 16).replace('T', ' ')
      if (verb === 'list') {
        const listed = (await joins.list()).joins
        return print(run, { joins: listed }, () =>
          listed.length === 0 ? 'no requests' : listed.map((join) => `${join.code}  ${join.profile}  ${join.state}  until ${at(join.expires)}${join.note ? `  ${join.note}` : ''}`).join('\n'),
        )
      }
      if (verb === 'approve' || verb === 'deny') {
        const code = parsed.positionals[1]
        if (!code) throw misuse('invalid_code', `Say which request: mu join ${verb} <code>. mu join list shows them.`)
        if (verb === 'deny') {
          const done = await joins.deny({ code })
          return print(run, done, () => `denied  ${done.join.code}  ${done.join.profile}`)
        }
        const can: Record<string, string[]> = {}
        for (const [pattern, permissions] of Object.entries(pairs(list(parsed.flags, 'can'), 'can'))) can[pattern] = permissions.split(',').filter(Boolean)
        if (Object.keys(can).length === 0) throw misuse('invalid_token', `Say what the agent may do: mu join approve ${code} --can 'work/=read,post,react,label'.`)
        const me = await run.team.whoami()
        const ttl = duration(str(parsed.flags, 'ttl') ?? (me.mode === 'file' ? '7d' : '2h'), 'ttl')
        const done = await joins.approve({ code, can, ttl, ...(on(parsed.flags, 'no-sync') ? { noSync: true } : {}) })
        return print(run, done, () => `approved  ${done.join.code}  ${done.join.profile}  until ${at(done.record.exp)}`)
      }
      // Asking: `mu join <url> --as <name>`, with no token, on the board at that URL.
      if (!verb) throw misuse('invalid_join', 'Use: mu join <board url> --as <name>, or mu join list | approve <code> | deny <code>.')
      const profile = str(parsed.flags, 'as') ?? run.io.env.MUSTER_PROFILE
      if (!profile) throw misuse('missing_profile', 'Say the name to join under: --as <name>.')
      const asked = await joins.ask({ profile, ...(str(parsed.flags, 'note') !== undefined ? { note: str(parsed.flags, 'note')! } : {}) })
      // The code is for the person who approves: it goes to stderr, so --json stays one document on stdout.
      const say = run.json ? run.io.err : run.io.out
      say(`code     ${asked.code}`)
      say(`waiting  for the board's owner to run: mu join approve ${asked.code} --can <channel>=<permissions>`)
      const timeout = duration(str(parsed.flags, 'timeout') ?? '10m', 'timeout') * 1000
      const deadline = Date.now() + timeout
      for (;;) {
        const answer = await joins.poll({ code: asked.code, secret: asked.secret })
        if (answer.state === 'approved') {
          const url = run.team.backend.where
          print(run, { url, profile, token: answer.token }, () => [`approved  as ${profileName(profile)}`, '', `    export MUSTER_URL=${url}`, `    export MUSTER_TOKEN=${answer.token}`].join('\n'))
          return 0
        }
        if (answer.state === 'denied') throw new Failure('join_denied', `The board's owner refused the request ${asked.code}.`)
        if (run.io.stop.aborted) return stopCode(run.io.stop)
        if (Date.now() >= deadline) throw new Failure('timeout', `Nobody answered the request ${asked.code} within ${span(timeout)}.`, { hint: 'A request lasts 15 minutes: ask again.' })
        await sleep(Math.min(2000, Math.max(0, deadline - Date.now())), run.io.stop)
      }
    },
  },

  connect: {
    spec: { value: ['ttl'], many: ['can'] },
    async run(run, parsed) {
      const channel = parsed.positionals[0]
      if (!channel) throw misuse('invalid_channel', 'Say which channel the agent joins: mu connect <channel> --as <name>.')
      // The name is asked for here, never taken from MUSTER_PROFILE: that is who you are, not who the agent is.
      if (str(parsed.flags, 'as') === undefined) throw misuse('missing_profile', 'Say the name the agent writes as: --as <name>.', `mu connect ${channel} --as helper`)
      // Elsewhere --url with MUSTER_TOKEN opens the board at that URL. Here it is only the agent's address, so that
      // form would make a token on a board in a file here, which the board at the URL refuses.
      if (str(parsed.flags, 'url') !== undefined && run.io.env.MUSTER_TOKEN && !run.io.env.MUSTER_URL) {
        throw misuse('ambiguous_url', "mu connect --url is where the agent reaches the board, not the board this command opens, and MUSTER_TOKEN is set with no MUSTER_URL to say which board that is.", `Set MUSTER_URL to the board your token is for: MUSTER_URL=<board url> mu connect ${channel} --as <name>`)
      }
      const can: Record<string, string[]> = {}
      for (const [pattern, permissions] of Object.entries(pairs(list(parsed.flags, 'can'), 'can'))) can[pattern] = permissions.split(',').filter(Boolean)
      const me = await run.team.whoami()
      // A token made over HTTP lives a day at most; on the board's own machine, a week unless --ttl says.
      const ttl = duration(str(parsed.flags, 'ttl') ?? (me.mode === 'file' ? '7d' : '1d'), 'ttl')
      const made = await connect(run.team, { channel, url: str(parsed.flags, 'url'), ttl, ...(Object.keys(can).length ? { can } : {}), insecure: run.io.env.MUSTER_INSECURE_HTTP === '1' })
      // The prompt alone goes to stdout, so it can be piped to the clipboard; what to revoke goes beside it, on stderr.
      if (!run.json) run.io.err(`connected  ${made.profile}  #${made.channel}  until ${until(made.exp)}\nrevoke     mu token revoke ${made.id}`)
      print(run, made, () => made.prompt.trimEnd())
    },
  },
}, serveCommands(main), daemonCommands, {
  tasks: {
    spec: {
      value: ['state', 'limit', 'for', 'lease', 'ready', 'wait', 'result', 'kind', 'file', 'idempotency-key', 'by', 'hold', 'reason', 'channel', 'verify', 'judge', 'verify-attempts', 'verify-timeout', 'vouch'],
      many: ['label', 'needs', 'from', 'attach'],
      bool: ['claim', 'no-sync', 'round', 'pool', 'none', 'no-count', 'latest', 'trust-check'],
    },
    run: tasks,
  },
})

/**
 * What `mu doctor` reads of a watcher's command started in `folder`: whether it is a `mu run` whose working folder the run refuses,
 * as `startAgent` judges it. A `mu` that isn't `mu run`, or a run not confined there, is judged fine; anything else, such as a
 * function, a shell or words that don't parse, can't be judged.
 */
function judgeWatcher(words: readonly string[] | null, folder: string, env: NodeJS.ProcessEnv): { judged: false } | { judged: true; refused?: Failure } {
  if (words === null || !['mu', 'muster'].includes(basename(words[0] ?? ''))) return { judged: false }
  if (words[1] !== 'run') return { judged: true }
  let parsed: Parsed
  try {
    parsed = parse(words.slice(2), commands.run!.spec)
  } catch {
    return { judged: false }
  }
  const cwd = confinedCwd(parsed, folder)
  const refused = cwd === undefined ? undefined : refusesIn(cwd, env)
  return refused ? { judged: true, refused } : { judged: true }
}

function fail(io: Io, json: boolean, error: unknown): number {
  if (error instanceof Failure) {
    if (json) io.err(JSON.stringify({ error: error.toJSON() }, null, 2))
    else {
      const lines = [`error: ${error.message}`]
      // Why, kept out of what a server answers: here, on a board in a file, the one reading is its owner.
      if (error.cause instanceof Error) lines.push(`why:   ${error.cause.message}`)
      const ways = [...(error.hint ? [error.hint] : []), ...error.next].slice(0, 2)
      if (ways.length) lines.push('', ...ways.map((way) => `  ${way}`))
      io.err(lines.join('\n'))
    }
    return error.exit
  }
  const message = error instanceof Error ? error.message : String(error)
  if (json) io.err(JSON.stringify({ error: { reason: 'internal', message } }, null, 2))
  else io.err(`error: ${message}`)
  return 1
}

/** What other tools call a command here. Only names: nothing reads what a message says. */
const ALIASES: Record<string, string> = {
  claim: 'tasks claim',
  assign: 'tasks assign',
  complete: 'tasks complete',
  task: 'tasks',
  find: 'search',
  grep: 'search',
  mentions: 'wait --mentions <who>',
  watch: 'tail',
  ls: 'channels',
  send: 'post',
}

/** The command a name that isn't one was most likely meant to be: what another tool calls it, or a slip of the keys. */
export function meantCommand(name: string, names: readonly string[]): string | undefined {
  if (Object.hasOwn(ALIASES, name)) return ALIASES[name]
  const near = names.map((known) => [known, distance(name.toLowerCase(), known)] as const).sort((a, b) => a[1] - b[1])[0]
  return near && near[1] <= Math.min(2, Math.floor(name.length / 2)) ? near[0] : undefined
}

/** Runs one command and returns its exit code. Everything goes through a handle from `board()`. */
export async function main(argv: readonly string[], given: Io): Promise<number> {
  // What follows `--` is a command to run, and its options are its own.
  const own = argv.includes('--') ? argv.slice(0, argv.indexOf('--')) : argv
  const json = own.includes('--json')
  // What a person reads can't drive their terminal. What a program reads (--json) parses to what the board said:
  // a control JSON leaves raw (C1, DEL) is written as its escape, which is the same string once parsed.
  const shown = json ? jsonText : terminalText
  // Colour goes on after that, so nothing a board says can colour itself (colour.ts).
  const colour = given.colour === true && !json ? painter() : null
  const io: Io = colour
    ? { ...given, out: (text) => given.out(colour.finish(shown(text))), err: (text) => given.err(colour.strip(shown(text))), paint: colour.paint }
    : { ...given, out: (text) => given.out(shown(text)), err: (text) => given.err(shown(text)) }
  const name = argv[0]
  // A bare `mu`, `mu --help` and `mu help` print where to start; with --all, every command.
  if (name === undefined || name === '--help') {
    io.out(own.includes('--all') ? HELP : startHelp())
    return 0
  }
  if (name === '--version' || name === 'version') {
    io.out(VERSION)
    return 0
  }
  // `mu help <command>` and `mu <command> --help` print the one page there is, for a command there is.
  const asked = name === 'help' ? argv[1] : name
  if (asked === undefined || (name === 'help' && (asked.startsWith('--') || asked === 'help'))) {
    io.out(own.includes('--all') ? HELP : startHelp())
    return 0
  }
  if (asked !== 'mcp' && !Object.hasOwn(commands, asked)) {
    const meant = meantCommand(asked, Object.keys(commands))
    return fail(io, json, meant ? new Failure('unknown_command', `Unknown command "${asked}".`, { exit: 2, hint: `Did you mean mu ${meant}?`, next: ['mu help --all'] }) : misuse('unknown_command', `Unknown command "${asked}".`, 'mu help --all lists the commands.'))
  }
  if (name === 'help' || own.includes('--help')) {
    // A command's own part of the help, cut from the whole; the whole when it has none.
    const rest = own.slice(name === 'help' ? 2 : 1)
    io.out(helpFor(asked, rest[0]) ?? HELP)
    return 0
  }
  if (name === 'mcp') return fail(io, json, misuse('not_a_terminal_command', 'mu mcp is started by an agent, as an MCP server on its pipes.', 'Add it to your agent: command "mu", argument "mcp".'))
  const command = commands[name]!
  try {
    const parsed = parse(argv.slice(1), command.spec)
    // The restart guard counts each start of the daemon before anything that can fail is opened: the
    // board, the sync config. A start that ends cleanly is taken off again; one that crashed stays counted.
    // A daemon on a board module is counted under the board the module opens, once it is loaded (dispatch).
    const code =
      name === 'daemon' && parsed.positionals[0] === 'run' && !runsModule(parsed.flags, io.env)
        ? await counted(guardOf(parsed.flags, io.env).path, io, () => dispatch(name, command, parsed, io, json))
        : await dispatch(name, command, parsed, io, json)
    newerRelease(io, json)
    return code
  } catch (error) {
    return fail(io, json, error)
  }
}

/** For whoever opted in with MUSTER_UPDATE_CHECK=1: one line when a newer release is out (update.ts). */
function newerRelease(io: Io, json: boolean) {
  if (io.env.MUSTER_UPDATE_CHECK !== '1') return
  const checked = readChecked(checkPath(io.env))
  const { notice, ask: again } = updateNotice({ version: VERSION, env: io.env, tty: io.tty === true, json, now: Date.now(), checked })
  if (notice) io.err(notice)
  if (again) askForUpdate(io.env, checked)
}

/** Whether this command line runs a board module. A choice that is misuse is dispatch's to say. */
function runsModule(flags: Flags, env: NodeJS.ProcessEnv): boolean {
  try {
    return chooseModule(flags, env).module !== null
  } catch {
    return false
  }
}

/** Opens the board the command asks for, runs it, and closes the board. */
async function dispatch(name: string, command: (typeof commands)[string], parsed: Parsed, io: Io, json: boolean): Promise<number> {
  let team: Board | null = null
  try {
    // Nothing of a board's is read, so none is opened: it works where none is set up, or with a URL and no token.
    if (command.board === false) {
      const code = await command.run({ team: NO_BOARD, json, io, now: () => Date.now(), paint: io.paint ?? PLAIN }, parsed)
      return typeof code === 'number' ? code : 0
    }
    const url = str(parsed.flags, 'url') ?? io.env.MUSTER_URL
    // Asking to join a board at a URL is done with no token: that is what the asker is after.
    const joining = name === 'join' && /^https?:\/\//.test(parsed.positionals[0] ?? '')
    // Nor does a workload that signs in with its platform's token: the board token is what it is asking for.
    const exchanging = name === 'token' && parsed.positionals[0] === 'exchange'
    // A network that is private some other way is the owner's to vouch for, by name: never the default.
    const insecure = io.env.MUSTER_INSECURE_HTTP === '1'
    // `mu serve` and `mu daemon` run the board a module exports, with its watchers. The module says
    // where the board is, so naming one here too is a mistake.
    const verb = name === 'daemon' ? (parsed.positionals[0] ?? 'status') : undefined
    // watchers.json, sync.json or hooks.json left from before board modules: what they list would stop
    // running without a word, so the processes that would have run it refuse to start until it is moved.
    if (name === 'serve' || verb === 'run') {
      const left = leftover()
      if (left.length) {
        const refused = refuseRetired(left)
        if (name === 'serve') throw refused
        // A restart can't fix it: said loudly, and a clean exit, so the service manager leaves the daemon stopped.
        io.err(`error: ${refused.message}`)
        io.err(`\n  ${refused.hint}`)
        io.err('')
        io.err('  The daemon has stopped. Move them, then start it again (mu daemon reset, if it is installed).')
        endLaunch()
        return 0
      }
    }
    const choice = loadsModule(name, verb) ? chooseModule(parsed.flags, io.env) : { module: null }
    // The default module is for the board nothing else chose: a daemon installed for one keeps running it.
    if ('skipped' in choice && choice.skipped && (name === 'serve' || verb === 'run')) io.err(`info: ${choice.skipped.path} isn't run: ${choice.skipped.because} chose the board. Pass --module to run it.`)
    const found = choice.module
    // The module this process runs, named in its own environment: the workflow workers it starts inherit it, and its watchers'
    // commands are given it (WATCHER_ENV). A `mu run` either starts then refuses a board whose folder holds it. A variable of
    // muster's own, read only by that check (hostPaths): as MUSTER_MODULE, it would make every mu a worker or a command runs take
    // the host's module for its own, and refuse what goes with no module, such as a watcher's `as` (MUSTER_PROFILE).
    if (found && (name === 'serve' || verb === 'run')) process.env.MUSTER_HOST_MODULE = found.path
    let module: Module | undefined
    if (found) {
      try {
        const refused = refusal()
        if (refused) throw refused
        team = await loadBoard(found)
        module = { ...found }
      } catch (error) {
        if (!(error instanceof Failure)) throw error
        module = { ...found, error }
        // A module a restart can't fix: said loudly, and a clean exit, so the service manager leaves the daemon stopped.
        if (verb === 'run') {
          sayModuleFailed(io, module)
          io.err('')
          io.err('  The daemon has stopped. Fix the module and start it again (mu daemon reset, if it is installed).')
          endLaunch()
          return 0
        }
        // `mu serve` serves the board without it, and `mu daemon status` says what is wrong; the rest fail.
        if (name !== 'serve' && !['status', 'reset', 'uninstall'].includes(verb!)) throw error
        // reset and uninstall still do what they can without it: by --board or MUSTER_BOARD, as before modules.
        if (verb === 'reset' || verb === 'uninstall') sayModuleFailed(io, module)
      }
    }
    if (team) {
      // The module's own board.
    } else if (joining) {
      team = board({ backend: http({ url: parsed.positionals[0]!, token: '', ...(insecure ? { insecure } : {}) }), as: null })
    } else if (url && exchanging) {
      // It carries the job's own token, which is for this board and nowhere else: never over plain http, whatever is set.
      team = board({ backend: http({ url, token: '', insecure: false }), as: null })
    } else {
      // `mu connect --url` is where the agent reaches the board, not the board this command opens: on the board's
      // own machine that is the file, served by a mu serve the agent reaches at that URL.
      const { url: _given, ...opening } = parsed.flags
      team = openBoard(whereOf(name === 'connect' ? opening : parsed.flags, io.env))
    }
    const go = async () => {
      const code = await command.run({ team: team!, json: on(parsed.flags, 'json'), io, now: () => Date.now(), paint: io.paint ?? PLAIN, ...(module ? { module } : {}) }, parsed)
      return typeof code === 'number' ? code : 0
    }
    // A daemon on a module is counted under the board the module opened.
    if (verb === 'run' && module && !module.error) return await counted(serviceOf(team).path, io, go)
    return await go()
  } catch (error) {
    return fail(io, json, error)
  } finally {
    team?.close()
  }
}

export { VERSION }

/** What each command takes, for the test that checks the docs against the CLI. */
export const SPECS: Record<string, Spec> = { ...Object.fromEntries(Object.entries(commands).map(([name, command]) => [name, command.spec])), mcp: {} }
