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
];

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
  /** Open (creating it if needed) and migrate the database at `file`. */
  constructor(file, { migrations = MIGRATIONS } = {}) {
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
    } catch (err) {
      this.close();
      throw err;
    }
    this.runStarts = new Map();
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

  // History of runs and reports.

  startRun({ kind, name, dryRun = false, logDir = null }) {
    const { lastInsertRowid } = this.db.prepare(`INSERT INTO runs (kind, name, dry_run, started_at, log_dir)
      VALUES (?, ?, ?, ?, ?)`).run(kind, name, dryRun ? 1 : 0, isoNow(), logDir);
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
