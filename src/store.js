/**
 * Local store in SQLite (node:sqlite): tasks of the `local` tracker and the history
 * of runs and reports, in <root>/.crewboss/crewboss.db.
 *
 * Schema changes are append-only migrations: `meta.schema_version` records the last
 * one applied, each pending migration runs in its own transaction, and a database
 * newer than this code is refused.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { StoreError } from './errors.js';
import { isDue } from './due.js';
import { isLockHeld, processAlive } from './lock.js';
import { isoNow } from './rundir.js';
import { filterDoneSince } from './task-time.js';

export const STORE_DIR = '.crewboss';
export const STORE_FILE = 'crewboss.db';

/** Ordered schema migrations. Only ever append; never edit a released one. */
export const MIGRATIONS = [
  {
    version: 1,
    sql: `
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        project TEXT NOT NULL,
        title TEXT NOT NULL,
        notes TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'done')),
        priority TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('high', 'medium', 'low')),
        assignee TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX tasks_project_status ON tasks (project, status);

      CREATE TABLE runs (
        id INTEGER PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('agent', 'routine')),
        name TEXT NOT NULL,
        tool TEXT,
        model TEXT,
        status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'ok', 'issues', 'error', 'skipped')),
        exit_code INTEGER,
        dry_run INTEGER NOT NULL DEFAULT 0,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        duration_ms INTEGER,
        log_dir TEXT,
        summary TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX runs_kind_name_started ON runs (kind, name, started_at);

      CREATE TABLE reports (
        id INTEGER PRIMARY KEY,
        run_id INTEGER REFERENCES runs (id) ON DELETE SET NULL,
        project TEXT NOT NULL,
        source TEXT NOT NULL,
        title TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('ok', 'issues', 'error', 'skipped')),
        summary TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX reports_source_created ON reports (source, created_at);

      CREATE TABLE findings (
        id INTEGER PRIMARY KEY,
        report_id INTEGER NOT NULL REFERENCES reports (id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        severity TEXT NOT NULL CHECK (severity IN ('high', 'medium', 'low')),
        title TEXT NOT NULL,
        evidence TEXT NOT NULL,
        proposal TEXT NOT NULL,
        task_id TEXT
      );
      CREATE INDEX findings_report ON findings (report_id);
    `,
  },
  {
    version: 2,
    sql: `
      CREATE TABLE task_comments (
        id INTEGER PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
        author TEXT NOT NULL DEFAULT '',
        body TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX task_comments_task ON task_comments (task_id, id);

      ALTER TABLE runs ADD COLUMN pid INTEGER;
    `,
  },
  {
    // The full-text index (memory_fts) is not part of the migration: it needs FTS5,
    // which some supported Node versions lack. ensureMemoryIndex() manages it.
    version: 3,
    sql: `
      CREATE TABLE memory (
        id INTEGER PRIMARY KEY,
        scope TEXT NOT NULL,
        text TEXT NOT NULL,
        author TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX memory_scope_created ON memory (scope, created_at);
    `,
  },
  {
    // The working directory of agent runs, exposed as a repository name by the API.
    version: 4,
    sql: 'ALTER TABLE runs ADD COLUMN work_dir TEXT;',
  },
  {
    // The channel between a run's agent and whoever launched it. `out` goes agent -> launcher,
    // `in` goes launcher -> agent (read_at is set when the agent reads it with `crewboss inbox`).
    version: 5,
    sql: `
      CREATE TABLE run_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id INTEGER NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
        at TEXT NOT NULL,
        direction TEXT NOT NULL CHECK (direction IN ('out', 'in')),
        kind TEXT NOT NULL CHECK (kind IN ('started', 'finished', 'blocked', 'question', 'note', 'reply')),
        message TEXT NOT NULL,
        read_at TEXT
      );
      CREATE INDEX run_events_run ON run_events (run_id, id);
    `,
  },
  {
    // Presence of main sessions, kept by `crewboss presence`
    // from Claude Code hooks, and the session each run was launched with --notify (runs.notify).
    version: 6,
    sql: `
      CREATE TABLE presence (
        session TEXT PRIMARY KEY,
        state TEXT NOT NULL CHECK (state IN ('busy', 'idle')),
        cwd TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL,
        started_at TEXT NOT NULL
      );

      ALTER TABLE runs ADD COLUMN notify TEXT;
    `,
  },
  {
    // Display name of a presence (the session itself can be a socket address such as uds:/tmp/cc-socks/1.sock).
    version: 7,
    sql: `
      ALTER TABLE presence ADD COLUMN label TEXT NOT NULL DEFAULT '';
    `,
  },
  {
    version: 8,
    sql: 'ALTER TABLE tasks ADD COLUMN due TEXT;',
  },
  {
    version: 9,
    sql: `
      ALTER TABLE tasks ADD COLUMN done_at TEXT;
      UPDATE tasks SET done_at = NULLIF(updated_at, '') WHERE status = 'done';
      UPDATE tasks SET updated_at = COALESCE(NULLIF(updated_at, ''), NULLIF(created_at, ''), strftime('%Y-%m-%dT%H:%M:%S+00:00', 'now'));
    `,
  },
  {
    version: 10,
    sql: 'ALTER TABLE runs ADD COLUMN preflight_required INTEGER NOT NULL DEFAULT 0;',
  },
  {
    version: 11,
    sql: `
      CREATE TABLE duties (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        goal TEXT NOT NULL,
        persona TEXT,
        size TEXT CHECK (size IN ('small', 'medium', 'large')),
        mode TEXT NOT NULL DEFAULT 'read' CHECK (mode IN ('read', 'write')),
        project TEXT,
        assignee TEXT,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'done')),
        next_check_at TEXT NOT NULL,
        last_run_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX duties_due ON duties (status, next_check_at);
      CREATE TABLE duty_runs (
        id INTEGER PRIMARY KEY,
        duty_id TEXT NOT NULL REFERENCES duties (id) ON DELETE CASCADE,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        status TEXT NOT NULL CHECK (status IN ('running', 'ok', 'issues', 'error', 'skipped')),
        summary TEXT NOT NULL DEFAULT '',
        actions TEXT NOT NULL DEFAULT '[]',
        next_check_at TEXT,
        log_dir TEXT
      );
      CREATE INDEX duty_runs_duty ON duty_runs (duty_id, id);
    `,
  },
  {
    version: 12,
    sql: `
      CREATE TABLE duties_v12 (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        goal TEXT NOT NULL,
        persona TEXT,
        size TEXT CHECK (size IN ('small', 'medium', 'large')),
        mode TEXT NOT NULL DEFAULT 'read' CHECK (mode IN ('read', 'write')),
        project TEXT,
        assignee TEXT,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'done')),
        next_check_at TEXT,
        last_run_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        awaiting_reply INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO duties_v12 (id, title, goal, persona, size, mode, project, assignee, status,
        next_check_at, last_run_at, created_at, updated_at)
        SELECT id, title, goal, persona, size, mode, project, assignee, status,
          next_check_at, last_run_at, created_at, updated_at FROM duties;
      CREATE TABLE duty_runs_v12 AS SELECT * FROM duty_runs;
      DROP TABLE duties;
      ALTER TABLE duties_v12 RENAME TO duties;
      CREATE INDEX duties_due ON duties (status, next_check_at);
      INSERT INTO duty_runs (id, duty_id, started_at, finished_at, status, summary, actions, next_check_at, log_dir)
        SELECT id, duty_id, started_at, finished_at, status, summary, actions, next_check_at, log_dir FROM duty_runs_v12;
      DROP TABLE duty_runs_v12;
      CREATE TABLE duty_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        duty_id TEXT NOT NULL REFERENCES duties (id) ON DELETE CASCADE,
        at TEXT NOT NULL,
        direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
        kind TEXT NOT NULL CHECK (kind IN ('message', 'question', 'error')),
        text TEXT NOT NULL,
        ref TEXT,
        delivered_at TEXT,
        read_at TEXT
      );
      CREATE INDEX duty_messages_duty ON duty_messages (duty_id, id);
      CREATE INDEX duty_messages_ref ON duty_messages (ref);
      CREATE INDEX duty_messages_pending ON duty_messages (direction, delivered_at, id);
    `,
  },
  {
    version: 13,
    sql: `
      CREATE TABLE dots (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        persona TEXT,
        size TEXT CHECK (size IN ('small', 'medium', 'large')),
        mode TEXT NOT NULL DEFAULT 'write' CHECK (mode IN ('read', 'write')),
        rules TEXT NOT NULL DEFAULT '',
        brief_at TEXT,
        last_brief_on TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      ALTER TABLE duties ADD COLUMN dot_id TEXT REFERENCES dots (id) ON DELETE SET NULL;
      ALTER TABLE duties ADD COLUMN role TEXT NOT NULL DEFAULT 'responsibility' CHECK (role IN ('responsibility', 'home'));
      CREATE INDEX duties_dot ON duties (dot_id, role);
    `,
  },
  {
    version: 14,
    sql: `
      ALTER TABLE duties ADD COLUMN session_id TEXT;
      ALTER TABLE duties ADD COLUMN session_started_at TEXT;
      ALTER TABLE duties ADD COLUMN wake_reasons TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE duties ADD COLUMN timeout_minutes INTEGER;
    `,
  },
  {
    version: 15,
    sql: `
      CREATE TABLE duty_messages_v15 (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        duty_id TEXT NOT NULL REFERENCES duties (id) ON DELETE CASCADE,
        at TEXT NOT NULL,
        direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
        kind TEXT NOT NULL CHECK (kind IN ('message', 'update', 'question', 'error')),
        text TEXT NOT NULL,
        ref TEXT,
        delivered_at TEXT,
        read_at TEXT
      );
      INSERT INTO duty_messages_v15 (id, duty_id, at, direction, kind, text, ref, delivered_at, read_at)
        SELECT id, duty_id, at, direction, kind, text, ref, delivered_at, read_at FROM duty_messages;
      DROP TABLE duty_messages;
      ALTER TABLE duty_messages_v15 RENAME TO duty_messages;
      UPDATE duty_messages SET kind = 'update' WHERE direction = 'out' AND kind = 'message'
        AND delivered_at IS NULL AND duty_id IN
        (SELECT id FROM duties WHERE dot_id IS NOT NULL AND role = 'responsibility');
      CREATE INDEX duty_messages_duty ON duty_messages (duty_id, id);
      CREATE INDEX duty_messages_ref ON duty_messages (ref);
      CREATE INDEX duty_messages_pending ON duty_messages (direction, delivered_at, id);
    `,
  },
  {
    version: 16,
    sql: `
      ALTER TABLE duties ADD COLUMN deep_size TEXT CHECK (deep_size IN ('small', 'medium', 'large'));
      ALTER TABLE duties ADD COLUMN deep_allow_paid INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE duties ADD COLUMN deep_max_per_hour INTEGER NOT NULL DEFAULT 4;
      ALTER TABLE duty_runs ADD COLUMN deep INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE duty_runs ADD COLUMN tier TEXT;
      ALTER TABLE duty_runs ADD COLUMN model TEXT;
    `,
  },
  {
    version: 17,
    sql: `
      CREATE TABLE watches (
        id TEXT PRIMARY KEY,
        dot_id TEXT NOT NULL REFERENCES dots(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        command TEXT NOT NULL,
        every_minutes INTEGER NOT NULL DEFAULT 15 CHECK (every_minutes BETWEEN 5 AND 1440),
        last_output TEXT,
        last_hash TEXT,
        last_run_at TEXT,
        next_run_at TEXT,
        last_error TEXT,
        error_count INTEGER NOT NULL DEFAULT 0,
        failure_notified INTEGER NOT NULL DEFAULT 0,
        last_change_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused'))
      );
      CREATE INDEX watches_due ON watches (status, next_run_at);
      CREATE INDEX watches_dot ON watches (dot_id);
    `,
  },
  {
    version: 18,
    sql: 'ALTER TABLE duty_messages ADD COLUMN author TEXT;',
  },
  {
    version: 19,
    sql: 'ALTER TABLE duties ADD COLUMN digest TEXT;',
  },
  {
    version: 20,
    sql: 'ALTER TABLE dots ADD COLUMN paused_at TEXT;',
  },
  {
    version: 21,
    // Foreign keys are disabled around this transaction by migrate; child tables keep
    // pointing to runs while the parent is rebuilt with the wider kind constraint.
    rebuildRuns: true,
    sql: `
      CREATE TABLE runs_v21 (
        id INTEGER PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('agent', 'routine', 'duty')),
        name TEXT NOT NULL,
        tool TEXT,
        model TEXT,
        status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'ok', 'issues', 'error', 'skipped')),
        exit_code INTEGER,
        dry_run INTEGER NOT NULL DEFAULT 0,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        duration_ms INTEGER,
        log_dir TEXT,
        summary TEXT NOT NULL DEFAULT '',
        pid INTEGER,
        work_dir TEXT,
        notify TEXT,
        preflight_required INTEGER NOT NULL DEFAULT 0,
        duty_id TEXT REFERENCES duties (id) ON DELETE CASCADE,
        actions TEXT NOT NULL DEFAULT '[]',
        next_check_at TEXT,
        deep INTEGER NOT NULL DEFAULT 0,
        tier TEXT
      );
      INSERT INTO runs_v21 (id, kind, name, tool, model, status, exit_code, dry_run,
        started_at, ended_at, duration_ms, log_dir, summary, pid, work_dir, notify, preflight_required)
        SELECT id, kind, name, tool, model, status, exit_code, dry_run,
          started_at, ended_at, duration_ms, log_dir, summary, pid, work_dir, notify, preflight_required FROM runs;
      INSERT INTO runs_v21 (kind, name, model, status, started_at, ended_at, duration_ms,
        log_dir, summary, duty_id, actions, next_check_at, deep, tier)
        SELECT 'duty', d.title, r.model, r.status, r.started_at, r.finished_at,
          CASE WHEN r.finished_at IS NOT NULL THEN ROUND((julianday(r.finished_at) - julianday(r.started_at)) * 86400000) END,
          r.log_dir, r.summary, r.duty_id, r.actions, r.next_check_at, r.deep, r.tier
          FROM duty_runs r JOIN duties d ON d.id = r.duty_id ORDER BY r.id;
      DROP TABLE runs;
      ALTER TABLE runs_v21 RENAME TO runs;
      CREATE INDEX runs_kind_name_started ON runs (kind, name, started_at);
      CREATE INDEX runs_duty_id ON runs (duty_id, id);
      DROP TABLE duty_runs;
    `,
  },
];

