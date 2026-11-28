// The loop's blocked-by gate: a card's change waits while the issues blocking it aren't done. Only Linear says
// what blocks what for now, through its API, with the same credentials the loop writes statuses with. Without
// them the gate is off. An issue whose card's work has a pull request is done once GitHub says it is merged,
// read with the GitHub App the workers push with. The board module, board.ts, hands in what this reads the board
// with (`Loop`), so this file imports nothing of it, and only the start of a change is gated: a card already
// working is never stopped.
//
// A card held `waiting-on` is checked again when any run ends, when a card's Linear status changes, and every
// RECHECK_EVERY_S by one schedule in RECHECK_CHANNEL, which catches what sends no event: an issue off the board,
// a relation removed, a restart.
import { createHash } from 'node:crypto'
import { pullRequests, type Board, type By, type Message, type Watch } from '@openmuster/muster'

/** How often the cards waiting on other issues are checked again. */
export const RECHECK_EVERY_S = 600

/**
 * The channel the recheck schedule posts in: outside `cards/`, so no sync maps it and nothing in it is mirrored,
 * and no other watcher reads it.
 */
export const RECHECK_CHANNEL = 'loop/recheck'

/** The hold of a card whose change waits for the issues blocking it. */
export const WAITING_ON = 'waiting-on'

/** What a card says when its blockers couldn't be read: a fixed code, never what Linear answered. */
const READ_FAILED = 'linear_read_failed'

/** The codes a failed read of GitHub is said with: the reader's own refusals, and any other as `github_read_failed`. */
const GITHUB_CODES = new Set(['github_app_missing', 'github_app_not_installed', 'github_app_failed', 'github_read_failed', 'runner_not_configured'])

/** The holds a card's change starts from: after its triage, an approval, a cap, or its blockers. */
const STARTS_FROM = new Set(['triage', 'approval', 'duplicate', 'queued', WAITING_ON])

/** What the gate needs from the board module: its own readers and writers, handed in. */
export type Loop<S extends { type: string }> = {
  /** How a card came in, from the board's own record: the sync key and ID there, when sync itself made it. */
  madeOf: (team: Board, card: number) => Promise<{ key: string | null; external: string | null } | null>
  /** A source with a status, by its sync's key. */
  sourceOf: (key: string) => S | undefined
  signed: (source: S, write: (authorization: string) => Promise<unknown>) => Promise<void>
  answer: (response: Response) => Promise<any>
  /** The repository a card's `card` workflow pushes its work to (`workers.repo`), or null when it pushes none. */
  workRepo: (channel: string) => string | null
  /** A card's newest `card` run, with its work task. */
  latestRun: (team: Board, card: Message, owner: string) => Promise<{ work?: { id: number } } | null>
  latestSpec: (team: Board, card: number, owner: string) => Promise<Message | null>
  requestsOn: (team: Board, card: number, owner: string, name: string) => Promise<{ seq: number; on: number }[]>
  isCardChannel: (channel: string) => boolean
  startWork: (team: Board, card: number, spec: number, owner: string) => Promise<void>
  rehold: (team: Board, card: number, kind: string, reason: string) => Promise<void>
  note: (team: Board, card: number, text: string, key: string) => Promise<void>
  serial: <T>(take: () => Promise<T>) => Promise<T>
  ownerOf: (team: Board) => Promise<string>
  ours: (by: By, owner: string) => boolean
}

/** An issue blocking a card that isn't done, by its Linear identifier, and why. */
type Unmet = { identifier: string; why: string }

/** The gate's answer: the blockers not met, a read that failed, or null when there is no gate. */
type Gate = { unmet: Unmet[] } | { failed: string; from: 'Linear' | 'GitHub' } | null

/**
 * The issues blocking another in Linear: the relations whose target it is (Linear can't filter them by type, so
 * every type, page by page), with each source's state, and the source's own first relations, so a cycle of two
 * can be told. Those only change what the card says, never whether it waits.
 */
const BLOCKERS = 'query($id: String!, $after: String) { issue(id: $id) { inverseRelations(first: 50, after: $after) { pageInfo { hasNextPage endCursor } nodes { type issue { id identifier state { type } inverseRelations(first: 25) { nodes { type issue { id } } } } } } } }'

