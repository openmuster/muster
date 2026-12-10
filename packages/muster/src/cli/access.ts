// Who you are and who can reach the board: `mu whoami`, `channels` and `actors`, and the ways in: `mu token`, `join` and `connect`.
// Their entries in the commands table are spread from here (main.ts), in the order they have there.
import { Failure, misuse } from '../failure.ts'
import { duration, list, on, pairs, str } from './args.ts'
import { span, who } from './format.ts'
import { connect, CONNECT_TTL, until } from '../connect.ts'
import { dropRetiredKeys, rotateKey } from '../serve/token.ts'
import { profileName } from '../model.ts'
import { print, sleep, stopCode, type Command } from './context.ts'

export const accessCommands: Record<string, Command> = {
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
    spec: { value: ['maker'] },
    async run(run, parsed) {
      const verb = parsed.positionals[0]
      if (verb === 'confirm') {
        // The owner's word on what an actor is: it wins over what the actor claims, and none clears it back to the claim.
        const actor = parsed.positionals[1]
        const maker = str(parsed.flags, 'maker')
        if (!actor || maker === undefined) throw misuse('invalid_actor', 'Use: mu actors confirm <actor> --maker <name>, or --maker none to clear it.', 'mu actors confirm local:user:ada+fixer --maker codex')
        const done = await run.team.actorMaker({ actor, maker: maker === 'none' ? null : maker })
        return print(run, done, () => (done.maker === null ? `cleared    ${done.actor}  shows what it claims` : `confirmed  ${done.actor}  ${done.maker}`))
      }
      if (verb !== undefined) throw misuse('unknown_command', `Unknown mu actors command "${verb}".`, 'Use: mu actors, or mu actors confirm <actor> --maker <name>.')
      const found = await run.team.actors()
      // Whether each is listening, or when it was last heard from. A board from before presence says neither: nothing is shown.
      const heard = (actor: (typeof found.actors)[number]) => (actor.waiting ? 'listening' : actor.seen ? `heard ${span(run.now() - Date.parse(actor.seen))} ago` : '')
      // What the owner confirmed it is, else what it says it is. Neither decides anything on the board.
      const what = (actor: (typeof found.actors)[number]) => (actor.maker ? `is ${actor.maker.value}` : actor.client ? `says ${actor.client.name}` : '')
      const wide = Math.max(0, ...found.actors.map((actor) => actor.id.length))
      const said = Math.max(0, ...found.actors.map((actor) => what(actor).length))
      print(run, found, () =>
        found.actors.length === 0 ? 'no one has written here yet' : found.actors.map((actor) => `@${actor.handle.padEnd(20)}  ${actor.id.padEnd(wide)}  ${actor.kind.padEnd(7)}  ${said ? `${what(actor).padEnd(said)}  ` : ''}${heard(actor)}`.trimEnd()).join('\n'),
      )
    },
  },
}

export const connectCommands: Record<string, Command> = {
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
        // An ID made by an older muster can start with "--", which reads as a flag: it is given after a bare --.
        const wanted = parsed.positionals[1] ?? parsed.rest[0]
        if (!wanted) throw misuse('invalid_token', 'Use: mu token revoke <id>, or mu token revoke -- <id> for one that starts with "-". mu token list shows the IDs.')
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
      const asked = str(parsed.flags, 'ttl')
      const ttl = asked === undefined ? CONNECT_TTL[me.mode] : duration(asked, 'ttl')
      const made = await connect(run.team, { channel, url: str(parsed.flags, 'url'), client: str(parsed.flags, 'client'), ttl, ...(Object.keys(can).length ? { can } : {}), insecure: run.io.env.MUSTER_INSECURE_HTTP === '1' })
      // The prompt alone goes to stdout, so it can be piped to the clipboard; what to revoke goes beside it, on stderr.
      if (!run.json) run.io.err(`connected  ${made.profile}  #${made.channel}  until ${until(made.exp)}\nrevoke     mu token revoke ${made.id}`)
      print(run, made, () => made.prompt.trimEnd())
    },
  },
}
