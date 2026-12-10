// `mu sources`: the event sources the board module declares, where each writes, which host runs it, and whether it
// is failing. Read from the module and the board's file: nothing is started, and no secret is read.
import type { Board, DeclaredSource } from '../handle.ts'
import type { Spec } from './args.ts'
import { print, type Command } from './context.ts'
import { defaultModule } from './module.ts'

export const SOURCES_SPEC = { value: ['module'], bool: ['no-module'] } as const satisfies Spec

/** One source as `mu sources` shows it. */
export type SourceRow = {
  name: string
  kind: string
  channel: string
  creates: 'message' | 'task'
  for: string | null
  ready: boolean
  on: string | null
  perMinute: number
  enabled: boolean
  /** The host that runs it now, by its lease; null when none does. */
  holder: string | null
  /** How it is failing now, or null while it works. */
  failing: { since: string; looks: number; error: string; message: string } | null
}

/** What each declared source is doing on this board. */
export async function sourceRows(team: Board): Promise<SourceRow[]> {
  return Promise.all(
    team.sources.map(async (source: DeclaredSource) => {
      const holder = source.enabled ? ((await team.backend.leases?.holder(`source:${source.name}`))?.holder ?? null) : null
      const health = (await team.backend.sourceState?.health(source.name)) ?? null
      return {
        name: source.name,
        kind: source.kind,
        channel: source.channel,
        creates: source.creates,
        for: source.for,
        ready: source.ready,
        on: source.on,
        perMinute: source.perMinute,
        enabled: source.enabled,
        holder,
        failing: health ? { since: health.since, looks: health.looks, error: health.error, message: health.message } : null,
      }
    }),
  )
}

/** What a source makes, in a few words: a message, or a task, held or ready, and for whom. */
const makes = (row: SourceRow) => (row.creates === 'message' ? 'message' : `${row.ready ? 'ready task' : 'held task'}${row.for ? ` for ${row.for}` : ''}`)

/** Where it stands: off, failing, run by a host, or run by none. */
function state(row: SourceRow): string {
  if (!row.enabled) return 'disabled'
  const runs = row.holder ? `held by ${row.holder}` : `not running${row.on ? `: runs on ${row.on}` : ''}`
  if (!row.failing) return runs
  return `${runs}  failing since ${row.failing.since} (${row.failing.looks} ${row.failing.looks === 1 ? 'failure' : 'failures'}): ${row.failing.error}: ${row.failing.message}`
}

export const sourcesCommands: Record<string, Command> = {
  sources: {
    spec: SOURCES_SPEC,
    async run(run) {
      const module = run.module ?? null
      const rows = module && !module.error ? await sourceRows(run.team) : []
      return print(run, { module: module ? module.path : null, sources: rows }, () => {
        if (!module) return `module    none: sources are declared in one, ${defaultModule()} or --module`
        if (!rows.length) return `module    ${module.path}\nsources   none: declare them with board({ sources })`
        return [`module    ${module.path}`, ...rows.map((row) => `source    ${row.name}  ${row.kind}  → ${row.channel}  ${makes(row)}  ${state(row)}`)].join('\n')
      })
    },
  },
}
