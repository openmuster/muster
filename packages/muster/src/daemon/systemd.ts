import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { Failure } from '../failure.ts'
import { refusedProgram, systemProgram } from '../runner/program.ts'

/** The systemd user unit that runs a board's daemon. */
export const unitName = (board: string) => `muster-daemon-${board}.service`
/** Where systemd reads a user's own units: `$XDG_CONFIG_HOME/systemd/user`, `~/.config` by default. */
export const unitPath = (board: string, home = homedir(), xdg?: string) => join(xdg || join(home, '.config'), 'systemd', 'user', unitName(board))

/** A quoted value in a unit file: C-style escapes, and `%` doubled, since systemd reads it as a specifier. */
const quoted = (text: string) => `"${text.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n').replaceAll('%', '%%')}"`
/** An argument in `ExecStart=`, where `$` names a variable too, so it is doubled as well. */
const arg = (text: string) => quoted(text).replaceAll('$', '$$$$')
/** A path systemd reads as it stands (`WorkingDirectory=`, `EnvironmentFile=`, `append:`): only its specifiers are escaped. */
const path = (text: string) => text.replaceAll('%', '%%')
/** A value in an environment file, which has no specifiers: double-quoted, with `\\`, `"`, `$` and backquote escaped. */
const value = (text: string) => `"${text.replace(/[\\"$`]/g, (char) => `\\${char}`)}"`

export type UnitOptions = { board: string; program: string[]; dir?: string; log: string; env?: Record<string, string>; cwd?: string; envFile?: string }

/**
 * The unit that keeps a board's daemon running. It restarts after a crash but not after a clean exit, so a
 * daemon that stops on a config error stays stopped, and starts with the user's session. It names no secret:
 * those are in `envFile`, which only the user can read.
 */
export function unit(options: UnitOptions): string {
  const env = { ...(options.dir ? { MUSTER_DIR: options.dir } : {}), ...options.env }
  return `[Unit]
Description=muster daemon for the board ${path(options.board)}
StartLimitIntervalSec=0

[Service]
Type=simple
ExecStart=${options.program.map(arg).join(' ')}
${Object.entries(env)
  .map(([key, text]) => `Environment=${quoted(`${key}=${text}`)}\n`)
  .join('')}${options.envFile ? `EnvironmentFile=${path(options.envFile)}\n` : ''}${options.cwd ? `WorkingDirectory=${path(options.cwd)}\n` : ''}Restart=on-failure
RestartSec=30
TimeoutStopSec=60
StandardOutput=append:${path(options.log)}
StandardError=append:${path(options.log)}

[Install]
WantedBy=default.target
`
}

/** The secrets passed with --env, as systemd reads an environment file. */
export const envFile = (secrets: Record<string, string>) => Object.entries(secrets).map(([key, text]) => `${key}=${value(text)}\n`).join('')

