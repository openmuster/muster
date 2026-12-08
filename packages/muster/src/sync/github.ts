import { Failure, misuse } from '../failure.ts'
import { channelPath } from '../model.ts'
import { githubApp, installationToken, type GithubApp } from '../runner/github-app.ts'
import { noteOut, sizeOf, withLines } from './files.ts'
import { declared, type Resolved, type Secret, type SyncOptions } from './declare.ts'
import { type Inbound, type Provider } from './types.ts'
import { hmac, same, bad, slug, filedUnder, send, soonest, newestOf, cutShort, CATCHUP_EXTRA_PAGES, APP_TOKEN_MARGIN_MS } from './provider-util.ts'

/** How a GitHub issue or comment the board posted carries its marker: a comment GitHub doesn't show. */
const githubMarker = (marker: string) => `<!-- muster:${marker} -->`

/** GitHub catch-up reads at most this many pages of 100 of each list per repo. */
const GITHUB_CATCHUP_PAGES = 10

export type GitHubOptions = SyncOptions & {
  /**
   * A GitHub App's numeric ID, with `appKey`: what the sync sends is then written by the App, not by whoever
   * owns `token`, and no `token` is needed. `env('NAME')`.
   */
  appId?: Secret
  /** The App's private key: the PEM itself, or the path to its `.pem` file. `env('NAME')`. */
  appKey?: Secret
  /** The app's own login, so its comments aren't imported back. */
  bot?: string
  /** A repo to a channel, or to a channel for issues and one for pulls. `mirror` sends board replies back. */
  repos: Record<string, string | { issues?: string; pulls?: string; mirror?: boolean }>
  api?: string
  /** The clock an App's tokens are kept by. */
  now?: () => number
}

/**
 * GitHub: issues, pull requests and their comments come in as threads. Nothing goes back unless a repo mirrors.
 * `token` is one that may comment, needed only where a repo mirrors; `appId` and `appKey` name a GitHub App
 * to comment as instead.
 */
export const github = (options: GitHubOptions): Provider => {
  if ((options.appId === undefined) !== (options.appKey === undefined)) throw misuse('invalid_sync', 'A github sync needs "appId" and "appKey" together: the App\'s ID and its private key.')
  return declared('github', options, githubWith, ['appId', 'appKey'])
}

