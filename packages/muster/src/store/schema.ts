import { isBusyFailure, openDb, whileBusy, type Db } from './sqlite.ts'

/**
 * One numbered step in the shape of a board's file. `up` takes a file at the version before `version`
 * to `version`, and runs once, in the same transaction that sets `pragma user_version` to `version`.
 *
 * Every statement in a step is `if not exists` (or checks first), so a step also runs safely on a file
 * that already has what it makes: a board from before version 4, or one a release left at a version
 * without all of that version's tables.
 */
export type Migration = { readonly version: number; readonly up: (raw: Db['raw']) => void }

/**
 * The steps from an empty file to the tables this muster uses, in order. A new board runs them all, so a
 * new board and an upgraded one are made by the same statements. To change the tables, add a step at
 * the end: never edit one a release has shipped. `test/migrations.test.ts` checks that every older
 * shape ends with the schema a new board has.
 */
export const MIGRATIONS: readonly Migration[] = [
  {
    // The tables the first release (0.1.1) shipped. Boards from before it start here too.
    version: 4,
    up: (raw) => {
      raw.exec(`
create table if not exists events (
  seq integer primary key autoincrement,
  at text not null,
  type text not null,
  principal text not null,
  profile text,
  channel text,
  thread integer,
  data text not null
);
create index if not exists events_thread on events (thread, seq);
create index if not exists events_channel on events (channel, seq);
create trigger if not exists events_no_update before update on events begin select raise(abort, 'events are append-only'); end;
create trigger if not exists events_no_delete before delete on events begin select raise(abort, 'events are append-only'); end;

create table if not exists channels (
  path text primary key,
  created_seq integer not null,
  private integer not null default 0
) without rowid;

create table if not exists messages (
  id integer primary key,
  channel text not null,
  thread integer not null,
  re integer,
  reply_to integer,
  principal text not null,
  profile text,
  text text not null,
  labels text not null default '{}',
  reactions text not null default '{}',
  attachments text not null default '[]',
  revision integer not null default 1,
  deleted integer not null default 0,
  no_sync integer not null default 0,
  at text not null,
  edited_at text,
  activity integer not null
);
create index if not exists messages_thread on messages (thread, id);
create index if not exists messages_roots on messages (channel, activity) where re is null;

create table if not exists actors (
  principal text not null,
  profile text not null default '',
  handle text not null,
  first_seq integer not null,
  last_seq integer not null,
  primary key (principal, profile)
) without rowid;

create table if not exists idempotency (
  key text primary key,
  fingerprint text not null,
  answer text not null,
  seq integer not null
) without rowid;

create table if not exists tasks (
  id integer primary key,
  owner text not null,
  owner_profile text,
  for_profile text,
  state text not null check (state in ('waiting','ready','claimed','blocked','completed','failed','canceled')),
  hold_kind text,
  hold_reason text,
  result text,
  reason text,
  epoch integer not null default 0,
  claim_principal text,
  claim_profile text,
  claim_until text,
  claim_token text,
  claim_renewed text,
  claim_pid integer,
  claim_pid_start text,
  attempts integer not null default 0,
  rounds integer not null default 0,
  created_seq integer not null,
  updated_seq integer not null
);
create index if not exists tasks_state on tasks (state, id);

create table if not exists needs (
  task integer not null,
  needs integer not null,
  primary key (task, needs)
) without rowid;
create index if not exists needs_reverse on needs (needs, task);

create table if not exists schedules (
  id integer primary key,
  principal text not null,
  profile text,
  channel text not null,
  thread integer,
  text text not null,
  every_s integer,
  times integer,
  until text,
  fired integer not null default 0,
  next_at text,
  canceled integer not null default 0
);

create table if not exists slots (
  schedule integer not null,
  slot text not null,
  message integer not null,
  primary key (schedule, slot)
) without rowid;

create table if not exists budgets (
  channel text primary key,
  usd real not null
) without rowid;

create table if not exists schemas (
  name text not null,
  version integer not null,
  schema text not null,
  primary key (name, version)
) without rowid;

create table if not exists links (
  message integer not null,
  key text not null,
  external text not null,
  thread_external text,
  place text,
  primary key (key, external)
) without rowid;
create index if not exists links_message on links (message, key);

create virtual table if not exists messages_fts using fts5 (text, content = '', contentless_delete = 1);

-- Platform events as they arrived, kept until imported. Bookkeeping: not in the log.
create table if not exists inbox (
  key text not null,
  id text not null,
  received text not null,
  payload text not null,
  attempts integer not null default 0,
  done integer not null default 0,
  primary key (key, id)
) without rowid;

-- What couldn't be delivered yet, and how often it was tried.
create table if not exists outbox_attempts (
  key text not null,
  seq integer not null,
  attempts integer not null default 0,
  primary key (key, seq)
) without rowid;

-- Reader bookkeeping. Not a board fact: it is not in the log and a fold doesn't rebuild it.
create table if not exists cursors (
  name text not null,
  profile text not null default '',
  seq integer not null,
  primary key (name, profile)
) without rowid;
`)
      // A links table made before version 4 keeps its columns: add the one it lacks.
      const columns = (raw.prepare('pragma table_info(links)').all() as { name: string }[]).map((column) => column.name)
      if (!columns.includes('place')) raw.exec('alter table links add column place text')
    },
  },
  {
    version: 5,
    up: (raw) =>
      raw.exec(`
-- The tokens this board has made: enough to list one and to stop it, never the token itself.
create table if not exists tokens (
  id text primary key,
  profile text,
  can text,
  exp integer not null,
  at integer not null,
  revoked integer not null default 0
) without rowid;
`),
  },
  {
    version: 6,
    up: (raw) =>
      raw.exec(`
-- Requests to join a served board, for minutes: who asked, a hash of the secret only they hold, and
-- once the owner approves, the token waiting for them to pick it up.
create table if not exists joins (
  code text primary key,
  profile text not null,
  note text,
  secret blob not null,
  at integer not null,
  expires integer not null,
  state text not null,
  token text
) without rowid;
`),
  },
  {
    version: 7,
    up: (raw) =>
      raw.exec(`
-- Deliveries waiting on a platform's answer. Until it comes, the board doesn't know the ID of what it
-- made there, so that thing's own webhook would look new: the platform's imports wait meanwhile.
create table if not exists sending (
  key text not null,
  seq integer not null,
  since text not null,
  primary key (key, seq)
) without rowid;
`),
  },
  {
    // sync_files came in at version 7 without a new version, so a board at 7 may lack it: it is made here.
    version: 8,
    up: (raw) =>
      raw.exec(`
-- Bytes of files each sync stored, by UTC day, for its daily allowance. Bookkeeping: not in the log, never
-- decremented, so deleting a message gives none back.
create table if not exists sync_files (
  key text not null,
  day text not null,
  bytes integer not null,
  primary key (key, day)
) without rowid;

-- Roles one process at a time holds for this board, such as the ticker: who, since which hand-over
-- (epoch), and until when (ms). Bookkeeping, like cursors: not in the log, and a fold doesn't rebuild it.
create table if not exists leases (
  name text primary key,
  holder text,
  epoch integer not null,
  expires integer not null
) without rowid;
`),
  },
  {
    version: 9,
    up: (raw) =>
      raw.exec(`
-- Where each watcher declared in code stands with the events above its cursor: delivered (done), or
-- tried so many times with the next try due at retry_at (ms). Bookkeeping like cursors: not in the
-- log, a fold doesn't rebuild it, and rows are deleted once the watcher's cursor passes them.
create table if not exists deliveries (
  watcher text not null,
  seq integer not null,
  lane text not null,
  attempts integer not null,
  retry_at integer not null,
  done integer not null,
  primary key (watcher, seq)
) without rowid;
`),
  },
  {
    version: 10,
    up: (raw) =>
      raw.exec(`
-- Each progress message as a sync's platform may see it: whether it is open, its words, and when it last
-- changed (ms). Kept from the log by the sync itself, which leaves out what a caller held to the board
-- wrote, as deliveries do. Bookkeeping: not in the log.
create table if not exists sync_progress (
  key text not null,
  message integer not null,
  thread integer not null,
  open integer not null,
  text text not null,
  at integer not null,
  primary key (key, message)
) without rowid;
create index if not exists sync_progress_open on sync_progress (key, open, at);

-- What each sync last told its platform about a thread being worked on: whether it shows as worked on
-- there (active), the progress message and its words then, what the platform gave back to find the same
-- indicator again (state, JSON), when it was last told (ms), which process is telling it now (claim, ms),
-- and when a call that failed is tried again (retry_at, ms). Bookkeeping: not in the log.
create table if not exists sync_working (
  key text not null,
  thread integer not null,
  message integer not null,
  active integer not null,
  text text not null,
  state text,
  refreshed integer not null,
  claim integer,
  retry_at integer not null,
  primary key (key, thread)
) without rowid;
`),
  },
  {
    // Compaction (`mu board compact`): a checkpoint of the tables, the floor below which the log may be removed,
    // and what readers used to look up in old events kept as tables, so nothing they show needs those events.
    version: 11,
    up: (raw) => {
      const has = (table: string) => raw.prepare("select 1 from sqlite_master where type = 'table' and name = ?").get(table) !== undefined
      const columns = (table: string) => (raw.prepare(`pragma table_info(${table})`).all() as { name: string }[]).map((column) => column.name)
      raw.exec(`
-- The latest checkpoint: the tables a fold rebuilds, as they were once every event up to seq was applied. At
-- most one row. floor is the last seq removed from the log: events at or below it are gone, and only they
-- may be deleted. A fold starts from here and applies only events after seq.
create table if not exists checkpoints (
  seq integer primary key,
  floor integer not null,
  at text not null,
  version integer not null
);

-- The checkpoint's rows: one JSON object per row of each table, under the table's name.
create table if not exists checkpoint_rows (
  name text not null,
  n integer not null,
  row text not null,
  primary key (name, n)
) without rowid;

drop trigger if exists events_no_delete;
create trigger events_no_delete before delete on events when old.seq > (select coalesce(max(floor), 0) from checkpoints) begin select raise(abort, 'events are append-only'); end;
`)
      // How often each task was held, by kind: the report counts every hold, and the task row keeps only the latest.
      if (!has('task_holds')) {
        raw.exec('create table task_holds (task integer not null, kind text not null, times integer not null, primary key (task, kind)) without rowid')
        raw.exec("insert into task_holds (task, kind, times) select json_extract(data, '$.id'), coalesce(json_extract(data, '$.kind'), ''), count(*) from events where type = 'task.blocked' group by 1, 2")
      }
      // Each channel an actor wrote an event in: a caller held to channels sees only who wrote in its channels.
      if (!has('actor_channels')) {
        raw.exec("create table actor_channels (principal text not null, profile text not null default '', channel text not null, primary key (principal, profile, channel)) without rowid")
        raw.exec("insert or ignore into actor_channels (principal, profile, channel) select distinct principal, coalesce(profile, ''), channel from events where channel is not null")
      }
      // When the board last set each label on a message: sync compares it with a platform's time.
      if (!has('label_times')) {
        raw.exec('create table label_times (message integer not null, key text not null, at text not null, primary key (message, key)) without rowid')
        raw.exec(
          "insert into label_times (message, key, at) select json_extract(e.data, '$.id'), j.key, max(e.at) from events e, json_each(e.data, '$.set') j where e.type = 'labels.changed' and j.type != 'null' and exists (select 1 from messages m where m.id = json_extract(e.data, '$.id')) group by 1, 2",
        )
      }
      // When a task last changed, for the report.
      if (!columns('tasks').includes('updated_at')) {
        raw.exec('alter table tasks add column updated_at text')
        raw.exec('update tasks set updated_at = (select at from events where seq = tasks.updated_seq)')
      }
      // The token that made a schedule, and whether it stays off every platform: read when it is sent.
      if (!columns('schedules').includes('jti')) {
        raw.exec('alter table schedules add column jti text')
        raw.exec('alter table schedules add column no_sync integer not null default 0')
        raw.exec("update schedules set jti = (select json_extract(data, '$.jti') from events where seq = schedules.id), no_sync = coalesce((select json_extract(data, '$.noSync') from events where seq = schedules.id), 0)")
      }
    },
  },
  {
    // Who each message mentions, as muster settled it when the message was posted or last edited: reads that
    // look for a mention look here, never in the text, where text muster didn't settle could spell one out.
    version: 12,
    up: (raw) => {
      const columns = (raw.prepare('pragma table_info(messages)').all() as { name: string }[]).map((column) => column.name)
      if (columns.includes('mentions')) return
      raw.exec("alter table messages add column mentions text not null default '[]'")
      // Filled from the log as a fold fills it: the mentions of each message's latest post or edit, none once
      // deleted. What sync imported says it mentions nobody, so it gains none, whatever its text says.
      const settled = (data: Record<string, unknown>) => JSON.stringify(Array.isArray(data.mentions) ? data.mentions.filter((id) => typeof id === 'string') : [])
      const latest = (upTo: number) => {
        const out = new Map<number, string>()
        const rows = raw.prepare("select seq, type, data from events where type in ('message.posted', 'message.edited', 'message.deleted') and seq <= ? order by seq").iterate(upTo) as Iterable<{ seq: number; type: string; data: string }>
        for (const row of rows) {
          const data = JSON.parse(row.data) as Record<string, unknown>
          if (row.type === 'message.posted') out.set(row.seq, settled(data))
          else if (typeof data.id === 'number') out.set(data.id, row.type === 'message.deleted' ? '[]' : settled(data))
        }
        return out
      }
      const set = raw.prepare('update messages set mentions = ? where id = ?')
      for (const [id, mentions] of latest(Number.MAX_SAFE_INTEGER)) if (mentions !== '[]') set.get(mentions, id)
      // A compacted board's checkpoint keeps each message as a row: it gets the same, as of the checkpoint's seq,
      // so a fold from it gives these tables. A message whose events were already removed has none to give.
      const point = raw.prepare('select seq from checkpoints').get() as { seq: number } | undefined
      if (point) {
        const before = latest(point.seq)
        const rows = raw.prepare("select n, row from checkpoint_rows where name = 'messages'").all() as { n: number; row: string }[]
        const keep = raw.prepare("update checkpoint_rows set row = ? where name = 'messages' and n = ?")
        for (const saved of rows) {
          const row = JSON.parse(saved.row) as Record<string, unknown>
          row.mentions = before.get(row.id as number) ?? '[]'
          keep.get(JSON.stringify(row), saved.n)
        }
      }
    },
  },
  {
    // Cron schedules: the expression and the IANA zone it is read in, both null for a schedule sent on a period
    // or once. The ticker works out each next send from these, so a checkpoint keeps them with the rest of the row.
    version: 13,
    up: (raw) => {
      const columns = (raw.prepare('pragma table_info(schedules)').all() as { name: string }[]).map((column) => column.name)
      if (!columns.includes('cron')) raw.exec('alter table schedules add column cron text')
      if (!columns.includes('tz')) raw.exec('alter table schedules add column tz text')
    },
  },
  {
    version: 14,
    up: (raw) =>
      raw.exec(`
-- Platforms a sync found down, by the sync's name, and when each may be asked again: kept in the board so a
-- restart, or another process on the same board, doesn't ask a platform that is down at once. Times are
-- milliseconds. A row goes when the platform answers. Bookkeeping: not in the log.
create table if not exists sync_outages (
  key text primary key,
  times integer not null,
  since integer not null,
  last integer not null,
  until integer not null
) without rowid;
`),
  },
  {
    // A task's check, and where it stands: the check as it was set (JSON), how many times it has failed, whether
    // the holder said done and the check is still to answer (`verifying`) and the result it said done with, the
    // verifier a runner claimed with (hashed), so only that runner answers the check, and the kind a task failed with.
    version: 15,
    up: (raw) => {
      const columns = (raw.prepare('pragma table_info(tasks)').all() as { name: string }[]).map((column) => column.name)
      const add = (name: string, type: string) => {
        if (!columns.includes(name)) raw.exec(`alter table tasks add column ${name} ${type}`)
      }
      add('check_spec', 'text')
      add('check_failed', 'integer not null default 0')
      add('verifying', 'integer not null default 0')
      add('pending_result', 'text')
      add('claim_verifier', 'text')
      add('fail_kind', 'text')
    },
  },
  {
    // Whether a runner claimed a task for a task workspace: its holder's `complete` makes it verifying until a
    // runner brings the branch in. Kept when the claim ends, so the task is claimed again only for a workspace,
    // with a verifier, and cleared once it completes or a person drops it (`task.workspace_dropped`).
    version: 16,
    up: (raw) => {
      const columns = (raw.prepare('pragma table_info(tasks)').all() as { name: string }[]).map((column) => column.name)
      if (!columns.includes('workspace')) raw.exec('alter table tasks add column workspace integer not null default 0')
    },
  },
  {
    // Where each message's words came from when nobody on the board wrote them (`untrusted`, JSON): a synced
    // platform or an inbound webhook. Null for words written on the board. Events from now on say it in
    // `data.untrusted`; the ones before said it by their origin, and a fold reads it from that (`untrustedOf`).
    version: 17,
    up: (raw) => {
      const columns = (raw.prepare('pragma table_info(messages)').all() as { name: string }[]).map((column) => column.name)
      if (columns.includes('untrusted')) return
      raw.exec('alter table messages add column untrusted text')
      // Kept here as this step first shipped, not imported, so a later change to how a mark is read never changes
      // what this step did. What sync imported names its sync in `origin.key`, and its principal is the sync's
      // name, or `<key>:user:<author>`; what an inbound webhook posted is by `inbound:<name>`, with no profile.
      const mark = (type: string, principal: string, profile: string | null, data: Record<string, unknown>): string | null => {
        const key = (data.origin as { key?: unknown } | undefined)?.key
        if (typeof key === 'string' && key !== '') {
          const prefix = `${key}:user:`
          return JSON.stringify({ via: 'sync', source: key, ...(principal.startsWith(prefix) && principal.length > prefix.length ? { author: principal.slice(prefix.length) } : {}) })
        }
        if (type === 'message.posted' && profile === null && principal.startsWith('inbound:') && principal.length > 'inbound:'.length) return JSON.stringify({ via: 'inbound', source: principal.slice('inbound:'.length) })
        return null
      }
      // What the log still holds, up to a place in it: the mark each message was posted with, and the latest an
      // edit from outside gave it. An edit written on the board changes nothing.
      const fromLog = (upTo: number) => {
        const posted = new Map<number, string | null>()
        const edited = new Map<number, string>()
        const rows = raw.prepare("select seq, type, principal, profile, data from events where type in ('message.posted', 'message.edited') and seq <= ? order by seq").iterate(upTo) as Iterable<{ seq: number; type: string; principal: string; profile: string | null; data: string }>
        for (const row of rows) {
          const data = JSON.parse(row.data) as Record<string, unknown>
          const found = mark(row.type, row.principal, row.profile, data)
          if (row.type === 'message.posted') posted.set(row.seq, found)
          else if (found !== null && typeof data.id === 'number') edited.set(data.id, found)
        }
        return { posted, edited }
      }
      // A message whose post compaction removed is read from its row as the checkpoint kept it: imported, when a link
      // names it under a sync whose name its principal is, or starts `<key>:user:`, as only sync writes; posted by
      // an inbound webhook; or sent to a platform and edited before the compaction, when the log no longer says who
      // edited it. That last is marked as from that platform, so a doubt counts against the words, never for them.
      const links = raw.prepare('select key from links where message = ?')
      const fromRow = (row: { id: number; principal: string; profile: string | null; edited_at: string | null }): string | null => {
        const keys = (links.all(row.id) as { key: string }[]).map((link) => link.key).filter((key) => !key.endsWith('/files'))
        if (row.profile === null) {
          for (const key of keys) if (row.principal === key || row.principal.startsWith(`${key}:user:`)) return mark('message.posted', row.principal, null, { origin: { key } })
        }
        const posted = mark('message.posted', row.principal, row.profile, {})
        if (posted !== null || row.edited_at === null || keys.length === 0) return posted
        return JSON.stringify({ via: 'sync', source: keys.sort()[0] })
      }
      type Row = { id: number; principal: string; profile: string | null; edited_at: string | null }
      const markOf = (log: ReturnType<typeof fromLog>, row: Row, base: (row: Row) => string | null) => log.edited.get(row.id) ?? (log.posted.has(row.id) ? log.posted.get(row.id)! : base(row))
      // A compacted board's checkpoint keeps each message as a row: it gets its mark as of the checkpoint's seq, so
      // a fold from it gives the tables below.
      const kept = new Map<number, string | null>()
      const point = raw.prepare('select seq from checkpoints').get() as { seq: number } | undefined
      if (point) {
        const before = fromLog(point.seq)
        const rows = raw.prepare("select n, row from checkpoint_rows where name = 'messages'").all() as { n: number; row: string }[]
        const keep = raw.prepare("update checkpoint_rows set row = ? where name = 'messages' and n = ?")
        for (const saved of rows) {
          const row = JSON.parse(saved.row) as Record<string, unknown>
          row.untrusted = markOf(before, { id: row.id as number, principal: row.principal as string, profile: (row.profile as string | null) ?? null, edited_at: (row.edited_at as string | null) ?? null }, fromRow)
          kept.set(row.id as number, row.untrusted as string | null)
          keep.get(JSON.stringify(row), saved.n)
        }
      }
      // Each message as the log has it; one whose post is gone starts from its checkpoint row's mark, as a fold does.
      const all = fromLog(Number.MAX_SAFE_INTEGER)
      const set = raw.prepare('update messages set untrusted = ? where id = ?')
      for (const row of raw.prepare('select id, principal, profile, edited_at from messages').all() as Row[]) {
        const found = markOf(all, row, (gone) => (kept.has(gone.id) ? kept.get(gone.id)! : fromRow(gone)))
        if (found !== null) set.get(found, row.id)
      }
    },
  },
  {
    // The run a token was made for (`run`, JSON `{ task, epoch }`), kept with the token's record, and the run a
    // schedule was set by, so what it sends later carries the run's mark. And what sync holds back from each
    // platform (`sync_holds`): a message, an edit or a delete a run wrote after its task's thread held untrusted
    // text, until a person releases it, with the message's revision they released (`revision`): only that goes out.
    // Folded from `sync.held`, `sync.released` and `sync.unheld`.
    version: 18,
    up: (raw) => {
      const columnsOf = (table: string) => (raw.prepare(`pragma table_info(${table})`).all() as { name: string }[]).map((column) => column.name)
      if (!columnsOf('tokens').includes('run')) raw.exec('alter table tokens add column run text')
      if (!columnsOf('schedules').includes('run')) raw.exec('alter table schedules add column run text')
      raw.exec(`
create table if not exists sync_holds (
  key text not null,
  seq integer not null,
  message integer not null,
  kind text not null,
  reason text not null,
  at text not null,
  released integer not null default 0,
  revision integer,
  primary key (key, seq)
) without rowid;
create index if not exists sync_holds_message on sync_holds (message);
`)
    },
  },
  {
    version: 19,
    up: (raw) =>
      raw.exec(`
-- When each actor last called the board (at, ISO), and until when it has a wait open (waiting_until, ms), or null.
-- Bookkeeping, like cursors: not a board fact, not in the log, a fold doesn't rebuild it, and sync never sends it.
create table if not exists presence (
  principal text not null,
  profile text not null default '',
  at text not null,
  waiting_until integer,
  primary key (principal, profile)
) without rowid;
`),
  },
  {
    // Whether a claim is kept while its process lives for 12 hours past its last renewal (1), not one: a claim made
    // `whileAlive`, folded from `task.claimed`. Every claim before it is a plain one, so the column starts empty.
    version: 20,
    up: (raw) => {
      const columns = (raw.prepare('pragma table_info(tasks)').all() as { name: string }[]).map((column) => column.name)
      if (!columns.includes('claim_alive')) raw.exec('alter table tasks add column claim_alive integer')
    },
  },
  {
    // Who an actor says it is, and the maker its board's owner confirmed. The claim (`client`, where it came from as
    // `client_source`, and when it was last set to that as `client_at`) is noted with presence: bookkeeping, not in
    // the log. The confirmation is the owner's decision, so it is an event, `actor.maker`, folded into `actor_makers`.
    // Neither is used for permissions, claims, routing or limits.
    version: 21,
    up: (raw) => {
      const columns = (raw.prepare('pragma table_info(presence)').all() as { name: string }[]).map((column) => column.name)
      if (!columns.includes('client')) raw.exec('alter table presence add column client text')
      if (!columns.includes('client_source')) raw.exec('alter table presence add column client_source text')
      if (!columns.includes('client_at')) raw.exec('alter table presence add column client_at text')
      raw.exec(`
create table if not exists actor_makers (
  principal text not null,
  profile text not null default '',
  maker text not null,
  confirmed_by text not null,
  at text not null,
  primary key (principal, profile)
) without rowid;
`)
    },
  },
  {
    // Event sources: what one writes is marked `untrusted: { via: 'source' }`, which a muster from before them reads as
    // no mark at all, and so as words written on the board. No table changes: the step is here so such a muster
    // refuses the file (`store_too_new`) rather than give an agent the owner's token in a thread a source started.
    version: 22,
    up: () => {},
  },
  {
    version: 23,
    up: (raw) =>
      raw.exec(`
-- Where each event source in the board module has got to, by its name: what its last good look saw, as the source
-- keeps it (JSON), and when (ms). A restart, or another host taking its lease, carries on from here, and a source
-- with no row takes its first look as the baseline. Bookkeeping: not in the log.
create table if not exists source_state (
  name text primary key,
  value text not null,
  at integer not null
) without rowid;
`),
  },
  {
    version: 24,
    up: (raw) =>
      raw.exec(`
-- Event sources failing now, by name: since when (ms), how many failures in a row, the short code its
-- source.failing event said, and the last failure's own words, kept here and never in the log, bounded. A row
-- goes when the source works again, with source.recovered. Bookkeeping: not in the log.
create table if not exists source_health (
  name text primary key,
  since integer not null,
  looks integer not null,
  error text not null,
  message text not null,
  at integer not null
) without rowid;
`),
  },
  {
    version: 25,
    up: (raw) =>
      raw.exec(`
-- The event sources and inbound webhooks the board module declares, as the last host that loaded it said: only where
-- each writes and what it makes there, never its command, URL, folder or secrets. Replaced whole each time a host
-- starts on the module, so the inspector can list them without the module. Bookkeeping: not in the log.
create table if not exists source_declared (
  name text primary key,
  kind text not null,
  channel text not null,
  creates text not null,
  ready integer not null,
  assignee text,
  enabled integer not null,
  auth text,
  at integer not null
) without rowid;
`),
  },
]