/** systemctl by its absolute path, or the one `MUSTER_SYSTEMCTL` names: never one in the folder `mu` runs in (see `systemProgram`). */
const systemctl = (args: string[]) => execFileSync(systemProgram('systemctl', 'MUSTER_SYSTEMCTL'), ['--user', ...args], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' })

/** Whether this machine has a systemd user manager to ask, and what it said when it hasn't. */
function reachable(): void {
  try {
    systemctl(['show-environment'])
  } catch (error) {
    // One that is only where an agent could have put it, or a MUSTER_SYSTEMCTL that isn't an absolute path, is said as itself.
    if (error instanceof Failure && error.reason !== 'program_not_found') throw error
    // A MUSTER_SYSTEMCTL that names nothing says which setting was wrong; otherwise there is no systemctl.
    const said = error instanceof Failure && process.env.MUSTER_SYSTEMCTL ? error.message : (error as { code?: string }).code === 'ENOENT' || error instanceof Failure ? "systemctl isn't installed" : ((error as { stderr?: string }).stderr ?? '').trim() || (error as Error).message
    throw new Failure('no_service_manager', `This machine has no systemd user manager to install the daemon with: ${said.split('\n')[0]}`, {
      hint: 'Run mu daemon run under the supervisor you have, and treat exit 0 as "don\'t restart".',
    })
  }
}

/** Where the secrets passed with --env are kept, beside the unit: a file only the user can read. */
export const envPath = (board: string, home = homedir(), xdg?: string) => join(dirname(unitPath(board, home, xdg)), `muster-daemon-${board}.env`)

/**
 * Writes the unit, and the secrets beside it, and starts it: `daemon-reload`, then `enable --now`. A unit that
 * was there already is restarted, so installing again runs what was just written.
 */
export function install(options: UnitOptions & { home?: string; xdg?: string; secrets?: Record<string, string> }): string {
  reachable()
  const at = unitPath(options.board, options.home, options.xdg)
  const again = existsSync(at)
  mkdirSync(dirname(at), { recursive: true })
  mkdirSync(dirname(options.log), { recursive: true, mode: 0o700 })
  const secrets = options.secrets ?? {}
  const kept = envPath(options.board, options.home, options.xdg)
  if (Object.keys(secrets).length) {
    writeFileSync(kept, envFile(secrets), { mode: 0o600 })
    chmodSync(kept, 0o600)
  } else rmSync(kept, { force: true })
  writeFileSync(at, unit({ ...options, ...(Object.keys(secrets).length ? { envFile: kept } : {}) }), { mode: 0o600 })
  chmodSync(at, 0o600)
  systemctl(['daemon-reload'])
  systemctl(['enable', '--now', unitName(options.board)])
  if (again) systemctl(['restart', unitName(options.board)])
  return at
}

export function uninstall(options: { board: string; home?: string; xdg?: string }): { path: string; wasLoaded: boolean } {
  const at = unitPath(options.board, options.home, options.xdg)
  if (!existsSync(at)) return { path: at, wasLoaded: false }
  try {
    systemctl(['disable', '--now', unitName(options.board)])
  } catch (error) {
    // Refused before the files go: removed while still running, the daemon would run on, and nothing would say so.
    if (refusedProgram(error)) throw error
    // Not loaded: the files go all the same.
  }
  rmSync(at, { force: true })
  rmSync(envPath(options.board, options.home, options.xdg), { force: true })
  try {
    systemctl(['daemon-reload'])
  } catch {
    // No manager to tell: nothing runs the unit.
  }
  return { path: at, wasLoaded: true }
}

/**
 * Where the installed unit starts the daemon, and so its watchers' commands: its `WorkingDirectory=`, or the home folder, where a
 * user's systemd starts a unit that names none. With the `MUSTER_CONFIG` and `XDG_CONFIG_HOME` it gives the daemon, when it gives
 * them. Undefined when none is installed.
 */
export function startsIn(board: string, home = homedir(), xdg?: string): { folder: string; env: Record<string, string> } | undefined {
  let text: string
  try {
    text = readFileSync(unitPath(board, home, xdg), 'utf8')
  } catch {
    return undefined
  }
  const named = /^WorkingDirectory=(.*)$/m.exec(text)?.[1]
  const env: Record<string, string> = {}
  for (const name of ['MUSTER_CONFIG', 'XDG_CONFIG_HOME']) {
    // As `quoted` wrote it: C-style escapes inside the quotes, and `%` doubled.
    const value = new RegExp(`^Environment="${name}=((?:[^"\\\\]|\\\\.)*)"$`, 'm').exec(text)?.[1]
    if (value !== undefined) env[name] = value.replace(/\\(.)/g, (_, char: string) => (char === 'n' ? '\n' : char)).replaceAll('%%', '%')
  }
  return { folder: named === undefined ? home : named.replaceAll('%%', '%'), env }
}

/** Starts the unit now: a clean exit leaves it stopped, so this is how it is tried again. */
export function start(board: string) {
  systemctl(['start', unitName(board)])
}

/** Whether the unit is enabled: installed, and started with the user's session. */
export function loaded(board: string): boolean {
  try {
    systemctl(['is-enabled', '--quiet', unitName(board)])
    return true
  } catch (error) {
    // A systemctl muster won't run says nothing of the unit: that is said, not taken for "not enabled".
    if (refusedProgram(error)) throw error
    return false
  }
}
