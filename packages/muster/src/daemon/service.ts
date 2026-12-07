import * as launchd from './launchd.ts'
import * as systemd from './systemd.ts'

/** The service managers `mu daemon install` writes for. */
export type Manager = 'launchd' | 'systemd'

/**
 * Which one keeps the daemon on this machine: launchd on macOS, systemd on Linux, none elsewhere. A
 * `MUSTER_SYSTEMCTL` or `MUSTER_LAUNCHCTL` set says which, as the program to call, so a stand-in works anywhere.
 */
export function managerFor(env: Record<string, string | undefined>, platform: string = process.platform): Manager | null {
  if (env.MUSTER_SYSTEMCTL) return 'systemd'
  if (env.MUSTER_LAUNCHCTL) return 'launchd'
  return platform === 'darwin' ? 'launchd' : platform === 'linux' ? 'systemd' : null
}

/**
 * What `status`, `reset` and `mu doctor` ask of either: the service's name, whether it is installed, to start it, and the folder
 * where the installed one starts the daemon and the variables that place the config folder it gives it (undefined when none is installed).
 */
export const services: Record<Manager, { label: (board: string) => string; loaded: (board: string) => boolean; start: (board: string) => void; startsIn: (board: string, home: string, xdg?: string) => { folder: string; env: Record<string, string> } | undefined }> = {
  launchd: { label: launchd.label, loaded: (board) => launchd.loaded(board), start: (board) => launchd.start(board), startsIn: (board, home) => launchd.startsIn(board, home) },
  systemd: { label: systemd.unitName, loaded: systemd.loaded, start: systemd.start, startsIn: systemd.startsIn },
}