export const PRESENCE_STATES = ['busy', 'idle'];

export const EVENT_DIRECTIONS = ['out', 'in'];
export const EVENT_KINDS = ['started', 'finished', 'blocked', 'question', 'note', 'reply'];
/** Kinds an agent can send with `crewboss notify` (started and finished are crewboss's own). */
export const NOTIFY_KINDS = ['blocked', 'question', 'note'];

const MEMORY_TRIGGERS = {
  memory_ai: `CREATE TRIGGER IF NOT EXISTS memory_ai AFTER INSERT ON memory BEGIN
      INSERT INTO memory_fts (rowid, text) VALUES (new.id, new.text); END`,
  memory_ad: `CREATE TRIGGER IF NOT EXISTS memory_ad AFTER DELETE ON memory BEGIN
      INSERT INTO memory_fts (memory_fts, rowid, text) VALUES ('delete', old.id, old.text); END`,
  memory_au: `CREATE TRIGGER IF NOT EXISTS memory_au AFTER UPDATE ON memory BEGIN
      INSERT INTO memory_fts (memory_fts, rowid, text) VALUES ('delete', old.id, old.text);
      INSERT INTO memory_fts (rowid, text) VALUES (new.id, new.text); END`,
};

/** True if this SQLite build has the FTS5 module (Node 22.13 does not). */
export function hasFts5(db) {
  try {
    db.exec('CREATE VIRTUAL TABLE temp.crewboss_fts5_probe USING fts5(x); DROP TABLE temp.crewboss_fts5_probe;');
    return true;
  } catch {
    return false;
  }
}

