import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { keepSecret, redact, redactor } from '../src/config/redact.ts'
import { armHooks, checkHooks, HOOK_ATTEMPTS, runHook, type HookState } from '../src/daemon/hooks.ts'
import { DELIVERY_ATTEMPTS } from '../src/core/deliveries.ts'
import { board, env, file, listen, mint } from '../src/index.ts'
import { cli, clock, memoryBoard, tempDir } from './helpers.ts'

const open: (() => Promise<void>)[] = []
afterEach(async () => {
  await Promise.all(open.splice(0).map((close) => close()))
})

describe('secrets muster knows are written as [REDACTED]', () => {
  it("a secret named with env() that an outgoing webhook's failure names is stored on the thread as [REDACTED]", async () => {
    const secret = `whsec-${randomBytes(16).toString('hex')}`
    // The module names the secret; the host reads it when it starts, as `mu daemon run` does.
    const [hook] = armHooks(checkHooks([{ name: 'phone', url: 'https://hooks.example/in', secret: env('MU_TEST_HOOK_SECRET'), tail: { channel: 'work/' } }]), { MU_TEST_HOOK_SECRET: secret })
    // A proxy in the way that echoes what it was sent: the failure's words hold the secret.
    const fetcher = (async () => {
      throw new TypeError('fetch failed', { cause: new Error(`proxy refused a request signed with ${secret}`) })
    }) as typeof fetch
    const { team, time } = memoryBoard()
    const state: HookState = { attempts: 0, retryAt: -Infinity }
    const run = () => runHook(team, hook!, state, { now: () => time.now().getTime(), fetch: fetcher })
    await run()
    const root = await team.post({ channel: 'work/api', text: 'one' })
    let last = await run()
    for (let tries = 1; tries < HOOK_ATTEMPTS; tries++) {
      time.advance(301_000)
      last = await run()
    }
    expect(last.dropped).toEqual([root.id])
    const [note] = (await team.readThread({ id: root.id })).replies
    expect(note!.text).toBe(`outgoing webhook "phone" couldn't deliver event ${root.id} after ${HOOK_ATTEMPTS} tries (proxy refused a request signed with [REDACTED]).`)
    const logged = (await team.events({ after: 0, limit: 100 })).events
    expect(JSON.stringify(logged)).not.toContain(secret)
  })

  it("a watcher that gives up says why on the thread, and in the host's log, with a known secret as [REDACTED]", async () => {
    const secret = `lin-${randomBytes(12).toString('hex')}`
    keepSecret(secret)
    const time = clock()
    const refuse = () => {
      throw Object.assign(new Error(`the platform refused ${secret}`), { why: `the platform refused ${secret}` })
    }
    const team = board({ dir: tempDir(), principal: 'local:user:ada', now: time.now, watch: { lead: { tail: { channel: 'work/' }, run: refuse } } })
    await team.deliver()
    const root = await team.post({ channel: 'work/api', text: 'needs a look' })
    for (let i = 0; i < DELIVERY_ATTEMPTS; i++) {
      await team.deliver()
      time.advance(11 * 60_000)
    }
    expect((await team.readThread({ id: root.id })).replies.map((reply) => reply.text)).toEqual([`watcher "lead" couldn't deliver a wake-up after ${DELIVERY_ATTEMPTS} tries (the platform refused [REDACTED]).`])
    team.close()
    // A host's own lines about the same failure.
    const lines: string[] = []
    const stop = new AbortController()
    const live = board({ dir: tempDir(), principal: 'local:user:ada', watch: { lead: { tail: { channel: 'work/' }, run: refuse } } })
    const host = live.start({ signal: stop.signal, log: (line) => void lines.push(line) })
    // A new watcher starts from where the board is once it holds its lease: post until one is seen.
    for (let i = 0; i < 100 && !lines.some((line) => line.startsWith('failed')); i++) {
      if (i % 10 === 0) await live.post({ channel: 'work/api', text: 'needs a look' })
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    stop.abort()
    await host.done
    live.close()
    expect(lines.find((line) => line.startsWith('failed'))).toMatch(/the platform refused \[REDACTED\]$/)
    expect(lines.join('\n')).not.toContain(secret)
  }, 30_000)

  it("a board token an agent prints is kept in the run's log as [REDACTED]", async () => {
    const dir = tempDir()
    const key = randomBytes(32)
    const server = await listen({ backend: file({ memory: true, principal: 'local:user:ada' }), key })
    open.push(() => server.close())
    const token = mint(key, { sub: 'local:user:ada', profile: null, exp: Math.floor(Date.now() / 1000) + 3600 })
    const board = { MUSTER_URL: server.url, MUSTER_TOKEN: token }
    expect((await cli(dir, ['tasks', 'create', 'work', 'a'], { env: board })).code).toBe(0)
    const ran = await cli(dir, ['run', '1', '--as', 'claude', '--cwd', dir, '--json', '--', 'sh', '-c', 'cat >/dev/null; echo "token is $MUSTER_TOKEN"; echo "on stderr $MUSTER_TOKEN" >&2'], { env: board })
    const { log } = JSON.parse(ran.stdout) as { log: string }
    const out = readFileSync(log, 'utf8')
    const err = readFileSync(join(log, '..', 'stderr.log'), 'utf8')
    expect([out, err]).toEqual(['token is [REDACTED]\n', 'on stderr [REDACTED]\n'])
  }, 30_000)

  it('a value shorter than 8 characters is left as it is, so common words are never cut out', () => {
    keepSecret('hunter2')
    keepSecret('hunter22')
    expect(redact('hunter2 and hunter22')).toBe('hunter2 and [REDACTED]')
  })

  it("a secret split across two of an agent's writes is still cut out, and other bytes pass as they were", () => {
    const secret = `split-${randomBytes(8).toString('hex')}`
    keepSecret(secret)
    const out: Buffer[] = []
    const stream = redactor((bytes) => out.push(bytes))
    const whole = Buffer.from(`before ${secret} after é中 `)
    const cut = whole.indexOf(secret) + 5
    stream.write(whole.subarray(0, cut))
    stream.write(whole.subarray(cut, cut + 1))
    stream.write(whole.subarray(cut + 1, whole.length - 2))
    stream.write(whole.subarray(whole.length - 2))
    stream.end()
    expect(Buffer.concat(out).toString('utf8')).toBe('before [REDACTED] after é中 ')
  })
})
