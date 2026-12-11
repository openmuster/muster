import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NODE_RANGE, sandboxResult } from '../src/cli/doctor.ts'
import { refusal } from '../src/cli/mcp.ts'
import { board, type Watch } from '../src/index.ts'
import { cli, tempDir, WINDOWS } from './helpers.ts'

type Check = { name: string; ok: boolean; detail: string; fix?: string }

// launchctl is outside muster: a stand-in that finds no service, so the suite reads the same on any machine.
const QUIET = { MUSTER_LAUNCHCTL: '/usr/bin/false' }
const doctor = (dir: string, args: string[] = [], env: Record<string, string> = {}) => cli(dir, ['doctor', ...args], { env: { ...QUIET, ...env } })
const checksOf = async (dir: string, env: Record<string, string> = {}) => {
  const ran = await doctor(dir, ['--json'], env)
  return { code: ran.code, checks: (JSON.parse(ran.stdout) as { checks: Check[] }).checks }
}
const named = (checks: Check[], name: string) => checks.find((check) => check.name === name)!
const mode = (path: string) => (statSync(path).mode & 0o777).toString(8)
/** A folder of stand-in tools that exit 0, put first on PATH, with Node after it and nothing else. */
const tools = (dir: string, names: string[]) => {
  const bin = join(dir, 'tools')
  mkdirSync(bin, { recursive: true })
  for (const name of names) {
    writeFileSync(join(bin, name), '#!/bin/sh\nexit 0\n')
    chmodSync(join(bin, name), 0o755)
  }
  return { PATH: `${bin}:${dirname(process.execPath)}` }
}
/** What `mu doctor` says on Linux without bwrap, as on a CI runner: what is missing, and what to install. */
const NO_BWRAP = "missing bwrap, so mu run --sandbox can't run here. Install them: sudo apt install bubblewrap socat"

