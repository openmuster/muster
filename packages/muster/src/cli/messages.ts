// Reading and writing messages: `mu read`, `inbox`, `post`, `reply`, `edit`, `delete` and `react`, and `mu search`, `wait` and `tail`,
// which read on as the board moves. Their entries in the commands table are spread from here (main.ts), in the order they have there.
import { cursorAhead, Failure, misuse } from '../failure.ts'
import { type Board } from '../handle.ts'
import { cursor, duration, id, list, on, pairs, str } from './args.ts'
import { eventLine, messageLines, span, taskState, threadLines, untrustedText, who } from './format.ts'
import { actorId, untrustedOf, type Untrusted } from '../model.ts'
import { FEED, WRITE, attach, listening, outages, filterOf, key, print, sleep, stopCode, textOf, type Command } from './context.ts'

/**
 * Refuses a cursor past the board's last event: one this board never gave out, most likely because it was
 * restored from a backup since. Read on from it, and everything written until the board caught up would be
 * skipped without a word.
 */
async function notAhead(team: Board, after: number) {
  const head = await team.head()
  if (after > head) throw cursorAhead(after, head)
}

export const messageCommands: Record<string, Command> = {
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
}

export const listenCommands: Record<string, Command> = {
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
      // A wait open on the board: what `mu actors` shows as listening.
      return listening(run, timeout, async () => {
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
      })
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
}