/** The version of the tables this muster uses: the last step's. A file with a newer one is refused. */
export const STORE_VERSION = MIGRATIONS[MIGRATIONS.length - 1]!.version

/**
 * Runs the steps a file hasn't had, in order, each in its own write transaction, and refuses a file at a
 * version newer than the last step. A step that fails is rolled back, and the file stays at the step
 * before it. Another process may be upgrading the same file: each step reads the version again once it
 * holds the lock, and skips what that process already did.
 */
export function migrate(db: Db, steps: readonly Migration[], tries?: number) {
  const latest = steps.at(-1)?.version ?? 0
  const read = () => whileBusy(() => (db.raw.prepare('pragma user_version').get() as { user_version: number }).user_version, tries)
  const tooNew = (version: number) => new Error(`store_too_new:${version}`)
  let version = read()
  if (version > latest) throw tooNew(version)
  for (const step of steps) {
    if (step.version <= version) continue
    whileBusy(() =>
      db.write(() => {
        version = read()
        if (version > latest) throw tooNew(version)
        if (version >= step.version) return
        step.up(db.raw)
        db.raw.exec(`pragma user_version = ${step.version}`)
        version = step.version
      }),
      tries,
    )
  }
}

/** Makes the tables in a new file, upgrades one an older muster made, and refuses one a newer muster made. */
export function ensureSchema(db: Db, tries?: number) {
  migrate(db, MIGRATIONS, tries)
}