/** The most pages of relations read for one card. Past them the read counts as failed, and the card waits. */
const PAGES_MAX = 10

/** How long one page may take: well under a watcher's minute. One that doesn't answer is a failed read. */
const READ_TIMEOUT_MS = 15_000

export function blockers<S extends { type: string }>(loop: Loop<S>) {
  /** The Linear source and issue a card came from, by its sync's own record, or null. */
  async function linearOf(team: Board, card: number): Promise<{ source: S; key: string; issue: string } | null> {
    const made = await loop.madeOf(team, card)
    const source = made?.key ? loop.sourceOf(made.key) : undefined
    if (source?.type !== 'linear' || !made?.key || !made.external?.startsWith('issue:')) return null
    return { source, key: made.key, issue: made.external.slice(6) }
  }

  /**
   * The cards sync made from issues, by sync key and issue (`lin issue:<id>`), from the board's own record of each
   * card's first message, never a label: a `ref` anyone can set, or take off, must not make an issue on the board
   * look like one off it. One scan of the cards, each read once, for all of a card's blockers. Made again for
   * each card's gate and kept no longer, so a card made since is never missed.
   */
  async function cardsByIssue(team: Board, owner: string): Promise<Map<string, number>> {
    const found = new Map<string, number>()
    for (const path of (await team.channels()).channels.map((each) => each.path).filter(loop.isCardChannel)) {
      for (const task of (await team.taskList({ channel: path, state: 'all', latest: true, limit: 1000 })).tasks) {
        if (task.channel !== path || task.owner.principal !== owner || task.owner.profile !== 'intake') continue
        const made = await loop.madeOf(team, task.id)
        if (made?.key && made.external && !found.has(`${made.key} ${made.external}`)) found.set(`${made.key} ${made.external}`, task.id)
      }
    }
    return found
  }

  /**
   * Whether the pull request for a blocker card's current work is merged, read from GitHub: the newest one from
   * its branch, `mu/task-<work task>`, merged into the default branch, and none open from it (a round after a
   * merge pushes to the same branch again). The repository is the card workflow's own, never a label. 'none'
   * when there is no pull request to wait for: the workflow pushes nothing, no run worked the card, or its work
   * changed nothing. Otherwise 'met', why it isn't, or the code GitHub's read failed with.
   */
  async function merged(team: Board, card: number, owner: string): Promise<'none' | 'met' | string | { failed: string }> {
    const message = (await team.readThread({ id: card })).message
    const repo = loop.workRepo(message.channel)
    if (repo === null) return 'none'
    const work = (await loop.latestRun(team, message, owner))?.work?.id
    if (work === undefined) return 'none'
    let read: Awaited<ReturnType<typeof pullRequests>>
    try {
      read = await pullRequests({ repo, head: `mu/task-${work}`, ...(process.env.MUSTER_GITHUB_API ? { api: process.env.MUSTER_GITHUB_API } : {}) })
    } catch (error) {
      const reason = (error as { reason?: unknown })?.reason
      return { failed: typeof reason === 'string' && GITHUB_CODES.has(reason) ? reason : 'github_read_failed' }
    }
    if (read.pulls.length === 0) return 'none'
    if (read.pulls.some((pull) => pull.state === 'open')) return 'its pull request is open'
    const newest = read.pulls[0]!
    if (!newest.merged) return 'its pull request was closed without merging'
    if (newest.base !== read.defaultBranch) return 'its pull request was merged into a branch other than the default'
    return 'met'
  }

  /**
   * Which of a card's blockers aren't met. Canceled (or a duplicate) is always met. One whose card's current work
   * has a pull request is met once it is merged, whatever Linear says. Any other, off the board or with no pull
   * request, is met once Linear says it is done.
   */
  async function gate(team: Board, card: number, owner: string): Promise<Gate> {
    const linear = await linearOf(team, card)
    if (linear === null) return null
    let nodes: unknown[] | undefined
    try {
      await loop.signed(linear.source, async (authorization) => {
        const api = process.env.LOOP_LINEAR_API ?? 'https://api.linear.app/graphql'
        const all: unknown[] = []
        let after: string | null = null
        // Every page, or none: a blocker on a page not read would let the card start.
        for (let page = 0; ; page++) {
          if (page >= PAGES_MAX) throw new Error('too many relations')
          const got = await loop.answer(await fetch(api, { method: 'POST', headers: { authorization, 'content-type': 'application/json' }, body: JSON.stringify({ query: BLOCKERS, variables: { id: linear.issue, after } }), signal: AbortSignal.timeout(READ_TIMEOUT_MS) }))
          const relations = got?.data?.issue?.inverseRelations
          if (!Array.isArray(relations?.nodes)) throw new Error('no relations')
          all.push(...relations.nodes)
          if (relations.pageInfo?.hasNextPage !== true) {
            if (relations.pageInfo?.hasNextPage !== false) throw new Error('no page info')
            break
          }
          if (typeof relations.pageInfo.endCursor !== 'string' || !relations.pageInfo.endCursor) throw new Error('no cursor')
          after = relations.pageInfo.endCursor
        }
        nodes = all
      })
    } catch {
      return { failed: READ_FAILED, from: 'Linear' }
    }
    // Nothing to sign with: Linear can't be asked, and the gate is off.
    if (nodes === undefined) return null
    const unmet: Unmet[] = []
    let cards: Map<string, number> | undefined
    for (const node of nodes as { type?: unknown; issue?: { id?: unknown; identifier?: unknown; state?: { type?: unknown }; inverseRelations?: { nodes?: { type?: unknown; issue?: { id?: unknown } }[] } } }[]) {
      const issue = node?.issue
      if (node?.type !== 'blocks' || typeof issue?.id !== 'string') continue
      const state = issue.state?.type
      if (state === 'canceled' || state === 'duplicate') continue
      const identifier = String(issue.identifier ?? issue.id).slice(0, 40)
      // Read on the first blocker that needs it, and shared by the rest: a canceled one needs none.
      cards ??= await cardsByIssue(team, owner)
      const on = cards.get(`${linear.key} issue:${issue.id}`) ?? null
      const pull = on === null ? 'none' : await merged(team, on, owner)
      if (typeof pull === 'object') return { failed: pull.failed, from: 'GitHub' }
      if (pull === 'met') continue
      if (pull !== 'none') unmet.push({ identifier, why: pull })
      else if (state !== 'completed') {
        const cycle = (issue.inverseRelations?.nodes ?? []).some((each) => each?.type === 'blocks' && each.issue?.id === linear.issue)
        unmet.push({ identifier, why: cycle ? 'which waits on this one too: remove one of the two relations in Linear' : "it isn't done in Linear" })
      }
    }
    return { unmet: unmet.sort((a, b) => a.identifier.localeCompare(b.identifier)) }
  }

  /**
   * Whether a card's change may still start on `spec` now: held where a change starts from, `spec` still its
   * newest, and no change asked for on it yet. Read again inside serial(), after the lookup, which takes time:
   * an edit, a move or another wake meanwhile wins.
   */
  async function starts(team: Board, card: number, spec: number, owner: string, name: string): Promise<boolean> {
    const { task } = await team.readThread({ id: card })
    if (task?.state !== 'blocked' || !STARTS_FROM.has(task.hold?.kind ?? '')) return false
    if ((await loop.latestSpec(team, card, owner))?.id !== spec) return false
    return !(await loop.requestsOn(team, card, owner, name)).some((request) => request.on === spec)
  }

  /**
   * The recheck schedule there is one of, made the first time a card waits. `scheduleCreate` isn't keyed: listed
   * first. Called inside serial(), which isn't re-entrant.
   */
  async function recheck(team: Board): Promise<void> {
    const mine = team.as('loop')
    const { schedules } = await mine.scheduleList()
    if (schedules.some((each) => each.channel === RECHECK_CHANNEL && each.every === RECHECK_EVERY_S && each.by.profile === 'loop')) return
    await mine.scheduleCreate({ channel: RECHECK_CHANNEL, text: 'The cards waiting on other issues are checked again.', every: RECHECK_EVERY_S })
  }

  /**
   * Holds a card's change back while its blockers aren't met, or can't be read, before it is asked for. True
   * when it must not start now. Looked up outside serial(), so a slow Linear holds no other card up; held inside
   * it, only while the change could still start. The blockers come before a cap: a card blocked and past a cap
   * is held `waiting-on`, naming its blockers, and waits for a place once they are met.
   */
  async function holds(team: Board, card: number, spec: number, owner: string, name: string): Promise<boolean> {
    const found = await gate(team, card, owner)
    if (found === null || ('unmet' in found && found.unmet.length === 0)) return false
    const failed = 'failed' in found
    const reason = failed ? `waiting: its blockers couldn't be read from ${found.from} (${found.failed})` : `waiting on ${found.unmet.map((each) => each.identifier).join(', ')}`
    const held = await loop.serial(async () => {
      if (!(await starts(team, card, spec, owner, name))) return false
      // The schedule first: a run cut off after the hold, which its retry wouldn't take up again, still leaves the card a wake.
      await recheck(team)
      const task = (await team.readThread({ id: card })).task
      if (task?.hold?.kind !== WAITING_ON || task.hold.reason !== reason) await loop.rehold(team, card, WAITING_ON, reason)
      return true
    })
    if (!held) return true
    if (failed) await loop.note(team, card, `waiting: its blockers couldn't be read from ${found.from} (${found.failed}). It tries again in ${RECHECK_EVERY_S / 60} minutes.`, `blockers-unread-${found.failed}`)
    else {
      const set = found.unmet.map((each) => each.identifier).join(',')
      // Said once for each set: a narrower set, once some are done, is said again.
      const key = `waiting-on-${createHash('sha256').update(set).digest('hex').slice(0, 16)}`
      await loop.note(team, card, `waiting on ${found.unmet.map((each) => `${each.identifier} (${each.why})`).join(', ')}: the change starts once they are done.`, key)
    }
    return true
  }

  /** The cards held `waiting-on`, oldest first. */
  async function waiting(team: Board, owner: string): Promise<number[]> {
    const found: number[] = []
    for (const path of (await team.channels()).channels.map((each) => each.path).filter(loop.isCardChannel)) {
      for (const task of (await team.taskList({ channel: path, state: 'blocked', limit: 1000 })).tasks) {
        if (task.channel === path && task.owner.principal === owner && task.owner.profile === 'intake' && task.hold?.kind === WAITING_ON) found.push(task.id)
      }
    }
    return found.sort((a, b) => a - b)
  }

  /** A card held `waiting-on` tried again, on its newest spec: it starts, or waits on, or for a place. */
  async function wakeOne(team: Board, card: number, owner: string): Promise<void> {
    const spec = await loop.latestSpec(team, card, owner)
    if (spec !== null) await loop.startWork(team, card, spec.id, owner)
  }

  /** Every card held `waiting-on` tried again. One that throws doesn't keep the rest waiting; the first throw is the watcher's. */
  async function wake(team: Board): Promise<void> {
    const owner = await loop.ownerOf(team)
    let thrown: unknown
    for (const card of await waiting(team, owner)) await wakeOne(team, card, owner).catch((error) => (thrown ??= error))
    if (thrown !== undefined) throw thrown
  }

  const watch = {
    // The recheck schedule went off: the cards waiting on other issues are tried again. With none left, it stops.
    recheck: {
      tail: { channel: RECHECK_CHANNEL, types: ['message.posted'] },
      as: 'intake',
      timeout: '5m',
      run: async ({ event, board: team }) => {
        const owner = await loop.ownerOf(team)
        if (!loop.ours(event.by, owner)) return
        await wake(team)
        await loop.serial(async () => {
          if ((await waiting(team, owner)).length > 0) return
          const mine = team.as('loop')
          for (const each of (await mine.scheduleList()).schedules) if (each.channel === RECHECK_CHANNEL && each.by.profile === 'loop') await mine.scheduleCancel({ id: each.id })
        })
      },
    },
    // A card's status changed where it came from, by its own sync: it may be an issue another card waits on.
    unblock: {
      tail: { channel: 'cards/', types: ['labels.changed'], root: true },
      as: 'intake',
      timeout: '5m',
      run: async ({ event, board: team }) => {
        const data = event.data as { set?: Record<string, string>; unset?: string[] }
        if (!('state' in (data.set ?? {})) && !data.unset?.includes('state')) return
        const linear = await linearOf(team, event.thread!)
        if (linear === null || event.by.profile !== null || !(event.by.principal === linear.key || event.by.principal.startsWith(`${linear.key}:user:`))) return
        await wake(team)
      },
    },
  } satisfies Record<string, Watch>

  return { holds, starts, wake, wakeOne, watch }
}
