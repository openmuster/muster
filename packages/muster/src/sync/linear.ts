import { Failure, misuse } from '../failure.ts'
import { channelPath } from '../model.ts'
import { fetchFile, noteOut, refused, withLines } from './files.ts'
import { declared, type Resolved, type Secret, type SyncOptions } from './declare.ts'
import { SEND_MS, type Inbound, type Provider, type Remote, type WorkingStep } from './types.ts'
import { hmac, same, bad, slug, CONTROL, filedUnder, send, soonest, newestOf, cutShort, CATCHUP_EXTRA_PAGES, APP_TOKEN_MARGIN_MS } from './provider-util.ts'

/** Catch-up reads at most this many pages of each list, of this many each: Linear limits requests and their cost. */
const LINEAR_CATCHUP_PAGES = 10
const LINEAR_CATCHUP_PAGE = 50

export type LinearOptions = SyncOptions & {
  /**
   * An OAuth application's client ID, with `clientSecret`: the sync then asks Linear for the app's own token
   * (the client-credentials grant, turned on for the app in Linear), so what it sends is written by the app
   * and not by whoever owns `token`, and no `token` is needed. `env('NAME')`.
   */
  clientId?: Secret
  /** The application's client secret. `env('NAME')`. */
  clientSecret?: Secret
  /** What the app's token may do. Changing it ends the app's earlier tokens in the workspace. */
  scopes?: readonly string[]
  /** The clock the app's token is kept by. */
  now?: () => number
  /**
   * With an app (`clientId`): an issue being worked on shows the app's agent session on it, working, in place of
   * a progress message. Needs webhooks with "Agent session events" turned on for the application in Linear.
   */
  agent?: boolean
  /**
   * The signing secret of the application's own webhook, which Linear needs set before it allows agent sessions.
   * What it sends is checked with this and answered; nothing in it is imported. `env('NAME')`.
   */
  appSecret?: Secret
  /** The app's own user ID, so its comments aren't imported back. */
  bot?: string
  /** A team key to a channel. Two-way unless `mirror: false`. */
  teams: Record<string, string | { channel: string; mirror?: boolean }>
  api?: string
}

/** Linear: issues and comments come in as threads, and board replies go back as comments. */
export const linear = (options: LinearOptions): Provider => {
  if ((options.clientId === undefined) !== (options.clientSecret === undefined)) throw misuse('invalid_sync', 'A linear sync needs "clientId" and "clientSecret" together: the OAuth application\'s own.')
  return declared('linear', options, linearWith, ['clientId', 'clientSecret', 'appSecret'])
}

/** How often Linear is told an issue is still being worked on: a session with nothing new for 30 minutes goes stale. */
const LINEAR_WORKING_TTL_MS = 25 * 60_000

/**
 * What an app's token may do unless the module says: read what comes in, and write the comments and issues that go
 * back. Anything else that asks for a token for the same app asks with these: a token asked for with other scopes ends
 * the app's earlier ones, the sync's included.
 */
export const LINEAR_SCOPES = ['read', 'write'] as const

