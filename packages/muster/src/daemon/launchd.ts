import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { refusedProgram, systemProgram } from '../runner/program.ts'

export const label = (board: string) => `dev.muster.daemon.${board}`
export const plistPath = (board: string, home = homedir()) => join(home, 'Library', 'LaunchAgents', `${label(board)}.plist`)

const xml = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

/**
 * The LaunchAgent that keeps a board's daemon running. It restarts after a crash but not after a clean
 * exit, so a daemon that stops on a config error stays stopped instead of respawning forever.
 */
export function plist(options: { board: string; program: string[]; dir?: string; log: string; env?: Record<string, string>; cwd?: string }): string {
  const env = { ...(options.dir ? { MUSTER_DIR: options.dir } : {}), ...options.env }
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(label(options.board))}</string>
  <key>ProgramArguments</key>
  <array>
${options.program.map((part) => `    <string>${xml(part)}</string>`).join('\n')}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(env).map(([key, value]) => `    <key>${xml(key)}</key>\n    <string>${xml(value)}</string>`).join('\n')}
  </dict>
${options.cwd ? `  <key>WorkingDirectory</key>\n  <string>${xml(options.cwd)}</string>\n` : ''}  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>ExitTimeOut</key>
  <integer>60</integer>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>${xml(options.log)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(options.log)}</string>
</dict>
</plist>
`
}

/** The variables that say where muster's config folder is. */
const CONFIG_ENV = ['MUSTER_CONFIG', 'XDG_CONFIG_HOME']

/**
 * Where the installed LaunchAgent starts the daemon, and so its watchers' commands: its `WorkingDirectory`, or `/`, where launchd
 * starts a job that names none. With the variables that place the config folder it gives the daemon (`CONFIG_ENV`). Undefined when
 * none is installed.
 */
export function startsIn(board: string, home = homedir()): { folder: string; env: Record<string, string> } | undefined {
  let text: string
  try {
    text = readFileSync(plistPath(board, home), 'utf8')
  } catch {
    return undefined
  }
  const unxml = (value: string) => value.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')
  const named = /<key>WorkingDirectory<\/key>\s*<string>([^<]*)<\/string>/.exec(text)?.[1]
  const env: Record<string, string> = {}
  for (const name of CONFIG_ENV) {
    const value = new RegExp(`<key>${name}</key>\\s*<string>([^<]*)</string>`).exec(text)?.[1]
    if (value !== undefined) env[name] = unxml(value)
  }
  return { folder: named === undefined ? '/' : unxml(named), env }
}

/** launchctl by its absolute path, or the one `MUSTER_LAUNCHCTL` names: never one in the folder `mu` runs in (see `systemProgram`). */
const launchctl = (args: string[]) => execFileSync(systemProgram('launchctl', 'MUSTER_LAUNCHCTL'), args, { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' })

export function install(options: { board: string; program: string[]; dir?: string; log: string; home?: string; uid?: number; env?: Record<string, string>; cwd?: string }): string {
  // Found before anything is written: a plist left loaded at the next login would run the daemon all the same.
  systemProgram('launchctl', 'MUSTER_LAUNCHCTL')
  const path = plistPath(options.board, options.home)
  mkdirSync(dirname(path), { recursive: true })
  mkdirSync(dirname(options.log), { recursive: true, mode: 0o700 })
  // It holds the value of every secret passed with --env, so it is yours alone to read, whatever the folder allows.
  writeFileSync(path, plist(options), { mode: 0o600 })
  chmodSync(path, 0o600)
  const domain = `gui/${options.uid ?? process.getuid!()}`
  try {
    launchctl(['bootout', `${domain}/${label(options.board)}`])
  } catch {
    // Not loaded yet.
  }
  launchctl(['bootstrap', domain, path])
  return path
}

export function uninstall(options: { board: string; home?: string; uid?: number }): { path: string; wasLoaded: boolean } {
  const path = plistPath(options.board, options.home)
  let wasLoaded = true
  try {
    launchctl(['bootout', `gui/${options.uid ?? process.getuid!()}/${label(options.board)}`])
  } catch (error) {
    // Refused before the plist goes: removed while still loaded, the daemon would run on, and nothing would say so.
    if (refusedProgram(error)) throw error
    wasLoaded = false
  }
  rmSync(path, { force: true })
  return { path, wasLoaded }
}

/** Starts the loaded service now. A clean exit leaves it loaded and stopped, so this is how it is tried again. */
export function start(board: string, uid = process.getuid!()) {
  launchctl(['kickstart', `gui/${uid}/${label(board)}`])
}

export function loaded(board: string, uid = process.getuid!()): boolean {
  try {
    launchctl(['print', `gui/${uid}/${label(board)}`])
    return true
  } catch (error) {
    // A launchctl muster won't run says nothing of the service: that is said, not taken for "not loaded".
    if (refusedProgram(error)) throw error
    return false
  }
}