describe('mu doctor', () => {
  it('on a new board says every check is ok, a line each, and exits 0', async () => {
    const dir = tempDir()
    await cli(dir, ['post', 'dev', 'hello'])
    await cli(dir, ['token', 'create', '--all'])
    const ran = await doctor(dir)
    expect(ran.stderr).toBe('')
    expect(ran.code).toBe(0)
    const lines = ran.stdout.trimEnd().split('\n')
    const names = ['node', 'board', 'keys', 'claims', 'profile', 'serve', 'agents', 'sandbox', 'daemon', 'watchers', 'hops', 'sync', 'inbound', 'sources', 'cloud', 'cursors']
    expect(lines.slice(0, names.length).map((line) => line.split(/\s+/).slice(0, 2))).toEqual(names.map((name) => ['ok', name]))
    expect(lines.at(-1)).toBe('every check is ok')
    expect(ran.stdout).toContain(join(dir, 'board', 'main.db'))

    const json = await checksOf(dir)
    expect(json.code).toBe(0)
    expect(json.checks.map((check) => check.name)).toEqual(names)
    expect(json.checks.every((check) => check.ok && typeof check.detail === 'string' && check.fix === undefined)).toBe(true)
  })

  it('on a new board with no bwrap on PATH, as on a Linux machine without it, still says every check is ok and exits 0', async () => {
    const dir = tempDir()
    await cli(dir, ['post', 'dev', 'hello'])
    await cli(dir, ['token', 'create', '--all'])
    const env = tools(dir, ['socat'])
    const ran = await doctor(dir, [], env)
    expect([ran.code, ran.stderr, ran.stdout.trimEnd().split('\n').at(-1)]).toEqual([0, '', 'every check is ok'])
    const json = await checksOf(dir, env)
    expect(json.code).toBe(0)
    expect(json.checks.filter((check) => !check.ok || check.fix !== undefined)).toEqual([])
    if (process.platform === 'linux') expect(named(json.checks, 'sandbox').detail).toBe(NO_BWRAP)
  })

  it('reads a machine with no board yet and makes nothing', async () => {
    const dir = tempDir()
    const { code, checks } = await checksOf(dir)
    expect(code).toBe(0)
    expect(named(checks, 'board').detail).toMatch(/no board yet/)
    expect(existsSync(join(dir, 'board'))).toBe(false)
    expect(existsSync(join(dir, 'config'))).toBe(false)
  })

  // Windows has no Unix file modes, and mu doctor doesn't check them there.
  it.skipIf(WINDOWS)('reports a signing key others can read as a problem, says how to fix it, exits 1, and changes nothing', async () => {
    const dir = tempDir()
    await cli(dir, ['token', 'create', '--all'])
    const keys = join(dir, 'config', 'keys')
    const key = join(keys, readdirSync(keys)[0]!)
    chmodSync(key, 0o644)
    const ran = await doctor(dir)
    expect(ran.code).toBe(1)
    expect(ran.stdout).toMatch(new RegExp(`^problem  keys +${key} is 644, open to others`, 'm'))
    expect(ran.stdout.trimEnd().split('\n').at(-1)).toBe('1 problem')
    const { code, checks } = await checksOf(dir)
    expect(code).toBe(1)
    expect(named(checks, 'keys')).toMatchObject({ ok: false, fix: `chmod -R go-rwx ${keys}` })
    expect(checks.filter((check) => !check.ok).map((check) => check.name)).toEqual(['keys'])
    expect(mode(key)).toBe('644')
  })

  // Windows has no Unix file modes, and mu doctor doesn't check them there.
  it.skipIf(WINDOWS)('reports a board file others can read without opening it, which would change it', async () => {
    const dir = tempDir()
    await cli(dir, ['post', 'dev', 'hello'])
    const path = join(dir, 'board', 'main.db')
    chmodSync(path, 0o644)
    const { code, checks } = await checksOf(dir)
    expect(code).toBe(1)
    expect(named(checks, 'board')).toMatchObject({ ok: false, fix: `chmod 600 ${path}` })
    expect(mode(path)).toBe('644')
  })

  // Windows has no Unix file modes, and mu doctor doesn't check them there.
  it.skipIf(WINDOWS)('reports a claim file others can read', async () => {
    const dir = tempDir()
    await cli(dir, ['tasks', 'create', 'dev', 'fix it', '--claim'])
    const claims = join(dir, 'config', 'claims')
    const folder = join(claims, readdirSync(claims)[0]!)
    chmodSync(join(folder, readdirSync(folder)[0]!), 0o640)
    const { code, checks } = await checksOf(dir)
    expect(code).toBe(1)
    expect(named(checks, 'claims')).toMatchObject({ ok: false, fix: `chmod -R go-rwx ${claims}` })
  })

  it('names a secret a board module reads and that is not set, and a cloud runner set up halfway', async () => {
    const dir = tempDir()
    const module = join(dir, 'board.ts')
    writeFileSync(
      module,
      `import { board, env, github } from '@openmuster/muster'
export default board({
  sync: { gh: github({ secret: env('DOCTOR_GH_SECRET'), repos: { 'acme/web': 'web' } }) },
  hooks: [{ name: 'audit', url: 'https://hooks.example.com/in', secret: env('DOCTOR_HOOK_SECRET'), tail: { channel: 'work/' } }],
})
`,
    )
    const { code, checks } = await checksOf(dir, { MUSTER_MODULE: module, DOCTOR_HOOK_SECRET: 'set', VERCEL_TOKEN: 'set' })
    expect(code).toBe(1)
    expect(named(checks, 'sync')).toMatchObject({ ok: false })
    expect(named(checks, 'sync').detail).toContain('DOCTOR_GH_SECRET')
    expect(named(checks, 'sync').detail).not.toContain('DOCTOR_HOOK_SECRET')
    expect(named(checks, 'sync').fix).toContain('mu daemon install --env DOCTOR_GH_SECRET')
    expect(named(checks, 'cloud')).toMatchObject({ ok: false })
    expect(named(checks, 'cloud').detail).toMatch(/VERCEL_TEAM_ID/)
  })

  it('runs with MUSTER_URL and no MUSTER_TOKEN, and reports the missing token as the board problem', async () => {
    const dir = tempDir()
    // board.invalid never resolves: a doctor that went to the network would report something else.
    const url = 'https://ada:doctor_url_password@board.invalid/team?key=doctor_url_key'
    for (const args of [[], ['--json']]) {
      const ran = await doctor(dir, args, { MUSTER_URL: url })
      expect(ran.stderr).toBe('')
      expect(ran.code).toBe(1)
      expect(ran.stdout).not.toMatch(/doctor_url_password|doctor_url_key/)
    }
    const { code, checks } = await checksOf(dir, { MUSTER_URL: url })
    expect(code).toBe(1)
    expect(checks.filter((check) => !check.ok).map((check) => check.name)).toEqual(['board'])
    expect(named(checks, 'board').detail).toBe('https://board.invalid/team: MUSTER_TOKEN is not set, and a served board takes a token')
    expect(named(checks, 'board').fix).toMatch(/^export MUSTER_TOKEN=/)
    expect(named(checks, 'board').fix).toContain('mu token create')
  })

  it('still refuses any other command at a URL with no token', async () => {
    const dir = tempDir()
    const ran = await cli(dir, ['read', 'dev', '--json'], { env: { MUSTER_URL: 'https://board.invalid' } })
    expect(ran.code).not.toBe(0)
    expect(ran.stderr + ran.stdout).toMatch(/needs a token/)
  })

  it("lists a board module's inbound webhooks and names any whose secret is not set, never a value", async () => {
    const dir = tempDir()
    const module = join(dir, 'board.ts')
    writeFileSync(
      module,
      `import { board, env } from '@openmuster/muster'
export default board({
  inbound: {
    alerts: { secret: env('DOCTOR_ALERTS_SECRET'), channel: 'ops/alerts', map: { title: 'title' } },
    deploys: { secret: env('DOCTOR_DEPLOYS_SECRET'), channel: 'ops/deploys', creates: 'task', map: { title: 'title' } },
  },
})
`,
    )
    const set = 'doctor_alerts_secret_value_0123456789'
    const missing = await checksOf(dir, { MUSTER_MODULE: module, DOCTOR_ALERTS_SECRET: set })
    expect(missing.code).toBe(1)
    expect(missing.checks.filter((check) => !check.ok).map((check) => check.name)).toEqual(['inbound'])
    const inbound = named(missing.checks, 'inbound')
    expect(inbound.detail).toContain('DOCTOR_DEPLOYS_SECRET (inbound deploys)')
    expect(inbound.detail).not.toContain('DOCTOR_ALERTS_SECRET')
    expect(inbound.fix).toContain('export DOCTOR_DEPLOYS_SECRET=')
    expect(inbound.fix).toContain('mu serve')
    expect(JSON.stringify(missing.checks)).not.toContain(set)

    const short = await checksOf(dir, { MUSTER_MODULE: module, DOCTOR_ALERTS_SECRET: set, DOCTOR_DEPLOYS_SECRET: 'short' })
    expect(named(short.checks, 'inbound')).toMatchObject({ ok: false })
    expect(named(short.checks, 'inbound').detail).toContain('DOCTOR_DEPLOYS_SECRET')
    expect(JSON.stringify(short.checks)).not.toContain('"short')

    const both = { MUSTER_MODULE: module, DOCTOR_ALERTS_SECRET: set, DOCTOR_DEPLOYS_SECRET: 'doctor_deploys_secret_value_0123456789' }
    const ran = await doctor(dir, [], both)
    expect(ran.code).toBe(0)
    expect(ran.stdout).toMatch(/^ok {7}inbound {2}.*alerts \(ops\/alerts\), deploys \(ops\/deploys\), every secret set$/m)
    expect(ran.stdout).not.toMatch(/doctor_alerts_secret_value|doctor_deploys_secret_value/)
  })

  it('says there is no inbound webhook when there is no module, or the module declares none', async () => {
    const dir = tempDir()
    expect(named((await checksOf(dir)).checks, 'inbound')).toMatchObject({ ok: true, detail: 'no board module: no inbound webhook' })
    const module = join(dir, 'board.ts')
    writeFileSync(module, `import { board } from '@openmuster/muster'\nexport default board({})\n`)
    expect(named((await checksOf(dir, { MUSTER_MODULE: module })).checks, 'inbound').detail).toBe(`${module} declares no inbound webhook`)
  })

  it('prints no secret it was given, in text or in JSON', async () => {
    const dir = tempDir()
    await cli(dir, ['token', 'create', '--all'])
    const keys = join(dir, 'config', 'keys')
    const key = readFileSync(join(keys, readdirSync(keys)[0]!), 'utf8').trim()
    const module = join(dir, 'board.ts')
    writeFileSync(
      module,
      `import { board, env, github } from '@openmuster/muster'
export default board({
  sync: { gh: github({ secret: env('DOCTOR_GH_SECRET'), repos: { 'acme/web': 'web' } }) },
  inbound: { alerts: { secret: env('DOCTOR_INBOUND_SECRET'), channel: 'ops/alerts', map: { title: 'title' } } },
})
`,
    )
    const pem = join(dir, 'app.pem')
    writeFileSync(pem, '-----BEGIN PRIVATE KEY-----\npem_body_secret_value\n-----END PRIVATE KEY-----\n', { mode: 0o600 })
    const secrets = {
      MUSTER_MODULE: module,
      DOCTOR_GH_SECRET: 'gh_sync_secret_value',
      DOCTOR_INBOUND_SECRET: 'inbound_secret_value_0123456789',
      E2B_API_KEY: 'e2b_secret_value',
      MUSTER_E2B_TEMPLATE: 'template_value_secret',
      VERCEL_TOKEN: 'vercel_secret_value',
      MUSTER_CF_WORKER: 'https://user:cf_password_value@runner.example.com/run?key=cf_query_value',
      MUSTER_CF_SECRET: 'cf_secret_value',
      GITHUB_APP_ID: '12345',
      GITHUB_APP_KEY_FILE: pem,
      MUSTER_TOKEN: 'board_token_secret_value',
    }
    const values = [key, 'pem_body_secret_value', 'cf_password_value', 'cf_query_value', ...Object.entries(secrets).filter(([name]) => !['MUSTER_MODULE', 'GITHUB_APP_ID', 'GITHUB_APP_KEY_FILE', 'MUSTER_CF_WORKER'].includes(name)).map(([, value]) => value)]
    for (const args of [[], ['--json']]) {
      const ran = await doctor(dir, args, secrets)
      const said = ran.stdout + ran.stderr
      expect(said).toContain('VERCEL_TOKEN')
      for (const value of values) expect([value, said.includes(value)]).toEqual([value, false])
    }
  })

  it('is in the help, and is not a command the MCP tool runs', async () => {
    const dir = tempDir()
    const help = await cli(dir, ['help', 'doctor'])
    expect(help.code).toBe(0)
    expect(help.stdout).toMatch(/^ {2}doctor /m)
    expect(refusal(['doctor'])).not.toBeNull()
  })

  it('checks Node against the range package.json supports', () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')) as { engines: { node: string } }
    expect(NODE_RANGE).toBe(pkg.engines.node)
  })

  describe('the sandbox check', () => {
    it.runIf(process.platform === 'darwin' || process.platform === 'linux')('says this machine can sandbox an agent, after agents', async () => {
      const dir = tempDir()
      const env = process.platform === 'linux' ? tools(dir, ['bwrap', 'socat']) : {}
      const ran = await doctor(dir, [], env)
      expect(ran.stdout).toMatch(/^ok {7}sandbox {2}\S/m)
      const { checks } = await checksOf(dir, env)
      expect(checks.map((check) => check.name).slice(6, 8)).toEqual(['agents', 'sandbox'])
      expect(named(checks, 'sandbox')).toEqual({ name: 'sandbox', ok: true, detail: expect.any(String) })
    })

    it.runIf(process.platform === 'linux')("says what to install when it can't, and stays ok: exits 0", async () => {
      const dir = tempDir()
      const env = tools(dir, ['socat'])
      const ran = await doctor(dir, [], env)
      expect(ran.code).toBe(0)
      expect(ran.stdout).toContain(`ok       sandbox  ${NO_BWRAP}\n`)
      expect(ran.stdout).not.toMatch(/^problem/m)
      const { code, checks } = await checksOf(dir, env)
      expect(code).toBe(0)
      expect(named(checks, 'sandbox')).toEqual({ name: 'sandbox', ok: true, detail: NO_BWRAP })
    })

    // The probe runs the bwrap found: never one an agent could have left on PATH in the folder doctor runs in.
    it.runIf(process.platform === 'linux')('never runs a bwrap from a PATH folder inside the folder it runs in', async () => {
      const dir = tempDir()
      const env = tools(dir, ['bwrap', 'socat'])
      const work = join(dir, 'work')
      const planted = join(work, 'node_modules', '.bin')
      mkdirSync(planted, { recursive: true })
      writeFileSync(join(planted, 'bwrap'), `#!/bin/sh\ntouch ${join(dir, 'planted.ran')}\nexit 0\n`, { mode: 0o755 })
      const ran = await cli(dir, ['doctor', '--json'], { env: { ...QUIET, PATH: `${planted}:${env.PATH}` }, cwd: work })
      expect(named((JSON.parse(ran.stdout) as { checks: Check[] }).checks, 'sandbox')).toEqual({ name: 'sandbox', ok: true, detail: 'bwrap and socat' })
      expect(existsSync(join(dir, 'planted.ran'))).toBe(false)
    })

    it('is ok where there is no sandbox at all, since nothing there can fix it', () => {
      expect(sandboxResult('win32', () => undefined)).toEqual({ name: 'sandbox', ok: true, detail: 'no sandbox for win32: mu run --sandbox runs on macOS, Linux or WSL' })
    })

    it('is ok on Linux without bwrap or socat, and says what is missing and what to install, on one line', () => {
      expect(sandboxResult('linux', (bin) => (bin === 'socat' ? '/usr/bin/socat' : undefined))).toEqual({ name: 'sandbox', ok: true, detail: NO_BWRAP })
      expect(sandboxResult('linux', () => undefined)).toEqual({ name: 'sandbox', ok: true, detail: "missing bwrap and socat, so mu run --sandbox can't run here. Install them: sudo apt install bubblewrap socat" })
    })
  })

  // The stand-in systemctl is a #!/bin/sh script, which Windows can't run by its path; nor is there systemd.
  it.skipIf(WINDOWS)('the daemon check reads the systemd user unit where mu daemon install writes one', async () => {
    const dir = tempDir()
    await cli(dir, ['post', 'dev', 'hello'])
    const fake = join(dir, 'systemctl')
    writeFileSync(fake, '#!/bin/sh\n[ "$2" = is-enabled ] && exit 0\nexit 0\n', { mode: 0o755 })
    expect(named((await checksOf(dir, { MUSTER_SYSTEMCTL: fake })).checks, 'daemon')).toMatchObject({ ok: true, detail: 'muster-daemon-main.service enabled' })
    // A systemctl that can't be run: not installed, and still ok, since mu daemon run works without one.
    expect(named((await checksOf(dir, { MUSTER_SYSTEMCTL: join(dir, 'missing') })).checks, 'daemon')).toMatchObject({ ok: true, detail: expect.stringContaining('not installed') })
    // One muster won't run is a problem that says why, never "not installed".
    for (const [setting, value] of [['MUSTER_SYSTEMCTL', 'systemctl'], ['MUSTER_LAUNCHCTL', 'launchctl']] as const) {
      const refused = await checksOf(dir, { MUSTER_LAUNCHCTL: '', [setting]: value })
      expect(refused.code, setting).toBe(1)
      expect(named(refused.checks, 'daemon'), setting).toMatchObject({ ok: false, detail: expect.stringContaining(`${setting} must name`) })
    }
  })

  // The stand-in systemctl is a #!/bin/sh script, which Windows can't run by its path; nor is there systemd or launchd.
  it.skipIf(WINDOWS)("warns when the daemon starts a watcher's confined mu run in the home folder, where it is refused, and not once it has --cwd or starts elsewhere", async () => {
    const dir = tempDir()
    await cli(dir, ['post', 'dev', 'hello'])
    const module = join(dir, 'board.ts')
    const watching = (run: string) => writeFileSync(module, `import { board, command } from '@openmuster/muster'\nexport default board({ watch: { runner: { tail: { channel: 'work' }, run: ${run} } } })\n`)
    const systemctl = join(dir, 'systemctl')
    writeFileSync(systemctl, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    const project = join(dir, 'web')
    mkdirSync(project)
    // The folder mu daemon install records is the one it runs in, as the system gives it: links resolved.
    const home = realpathSync(dir)
    const refusal = `The working folder ${home} holds muster's config folder ${join(dir, '.config', 'muster')}, which a confined agent may then write, and muster runs or trusts what it holds outside the agent's sandbox.`
    // The config folder where it is by default, in the home folder: `cli` makes the test's folder the home folder.
    for (const manager of [{ MUSTER_SYSTEMCTL: systemctl }, { MUSTER_LAUNCHCTL: '/usr/bin/true' }]) {
      const env = { ...manager, MUSTER_MODULE: module, MUSTER_CONFIG: undefined }
      const watchers = async (extra: Record<string, string | undefined> = {}) => {
        const ran = await cli(dir, ['doctor', '--json'], { env: { ...env, ...extra } })
        return named((JSON.parse(ran.stdout) as { checks: Check[] }).checks, 'watchers')
      }
      watching(`command(['mu', 'run', '--ready', 'work', '--agent', 'codex'])`)
      // Not installed: mu daemon run starts them wherever it is run, which isn't judged.
      expect(await watchers()).toMatchObject({ ok: true, detail: expect.stringContaining('not installed') })
      // Installed from the home folder, the daemon starts its watcher's mu run there, and a confined mu run there is refused.
      expect((await cli(dir, ['daemon', 'install'], { env, cwd: dir })).code).toBe(0)
      expect(await watchers()).toEqual({
        name: 'watchers',
        ok: false,
        detail: `the daemon starts them in ${home}, and runner starts a confined mu run there, which is refused (cwd_holds_config): ${refusal}`,
        fix: "give that mu run --cwd <project>, or run mu daemon install again from the project's own folder, which the daemon then starts its watchers in",
      })
      // This shell's XDG_CONFIG_HOME isn't the daemon's: judged with the service's, which names none, it is still refused. Under
      // systemd it also says where the unit is, so only the LaunchAgent is asked with it.
      if ('MUSTER_LAUNCHCTL' in manager) expect(await watchers({ XDG_CONFIG_HOME: join(tempDir(), 'xdg') })).toMatchObject({ ok: false })
      // The fix it gives: --cwd <project> clears it, from the same folder.
      watching(`command(['mu', 'run', '--ready', 'work', '--agent', 'codex', '--cwd', ${JSON.stringify(project)}])`)
      expect(await watchers()).toEqual({ name: 'watchers', ok: true, detail: `the daemon starts them in ${home}, and no mu run they start is refused there` })
      // So does a run that isn't confined, and a mu that isn't mu run.
      watching(`command(['mu', 'run', '--ready', 'work', '--agent', 'codex', '--bypass-permissions'])`)
      expect(await watchers()).toMatchObject({ ok: true })
      watching(`command(['mu', 'post', 'work', 'woken'])`)
      expect(await watchers()).toMatchObject({ ok: true })
      // What a function runs can't be read: said, and no problem.
      watching('async () => {}')
      expect(await watchers()).toEqual({ name: 'watchers', ok: true, detail: `the daemon starts them in ${home}, where a confined mu run without --cwd is refused (cwd_holds_config); what runner runs can't be read here` })
      // Installed from the project's folder, it starts them there, which is fine.
      watching(`command(['mu', 'run', '--ready', 'work', '--agent', 'codex'])`)
      expect((await cli(dir, ['daemon', 'install'], { env, cwd: project })).code).toBe(0)
      expect(await watchers()).toEqual({ name: 'watchers', ok: true, detail: `the daemon starts them in ${realpathSync(project)}, and no mu run they start is refused there` })
      // Judged with the config folder the daemon's service gives it, not this shell's: one outside home, recorded at install.
      const elsewhere = join(tempDir(), 'config')
      expect((await cli(dir, ['daemon', 'install'], { env: { ...env, MUSTER_CONFIG: elsewhere }, cwd: dir })).code).toBe(0)
      expect(await watchers()).toMatchObject({ ok: true, detail: `the daemon starts them in ${home}, and no mu run they start is refused there` })
      expect((await cli(dir, ['daemon', 'uninstall'], { env })).code).toBe(0)
    }
    // A service file that isn't loaded starts nothing, as the daemon check says.
    const off = join(dir, 'systemctl-off')
    writeFileSync(off, '#!/bin/sh\ncase "$2" in is-enabled) exit 1;; esac\nexit 0\n', { mode: 0o755 })
    const unloaded = { MUSTER_SYSTEMCTL: off, MUSTER_MODULE: module, MUSTER_CONFIG: undefined }
    expect((await cli(dir, ['daemon', 'install'], { env: unloaded, cwd: dir })).code).toBe(0)
    const quiet = await cli(dir, ['doctor', '--json'], { env: unloaded })
    expect(named((JSON.parse(quiet.stdout) as { checks: Check[] }).checks, 'watchers')).toMatchObject({ ok: true, detail: expect.stringContaining('not installed') })
    // A module with no watchers has nothing to warn of, wherever the daemon starts.
    writeFileSync(module, `import { board } from '@openmuster/muster'\nexport default board()\n`)
    const env = { MUSTER_SYSTEMCTL: systemctl, MUSTER_MODULE: module, MUSTER_CONFIG: undefined }
    expect((await cli(dir, ['daemon', 'install'], { env, cwd: dir })).code).toBe(0)
    const ran = await cli(dir, ['doctor', '--json'], { env })
    expect(named((JSON.parse(ran.stdout) as { checks: Check[] }).checks, 'watchers')).toEqual({ name: 'watchers', ok: true, detail: `${module} declares no watchers` })
  })

  it('the serve check reads MUSTER_TRUST_PROXIES as mu serve would, and says which proxies it trusts', async () => {
    const dir = tempDir()
    await cli(dir, ['post', 'dev', 'hello'])
    expect(named((await checksOf(dir, { MUSTER_TRUST_PROXIES: '10.0.0.0/8, fd00::/8' })).checks, 'serve')).toMatchObject({ ok: true, detail: expect.stringContaining('trusts X-Forwarded-For from 10.0.0.0/8, fd00::/8') })
    const wrong = await checksOf(dir, { MUSTER_TRUST_PROXIES: 'proxy.internal' })
    expect(wrong.code).toBe(1)
    expect(named(wrong.checks, 'serve')).toMatchObject({ ok: false, detail: expect.stringContaining('"proxy.internal" isn\'t a proxy to trust'), fix: expect.stringContaining('10.0.0.0/8') })
  })
})