function linearWith(options: Resolved<LinearOptions>): Provider {
  const team = (place: string) => options.teams[place]
  const api = options.api ?? 'https://api.linear.app/graphql'
  const app = options.clientId !== undefined && options.clientSecret !== undefined ? { id: options.clientId, secret: options.clientSecret } : undefined
  /**
   * The app's own user in the workspace, once Linear has said who it is. What an agent session says as it ends
   * is a comment by that user, which the board has no ID for: so with sessions on, a comment by it isn't brought in.
   */
  let appUser: string | undefined
  const own = (author: string) => (options.bot !== undefined && author === options.bot) || (appUser !== undefined && author === appUser)
  /** Whether the sync has something to send and read with: a token, or an app to ask for one. */
  const signed = options.token !== undefined || app !== undefined
  /**
   * The app's own token: asked for once, kept until it is about to run out (thirty days, and Linear gives no
   * refresh token, so the next one is asked for the same way), and asked for again after one Linear refused.
   */
  let appToken: Promise<{ token: string; until: number }> | undefined
  const askToken = (fetcher: typeof fetch) => {
    const now = (options.now ?? Date.now)()
    const asked = send(fetcher, new URL('/oauth/token', api).href, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', scope: (options.scopes ?? LINEAR_SCOPES).join(','), client_id: app!.id, client_secret: app!.secret }).toString(),
    }).then((answer) => {
      if (typeof answer?.access_token !== 'string' || !answer.access_token) throw new Failure('platform_refused', `Linear made no token for the app${typeof answer?.error_description === 'string' ? `: ${answer.error_description.slice(0, 200)}` : ''}.`)
      return { token: answer.access_token as string, until: now + (Number(answer.expires_in) || 0) * 1000 }
    })
    appToken = asked
    asked.catch(() => appToken === asked && (appToken = undefined))
    return asked
  }
  /**
   * What an issue is filed under, as the webhook says it: its labels, its assignee, its priority and its
   * project. Linear leaves an empty assignee or project out rather than sending `null`, so one that is
   * missing with no ID either is empty, and one named by its ID alone is left as it was. Its labels are
   * the whole list when the payload has one, and none when it lists no label IDs.
   *
   * How a payload is read here, and the profile-handle pattern, follow `propertiesOf` and `handleOf` in
   * @vercel/board's `sync/linear.ts` (Apache-2.0, Copyright Vercel, Inc.).
   */
  const filing = (data: Record<string, any>): Required<Pick<Inbound, 'labels' | 'unset' | 'owns'>> => {
    const labels: Record<string, string> = {}
    const unset: string[] = []
    const owns: string[] = []
    const tags = Array.isArray(data.labels) ? data.labels.map((each: any) => each?.name) : Array.isArray(data.labelIds) && data.labelIds.length === 0 ? [] : null
    if (tags) owns.push('tag.')
    // A person's handle is the end of their profile URL; the name they show is the next best.
    const handle = data.assignee ? (/\/profiles\/([^/?#]+)/.exec(String(data.assignee.url ?? ''))?.[1] ?? data.assignee.displayName ?? data.assignee.name) : null
    if (data.assignee || !data.assigneeId) owns.push('assignee.')
    Object.assign(labels, filedUnder(tags ?? [], handle ? [handle] : []))
    const priority = ['', 'urgent', 'high', 'medium', 'low'][Number(data.priority)]
    if (priority) labels.priority = priority
    else if (data.priority === 0) unset.push('priority')
    const project = typeof data.project?.name === 'string' ? data.project.name.replace(CONTROL, ' ').trim().toLowerCase().slice(0, 256) : ''
    if (project) labels.project = project
    else if (!data.project && !data.projectId) unset.push('project')
    return { labels, unset, owns }
  }
  /** An issue as the API lists it, in the shape its webhook has: its labels are a list there, not a page of one. */
  const listed = (issue: Record<string, any>) => (Array.isArray(issue.labels?.nodes) ? { ...issue, labels: issue.labels.nodes } : issue)
  let organization: Promise<string> | undefined
  // The app's token when there is an app. Or else `token`: a personal API key goes as it is, an OAuth token is a bearer token.
  const authorization = async (fetcher: typeof fetch) => {
    if (app) {
      const held = appToken
      let got = await (held ?? askToken(fetcher))
      if (got.until - (options.now ?? Date.now)() < APP_TOKEN_MARGIN_MS) got = await (appToken === held || !appToken ? askToken(fetcher) : appToken)
      return `Bearer ${got.token}`
    }
    const token = options.token!
    return token.startsWith('lin_api_') || /^bearer /i.test(token) ? token : `Bearer ${token}`
  }
  /** Files uploaded to Linear, as the markdown links its text carries. Links anywhere else are only text. */
  const uploads = (text: unknown): Remote[] | undefined => {
    const found = [...String(text ?? '').matchAll(/!?\[([^\]\n]*)\]\((https:\/\/uploads\.linear\.app\/[^\s)]+)\)/g)].map((match) => ({ url: match[2]!, name: match[1] || match[2]!.split('/').pop()! }))
    const once = found.filter((file, index) => found.findIndex((other) => other.url === file.url) === index)
    return once.length ? once : undefined
  }
  /** A new issue's thread, as `deliver` makes it, from what Linear says of it. */
  const linearIssue = (created: Record<string, any>) => {
    const labels: Record<string, string> = { kind: 'issue', ...(created.identifier ? { ref: String(created.identifier) } : {}), ...(created.state?.name ? { state: slug(String(created.state.name)) } : {}) }
    return { external: `issue:${created.id}`, thread: `issue:${created.id}`, labels }
  }
  const postAs = async (query: string, variables: unknown, fetcher: typeof fetch) => {
    const ask = async () => send(fetcher, api, { method: 'POST', headers: { authorization: await authorization(fetcher), 'content-type': 'application/json' }, body: JSON.stringify({ query, variables }) })
    try {
      return await ask()
    } catch (error) {
      // The app's token was ended early (its secret rotated, its scopes changed): a new one, and once more.
      if (!app || !(error instanceof Failure) || error.reason !== 'platform_401') throw error
      appToken = undefined
      return ask()
    }
  }
  /** An issue as a thread's first message, as its webhook would have brought it, in the state it is in now. */
  const rootOf = (issue: Record<string, any>, id: string): Inbound => {
    const thread = `issue:${issue.id}`
    const author = String(issue.creator?.id ?? 'unknown')
    return {
      id,
      author,
      place: String(issue.team?.key ?? ''),
      self: own(author),
      kind: 'root',
      thread,
      external: thread,
      text: `${issue.title ?? ''}\n\n${issue.description ?? ''}`.trim(),
      labels: { kind: 'issue', ref: String(issue.identifier ?? ''), ...(issue.state?.name ? { state: slug(String(issue.state.name)) } : {}), ...filing(listed(issue)).labels },
      ...(uploads(issue.description) ? { files: uploads(issue.description)! } : {}),
    }
  }
  return {
    type: 'linear',
    verify({ headers, body }) {
      const signature = headers['linear-signature'] ?? ''
      // The workspace's webhook, or the application's own, each signed with its own secret.
      if (!same(signature, hmac(options.secret, body)) && !(options.appSecret !== undefined && same(signature, hmac(options.appSecret, body)))) throw bad()
    },
    ...(options.agent && app
      ? {
          workingTtl: LINEAR_WORKING_TTL_MS,
          /**
           * The app's agent session on the issue: opened when work starts, told what the work says as a note
           * that the next one replaces, so it stays shown as working, and ended with the work's last words as
           * its response. A session that ended is the one a later round goes on in. What Linear gave is kept:
           * the session, and who the app is there.
           */
          async working(target: { place: string; threadExternal: string }, step: WorkingStep, now: { text: string; state: unknown }, fetcher: typeof fetch) {
            const kept = (now.state ?? {}) as { session?: string; user?: string }
            if (typeof kept.user === 'string') appUser = kept.user
            if (appUser === undefined) {
              const who = (await postAs('{ viewer { id } }', undefined, fetcher))?.data?.viewer?.id
              if (typeof who === 'string' && who) appUser = who
            }
            const said = async (session: string) => {
              const input = { agentSessionId: session, content: { type: step === 'end' ? 'response' : 'thought', body: now.text }, ...(step === 'end' ? {} : { ephemeral: true }) }
              const made = await postAs('mutation($input: AgentActivityCreateInput!) { agentActivityCreate(input: $input) { success } }', { input }, fetcher)
              return made?.data?.agentActivityCreate?.success === true
            }
            const state = (session?: string) => ({ ...(session ? { session } : {}), ...(appUser ? { user: appUser } : {}) })
            let session = typeof kept.session === 'string' ? kept.session : undefined
            if (session && (await said(session))) return state(session)
            // No session to end. One Linear no longer takes a note for is replaced only when work starts: a note
            // it refused in the middle of a run is tried again, not answered with a second thread on the issue.
            if (step === 'end' && !session) return state()
            if (session && step !== 'start') throw new Failure('platform_refused', "Linear did not take the session's activity.")
            const opened = await postAs('mutation($input: AgentSessionCreateOnIssue!) { agentSessionCreateOnIssue(input: $input) { success agentSession { id } } }', { input: { issueId: target.threadExternal.replace(/^issue:/, '') } }, fetcher)
            session = opened?.data?.agentSessionCreateOnIssue?.agentSession?.id
            if (typeof session !== 'string' || !session) {
              const why = opened?.errors?.[0]?.extensions?.userPresentableMessage ?? opened?.errors?.[0]?.message
              throw new Failure('platform_refused', `Linear opened no agent session${typeof why === 'string' ? `: ${why.slice(0, 200)}` : '.'}`)
            }
            if (!(await said(session))) throw new Failure('platform_refused', "Linear did not take the session's activity.")
            return state(session)
          },
        }
      : {}),
    parse({ headers, body }) {
      // Only what the workspace's own webhook signed is brought in. The application's webhook is checked and
      // answered, and no more: an application can be installed elsewhere, and what it sends about another
      // workspace's issues and comments must never land on this board.
      if (!same(headers['linear-signature'] ?? '', hmac(options.secret, body))) return []
      const payload = JSON.parse(body) as Record<string, any>
      const data = payload.data ?? {}
      // Known by what Linear signed, as a GitHub delivery is: the `linear-delivery` header isn't signed, so an
      // old body sent again under a new one would otherwise be news, and set a thread's state back.
      const delivery = `lin:${hmac('id', body).slice(0, 32)}`
      const author = String(data.userId ?? data.user?.id ?? payload.actor?.id ?? 'unknown')
      const self = own(author)
      // When Linear says the issue or comment changed, not when it sent this: a retry is sent later, of the same change.
      const updated = typeof data.updatedAt === 'string' ? { updated: data.updatedAt } : {}
      if (payload.type === 'Issue' && payload.action === 'create') {
        const thread = `issue:${data.id}`
        return [{ id: delivery, author: String(data.creatorId ?? author), place: String(data.team?.key ?? ''), self, kind: 'root', thread, external: thread, text: `${data.title}\n\n${data.description ?? ''}`.trim(), labels: { kind: 'issue', ref: String(data.identifier ?? ''), ...(data.state?.name ? { state: slug(String(data.state.name)) } : {}), ...filing(data).labels }, ...(uploads(data.description) ? { files: uploads(data.description)! } : {}) }]
      }
      if (payload.type === 'Issue' && payload.action === 'update') {
        const filed = filing(data)
        // An update carries the whole issue, so one the board never saw (made before sync was set up) starts its
        // thread from it, as catching up would: by whoever opened it, filed as it is now. A board that has it ignores
        // this. Its description's uploads stay links: the update's own event would otherwise wait for them.
        const opener = typeof data.title === 'string' ? rootOf({ ...data, creator: data.creator ?? (data.creatorId ? { id: data.creatorId } : undefined) }, '') : null
        const parent = opener ? { parent: { author: opener.author, text: opener.text ?? '', labels: opener.labels ?? {} } } : {}
        const labelled = { id: delivery, author, place: String(data.team?.key ?? ''), self, kind: 'labels' as const, thread: `issue:${data.id}`, external: delivery, ...filed, labels: { ...(data.state?.name ? { state: slug(String(data.state.name)) } : {}), ...filed.labels }, ...parent, ...updated }
        // Linear names the fields an update changed in `updatedFrom`. A new title or description is the thread's
        // first message, edited, as an edited GitHub issue's is.
        const from = (payload.updatedFrom ?? {}) as Record<string, unknown>
        const rewritten = typeof data.title === 'string' && ('title' in from || 'description' in from)
        if (!rewritten) return [labelled]
        return [labelled, { id: `${delivery}:text`, author, place: labelled.place, self, kind: 'edit' as const, thread: `issue:${data.id}`, external: `issue:${data.id}`, text: `${data.title}\n\n${data.description ?? ''}`.trim(), ...updated }]
      }
      if (payload.type === 'Comment' && (payload.action === 'update' || payload.action === 'remove')) {
        return [{ id: delivery, author, place: String(data.issue?.team?.key ?? data.team?.key ?? ''), self, kind: payload.action === 'remove' ? 'delete' : 'edit', thread: `issue:${data.issueId ?? data.issue?.id}`, external: `comment:${data.id}`, ...(payload.action === 'update' ? { text: String(data.body ?? ''), ...updated } : {}) }]
      }
      if (payload.type === 'Comment' && payload.action === 'create') {
        // A comment on an issue the board never saw carries the issue's title, not its description or who opened it:
        // its thread starts from the title, put down to the sync, and the comment lands as its first reply.
        const issue = data.issue
        const parent = typeof issue?.title === 'string' ? { parent: { author: '', text: issue.title.trim(), labels: { kind: 'issue', ...(issue.identifier ? { ref: String(issue.identifier) } : {}) } } } : {}
        return [{ id: delivery, author, place: String(data.issue?.team?.key ?? data.team?.key ?? ''), self, kind: 'reply', thread: `issue:${data.issueId ?? data.issue?.id}`, external: `comment:${data.id}`, text: String(data.body ?? ''), ...(uploads(data.body) ? { files: uploads(data.body)! } : {}), ...parent, ...updated }]
      }
      return []
    },
    channelFor(place) {
      const to = team(place)
      const channel = typeof to === 'string' ? to : to?.channel
      return channel ? channelPath(channel) : null
    },
    placeFor(channel) {
      for (const [key, to] of Object.entries(options.teams)) if ((typeof to === 'string' ? to : to.channel) === channel) return key
      return null
    },
    mirrors(place) {
      const to = team(place)
      return signed && to !== undefined && !(typeof to === 'object' && to.mirror === false)
    },
    async download(file, fetcher, limit) {
      if (!signed) throw refused('no token to fetch it with')
      // Linear lists no uploads for a comment, so a link is all there is, and anyone who can comment writes it. The
      // key fetches only what its own workspace holds: the first part of an upload's path is the workspace's ID.
      organization ??= postAs('{ organization { id } }', undefined, fetcher).then((answer) => {
        const id = answer?.data?.organization?.id
        if (typeof id !== 'string' || !id) throw new Failure('platform_refused', 'Linear did not say which workspace the key is for.')
        return id
      })
      const workspace = await organization.catch((error) => {
        organization = undefined
        throw error
      })
      const path = URL.canParse(file.url) ? new URL(file.url).pathname.split('/')[1] : undefined
      if (path !== workspace) throw refused("not an upload of this board's Linear workspace")
      return fetchFile(fetcher, file.url, { hosts: ['uploads.linear.app'], headers: { authorization: await authorization(fetcher) }, limit })
    },
    async catchUp(since, fetcher) {
      if (!signed) return []
      const keys = Object.keys(options.teams)
      if (keys.length === 0) return []
      const refused = (field: string, answer: any) => new Failure('platform_refused', `Linear did not list ${field}: ${String(answer?.errors?.[0]?.message ?? 'no data').slice(0, 200)}`)
      /**
       * Reads a list oldest change first, up to the page cap. A call that fails throws, and the board asks again
       * from the same point. Issues sort that way; comments can't be sorted, and Linear lists them newest first,
       * so they are read from the end backwards. Cut short, it says where the next catch-up starts: the newest
       * change it read, less a millisecond, so one made in that same millisecond is read again, not skipped.
       */
      const read = async (field: 'issues' | 'comments', nodes: string, filter: Record<string, unknown>): Promise<{ nodes: Record<string, any>[]; cut?: { resume: string; skipped?: string } }> => {
        const type = field === 'issues' ? 'IssueFilter' : 'CommentFilter'
        const list = async (variables: Record<string, unknown>, args: string, page: string) => {
          const answer = await postAs(`query($filter: ${type}, $cursor: String) { ${field}(filter: $filter, ${args}) { nodes { ${nodes} } pageInfo { ${page} } } }`, variables, fetcher)
          const got = answer?.data?.[field]
          // Linear can answer 200 with errors and no data, a rate limit among them: that is a failure, not "nothing changed".
          if (!got || !Array.isArray(got.nodes)) throw refused(field, answer)
          return got
        }
        const out: Record<string, any>[] = []
        let cursor: string | null = null
        let more = false
        const when = (list: Record<string, any>[]) => list.map((node) => Date.parse(String(node.updatedAt)))
        const from = Date.parse((filter.updatedAt as { gt: string }).gt)
        // Past the cap, on only while all of it changed in the same millisecond, so the next start couldn't move on.
        for (let page = 0; page < LINEAR_CATCHUP_PAGES + CATCHUP_EXTRA_PAGES; page++) {
          if (page >= LINEAR_CATCHUP_PAGES && newestOf(when(out)) - 1 > from) break
          const got: any =
            field === 'issues'
              ? await list({ filter, cursor }, `first: ${LINEAR_CATCHUP_PAGE}, after: $cursor, sort: [{ updatedAt: { order: Ascending } }]`, 'hasNextPage endCursor')
              : await list({ filter, cursor }, `last: ${LINEAR_CATCHUP_PAGE}, before: $cursor, orderBy: updatedAt`, 'hasPreviousPage startCursor')
          out.push(...got.nodes)
          const next = field === 'issues' ? [got.pageInfo?.hasNextPage, got.pageInfo?.endCursor] : [got.pageInfo?.hasPreviousPage, got.pageInfo?.startCursor]
          more = Boolean(next[0] && next[1])
          if (!more) break
          cursor = String(next[1])
        }
        if (!more || out.length === 0) return { nodes: out }
        const times = out.map((node) => Date.parse(String(node.updatedAt))).filter((time) => !Number.isNaN(time))
        if (times.length !== out.length) throw new Failure('platform_refused', `Linear listed ${field} without when they changed.`)
        // What was read must be the oldest changes: if anything older is left, the order isn't what this read assumed,
        // and moving on would skip it. Refused, the next start asks again from the same point.
        const older = await list({ filter: { ...filter, updatedAt: { gt: (filter.updatedAt as { gt: string }).gt, lt: new Date(Math.min(...times)).toISOString() } }, cursor: null }, 'first: 1', 'hasNextPage')
        if (older.nodes.length > 0) throw new Failure('platform_refused', `Linear did not list ${field} oldest first.`)
        return { nodes: out, cut: cutShort(times, (filter.updatedAt as { gt: string }).gt, false, 0) }
      }
      const issueFields = 'id identifier title description creator { id } team { key } state { name } priority assignee { id name displayName url } project { name } labels { nodes { name } } updatedAt'
      const changed = { updatedAt: { gt: since } }
      const issues = await read('issues', issueFields, { ...changed, team: { key: { in: keys } } })
      const comments = await read('comments', `id body updatedAt user { id } issue { ${issueFields} }`, { ...changed, issue: { team: { key: { in: keys } } } })
      const out: Inbound[] = []
      // Issues first, so a comment on one opened while the board was down lands in its thread.
      for (const issue of issues.nodes) {
        const root = rootOf(issue, `catchup:issue:${issue.id}`)
        out.push(root)
        // Its state now, and what it is filed under: a move or a label missed while down. Importing it on a thread
        // that already says so changes nothing. Linear doesn't say here who moved it, so it is put down to the sync, not to whoever opened the issue.
        if (root.labels?.state) {
          const filedNow = filing(listed(issue))
          out.push({ ...root, id: `catchup:state:${issue.id}:${issue.updatedAt ?? ''}`, author: '', self: false, ...(issue.updatedAt ? { at: String(issue.updatedAt), updated: String(issue.updatedAt) } : {}), kind: 'labels', external: `catchup:state:${issue.id}:${issue.updatedAt ?? ''}`, ...filedNow, labels: { state: root.labels.state, ...filedNow.labels } })
        }
      }
      for (const comment of comments.nodes) {
        if (!comment.issue?.id) continue
        // Each carries its issue: catch-up rows arrive together, and a comment may be imported before its issue's root.
        const { author, text, labels, place } = rootOf(comment.issue, '')
        const by = String(comment.user?.id ?? 'unknown')
        out.push({ id: `catchup:comment:${comment.id}`, author: by, place, self: own(by), kind: 'reply', thread: `issue:${comment.issue.id}`, external: `comment:${comment.id}`, text: String(comment.body ?? ''), parent: { author, text: text ?? '', labels: labels ?? {} }, ...(uploads(comment.body) ? { files: uploads(comment.body)! } : {}), ...(comment.updatedAt ? { updated: String(comment.updatedAt) } : {}) })
      }
      // Cut short, the next catch-up starts where the list read least far got to; what both read again is known already.
      const cuts = [issues.cut, comments.cut].filter((cut) => cut !== undefined)
      return cuts.length ? { events: out, ...soonest(cuts) } : out
    },
    async deliver(message, target, fetcher, read, marker) {
      const post = (query: string, variables: unknown) => postAs(query, variables, fetcher)
      // Each file is uploaded to Linear's storage first, then linked from the text. The upload URL is signed by
      // Linear and gets only the headers Linear gave for it, never the token.
      const lines: string[] = []
      for (const file of message.attachments) {
        const bytes = await read(file.id)
        if (!bytes) {
          lines.push(noteOut(file.name, 'the board no longer has it'))
          continue
        }
        try {
          const made = await post('mutation($type: String!, $name: String!, $size: Int!) { fileUpload(contentType: $type, filename: $name, size: $size) { success uploadFile { uploadUrl assetUrl headers { key value } } } }', { type: file.type, name: file.name, size: bytes.length })
          const upload = made?.data?.fileUpload?.uploadFile
          // The bytes go only to Linear's storage, with only the storage's own headers from Linear's answer.
          const to = URL.canParse(String(upload?.uploadUrl)) ? new URL(String(upload.uploadUrl)) : null
          if (!to || to.protocol !== 'https:' || to.hostname !== 'storage.googleapis.com' || to.port !== '' || to.username !== '' || !String(upload.assetUrl).startsWith('https://uploads.linear.app/')) throw new Failure('platform_refused', 'Linear gave no upload URL.')
          const headers: Record<string, string> = { 'content-type': file.type, 'cache-control': 'public, max-age=31536000' }
          for (const { key, value } of upload.headers ?? []) if (/^(x-goog-[a-z0-9-]+|content-disposition)$/i.test(String(key))) headers[String(key).toLowerCase()] = String(value)
          const put = await fetcher(to.href, { method: 'PUT', headers, body: new Uint8Array(bytes), redirect: 'manual', signal: AbortSignal.timeout(SEND_MS) })
          if (!put.ok) throw new Failure(`platform_${put.status}`, `Linear's storage answered ${put.status}.`)
          lines.push(`${file.type.startsWith('image/') ? '!' : ''}[${file.name.replace(/[[\]\n]/g, '_')}](${upload.assetUrl})`)
        } catch {
          lines.push(noteOut(file.name, 'Linear did not take it'))
        }
      }
      if (target.threadExternal === null) {
        const found = await post('query($key: String!) { teams(filter: { key: { eq: $key } }) { nodes { id } } }', { key: target.place })
        const teamId = found?.data?.teams?.nodes?.[0]?.id
        if (!teamId) throw new Failure('platform_refused', `Linear has no team "${target.place}".`)
        const [title, ...rest] = message.text.split('\n')
        // The marker is the issue's own ID, which Linear lets the caller choose: a later try asks for it by that.
        const made = await post('mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id identifier state { name } } } }', { input: { teamId, title: title!.slice(0, 250), description: withLines(rest.join('\n').trim(), lines), ...(marker ? { id: marker } : {}) } })
        const created = made?.data?.issueCreate?.issue
        if (!created?.id) throw new Failure('platform_refused', 'Linear did not make the issue.')
        return linearIssue(created)
      }
      const made = await post('mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success comment { id } } }', { input: { issueId: target.threadExternal!.replace(/^issue:/, ''), body: withLines(message.text, lines), ...(marker ? { id: marker } : {}) } })
      const id = made?.data?.commentCreate?.comment?.id
      if (!id) throw new Failure('platform_refused', 'Linear did not make the comment.')
      return { external: `comment:${id}` }
    },
    async find(marker, _message, target, fetcher) {
      // With no `bot`, and no app user learned yet, the board can't tell its own posts on Linear from anyone's.
      if (options.bot === undefined && appUser === undefined) throw new Failure('unconfirmed', 'The sync names no bot, so the board cannot tell its own posts on Linear.')
      const root = target.threadExternal === null
      const got = await postAs(root ? 'query($id: String!) { issue(id: $id) { id identifier state { name } creator { id } } }' : 'query($id: String!) { comment(id: $id) { id user { id } } }', { id: marker }, fetcher)
      const found = root ? got?.data?.issue : got?.data?.comment
      // An ID is taken once on Linear: one someone else took first is theirs, and this message never went.
      const author = root ? found?.creator?.id : found?.user?.id
      if (found?.id && author !== undefined && !own(String(author))) throw new Failure('platform_refused', 'Linear has the ID the board chose, on something it did not write.')
      if (found?.id) return root ? linearIssue(found) : { external: `comment:${found.id}` }
      // Linear answers a lookup of an ID it doesn't have with an error, not with null.
      if (Array.isArray(got?.errors) && got.errors.some((error: any) => /not found/i.test(String(error?.message ?? '')) || error?.extensions?.code === 'ENTITY_NOT_FOUND' || error?.extensions?.type === 'invalid input')) return null
      if (got?.data && (got.data.issue === null || got.data.comment === null)) return null
      throw new Failure('platform_refused', 'Linear did not say whether it has the message.')
    },
  }
}
