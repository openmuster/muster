import type { Board } from './handle.ts'

export type Check = { name: string; ok: boolean; detail?: string }

const reasonOf = async (run: Promise<unknown>): Promise<string> => {
  try {
    await run
  } catch (error) {
    return (error as { reason?: string }).reason ?? 'threw'
  }
  return 'did not fail'
}

/**
 * What any backend must do, checked through a handle, in a channel of its own. A backend that passes
 * behaves like a board to everything built on one. It writes real messages: point it at a scratch board.
 */
export async function conformance(team: Board): Promise<Check[]> {
  const out: Check[] = []
  const channel = `conformance/${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`
  const check = async (name: string, run: () => Promise<boolean | string>) => {
    try {
      const result = await run()
      out.push(result === true ? { name, ok: true } : { name, ok: false, detail: result === false ? 'the check failed' : result })
    } catch (error) {
      out.push({ name, ok: false, detail: String((error as Error).message ?? error) })
    }
  }
  const a = team.as('conformance-a')
  const b = team.as('conformance-b')

  let root = 0
  await check('a post is a thread root written by its caller', async () => {
    const message = await a.post({ channel, text: 'root' })
    root = message.id
    return message.re === null && message.thread === message.id && message.by.profile === 'conformance-a'
  })
  await check('a reply to a reply lands on the root', async () => {
    const first = await b.reply({ to: root, text: 'one' })
    const second = await a.reply({ to: first.id, text: 'two' })
    return second.re === root && second.replyTo === first.id
  })
  await check('a thread reads back in order', async () => (await team.readThread({ id: root })).replies.map((reply) => reply.text).join() === 'one,two')
  await check('an idempotency key posts once and refuses a different request', async () => {
    const first = await a.post({ channel, text: 'once', idempotencyKey: `k-${channel}` })
    const again = await a.post({ channel, text: 'once', idempotencyKey: `k-${channel}` })
    return first.id === again.id && (await reasonOf(a.post({ channel, text: 'other', idempotencyKey: `k-${channel}` }))) === 'idempotency_mismatch'
  })
  await check('reply --after refuses when something landed since', async () => (await reasonOf(a.reply({ to: root, text: 'late', after: root }))) === 'newer_message')
  await check('a conditional label has one winner', async () => {
    await a.label({ id: root, set: { owner: 'a' }, ifUnset: ['owner'] })
    return (await reasonOf(b.label({ id: root, set: { owner: 'b' }, ifUnset: ['owner'] }))) === 'label_conflict'
  })
  await check('the board keeps its own labels', async () => (await reasonOf(a.label({ id: root, set: { 'board.task': 'completed' } }))) === 'reserved_label')
  await check('an edit raises the revision and a stale one is refused', async () => {
    const edited = await a.edit({ id: root, text: 'root, edited', ifRevision: 1 })
    return edited.revision === 2 && (await reasonOf(a.edit({ id: root, text: 'x', ifRevision: 1 }))) === 'revision_conflict'
  })
  await check("a profile can't change another profile's message", async () => (await reasonOf(b.edit({ id: root, text: 'theirs' }))) === 'not_yours')
  await check('a cursor shows only what came after it', async () => {
    const { cursor } = await team.readChannel({ channel })
    if ((await team.readChannel({ channel, after: cursor })).threads.length !== 0) return 'something was newer than the cursor just read'
    await b.react({ id: root, emoji: 'eyes' })
    return (await team.readChannel({ channel, after: cursor })).threads.length === 1
  })
  await check('the feed resumes from its cursor with no gap or repeat', async () => {
    const start = await team.head()
    for (let i = 0; i < 5; i++) await a.post({ channel, text: `feed ${i}` })
    const seen: string[] = []
    let after = start
    for (;;) {
      const page = await team.events({ after, filter: { channel, types: ['message.posted'] }, limit: 2 })
      if (page.events.length === 0) break
      seen.push(...page.events.map((event) => String(event.data.text)))
      after = page.cursor
    }
    return seen.join() === 'feed 0,feed 1,feed 2,feed 3,feed 4' || `saw ${seen.join()}`
  })

  await check("pages back through a channel's threads by their older, each thread once", async () => {
    const pages = `${channel}/paging`
    for (let i = 0; i < 5; i++) await a.post({ channel: pages, text: `page ${i}` })
    const seen: string[] = []
    let before: number | undefined
    for (let reads = 0; reads < 10; reads++) {
      const page = await team.readChannel({ channel: pages, limit: 2, ...(before !== undefined ? { before } : {}) })
      seen.push(...page.threads.map((thread) => thread.message.text))
      if (page.older === null) break
      before = page.older
    }
    return (seen.length === 5 && new Set(seen).size === 5) || `saw ${seen.join()}`
  })
  await check('lists the channel it wrote in, under its parent', async () => (await team.channels({ under: 'conformance' })).channels.some((listed) => listed.path === channel))
  const word = `zq${Math.floor(Math.random() * 1e9).toString(36)}`
  let found = 0
  await check('finds a message by a word in it, in any case, within a channel', async () => {
    found = (await a.post({ channel, text: `the ${word.toUpperCase()} is here` })).id
    const hits = (await team.search({ text: word, channel })).messages.map((message) => message.id)
    const elsewhere = (await team.search({ text: word, channel: `${channel}/paging` })).messages.length
    return (hits.join() === `${found}` && elsewhere === 0) || `found ${hits.join()} here and ${elsewhere} elsewhere`
  })
  await check('a delete leaves a tombstone that search no longer finds', async () => {
    await a.remove({ id: found })
    const gone = (await team.readThread({ id: found })).message
    const hits = (await team.search({ text: word, channel })).messages.length
    return (gone.deleted && gone.text === '' && hits === 0) || `deleted ${gone.deleted}, text "${gone.text}", found ${hits}`
  })
  await check('a file reads back as it was stored, through the message that carries it', async () => {
    const bytes = Buffer.from(`conformance ${channel}\n`)
    const stored = await a.filePut({ name: 'conformance.txt', type: 'text/plain', data: bytes.toString('base64') })
    const carried = await a.post({ channel, text: 'a file', attachments: [stored] })
    const got = await team.fileGet({ message: carried.id, id: stored.id })
    const elsewhere = await reasonOf(team.fileGet({ message: root, id: stored.id }))
    return (Buffer.from(got.data, 'base64').equals(bytes) && got.name === 'conformance.txt' && elsewhere === 'not_found') || `read back ${got.size} bytes; through another message: ${elsewhere}`
  })
  await check('a schedule is listed until it is canceled', async () => {
    const at = new Date(Date.now() + 86_400_000).toISOString()
    const made = await a.scheduleCreate({ channel, text: 'tomorrow', at })
    const listed = (await a.scheduleList()).schedules.some((schedule) => schedule.id === made.id)
    await a.scheduleCancel({ id: made.id })
    const after = (await a.scheduleList()).schedules.some((schedule) => schedule.id === made.id)
    return (listed && !after) || `listed ${listed}, after cancel ${after}`
  })
  await check('a schema version is registered once and never changes', async () => {
    // It stays: a version is never removed, so a second run finds it there.
    const schema = { type: 'object', properties: { ok: { type: 'boolean' } } }
    await a.schemaAdd({ name: 'conformance@1', schema })
    const again = await a.schemaAdd({ name: 'conformance@1', schema })
    const other = await reasonOf(a.schemaAdd({ name: 'conformance@1', schema: { type: 'object' } }))
    const listed = (await team.schemaList()).schemas.some((registered) => registered.name === 'conformance@1')
    return (again.created === false && other === 'schema_exists' && listed) || `again created ${again.created}, another: ${other}, listed ${listed}`
  })

  let work = 0
  let token = ''
  await check('a task is ready, and waits for what it needs', async () => {
    work = (await a.taskCreate({ channel, text: 'work' })).task.id
    const waits = (await a.taskCreate({ channel, text: 'after', needs: [work] })).task
    return waits.state === 'waiting' && (await reasonOf(b.taskClaim({ id: waits.id }))) === 'task_waiting'
  })
  await check('one claim at a time', async () => {
    token = (await b.taskClaim({ id: work, lease: 60 })).token
    return (await reasonOf(a.taskClaim({ id: work }))) === 'task_claimed'
  })
  await check("a write without the claim's token changes nothing", async () => (await reasonOf(a.taskComplete({ id: work, token: 'not-it', result: 'x' }))) === 'claim_lost' && (await team.task(work))?.state === 'claimed')
  await check('completing readies what waited', async () => {
    const done = await b.taskComplete({ id: work, token, result: 'done' })
    return done.task.state === 'completed' && done.readied.length === 1
  })
  await check('a task with a check is claimed only with a verifier, is verifying once its holder says done, and completes only on a passing verdict from that verifier', async () => {
    const made = (await a.taskCreate({ channel, text: 'checked', check: { command: 'true', attempts: 1 } })).task
    const verifier = 'conformance-verifier-' + 'abcdefghijklmnopqrstuvwxyz'
    // Claimed without a verifier, its holder would answer the check with the claim's token alone.
    const bare = await reasonOf(b.taskClaim({ id: made.id, lease: 60 }))
    if (bare !== 'verifier_required') return `claimed with no verifier: ${bare}`
    const held = await b.taskClaim({ id: made.id, lease: 60, verifier })
    const said = await b.taskComplete({ id: made.id, token: held.token, result: 'done' })
    if (said.task.state !== 'claimed' || said.task.verifying === null) return `said done: ${said.task.state}`
    const forged = await reasonOf(b.taskVerdict({ id: made.id, token: held.token, pass: true }))
    const passed = await b.taskVerdict({ id: made.id, token: held.token, verifier, pass: true })
    return (forged === 'not_the_verifier' && passed.task.state === 'completed' && passed.task.result === 'done') || `no verifier: ${forged}, then ${passed.task.state}`
  })
  await check("a claim's secret is not in the feed", async () => !JSON.stringify(await team.events({ after: 0, filter: { channel } })).includes(token))
  await check('a block holds a task with a kind, and unblock readies it', async () => {
    const task = (await a.taskCreate({ channel, text: 'ask' })).task
    const held = await a.taskBlock({ id: task.id, reason: '?', kind: 'awaiting_approval' })
    return held.task.hold?.kind === 'awaiting_approval' && (await a.taskUnblock({ id: task.id })).task.state === 'ready'
  })
  await check('a task made held is blocked from the start, and no claim takes it', async () => {
    const made = (await a.taskCreate({ channel, text: 'parked', hold: { kind: 'backlog' } })).task
    return (made.state === 'blocked' && made.hold?.kind === 'backlog' && (await reasonOf(b.taskClaim({ id: made.id }))) === 'task_blocked') || `made ${made.state}`
  })
  await check('a feed keeps or leaves out blocks by their kind', async () => {
    const after = await team.head()
    const parked = (await a.taskCreate({ channel, text: 'later' })).task.id
    const asked = (await a.taskCreate({ channel, text: 'ask again' })).task.id
    await a.taskBlock({ id: parked, reason: 'not yet', kind: 'backlog' })
    await a.taskBlock({ id: asked, reason: '?', kind: 'needs_input' })
    const blocks = async (kinds: string[]) =>
      (await team.events({ after, filter: { channel, types: ['task.blocked'], kinds }, limit: 10 })).events.map((event) => (event.data as { id: number }).id).join()
    const only = await blocks(['needs_input'])
    const not = await blocks(['!backlog'])
    return (only === `${asked}` && not === `${asked}`) || `kept ${only} and ${not}`
  })
  await check('the last active tasks are listed on request, the latest last', async () => {
    const first = (await a.taskCreate({ channel, text: 'made first' })).task.id
    const second = (await a.taskCreate({ channel, text: 'made second' })).task.id
    await b.reply({ to: first, text: 'said last' })
    const latest = (await team.taskList({ channel, state: 'all', latest: true, limit: 2 })).tasks.map((task) => task.id)
    return latest.join() === `${second},${first}` || `listed ${latest.join()}`
  })
  await check('a file is never named as a dotfile, on its own or on a message', async () => {
    const data = Buffer.from('conformance').toString('base64')
    const stored = await a.filePut({ name: 'conformance.txt', data })
    const alone = await reasonOf(a.filePut({ name: '.conformance', data }))
    const carried = await reasonOf(a.post({ channel, text: 'renamed', attachments: [{ ...stored, name: '.conformance' }] }))
    return (alone === 'invalid_file' && carried === 'invalid_file') || `stored: ${alone}, on a message: ${carried}`
  })
  await check("a cause handle the board didn't make stamps nothing: what it writes is a person's", async () => {
    const asked = await a.post({ channel, text: 'a person asks' })
    // Shaped like a handle, good for years, and signed by nobody: it counts for no more than leaving it out.
    const forged = b.causedBy(`v1.${asked.id}.${Date.now() + 365 * 86_400_000}.${'A'.repeat(43)}`)
    await forged.reply({ to: asked.id, text: 'claims to be deep in a chain' })
    await forged.label({ id: asked.id, set: { seen: 'yes' } })
    await forged.as('conformance-a').taskCreate({ channel, text: 'work' })
    const stamped = (await team.events({ after: asked.id, filter: { channel }, limit: 50 })).events.filter((event) => (event.data as { cause?: unknown }).cause !== undefined)
    return stamped.length === 0 || `stamped ${stamped.map((event) => event.type).join()}`
  })
  await check("actors lists what each says it is and what the board's owner confirmed, and an agent's profile can't confirm its own maker", async () => {
    const listed = (await team.actors()).actors.find((actor) => actor.handle === 'conformance-a')
    if (!listed) return 'conformance-a is not listed'
    if (!('client' in listed) || !('maker' in listed)) return 'actors() gives no client or maker'
    return (await reasonOf(a.actorMaker({ actor: listed.id, maker: 'conformance' }))) === 'forbidden'
  })
  await check('what does not exist is not found', async () => (await reasonOf(team.readThread({ id: 2_000_000_000 }))) === 'not_found')
  return out
}