describe('mu doctor hops', () => {
  afterEach(() => vi.unstubAllEnvs())

  /**
   * Two watchers that answer each other on the test's board file, under a hop limit of 0: a person's post wakes `a`,
   * and `a`'s answer, one hop from a person, is refused for `b`. The board writes that refusal at `now`.
   */
  async function refuseOnce(dir: string, now: () => Date) {
    // A board on disk keeps the key it makes cause handles with in the config folder: the test's own.
    vi.stubEnv('MUSTER_CONFIG', join(dir, 'config'))
    const answer =
      (name: string): Watch['run'] =>
      async ({ event, board: handed }) => {
        await handed.reply({ to: event.thread!, text: `${name} answers ${event.seq}` })
      }
    const team = board({
      dir: join(dir, 'board'),
      principal: 'local:user:ada',
      now,
      hopLimit: 0,
      watch: {
        a: { tail: { channel: 'ping', types: ['message.posted'] }, as: 'a', run: answer('a') },
        b: { tail: { channel: 'ping', types: ['message.posted'], by: 'a' }, as: 'b', run: answer('b') },
      },
    })
    try {
      // A watcher new to a board starts from its head: the first pass sets where each one reads from.
      await team.deliver()
      await team.post({ channel: 'ping', text: 'hello' })
      let refused = 0
      for (let pass = 0; pass < 10; pass++) refused += (await team.deliver()).refused ?? 0
      expect(refused).toBe(1)
      return (await team.events({ after: 0, filter: { types: ['wake.refused'] } })).events.at(-1)!
    } finally {
      team.close()
    }
  }

  it('is ok on a board that refused nothing in the last day, and names one that did, with the fix', async () => {
    const dir = tempDir()
    await cli(dir, ['post', 'dev', 'hello'])
    expect(named((await checksOf(dir)).checks, 'hops')).toEqual({ name: 'hops', ok: true, detail: 'no wake-up refused at the hop limit in the last day' })

    // A loop stopped long ago is history, not something to fix now.
    await refuseOnce(dir, () => new Date('2026-01-01T00:00:00.000Z'))
    expect(named((await checksOf(dir)).checks, 'hops').ok).toBe(true)

    const refused = await refuseOnce(dir, () => new Date())
    const { code, checks } = await checksOf(dir)
    expect(code).toBe(1)
    const hops = named(checks, 'hops')
    expect(hops.ok).toBe(false)
    expect(hops.detail).toBe(`1 wake-up refused at the hop limit in the last day (watcher b), the latest for event ${String(refused.data.seq)}, 1 hop from a person, past a limit of 0: a loop was stopped`)
    expect(hops.fix).toBe(`mu wait --type wake.refused --after ${refused.seq - 1} shows it. If that chain should go on, give the watcher or hook its own hopLimit, or raise the board's, in the board module: mu docs watchers, under "Loops stop at the hop limit"`)
    expect(checks.filter((check) => !check.ok).map((check) => check.name)).toEqual(['hops'])

    // What the fix says to run is there to run.
    const shown = await cli(dir, ['wait', '--type', 'wake.refused', '--after', String(refused.seq - 1), '--json'])
    expect([shown.code, (JSON.parse(shown.stdout) as { event: { seq: number } }).event.seq]).toEqual([0, refused.seq])
    const docs = await cli(dir, ['docs', 'watchers'])
    expect([docs.code, docs.stdout]).toEqual([0, expect.stringContaining('## Loops stop at the hop limit')])
  })

  // Windows has no Unix file modes, and mu doctor doesn't check them there.
  it.skipIf(WINDOWS)('opens no board whose files are open to others, and leaves a board that does not answer to the board check', async () => {
    const dir = tempDir()
    await cli(dir, ['post', 'dev', 'hello'])
    const files = join(dir, 'board', 'main.files')
    mkdirSync(files, { recursive: true })
    chmodSync(files, 0o755)
    const { checks } = await checksOf(dir)
    expect(named(checks, 'hops')).toEqual({ name: 'hops', ok: true, detail: 'not checked: the board check says why the board was not opened' })
    expect(checks.filter((check) => !check.ok).map((check) => check.name)).toEqual(['board'])
    expect(mode(files)).toBe('755')

    // Nothing listens on port 9: the board check reports it, once.
    const served = await checksOf(tempDir(), { MUSTER_URL: 'http://127.0.0.1:9', MUSTER_TOKEN: 'your_board_token' })
    expect(served.checks.filter((check) => !check.ok).map((check) => check.name)).toEqual(['board'])
    expect(named(served.checks, 'hops')).toEqual({ name: 'hops', ok: true, detail: 'not checked: the board check says why the board does not answer' })
  })

  it('reads no board that is not there, and makes none', async () => {
    const dir = tempDir()
    expect(named((await checksOf(dir)).checks, 'hops')).toEqual({ name: 'hops', ok: true, detail: 'no board yet: nothing refused' })
    expect(existsSync(join(dir, 'board'))).toBe(false)
  })
})
