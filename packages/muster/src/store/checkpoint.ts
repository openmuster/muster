import { DERIVED_TABLES, STORE_VERSION } from './schema.ts'
import type { Db } from './sqlite.ts'

/**
 * A checkpoint: the tables a fold rebuilds, as they were once every event up to `seq` was applied. `floor` is
 * the last seq removed from the log; events after it are all still there. A board keeps at most one.
 */
export type Checkpoint = { seq: number; floor: number; at: string; version: number }

export function checkpointOf(db: Db): Checkpoint | null {
  return (db.raw.prepare('select seq, floor, at, version from checkpoints').get() as Checkpoint | undefined) ?? null
}

/** The last seq removed from the log: 0 on a board never compacted. */
export const floorOf = (db: Db): number => (db.raw.prepare('select coalesce(max(floor), 0) as floor from checkpoints').get() as { floor: number }).floor

const columnsOf = (db: Db, table: string) => (db.raw.prepare(`pragma table_info(${table})`).all() as { name: string }[]).map((column) => column.name)

/**
 * Keeps the tables as they stand as the checkpoint at `seq`, in place of the one before, and raises the floor:
 * from then on the events at or below it may be deleted, and only those. Runs inside a write transaction, so
 * `seq` is the head and the tables are exactly what the log up to it made.
 */
export function writeCheckpoint(db: Db, point: { seq: number; floor: number; at: string }) {
  db.raw.exec('delete from checkpoint_rows; delete from checkpoints')
  db.raw.prepare('insert into checkpoints (seq, floor, at, version) values (?, ?, ?, ?)').get(point.seq, point.floor, point.at, STORE_VERSION)
  for (const table of DERIVED_TABLES) {
    const pairs = columnsOf(db, table)
      .map((column) => `'${column}', "${column}"`)
      .join(', ')
    db.raw.prepare(`insert into checkpoint_rows (name, n, row) select ?, row_number() over (), json_object(${pairs}) from ${table}`).get(table)
  }
}

/**
 * Puts a checkpoint into a board with empty tables: the checkpoint itself, so the board can be folded again, and
 * each row it keeps. A column the checkpoint lacks, from a later version, takes its default. Search is made
 * again from the messages, since its index keeps no text to copy. Runs inside a write transaction.
 */
export function restoreCheckpoint(source: Db, target: Db, point: Checkpoint) {
  target.raw.prepare('insert into checkpoints (seq, floor, at, version) values (?, ?, ?, ?)').get(point.seq, point.floor, point.at, point.version)
  const copy = target.raw.prepare('insert into checkpoint_rows (name, n, row) values (?, ?, ?)')
  for (const table of DERIVED_TABLES) {
    const known = new Set(columnsOf(target, table))
    for (const saved of source.raw.prepare('select n, row from checkpoint_rows where name = ? order by n').iterate(table) as Iterable<{ n: number; row: string }>) {
      copy.get(table, saved.n, saved.row)
      const row = Object.entries(JSON.parse(saved.row) as Record<string, unknown>).filter(([column]) => known.has(column))
      target.raw
        .prepare(`insert into ${table} (${row.map(([column]) => `"${column}"`).join(', ')}) values (${row.map(() => '?').join(', ')})`)
        .get(...(row.map(([, value]) => value) as never[]))
    }
  }
  target.raw.exec('insert into messages_fts (rowid, text) select id, text from messages where deleted = 0')
}
