/**
 * Local store in SQLite (node:sqlite): tasks of the `local` tracker and the history
 * of runs and reports, in <root>/.foreman/foreman.db.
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
import { processAlive } from './lock.js';
import { isoNow } from './rundir.js';

export const STORE_DIR = '.foreman';
export const STORE_FILE = 'foreman.db';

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
];

export const TASK_STATUSES = ['open', 'in_progress', 'done'];
export const TASK_PRIORITIES = ['high', 'medium', 'low'];
const TASK_FIELDS = ['title', 'notes', 'status', 'priority', 'assignee'];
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
    throw new StoreError(`database schema version ${current} is newer than this foreman supports (${latest}); upgrade foreman`);
  }
  for (const migration of migrations) {
    if (migration.version <= current) continue;
    try {
      inTransaction(db, () => {
        if (readVersion(db) >= migration.version) return;
        db.exec(migration.sql);
        db.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
          .run(String(migration.version));
      });
    } catch (err) {
      throw new StoreError(`schema migration ${migration.version} failed: ${err.message}`);
    }
  }
  return readVersion(db);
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
  constructor(file, { migrations = MIGRATIONS, pid = process.pid, isAlive = processAlive } = {}) {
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
      if (this.version >= 2) this.reapOrphanRuns(isAlive);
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

  close() {
    if (this.closed) return;
    this.db.close();
    this.closed = true;
  }

  // Tasks of the local tracker.

  createTask({ project, title, notes = '', priority = 'medium', assignee = '' }) {
    const now = isoNow();
    const insert = this.db.prepare(`INSERT INTO tasks (id, project, title, notes, priority, assignee, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    for (;;) {
      const id = randomUUID().replaceAll('-', '').slice(0, 8);
      try {
        insert.run(id, project, title, notes, priority, assignee, now, now);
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
    this.db.prepare('UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?').run(status, isoNow(), id);
  }

  /**
   * Tasks filtered by project, assignee and ids. `status` is one of the task statuses,
   * 'all', or null for every task that is not done. Oldest first.
   */
  listTasks({ project = null, status = null, assignee = null, ids = null } = {}) {
    const where = [];
    const params = [];
    if (project !== null) { where.push('project = ?'); params.push(project); }
    if (assignee !== null) { where.push('assignee = ?'); params.push(assignee); }
    if (status === null) where.push("status <> 'done'");
    else if (status !== 'all') { where.push('status = ?'); params.push(status); }
    if (ids !== null) {
      if (!ids.length) return [];
      where.push(`id IN (${ids.map(() => '?').join(', ')})`);
      params.push(...ids);
    }
    const sql = `SELECT * FROM tasks ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at, rowid`;
    return this.db.prepare(sql).all(...params).map((row) => ({ ...row }));
  }

  /** Change some of title, notes, status, priority and assignee. Returns the task, or null if missing. */
  updateTask(id, changes) {
    const fields = TASK_FIELDS.filter((field) => changes[field] !== undefined);
    if (fields.length) {
      this.db.prepare(`UPDATE tasks SET ${fields.map((f) => `${f} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
        .run(...fields.map((f) => changes[f]), isoNow(), id);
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

  // History of runs and reports.

  startRun({ kind, name, dryRun = false, logDir = null }) {
    const { lastInsertRowid } = this.db.prepare(`INSERT INTO runs (kind, name, dry_run, started_at, log_dir, pid)
      VALUES (?, ?, ?, ?, ?, ?)`).run(kind, name, dryRun ? 1 : 0, isoNow(), logDir, this.pid);
    const id = Number(lastInsertRowid);
    this.runStarts.set(id, Date.now());
    return id;
  }

  finishRun(id, { status, tool = null, model = null, exitCode = null, summary = '', logDir = undefined }) {
    const started = this.runStarts.get(id);
    this.runStarts.delete(id);
    const duration = started === undefined ? null : Date.now() - started;
    this.db.prepare(`UPDATE runs SET status = ?, tool = ?, model = ?, exit_code = ?, summary = ?, ended_at = ?, duration_ms = ?,
      log_dir = COALESCE(?, log_dir) WHERE id = ?`)
      .run(status, tool, model, exitCode, summary, isoNow(), duration, logDir ?? null, id);
  }

  listRuns({ kind = null, name = null, limit = 50 } = {}) {
    return this.db.prepare(`SELECT * FROM runs WHERE (? IS NULL OR kind = ?) AND (? IS NULL OR name = ?)
      ORDER BY id DESC LIMIT ?`).all(kind, kind, name, name, limit).map((row) => ({ ...row }));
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

/** Open the store of a workspace root: <root>/.foreman/foreman.db. */
export function openStore(root, options = {}) {
  return new Store(storePath(root), options);
}