/**
 * Keep the FTS5 index of memory in step with this SQLite build. With FTS5, create
 * memory_fts and its triggers if missing and rebuild it from memory. Without FTS5,
 * drop the triggers (they would make every write fail) and leave search to LIKE.
 * Returns whether full-text search is available.
 */
export function ensureMemoryIndex(db, available = hasFts5(db)) {
  const names = Object.keys(MEMORY_TRIGGERS);
  const existing = new Set(db.prepare(`SELECT name FROM sqlite_master WHERE name IN (${['memory_fts', ...names].map(() => '?').join(', ')})`)
    .all('memory_fts', ...names).map((row) => row.name));
  if (!available) {
    for (const name of names) if (existing.has(name)) db.exec(`DROP TRIGGER IF EXISTS ${name}`);
    return false;
  }
  if (existing.has('memory_fts') && names.every((name) => existing.has(name))) return true;
  inTransaction(db, () => {
    db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5 (text, content = 'memory', content_rowid = 'id')");
    for (const sql of Object.values(MEMORY_TRIGGERS)) db.exec(sql);
    db.exec("INSERT INTO memory_fts (memory_fts) VALUES ('rebuild')");
  });
  return true;
}

const NOTE_COLUMNS = 'memory.id, memory.scope, memory.text, memory.author, memory.created_at, memory.updated_at';

export const TASK_STATUSES = ['open', 'in_progress', 'done'];
export const TASK_PRIORITIES = ['high', 'medium', 'low'];
const TASK_FIELDS = ['title', 'notes', 'status', 'priority', 'assignee', 'due'];
const DUTY_FIELDS = ['title', 'goal', 'persona', 'size', 'mode', 'project', 'assignee', 'dot_id', 'timeout_minutes',
  'deep_size', 'deep_allow_paid', 'deep_max_per_hour'];

/** Duty rows carry wake_reasons as JSON text; callers get an array. */
function dutyRow(row) {
  if (!row) return null;
  let reasons = [];
  try { reasons = JSON.parse(row.wake_reasons ?? '[]'); } catch { /* keep empty */ }
  return {
    ...row,
    wake_reasons: Array.isArray(reasons) ? reasons : [],
    ...('deep_allow_paid' in row ? { deep_allow_paid: Boolean(row.deep_allow_paid) } : {}),
  };
}

/** Duty rounds carry actions as JSON text and deep as 0/1; callers get an array and a boolean. */
function roundRow(row) {
  return { ...row, actions: JSON.parse(row.actions), deep: Boolean(row.deep) };
}
const DOT_SELECT = `SELECT d.*, h.id AS home_duty_id, latest.summary AS status, latest.ended_at AS status_at,
  (SELECT MAX(id) FROM duty_messages WHERE duty_id = h.id) AS last_message_id
  FROM dots d LEFT JOIN duties h ON h.dot_id = d.id AND h.role = 'home'
  LEFT JOIN runs latest ON latest.id = (
    SELECT id FROM runs WHERE duty_id = h.id AND ended_at IS NOT NULL ORDER BY id DESC LIMIT 1)`;
function dotRow(row) {
  return row ? { ...row, status: row.status === null ? null : row.status.replace(/\s+/g, ' ').trim().slice(0, 200) } : null;
}
const DOT_FIELDS = ['name', 'persona', 'size', 'mode', 'rules', 'brief_at'];
export const ORPHAN_SUMMARY = 'process gone';

function readVersion(db) {
  const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
  return row ? Number(row.value) : 0;
}

/** Run fn inside BEGIN IMMEDIATE ... COMMIT, rolling back on error. */
export function inTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/**
 * Bring the schema up to the last migration. Each pending migration and its version
 * bump share one transaction; the version is re-read inside it so that concurrent
 * processes never apply a migration twice. Returns the resulting version.
 */
export function migrate(db, migrations = MIGRATIONS) {
  db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const latest = migrations.length ? migrations.at(-1).version : 0;
  const current = readVersion(db);
  if (current > latest) {
    throw new StoreError(`database schema version ${current} is newer than this crewboss supports (${latest}); upgrade crewboss`);
  }
  for (const migration of migrations) {
    if (migration.version <= current) continue;
    try {
      if (migration.rebuildRuns) db.exec('PRAGMA foreign_keys = OFF');
      inTransaction(db, () => {
        if (readVersion(db) >= migration.version) return;
        db.exec(migration.sql);
        if (migration.rebuildRuns && db.prepare('PRAGMA foreign_key_check').all().length) throw new Error('foreign key check failed');
        db.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
          .run(String(migration.version));
      });
    } catch (err) {
      throw new StoreError(`schema migration ${migration.version} failed: ${err.message}`);
    } finally {
      if (migration.rebuildRuns) db.exec('PRAGMA foreign_keys = ON');
    }
  }
  return readVersion(db);
}

function scopeFilter(scopes) {
  if (scopes === null) return ['', []];
  if (!scopes.length) return ['0', []];
  return [`memory.scope IN (${scopes.map(() => '?').join(', ')})`, scopes];
}

export function storePath(root) {
  return path.join(root, STORE_DIR, STORE_FILE);
}

const OPEN_STATUSES = ['open', 'in_progress'];