function githubWith(options: Resolved<GitHubOptions>): Provider {
  const api = options.api ?? 'https://api.github.com'
  let app: GithubApp | undefined
  if (options.appId !== undefined && options.appKey !== undefined) {
    try {
      app = githubApp({ GITHUB_APP_ID: options.appId, [options.appKey.includes('-----BEGIN') ? 'GITHUB_APP_PRIVATE_KEY' : 'GITHUB_APP_KEY_FILE']: options.appKey })
    } catch (error) {
      throw new Failure('invalid_config', `A github sync's App can't be used: ${(error as Error).message}`, { hint: '"appId" is the App\'s numeric ID, and "appKey" its private key or the path to it.' })
    }
  }
  /**
   * The App's token for each repository, kept until it is about to run out, and asked for once however many
   * requests wait on it. One that couldn't be made is asked for again by the next request.
   */
  const tokens = new Map<string, Promise<{ token: string; expiresAt: string }>>()
  const mint = (repo: string, fetcher: typeof fetch, now: number) => {
    const [owner, name] = repo.split('/') as [string, string]
    const to = options.repos[repo]
    // What the sync does there: comments on issues, and on pull requests where it brings those in.
    const pulls = typeof to === 'string' || (typeof to === 'object' && to.pulls !== undefined)
    const made = installationToken(app!, { owner, name, slug: repo }, { issues: 'write', metadata: 'read', ...(pulls ? { pull_requests: 'write' as const } : {}) }, { api, fetch: fetcher, now })
    tokens.set(repo, made)
    made.catch(() => tokens.get(repo) === made && tokens.delete(repo))
    return made
  }
  /** What a request to `repo` is signed with: the App's token for it when there is an App, or else `token`. */
  const bearer = async (repo: string, fetcher: typeof fetch): Promise<string> => {
    if (!app) return `Bearer ${options.token}`
    const now = (options.now ?? Date.now)()
    const held = tokens.get(repo) ?? mint(repo, fetcher, now)
    let token = await held
    // About to run out: a new one, made once, whoever else was waiting on the old one.
    if (Date.parse(token.expiresAt) - now < APP_TOKEN_MARGIN_MS) token = await (tokens.get(repo) === held ? mint(repo, fetcher, now) : tokens.get(repo)!)
    return `Bearer ${token.token}`
  }
  // GitHub has no API that attaches a file to an issue or a comment: each file is named, and stays on the board.
  const headersFor = async (repo: string, fetcher: typeof fetch) => ({ authorization: await bearer(repo, fetcher), accept: 'application/vnd.github+json', 'content-type': 'application/json', 'user-agent': 'muster' })
  const openedIssue = (repo: string, number: unknown) => ({ external: `${repo}#${number}`, thread: `${repo}#${number}`, labels: { kind: 'issue', state: 'open', ref: `${repo}#${number}` } })
  const named = (message: { text: string; attachments: { name: string; size: number }[] }, text: string) => withLines(text, message.attachments.map((file) => noteOut(`${file.name} (${sizeOf(file.size)})`, 'GitHub takes no uploads, it is on the board')))
  /**
   * An issue's or a pull request's labels and assignees, as GitHub lists them now. Every event about one
   * carries both whole, so the thread is made to say the same: `owns` is each list the item came with.
   */
  const filing = (item: Record<string, any>) => {
    const names = (list: unknown, field: string) => (Array.isArray(list) ? list.map((each) => each?.[field]) : [])
    return {
      labels: filedUnder(names(item.labels, 'name'), names(item.assignees, 'login')),
      owns: [...(Array.isArray(item.labels) ? ['tag.'] : []), ...(Array.isArray(item.assignees) ? ['assignee.'] : [])],
    }
  }
  /** An issue or pull request as a thread's first message, written by whoever opened it, in the state it is in now. */
  const rootOf = (repo: string, item: Record<string, any>, isPull: boolean, id: string): Inbound => {
    const thread = `${repo}#${item.number}`
    const opener = item.user?.login as string | undefined
    const merged = Boolean(item.merged || item.merged_at || item.pull_request?.merged_at)
    return {
      id,
      author: String(opener ?? 'unknown'),
      place: `${repo}|${isPull ? 'pulls' : 'issues'}`,
      self: options.bot !== undefined && opener === options.bot,
      kind: 'root',
      thread,
      external: thread,
      text: `${item.title ?? ''}\n\n${item.body ?? ''}`.trim(),
      labels: { kind: isPull ? 'pr' : 'issue', state: item.state === 'closed' ? (merged ? 'merged' : 'closed') : 'open', ref: thread, ...filing(item).labels },
    }
  }
  const mapping = (place: string) => {
    const [repo, kind] = place.split('|') as [string, 'issues' | 'pulls']
    const to = options.repos[repo]
    return { repo, kind, to }
  }
  return {
    type: 'github',
    verify({ headers, body }) {
      const given = headers['x-hub-signature-256'] ?? ''
      if (!same(given, `sha256=${hmac(options.secret, body)}`)) throw bad()
    },
    parse({ headers, body }) {
      const payload = JSON.parse(body) as Record<string, any>
      const kind = headers['x-github-event']
      // What makes a delivery this one and not another is what GitHub signed: its body, and nothing else. No
      // header is signed, the delivery ID and the event's kind included, so an old body sent again under a
      // new ID, or as another kind that reads the same, would otherwise be news, and set a thread's labels
      // back to what they were.
      const delivery = `gh:${hmac('id', body).slice(0, 32)}`
      const repo = payload.repository?.full_name as string | undefined
      if (!repo) return []
      const self = options.bot !== undefined && payload.sender?.login === options.bot
      const author = String(payload.sender?.login ?? 'unknown')
      const item = payload.issue ?? payload.pull_request
      const isPull = payload.pull_request !== undefined || payload.issue?.pull_request !== undefined
      const place = `${repo}|${isPull ? 'pulls' : 'issues'}`
      const thread = item ? `${repo}#${item.number}` : ''
      const base = { id: delivery, author, place, self }
      if ((kind === 'issues' || kind === 'pull_request') && payload.action === 'opened') {
        return [{ ...base, kind: 'root', thread, external: thread, text: `${item.title}\n\n${item.body ?? ''}`.trim(), labels: { kind: isPull ? 'pr' : 'issue', state: 'open', ref: thread, ...filing(item).labels } }]
      }
      // A comment or review on an issue the board never saw (opened before sync, or while the board was
      // down) carries the issue, so its thread can start from it. A board that has the thread ignores it.
      const withRoot = (events: Inbound[]): Inbound[] => {
        if (!item) return events
        const { author: opener, text, labels } = rootOf(repo, item, isPull, '')
        return events.map((event) => ({ ...event, parent: { author: opener, text: text ?? '', labels: labels ?? {} } }))
      }
      // A label or an assignee put on or taken off. The thread is filed as the item is now, and one the board
      // never saw starts from it.
      if ((kind === 'issues' || kind === 'pull_request') && ['labeled', 'unlabeled', 'assigned', 'unassigned'].includes(payload.action)) {
        return withRoot([{ ...base, kind: 'labels', thread, external: delivery, ...filing(item) }])
      }
      if ((kind === 'issues' || kind === 'pull_request') && (payload.action === 'closed' || payload.action === 'reopened')) {
        return [{ ...base, kind: 'labels', thread, external: `${delivery}`, labels: { state: payload.action === 'reopened' ? 'open' : item.merged ? 'merged' : 'closed' } }]
      }
      if (kind === 'issue_comment' && payload.action === 'edited') return [{ ...base, kind: 'edit', thread, external: `comment:${payload.comment.id}`, text: String(payload.comment.body ?? '') }]
      if (kind === 'issue_comment' && payload.action === 'deleted') return [{ ...base, kind: 'delete', thread, external: `comment:${payload.comment.id}` }]
      if ((kind === 'issues' || kind === 'pull_request') && payload.action === 'edited') return [{ ...base, kind: 'edit', thread, external: thread, text: `${item.title}\n\n${item.body ?? ''}`.trim() }]
      if (kind === 'issue_comment' && payload.action === 'created') {
        return withRoot([{ ...base, kind: 'reply', thread, external: `comment:${payload.comment.id}`, text: String(payload.comment.body ?? '') }])
      }
      if (kind === 'pull_request_review' && payload.action === 'submitted') {
        const out: Inbound[] = [{ ...base, kind: 'labels', thread, external: delivery, labels: { review: String(payload.review.state).toLowerCase() } }]
        if (payload.review.body) out.push({ ...base, id: `${delivery}:body`, kind: 'reply', thread, external: `review:${payload.review.id}`, text: String(payload.review.body) })
        return withRoot(out)
      }
      if (kind === 'workflow_run' && payload.action === 'completed') {
        return ((payload.workflow_run.pull_requests ?? []) as { number: number }[]).map((pull, index) => ({
          ...base,
          id: `${delivery}:${index}`,
          place: `${repo}|pulls`,
          kind: 'labels' as const,
          thread: `${repo}#${pull.number}`,
          external: `${delivery}:${index}`,
          labels: { [`ci.${slug(String(payload.workflow_run.name ?? 'run'))}`]: String(payload.workflow_run.conclusion ?? 'unknown') },
        }))
      }
      return []
    },
    channelFor(place) {
      const { kind, to } = mapping(place)
      const channel = typeof to === 'string' ? to : to?.[kind]
      return channel ? channelPath(channel) : null
    },
    placeFor(channel) {
      for (const [repo, to] of Object.entries(options.repos)) if (typeof to === 'object' && to.mirror === true && to.issues === channel) return `${repo}|issues`
      return null
    },
    async update(external, text, place, fetcher) {
      if (!external.startsWith('comment:')) return
      const repo = place.split('|')[0]!
      await send(fetcher, `${api}/repos/${repo}/issues/comments/${external.slice(8)}`, { method: 'PATCH', headers: { authorization: await bearer(repo, fetcher), accept: 'application/vnd.github+json', 'content-type': 'application/json', 'user-agent': 'muster' }, body: JSON.stringify({ body: text }) })
    },
    async remove(external, place, fetcher) {
      if (!external.startsWith('comment:')) return
      const repo = place.split('|')[0]!
      await fetcher(`${api}/repos/${repo}/issues/comments/${external.slice(8)}`, { method: 'DELETE', headers: { authorization: await bearer(repo, fetcher), accept: 'application/vnd.github+json', 'user-agent': 'muster' } })
    },
    async catchUp(since, fetcher) {
      if (!options.token && !app) return []
      const out: Inbound[] = []
      const cuts: { resume: string; skipped?: string }[] = []
      const when = (list: any[]) => list.map((each) => Date.parse(String(each.updated_at)))
      /**
       * A list oldest change first, up to the page cap. Each page after the first is asked for from the newest change
       * read so far, not by its number: something changed during the read moves to the end, not past a page already
       * read. Only a whole page changed in the same second goes by number, and that may run a few pages past the cap.
       */
      const read = async (repo: string, path: string) => {
        const headers = { authorization: await bearer(repo, fetcher), accept: 'application/vnd.github+json', 'user-agent': 'muster' }
        const out: any[] = []
        let from = since
        let page = 1
        for (let asked = 1; asked <= GITHUB_CATCHUP_PAGES + CATCHUP_EXTRA_PAGES; asked++) {
          if (asked > GITHUB_CATCHUP_PAGES && page === 1) break
          const got = (await send(fetcher, `${api}/repos/${repo}/${path}since=${encodeURIComponent(from)}&sort=updated&direction=asc&per_page=100&page=${page}`, { headers })) as any[]
          // Not a list is not "nothing changed": refused, the next catch-up asks from the same point.
          if (!Array.isArray(got)) throw new Failure('platform_refused', 'GitHub did not answer with a list.')
          out.push(...got)
          if (got.length < 100) return out
          const newest = newestOf(when(got))
          if (!Number.isFinite(newest)) throw new Failure('platform_refused', 'GitHub listed changes without when they were made.')
          if (newest > Date.parse(from)) {
            from = new Date(newest).toISOString()
            page = 1
          } else page++
        }
        cuts.push(cutShort(when(out), since, true, 1000))
        return out
      }
      for (const repo of Object.keys(options.repos)) {
        // Issues and pull requests first, so a comment on one opened while the board was down lands in its thread.
        const items = await read(repo, 'issues?state=all&')
        const parents = new Map<string, Inbound['parent']>()
        for (const item of items) {
          const isPull = item.pull_request !== undefined
          const root = rootOf(repo, item, isPull, `catchup:issue:${repo}#${item.number}`)
          out.push(root)
          parents.set(String(item.number), { author: root.author, text: root.text ?? '', labels: root.labels ?? {} })
          // Its state now, and what it is filed under: a close, a merge or a label missed while down. Importing it
          // on a thread that already says so changes nothing.
          // The list doesn't say who closed, merged or labelled it, so it is put down to the sync, not to whoever opened it.
          const filedNow = filing(item)
          out.push({ ...root, author: '', self: false, ...(item.updated_at ? { at: String(item.updated_at) } : {}), id: `catchup:state:${repo}#${item.number}:${item.updated_at ?? ''}`, kind: 'labels', external: `catchup:state:${repo}#${item.number}:${item.updated_at ?? ''}`, labels: { state: root.labels!.state!, ...filedNow.labels }, owns: filedNow.owns })
        }
        const comments = await read(repo, 'issues/comments?')
        for (const comment of comments) {
          const number = String(comment.issue_url ?? '').split('/').pop()
          const isPull = String(comment.html_url ?? '').includes('/pull/')
          const parent = parents.get(number ?? '')
          out.push({ id: `catchup:comment:${comment.id}`, author: String(comment.user?.login ?? 'unknown'), place: `${repo}|${isPull ? 'pulls' : 'issues'}`, self: options.bot !== undefined && comment.user?.login === options.bot, kind: 'reply', thread: `${repo}#${number}`, external: `comment:${comment.id}`, text: String(comment.body ?? ''), ...(parent ? { parent } : {}) })
        }
      }
      // Cut short, the next catch-up starts where the list read least far got to; what is read again is known already.
      return cuts.length ? { events: out, ...soonest(cuts) } : out
    },
    mirrors(place) {
      const { to } = mapping(place)
      return typeof to === 'object' && to.mirror === true && (options.token !== undefined || app !== undefined)
    },
    async deliver(message, target, fetcher, _read, marker) {
      // The marker is an HTML comment: GitHub shows nothing of it, and a later try finds it in the body.
      const marked = (text: string) => (marker ? `${text}\n\n${githubMarker(marker)}` : text)
      if (target.threadExternal === null) {
        // A thread started on the board opens an issue: its first line is the title.
        const repo = target.place.split('|')[0]!
        const headers = await headersFor(repo, fetcher)
        const [title, ...rest] = message.text.split('\n')
        const made = await send(fetcher, `${api}/repos/${repo}/issues`, { method: 'POST', headers, body: JSON.stringify({ title: title!.slice(0, 250), body: marked(named(message, rest.join('\n').trim())) }) })
        return openedIssue(repo, made.number)
      }
      const [repo, number] = target.threadExternal.split('#') as [string, string]
      const made = await send(fetcher, `${api}/repos/${repo}/issues/${number}/comments`, {
        method: 'POST',
        headers: await headersFor(repo, fetcher),
        body: JSON.stringify({ body: marked(named(message, message.text)) }),
      })
      return { external: `comment:${made.id}` }
    },
    async find(marker, message, target, fetcher) {
      // What changed since a little before the message was written: a try is never older than that.
      const since = new Date(Date.parse(message.at) - 600_000).toISOString()
      // Only what the board's own identity wrote counts, the earliest first: someone who copied the marker into a
      // post of theirs can't make the board take it for its own.
      // With no `bot` and no App, the board can't tell its own posts from anyone's: it looks for nothing, and says
      // the send is unconfirmed rather than take someone else's post for it.
      if (options.bot === undefined && app === undefined) throw new Failure('unconfirmed', 'The sync names no bot, so the board cannot tell its own posts on GitHub.')
      const mine = (item: any) => (options.bot !== undefined && item?.user?.login === options.bot) || (app !== undefined && String(item?.performed_via_github_app?.id ?? '') === app.id)
      const has = (item: any) => typeof item?.body === 'string' && item.body.includes(githubMarker(marker)) && mine(item)
      if (target.threadExternal === null) {
        const repo = target.place.split('|')[0]!
        // The newest first, so a busy repo can't push it off the page; of those that match, the one made first.
        const issues = await send(fetcher, `${api}/repos/${repo}/issues?state=all&sort=created&direction=desc&per_page=100&since=${since}`, { headers: await headersFor(repo, fetcher) })
        const made = Array.isArray(issues) ? issues.filter(has).sort((a: any, b: any) => Number(a.number) - Number(b.number))[0] : undefined
        return made ? openedIssue(repo, made.number) : null
      }
      const [repo, number] = target.threadExternal.split('#') as [string, string]
      const comments = await send(fetcher, `${api}/repos/${repo}/issues/${number}/comments?per_page=100&since=${since}`, { headers: await headersFor(repo, fetcher) })
      const made = Array.isArray(comments) ? comments.find(has) : undefined
      return made ? { external: `comment:${made.id}` } : null
    },
  }
}