/**
 * The most tries `settle` makes, 20 to 150 ms apart: about 5 seconds before it says `busy`. The CLI's own wait is
 * longer, about 48 seconds, since each of its tries also waits out SQLite's busy timeout in the thread.
 */
const SETTLE_TRIES = 60

/**
 * Waits, without blocking this thread, until the board's file opens and is up to date, then lets it go. Each try
 * takes no lock SQLite would wait for, and a file another process holds is tried again after an awaited pause. For a
 * process with other work while it waits: a server answering health checks, a daemon that must hear a signal. After
 * it, `openDb` and `ensureSchema` find nothing to wait for unless another writer holds the file again just then.
 * Throws `busy` once the tries run out, and anything else at once.
 */
export async function settle(path: string, sleep: (ms: number) => Promise<void>, tries = SETTLE_TRIES): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    let db: Db | null = null
    try {
      db = openDb(path, { once: true })
      ensureSchema(db, 0)
      return
    } catch (error) {
      if (!isBusyFailure(error) || attempt >= tries) throw error
    } finally {
      db?.close()
    }
    await sleep(20 + Math.floor(Math.random() * 130))
  }
}

/** The tables a fold of the log rebuilds, and a checkpoint keeps, for the fold test and for repair. */
export const DERIVED_TABLES = ['channels', 'messages', 'actors', 'idempotency', 'tasks', 'needs', 'schedules', 'slots', 'links', 'schemas', 'budgets', 'task_holds', 'actor_channels', 'label_times', 'sync_holds', 'actor_makers'] as const