export class Store {
  /**
   * Open (creating it if needed) and migrate the database at `file`, then mark as
   * errors the runs left `running` by processes that no longer exist.
   */
  constructor(file, { migrations = MIGRATIONS, pid = process.pid, isAlive = processAlive, fts5 = undefined,
    reap = true } = {}) {
    this.pid = pid;
    this.file = file;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      this.db = new DatabaseSync(file);
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    } catch (err) {
      throw new StoreError(`cannot open ${file}: ${err.message}`);
    }
    this.closed = false;
    try {
      this.version = migrate(this.db, migrations);
      if (reap && !process.env.CREWBOSS_RUN_ID && this.version >= 2) this.reapOrphanRuns(isAlive);
      if (reap && !process.env.CREWBOSS_RUN_ID && this.version >= 21) this.reapOrphanDutyRounds();
      this.fts = this.version >= 3 ? ensureMemoryIndex(this.db, fts5 ?? hasFts5(this.db)) : false;
    } catch (err) {
      this.close();
      throw err;
    }
    this.runStarts = new Map();
  }

  /** Runs still `running` whose process is gone become errors. Returns how many. */
  reapOrphanRuns(isAlive = processAlive) {
    const orphans = this.db.prepare("SELECT id, pid FROM runs WHERE status = 'running' AND pid IS NOT NULL").all()
      .filter((row) => !isAlive(Number(row.pid)));
    const mark = this.db.prepare("UPDATE runs SET status = 'error', summary = ?, ended_at = ? WHERE id = ? AND status = 'running'");
    for (const row of orphans) mark.run(ORPHAN_SUMMARY, isoNow(), row.id);
    return orphans.length;
  }

  /** Mark interrupted duty rounds whose per-duty lock is no longer held. */
  reapOrphanDutyRounds(logsDir = null, lock = {}) {
    const running = this.db.prepare("SELECT id, duty_id, log_dir FROM runs WHERE kind = 'duty' AND status = 'running'").all();
    const mark = this.db.prepare("UPDATE runs SET status = 'error', summary = ?, ended_at = ? WHERE id = ? AND status = 'running'");
    let reaped = 0;
    for (const row of running) {
      // Existing rounds store their log directory; tick also knows the current logs directory.
      if (!logsDir && !row.log_dir) continue;
      const base = logsDir ? path.join(logsDir, 'duties') : path.dirname(path.dirname(row.log_dir));
      if (isLockHeld(path.join(base, `${row.duty_id}.lock`), lock)) continue;
      reaped += mark.run(ORPHAN_SUMMARY, isoNow(), row.id).changes;
    }
    return reaped;
  }

  close() {
    if (this.closed) return;
    this.db.close();
    this.closed = true;
  }

  createDuty({ goal, title, persona = null, size = null, mode = 'read', project = null, assignee = null, dot_id = null,
    role = 'responsibility', next_check_at = undefined, timeout_minutes = null,
    deep_size = null, deep_allow_paid = false, deep_max_per_hour = 4 }, now = new Date().toISOString()) {
    const nextCheck = next_check_at === undefined ? now : next_check_at;
    const insert = this.db.prepare(`INSERT INTO duties
      (id, title, goal, persona, size, mode, project, assignee, dot_id, role, next_check_at, created_at, updated_at, timeout_minutes,
       deep_size, deep_allow_paid, deep_max_per_hour)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (;;) {
      const id = randomUUID().replaceAll('-', '').slice(0, 8);
      try {
        insert.run(id, title, goal, persona, size, mode, project, assignee, dot_id, role, nextCheck, now, now, timeout_minutes,
          deep_size, deep_allow_paid ? 1 : 0, deep_max_per_hour);
        return this.getDuty(id);
      } catch (err) {
        if (!/UNIQUE constraint failed: duties\.id/.test(err.message)) throw err;
      }
    }
  }

  getDuty(id) {
    return dutyRow(this.db.prepare('SELECT * FROM duties WHERE id = ?').get(id));
  }

  /**
   * Wake an active duty: its next check becomes now and the reason (if any) is kept for the
   * next round's prompt. A pending question no longer blocks the check.
   */
  wakeDuty(id, reason = null, now = new Date().toISOString()) {
    return inTransaction(this.db, () => {
      const duty = this.getDuty(id);
      if (!duty) throw new StoreError(`duty not found: ${id}`);
      if (duty.status !== 'active') throw new StoreError(`duty ${id} is ${duty.status}; only active duties can be woken`);
      const reasons = typeof reason === 'string' && reason.trim() ? [...duty.wake_reasons, reason.trim()] : duty.wake_reasons;
      this.db.prepare('UPDATE duties SET next_check_at = ?, awaiting_reply = 0, wake_reasons = ?, updated_at = ? WHERE id = ?')
        .run(now, JSON.stringify(reasons), now, id);
      return this.getDuty(id);
    });
  }

  /** Return the pending wake reasons and clear them. */
  takeWakeReasons(id) {
    return inTransaction(this.db, () => {
      const duty = this.getDuty(id);
      if (!duty) return [];
      if (duty.wake_reasons.length) this.db.prepare("UPDATE duties SET wake_reasons = '[]' WHERE id = ?").run(id);
      return duty.wake_reasons;
    });
  }

  setDutySession(id, sessionId, startedAt) {
    this.db.prepare('UPDATE duties SET session_id = ?, session_started_at = ? WHERE id = ?').run(sessionId, startedAt, id);
  }

  listDuties({ status = 'all', due = null, dotId = null, role = 'responsibility' } = {}) {
    return this.db.prepare(`SELECT * FROM duties
      WHERE (? = 'all' OR status = ?)
        AND (? = 'all' OR role = ?)
        AND (? IS NULL OR dot_id = ?)
        AND (? IS NULL OR (awaiting_reply = 0 AND julianday(next_check_at) <= julianday(?)))
      ORDER BY next_check_at, created_at, id`)
      .all(status, status, role, role, dotId, dotId, due, due).map(dutyRow);
  }

  setDutyStatus(id, status, now = new Date().toISOString()) {
    const next = status === 'active' ? now : this.getDuty(id)?.next_check_at;
    this.db.prepare('UPDATE duties SET status = ?, next_check_at = ?, updated_at = ? WHERE id = ?')
      .run(status, next ?? now, now, id);
    return this.getDuty(id);
  }

  updateDuty(id, changes, now = new Date().toISOString()) {
    const existing = this.getDuty(id);
    if (!existing) return null;
    if (existing.role === 'home' && changes.dot_id !== undefined && changes.dot_id !== existing.dot_id) {
      throw new StoreError("cannot reassign a dot's home duty");
    }
    const fields = DUTY_FIELDS.filter((field) => changes[field] !== undefined);
    if (!fields.length) return existing;
    this.db.prepare(`UPDATE duties SET ${fields.map((f) => `${f} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
      .run(...fields.map((f) => (f === 'deep_allow_paid' ? (changes[f] ? 1 : 0) : changes[f])), now, id);
    return this.getDuty(id);
  }

  removeDuty(id) {
    const existing = this.getDuty(id);
    if (!existing) return false;
    if (existing.role === 'home') throw new StoreError("cannot remove a dot's home duty directly; use dot rm");
    return this.db.prepare('DELETE FROM duties WHERE id = ?').run(id).changes > 0;
  }

  // Dots (personal assistants owning a home conversation duty and responsibilities).

  createDot({ name, persona = null, size = null, mode = 'write', rules = '', brief_at = null }, now = new Date().toISOString()) {
    const insertDot = this.db.prepare(`INSERT INTO dots
      (id, name, persona, size, mode, rules, brief_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const insertHome = this.db.prepare(`INSERT INTO duties
      (id, title, goal, persona, size, mode, dot_id, role, status, next_check_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'home', 'active', NULL, ?, ?)`);
    return inTransaction(this.db, () => {
      let dotId;
      for (;;) {
        dotId = randomUUID().replaceAll('-', '').slice(0, 8);
        try {
          insertDot.run(dotId, name, persona, size, mode, rules, brief_at, now, now);
          break;
        } catch (err) {
          if (/UNIQUE constraint failed: dots\.name/.test(err.message)) throw new StoreError(`dot already exists: ${name}`);
          if (!/UNIQUE constraint failed: dots\.id/.test(err.message)) throw err;
        }
      }
      for (;;) {
        const homeId = randomUUID().replaceAll('-', '').slice(0, 8);
        try {
          insertHome.run(homeId, name, `be ${name}'s home conversation`, persona, size, mode, dotId, now, now);
          break;
        } catch (err) {
          if (!/UNIQUE constraint failed: duties\.id/.test(err.message)) throw err;
        }
      }
      return this.getDot(dotId);
    });
  }

  getDotHomeDuty(dotId) {
    const row = this.db.prepare("SELECT * FROM duties WHERE dot_id = ? AND role = 'home'").get(dotId);
    return row ? { ...row } : null;
  }

  getDot(idOrName) {
    const row = this.db.prepare(`${DOT_SELECT} WHERE d.id = ?`).get(idOrName)
      ?? this.db.prepare(`${DOT_SELECT} WHERE d.name = ?`).get(idOrName);
    return dotRow(row);
  }

  listDots() {
    return this.db.prepare(`${DOT_SELECT} ORDER BY d.created_at, d.id`).all().map(dotRow);
  }

  setDotPaused(idOrName, paused, now = new Date().toISOString()) {
    const dot = this.getDot(idOrName);
    if (!dot) return null;
    if (Boolean(dot.paused_at) === paused) return dot;
    this.db.prepare('UPDATE dots SET paused_at = ?, updated_at = ? WHERE id = ?')
      .run(paused ? now : null, now, dot.id);
    return this.getDot(dot.id);
  }

  createWatch({ dot_id, name, command, every_minutes = 15 }, now = new Date().toISOString()) {
    const insert = this.db.prepare(`INSERT INTO watches
      (id, dot_id, name, command, every_minutes, next_run_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    for (;;) {
      const id = randomUUID().replaceAll('-', '').slice(0, 8);
      try {
        insert.run(id, dot_id, name, command, every_minutes, now, now, now);
        return this.getWatch(id);
      } catch (err) {
        if (!/UNIQUE constraint failed: watches\.id/.test(err.message)) throw err;
      }
    }
  }

  getWatch(id) { return this.db.prepare('SELECT * FROM watches WHERE id = ?').get(id) ?? null; }

  listWatches({ dotId = null, due = null } = {}) {
    return this.db.prepare(`SELECT * FROM watches WHERE (? IS NULL OR dot_id = ?)
      AND (? IS NULL OR (status = 'active' AND julianday(next_run_at) <= julianday(?)))
      ORDER BY created_at, id`).all(dotId, dotId, due, due);
  }

  updateWatch(id, changes, now = new Date().toISOString()) {
    if (!this.getWatch(id)) return null;
    const fields = ['name', 'command', 'every_minutes', 'status'].filter((f) => changes[f] !== undefined);
    if (!fields.length) return this.getWatch(id);
    const resume = changes.status === 'active' ? ', next_run_at = ?' : '';
    this.db.prepare(`UPDATE watches SET ${fields.map((f) => `${f} = ?`).join(', ')}${resume}, updated_at = ? WHERE id = ?`)
      .run(...fields.map((f) => changes[f]), ...(resume ? [now] : []), now, id);
    return this.getWatch(id);
  }

  recordWatchRun(id, { output, hash, error = null, changed = false }, now = new Date().toISOString()) {
    const watch = this.getWatch(id);
    if (!watch) return null;
    const count = error ? watch.error_count + 1 : 0;
    this.db.prepare(`UPDATE watches SET last_output = ?, last_hash = ?, last_run_at = ?, next_run_at = ?,
      last_error = ?, error_count = ?, failure_notified = ?, last_change_at = ?, updated_at = ? WHERE id = ?`)
      .run(error ? watch.last_output : output, error ? watch.last_hash : hash, now,
        new Date(Date.parse(now) + watch.every_minutes * 60_000).toISOString(), error, count,
        error ? watch.failure_notified : 0, changed ? now : watch.last_change_at, now, id);
    return this.getWatch(id);
  }

  markWatchFailureNotified(id) {
    this.db.prepare('UPDATE watches SET failure_notified = 1 WHERE id = ?').run(id);
  }

  removeWatch(id) { return this.db.prepare('DELETE FROM watches WHERE id = ?').run(id).changes > 0; }

  updateDot(idOrName, changes, now = new Date().toISOString()) {
    const existing = this.getDot(idOrName);
    if (!existing) return null;
    const fields = DOT_FIELDS.filter((field) => changes[field] !== undefined);
    if (!fields.length) return existing;
    return inTransaction(this.db, () => {
      try {
        this.db.prepare(`UPDATE dots SET ${fields.map((f) => `${f} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
          .run(...fields.map((f) => changes[f]), now, existing.id);
      } catch (err) {
        if (/UNIQUE constraint failed: dots\.name/.test(err.message)) throw new StoreError(`dot already exists: ${changes.name}`);
        throw err;
      }
      const updated = this.getDot(existing.id);
      if (updated.home_duty_id && ['name', 'persona', 'size', 'mode'].some((f) => changes[f] !== undefined)) {
        this.db.prepare('UPDATE duties SET title = ?, goal = ?, persona = ?, size = ?, mode = ?, updated_at = ? WHERE id = ?')
          .run(updated.name, `be ${updated.name}'s home conversation`, updated.persona, updated.size, updated.mode, now, updated.home_duty_id);
      }
      return updated;
    });
  }

  setDotLastBrief(dotId, dateStr, now = new Date().toISOString()) {
    this.db.prepare('UPDATE dots SET last_brief_on = ?, updated_at = ? WHERE id = ?').run(dateStr, now, dotId);
    return this.getDot(dotId);
  }

  removeDot(idOrName, { withDuties = false } = {}) {
    const existing = this.getDot(idOrName);
    if (!existing) return null;
    return inTransaction(this.db, () => {
      const active = this.db.prepare("SELECT COUNT(*) AS n FROM duties WHERE dot_id = ? AND role = 'responsibility' AND status = 'active'").get(existing.id).n;
      if (active > 0 && !withDuties) {
        throw new StoreError(`dot '${existing.name}' owns ${active} active ${active === 1 ? 'responsibility' : 'responsibilities'}; pause or remove them first, or pass --with-duties`);
      }
      if (withDuties) this.db.prepare('DELETE FROM duties WHERE dot_id = ?').run(existing.id);
      else this.db.prepare("DELETE FROM duties WHERE dot_id = ? AND role = 'home'").run(existing.id);
      this.db.prepare('DELETE FROM dots WHERE id = ?').run(existing.id);
      return existing;
    });
  }

  listLatestRunsByDuty(dutyIds) {
    if (!dutyIds.length) return new Map();
    const placeholders = dutyIds.map(() => '?').join(', ');
    const rows = this.db.prepare(`SELECT r.* FROM runs r
      INNER JOIN (SELECT duty_id, MAX(id) AS max_id FROM runs WHERE kind = 'duty' AND duty_id IN (${placeholders}) GROUP BY duty_id) latest
      ON r.id = latest.max_id`).all(...dutyIds);
    return new Map(rows.map((row) => [row.duty_id, roundRow(row)]));
  }

  listRunsByDutyBatch(dutyIds, { since = null, limitPerDuty = 5 } = {}) {
    if (!dutyIds.length) return new Map();
    const placeholders = dutyIds.map(() => '?').join(', ');
    const whereSince = since ? 'AND started_at >= ?' : '';
    const params = since ? [...dutyIds, since] : [...dutyIds];
    const rows = this.db.prepare(`SELECT * FROM runs WHERE kind = 'duty' AND duty_id IN (${placeholders}) ${whereSince} ORDER BY id DESC`).all(...params);
    const byDuty = new Map();
    for (const row of rows) {
      const list = byDuty.get(row.duty_id) ?? [];
      if (list.length < limitPerDuty) {
        list.push(roundRow(row));
        byDuty.set(row.duty_id, list);
      }
    }
    return byDuty;
  }

  listWaitingDutyQuestions(dutyIds) {
    if (!dutyIds.length) return new Map();
    const placeholders = dutyIds.map(() => '?').join(', ');
    const rows = this.db.prepare(`SELECT m.* FROM duty_messages m
      INNER JOIN (SELECT duty_id, MAX(id) AS max_id FROM duty_messages
        WHERE duty_id IN (${placeholders}) AND direction = 'out' AND kind = 'question' GROUP BY duty_id) latest
      ON m.id = latest.max_id`).all(...dutyIds);
    return new Map(rows.map((row) => [row.duty_id, { ...row }]));
  }

  #updateDutyAfterRun(dutyId, { status, digest, nextCheckAt, readMessageIds = [], readUpdateIds = [] }, now) {
    if (digest !== undefined) this.db.prepare('UPDATE duties SET digest = ? WHERE id = ?').run(digest, dutyId);
    const markRead = this.db.prepare("UPDATE duty_messages SET read_at = ? WHERE id = ? AND duty_id = ? AND direction = 'in' AND read_at IS NULL");
    for (const id of readMessageIds) markRead.run(now, id, dutyId);
    const markUpdateRead = this.db.prepare(`UPDATE duty_messages SET read_at = ? WHERE id = ? AND direction = 'out'
      AND kind = 'update' AND read_at IS NULL AND duty_id IN
      (SELECT id FROM duties WHERE dot_id = (SELECT dot_id FROM duties WHERE id = ?) AND role = 'responsibility')`);
    for (const id of readUpdateIds) markUpdateRead.run(now, id, dutyId);
    this.db.prepare(`UPDATE duties SET last_run_at = ?,
      next_check_at = CASE WHEN EXISTS (SELECT 1 FROM duty_messages WHERE duty_id = ? AND direction = 'in' AND read_at IS NULL)
        OR wake_reasons <> '[]' THEN ? ELSE ? END,
      awaiting_reply = CASE WHEN EXISTS (SELECT 1 FROM duty_messages WHERE duty_id = ? AND direction = 'in' AND read_at IS NULL)
        THEN 0 ELSE awaiting_reply END,
      status = CASE WHEN ? = 'done' THEN 'done' ELSE status END,
      updated_at = ? WHERE id = ?`).run(now, dutyId, now, nextCheckAt, dutyId, status, now, dutyId);
  }

  listRunsFeed({ after = null, dotId = null, limit = 100, changedSince = null } = {}) {
    const where = [];
    const params = [];
    if (after !== null) { where.push('r.id > ?'); params.push(after); }
    if (dotId !== null) { where.push('d.dot_id = ?'); params.push(dotId); }
    if (changedSince !== null) {
      where.push('(r.started_at >= ? OR r.ended_at >= ?)');
      params.push(changedSince, changedSince);
    }
    const rows = this.db.prepare(`SELECT r.*, d.title AS duty_title, d.role AS duty_role,
      d.persona AS duty_persona, dot.id AS dot_meta_id, dot.name AS dot_name
      FROM runs r JOIN duties d ON d.id = r.duty_id
      LEFT JOIN dots dot ON dot.id = d.dot_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY r.id ${after === null ? 'DESC' : 'ASC'} LIMIT ?`).all(...params, limit);
    if (after === null) rows.reverse();
    return rows.map(({ duty_title, duty_role, duty_persona, dot_meta_id, dot_name, ...row }) => ({
      ...roundRow(row),
      duty: { id: row.duty_id, title: duty_title, role: duty_role, persona: duty_persona },
      dot: dot_meta_id === null ? null : { id: dot_meta_id, name: dot_name },
    }));
  }

  /** Record how a round runs: whether it is deep, and the tier and model chosen for it. */
  setRunPlan(runId, { deep, tier, model }) {
    this.db.prepare('UPDATE runs SET deep = ?, tier = ?, model = ? WHERE id = ? AND kind = ?').run(deep ? 1 : 0, tier, model, runId, 'duty');
  }

  /** Deep rounds of a duty started at or after `since`. */
  countDeepRuns(id, since) {
    return Number(this.db.prepare("SELECT COUNT(*) AS n FROM runs WHERE kind = 'duty' AND duty_id = ? AND deep = 1 AND julianday(started_at) >= julianday(?)")
      .get(id, since).n);
  }

  /** True if the duty has a round other than `exceptRunId` started at or after `since`. */
  hasRunSince(id, since, exceptRunId = null) {
    return Boolean(this.db.prepare("SELECT 1 FROM runs WHERE kind = 'duty' AND duty_id = ? AND id IS NOT ? AND julianday(started_at) >= julianday(?) LIMIT 1")
      .get(id, exceptRunId, since));
  }

  addDutyMessage(id, direction, kind, message, now = new Date().toISOString(), author = null) {
    const result = this.db.prepare('INSERT INTO duty_messages (duty_id, at, direction, kind, text, author) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, now, direction, kind, message, author);
    return this.db.prepare('SELECT * FROM duty_messages WHERE id = ?').get(Number(result.lastInsertRowid));
  }

  listDutyMessages(id, limit = 50, after = null) {
    if (after !== null) return this.db.prepare('SELECT * FROM duty_messages WHERE duty_id = ? AND id > ? ORDER BY id LIMIT ?')
      .all(id, after, limit);
    return this.db.prepare('SELECT * FROM (SELECT * FROM duty_messages WHERE duty_id = ? ORDER BY id DESC LIMIT ?) ORDER BY id')
      .all(id, limit);
  }

  unreadDutyMessages(id) {
    return this.db.prepare("SELECT * FROM duty_messages WHERE duty_id = ? AND direction = 'in' AND read_at IS NULL ORDER BY id").all(id);
  }

  unreadDotUpdates(dotId) {
    return this.db.prepare(`SELECT m.*, d.title AS duty_title FROM duty_messages m
      JOIN duties d ON d.id = m.duty_id
      WHERE d.dot_id = ? AND d.role = 'responsibility' AND m.direction = 'out'
        AND m.kind = 'update' AND m.read_at IS NULL ORDER BY m.id`).all(dotId);
  }

  markDutyMessagesRead(ids, now = new Date().toISOString()) {
    const mark = this.db.prepare("UPDATE duty_messages SET read_at = ? WHERE id = ? AND direction = 'in' AND read_at IS NULL");
    inTransaction(this.db, () => { for (const id of ids) mark.run(now, id); });
  }

  sayToDuty(id, text, now = new Date().toISOString(), author = null) {
    if (!this.getDuty(id)) throw new StoreError(`duty not found: ${id}`);
    return inTransaction(this.db, () => {
      const message = this.addDutyMessage(id, 'in', 'message', text, now, author);
      this.db.prepare(`UPDATE duties SET awaiting_reply = 0,
        status = CASE WHEN status = 'paused' AND EXISTS
          (SELECT 1 FROM dots WHERE dots.id = duties.dot_id AND dots.paused_at IS NOT NULL)
          THEN status ELSE 'active' END,
        next_check_at = ?, updated_at = ? WHERE id = ?`)
        .run(now, now, id);
      return message;
    });
  }

  dutyIdForRef(ref) {
    return this.db.prepare("SELECT duty_id FROM duty_messages WHERE direction = 'out' AND ref = ? ORDER BY id DESC LIMIT 1").get(ref)?.duty_id ?? null;
  }

  setDutyAwaitingReply(id, awaiting, now = new Date().toISOString()) {
    this.db.prepare('UPDATE duties SET awaiting_reply = ?, next_check_at = CASE WHEN ? THEN NULL ELSE ? END, updated_at = ? WHERE id = ?')
      .run(awaiting ? 1 : 0, awaiting ? 1 : 0, now, now, id);
  }

  undeliveredDutyMessages() {
    return this.db.prepare(`SELECT m.*, d.title AS duty_title, d.dot_id AS dot_id, dt.name AS dot_name
      FROM duty_messages m
      JOIN duties d ON d.id = m.duty_id
      LEFT JOIN dots dt ON dt.id = d.dot_id
      WHERE m.direction = 'out' AND m.kind <> 'update' AND m.delivered_at IS NULL
        AND NOT (d.dot_id IS NOT NULL AND d.role = 'responsibility' AND m.kind = 'message')
      ORDER BY m.id`).all().map((row) => ({ ...row }));
  }

  markDutyMessageDelivered(id, ref, now = new Date().toISOString()) {
    this.db.prepare("UPDATE duty_messages SET delivered_at = ?, ref = ? WHERE id = ? AND direction = 'out' AND delivered_at IS NULL")
      .run(now, ref, id);
  }

  // Tasks of the local tracker.

  createTask({ project, title, notes = '', priority = 'medium', assignee = '', due = null }) {
    if (!isDue(due)) throw new StoreError('invalid due date; expected YYYY-MM-DD or null');
    const now = isoNow();
    const withDue = this.version >= 8;
    const insert = this.db.prepare(`INSERT INTO tasks (id, project, title, notes, priority, assignee${withDue ? ', due' : ''}, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?${withDue ? ', ?' : ''}, ?, ?)`);
    for (;;) {
      const id = randomUUID().replaceAll('-', '').slice(0, 8);
      try {
        insert.run(id, project, title, notes, priority, assignee, ...(withDue ? [due] : []), now, now);
        return id;
      } catch (err) {
        if (!/UNIQUE constraint failed: tasks\.id/.test(err.message)) throw new StoreError(`cannot create task: ${err.message}`);
      }
    }
  }

  /** Open tasks (status open or in_progress) of a project, oldest first. */
  openTasks(project) {
    return this.db.prepare(`SELECT id, title, assignee FROM tasks WHERE project = ? AND status IN (${OPEN_STATUSES.map(() => '?').join(', ')})
      ORDER BY created_at, rowid`).all(project, ...OPEN_STATUSES).map((row) => ({ ...row }));
  }

  getTask(id) {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
    return row ? { ...row } : null;
  }

  setTaskStatus(id, status) {
    this.updateTask(id, { status });
  }

  /**
   * Tasks filtered by project, assignee and ids. `status` is one of the task statuses,
   * 'all', or null for every task that is not done. Oldest first.
   */
  listTasks({ project = null, status = null, assignee = null, ids = null, doneSince = null } = {}) {
    const where = [];
    const params = [];
    if (project !== null) { where.push('project = ?'); params.push(project); }
    if (assignee !== null) { where.push('assignee = ?'); params.push(assignee); }
    if (status === null && doneSince === null) where.push("status <> 'done'");
    else if (status !== null && status !== 'all') { where.push('status = ?'); params.push(status); }
    if (ids !== null) {
      if (!ids.length) return [];
      where.push(`id IN (${ids.map(() => '?').join(', ')})`);
      params.push(...ids);
    }
    const sql = `SELECT * FROM tasks ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at, rowid`;
    const rows = this.db.prepare(sql).all(...params).map((row) => ({ ...row }));
    return doneSince === null ? rows : filterDoneSince(rows, doneSince);
  }

  /** Change some task fields. Returns the task, or null if missing. */
  updateTask(id, changes) {
    if (changes.due !== undefined && !isDue(changes.due)) throw new StoreError('invalid due date; expected YYYY-MM-DD or null');
    const fields = TASK_FIELDS.filter((field) => changes[field] !== undefined);
    if (fields.length) {
      const old = this.getTask(id);
      if (!old) return null;
      const now = isoNow();
      const doneAt = changes.status === 'done' && old.status !== 'done' ? now
        : changes.status !== undefined && changes.status !== 'done' ? null : old.done_at;
      this.db.prepare(`UPDATE tasks SET ${fields.map((f) => `${f} = ?`).join(', ')}, updated_at = ?, done_at = ? WHERE id = ?`)
        .run(...fields.map((f) => changes[f]), now, doneAt, id);
    }
    return this.getTask(id);
  }

  /** Add a comment to a task. Returns the comment, or null if the task does not exist. */
  addComment(taskId, { author = '', body }) {
    if (!this.getTask(taskId)) return null;
    const createdAt = isoNow();
    const { lastInsertRowid } = this.db.prepare('INSERT INTO task_comments (task_id, author, body, created_at) VALUES (?, ?, ?, ?)')
      .run(taskId, author, body, createdAt);
    this.db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(createdAt, taskId);
    return { id: Number(lastInsertRowid), task_id: taskId, author, body, created_at: createdAt };
  }

  comments(taskId) {
    return this.db.prepare('SELECT * FROM task_comments WHERE task_id = ? ORDER BY id').all(taskId).map((row) => ({ ...row }));
  }

  // Memory notes.

  addMemory({ scope, text, author = '' }) {
    const now = isoNow();
    const { lastInsertRowid } = this.db.prepare('INSERT INTO memory (scope, text, author, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(scope, text, author, now, now);
    return this.getMemory(Number(lastInsertRowid));
  }

  getMemory(id) {
    const row = this.db.prepare(`SELECT ${NOTE_COLUMNS} FROM memory WHERE id = ?`).get(id);
    return row ? { ...row } : null;
  }

  /** Notes of the given scopes (all if null), newest first. */
  listMemory({ scopes = null, limit = 50 } = {}) {
    const [where, params] = scopeFilter(scopes);
    return this.db.prepare(`SELECT ${NOTE_COLUMNS} FROM memory ${where ? `WHERE ${where}` : ''} ORDER BY memory.id DESC LIMIT ?`)
      .all(...params, limit).map((row) => ({ ...row }));
  }

  /**
   * Notes containing every word of `query`: ranked by FTS5 when available, otherwise
   * matched with LIKE (newest first).
   */
  searchMemory(query, { scopes = null, limit = 20 } = {}) {
    const words = query.split(/\s+/).filter(Boolean);
    if (!words.length) return [];
    const [scopeWhere, scopeParams] = scopeFilter(scopes);
    if (this.fts) {
      const match = words.map((w) => `"${w.replaceAll('"', '""')}"`).join(' ');
      return this.db.prepare(`SELECT ${NOTE_COLUMNS} FROM memory_fts JOIN memory ON memory.id = memory_fts.rowid
        WHERE memory_fts MATCH ? ${scopeWhere ? `AND ${scopeWhere}` : ''} ORDER BY bm25(memory_fts), memory.id DESC LIMIT ?`)
        .all(match, ...scopeParams, limit).map((row) => ({ ...row }));
    }
    const likes = words.map(() => "memory.text LIKE ? ESCAPE '\\'");
    const patterns = words.map((w) => `%${w.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    return this.db.prepare(`SELECT ${NOTE_COLUMNS} FROM memory WHERE ${[...likes, scopeWhere].filter(Boolean).join(' AND ')}
      ORDER BY memory.id DESC LIMIT ?`).all(...patterns, ...scopeParams, limit).map((row) => ({ ...row }));
  }

  /** Delete a note. Returns whether it existed. */
  removeMemory(id) {
    return this.db.prepare('DELETE FROM memory WHERE id = ?').run(id).changes > 0;
  }

  // History of runs and reports.

  startRun({ kind, name, dryRun = false, logDir = null, workDir = null, notify = null, preflightRequired = false,
    reserved = false, dutyId = null, startedAt = isoNow() }) {
    // `notify` needs migration 6; a database opened with older migrations (tests) simply lacks it.
    const withNotify = this.version >= 6;
    const withPreflight = this.version >= 10;
    const withDuty = this.version >= 21;
    const { lastInsertRowid } = this.db.prepare(`INSERT INTO runs (kind, name, dry_run, started_at, log_dir, pid, work_dir${withNotify ? ', notify' : ''}${withPreflight ? ', preflight_required' : ''}${withDuty ? ', duty_id' : ''})
      VALUES (?, ?, ?, ?, ?, ?, ?${withNotify ? ', ?' : ''}${withPreflight ? ', ?' : ''}${withDuty ? ', ?' : ''})`)
      .run(kind, name, dryRun ? 1 : 0, startedAt, logDir, kind === 'duty' ? null : reserved ? null : this.pid, workDir,
        ...(withNotify ? [notify] : []), ...(withPreflight ? [preflightRequired ? 1 : 0] : []), ...(withDuty ? [dutyId] : []));
    const id = Number(lastInsertRowid);
    this.runStarts.set(id, Date.now());
    return id;
  }

  /** Atomically attach this agent process to an MCP-reserved run. */
  claimAgentRun(id, name, { dryRun = false, logDir = null, workDir = null, notify = null, preflightRequired = false } = {}) {
    const row = this.getRun(id);
    if (!row || row.kind !== 'agent' || row.name !== name || row.status !== 'running' || row.pid !== null) {
      throw new StoreError(`run ${id} is not an unclaimed agent run for ${name}`);
    }
    const withNotify = this.version >= 6;
    const withPreflight = this.version >= 10;
    const result = this.db.prepare(`UPDATE runs SET pid = ?, dry_run = ?, log_dir = ?, work_dir = ?${withNotify ? ', notify = ?' : ''}${withPreflight ? ', preflight_required = ?' : ''}
      WHERE id = ? AND kind = 'agent' AND name = ? AND status = 'running' AND pid IS NULL`)
      .run(this.pid, dryRun ? 1 : 0, logDir, workDir, ...(withNotify ? [notify] : []), ...(withPreflight ? [preflightRequired ? 1 : 0] : []), id, name);
    if (result.changes !== 1) throw new StoreError(`run ${id} was already claimed`);
    this.runStarts.set(id, Date.now());
    return id;
  }

  finishRun(id, { status, tool = null, model = undefined, exitCode = null, summary = '', logDir = undefined,
    actions = undefined, nextCheckAt = undefined, endedAt = isoNow(), digest = undefined,
    readMessageIds = [], readUpdateIds = [] }) {
    const started = this.runStarts.get(id);
    this.runStarts.delete(id);
    const duration = started === undefined ? null : Date.now() - started;
    const dutyId = this.version >= 21 ? this.db.prepare('SELECT duty_id FROM runs WHERE id = ?').get(id)?.duty_id : null;
    const finish = () => {
      this.db.prepare(`UPDATE runs SET status = ?, tool = ?, model = COALESCE(?, model), exit_code = ?, summary = ?, ended_at = ?, duration_ms = ?,
        log_dir = COALESCE(?, log_dir)${this.version >= 21 ? ', actions = COALESCE(?, actions), next_check_at = ?' : ''} WHERE id = ?`)
        .run(status, tool, model ?? null, exitCode, summary, endedAt, duration, logDir ?? null,
          ...(this.version >= 21 ? [actions === undefined ? null : JSON.stringify(actions), nextCheckAt ?? null] : []), id);
      if (dutyId) this.#updateDutyAfterRun(dutyId, { status, digest, nextCheckAt, readMessageIds, readUpdateIds }, endedAt);
    };
    if (dutyId) inTransaction(this.db, finish);
    else finish();
  }

  listRuns({ kind = null, name = null, dutyId = null, limit = 50 } = {}) {
    return this.db.prepare(`SELECT * FROM runs WHERE (? IS NULL OR kind = ?) AND (? IS NULL OR name = ?)
      ${this.version >= 21 ? 'AND (? IS NULL OR duty_id = ?)' : ''} ORDER BY id DESC LIMIT ?`)
      .all(kind, kind, name, name, ...(this.version >= 21 ? [dutyId, dutyId] : []), limit).map((row) => this.runView(row));
  }

  getRun(id) {
    const row = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id);
    return row ? this.runView(row) : null;
  }

  runView(row) {
    const required = Boolean(row.preflight_required);
    const planned = this.version >= 5 && Boolean(this.db.prepare(`SELECT EXISTS(
      SELECT 1 FROM run_events WHERE run_id = ? AND direction = 'out' AND kind = 'note' AND lower(message) LIKE 'plan:%'
    ) AS planned`).get(row.id).planned);
    const { preflight_required: _stored, ...run } = row;
    return { ...run, ...('duty_id' in row && row.kind === 'duty' ? {
      actions: JSON.parse(row.actions), deep: Boolean(row.deep),
    } : {}), preflight: { required, planned } };
  }

  // Events between a run's agent and whoever launched it.

  /** Add an event to a run. Returns it. Needs migration 5. */
  addEvent(runId, { direction, kind, message }) {
    if (!EVENT_DIRECTIONS.includes(direction)) throw new StoreError(`invalid event direction: ${direction}`);
    if (!EVENT_KINDS.includes(kind)) throw new StoreError(`invalid event kind: ${kind}`);
    const at = isoNow();
    try {
      const { lastInsertRowid } = this.db.prepare('INSERT INTO run_events (run_id, at, direction, kind, message) VALUES (?, ?, ?, ?, ?)')
        .run(runId, at, direction, kind, message);
      return { id: Number(lastInsertRowid), run_id: runId, at, direction, kind, message, read_at: null };
    } catch (err) {
      throw new StoreError(`cannot add event: ${err.message}`);
    }
  }

  /**
   * Events with id > `since`, oldest first, optionally of one run and/or one direction.
   * With `limit`, the newest `limit` events (still oldest first).
   */
  listEvents({ since = 0, runId = null, direction = null, limit = null, notify = null } = {}) {
    const where = ['id > ?'];
    const params = [since];
    if (runId !== null) { where.push('run_id = ?'); params.push(runId); }
    if (direction !== null) { where.push('direction = ?'); params.push(direction); }
    if (notify !== null) { where.push('run_id IN (SELECT id FROM runs WHERE notify = ?)'); params.push(notify); }
    const sql = `SELECT * FROM run_events WHERE ${where.join(' AND ')}`;
    if (limit === null) return this.db.prepare(`${sql} ORDER BY id`).all(...params).map((row) => ({ ...row }));
    return this.db.prepare(`SELECT * FROM (${sql} ORDER BY id DESC LIMIT ?) ORDER BY id`).all(...params, limit).map((row) => ({ ...row }));
  }

  // Presence of the main sessions. Needs migrations 6 and 7 (label).

  /**
   * Record that `session` is `state` now. `startedAt` is kept while the session stays present;
   * if the previous row had `expired` (a function of the row), it starts over.
   */
  setPresence(session, { state, cwd = '', label = '', expired = () => false }) {
    if (!PRESENCE_STATES.includes(state)) throw new StoreError(`invalid presence state: ${state}`);
    const now = isoNow();
    inTransaction(this.db, () => {
      const old = this.db.prepare('SELECT * FROM presence WHERE session = ?').get(session);
      const keep = old && !expired({ ...old });
      this.db.prepare(`INSERT INTO presence (session, state, cwd, label, updated_at, started_at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (session) DO UPDATE SET state = excluded.state, cwd = excluded.cwd, label = excluded.label,
        updated_at = excluded.updated_at, started_at = excluded.started_at`)
        .run(session, state, cwd || (keep ? old.cwd : ''), label || (keep ? old.label : ''), now, keep ? old.started_at : now);
    });
  }

  /** Forget a session. Returns whether it was there. */
  removePresence(session) {
    return this.db.prepare('DELETE FROM presence WHERE session = ?').run(session).changes > 0;
  }

  /** Every presence row, oldest start first (expired ones included: see livePresence). */
  listPresence() {
    return this.db.prepare('SELECT * FROM presence ORDER BY started_at, session').all().map((row) => ({ ...row }));
  }

  /** Id of the newest event (0 when there are none). */
  lastEventId() {
    return Number(this.db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM run_events').get().id);
  }

  /** Unread `in` events of a run, oldest first, marking them as read (atomically). */
  takeInbox(runId) {
    return inTransaction(this.db, () => {
      const rows = this.db.prepare("SELECT * FROM run_events WHERE run_id = ? AND direction = 'in' AND read_at IS NULL ORDER BY id")
        .all(runId).map((row) => ({ ...row }));
      const readAt = isoNow();
      const mark = this.db.prepare('UPDATE run_events SET read_at = ? WHERE id = ?');
      for (const row of rows) mark.run(readAt, row.id);
      return rows.map((row) => ({ ...row, read_at: readAt }));
    });
  }

  /** Store a report and its findings (with their task ids) in one transaction. */
  recordReport({ runId = null, project, source, title, status, summary, body, findings = [] }) {
    return inTransaction(this.db, () => {
      const { lastInsertRowid } = this.db.prepare(`INSERT INTO reports (run_id, project, source, title, status, summary, body, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(runId, project, source, title, status, summary, body, isoNow());
      const reportId = Number(lastInsertRowid);
      const insert = this.db.prepare(`INSERT INTO findings (report_id, position, severity, title, evidence, proposal, task_id)
        VALUES (?, ?, ?, ?, ?, ?, ?)`);
      findings.forEach((f, i) => insert.run(reportId, i, f.severity, f.title, f.evidence, f.proposal, f.task ?? null));
      return reportId;
    });
  }

  listReports({ source = null, limit = 50 } = {}) {
    return this.db.prepare('SELECT * FROM reports WHERE (? IS NULL OR source = ?) ORDER BY id DESC LIMIT ?')
      .all(source, source, limit).map((row) => ({ ...row }));
  }

  getReport(id) {
    const report = this.db.prepare('SELECT * FROM reports WHERE id = ?').get(id);
    if (!report) return null;
    const findings = this.db.prepare('SELECT * FROM findings WHERE report_id = ? ORDER BY position').all(id).map((row) => ({ ...row }));
    return { ...report, findings };
  }
}

/** Open the store of a workspace root: <root>/.crewboss/crewboss.db. */
export function openStore(root, options = {}) {
  return new Store(storePath(root), options);
}
