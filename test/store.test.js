import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { StoreError } from '../src/errors.js';
import { MIGRATIONS, Store, migrate, openStore, storePath } from '../src/store.js';
import { LocalTracker } from '../src/trackers/local.js';
import { makeTracker } from '../src/trackers/index.js';
import { tmpDir } from './helpers.js';

const store = () => openStore(tmpDir());
const version = (db) => Number(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get().value);
const tables = (db) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((r) => r.name);

test('migrations are numbered 1..n without gaps', () => {
  assert.deepEqual(MIGRATIONS.map((m) => m.version), MIGRATIONS.map((_, i) => i + 1));
});

test('opening a root creates .foreman/foreman.db with WAL, foreign keys and the latest schema', () => {
  const root = tmpDir();
  const s = openStore(root);
  assert.equal(s.file, path.join(root, '.foreman', 'foreman.db'));
  assert.equal(storePath(root), s.file);
  assert.ok(fs.existsSync(s.file));
  assert.equal(s.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  assert.equal(s.db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  assert.equal(s.version, MIGRATIONS.at(-1).version);
  assert.deepEqual(tables(s.db), ['findings', 'meta', 'reports', 'runs', 'tasks']);
  s.close();
  s.close();
});

test('reopening an up-to-date database applies nothing and keeps data', () => {
  const root = tmpDir();
  const first = openStore(root);
  const id = first.createTask({ project: 'p', title: 'Keep me' });
  first.close();
  const second = openStore(root);
  assert.equal(second.getTask(id).title, 'Keep me');
  assert.equal(second.version, MIGRATIONS.at(-1).version);
  second.close();
});

test('migrate goes from an empty database or an intermediate version to the latest', () => {
  const steps = [
    { version: 1, sql: 'CREATE TABLE a (x INTEGER);' },
    { version: 2, sql: 'ALTER TABLE a ADD COLUMN y TEXT;' },
    { version: 3, sql: 'CREATE TABLE b (z TEXT);' },
  ];
  const db = new DatabaseSync(':memory:');
  assert.equal(migrate(db, steps.slice(0, 1)), 1);
  db.prepare('INSERT INTO a (x) VALUES (1)').run();
  assert.equal(migrate(db, steps), 3);
  assert.deepEqual({ ...db.prepare('SELECT x, y FROM a').get() }, { x: 1, y: null });
  assert.ok(tables(db).includes('b'));
  assert.equal(migrate(db, steps), 3);
  const fresh = new DatabaseSync(':memory:');
  assert.equal(migrate(fresh, steps), 3);
});

test('a database newer than the code is refused', () => {
  const db = new DatabaseSync(':memory:');
  migrate(db, [{ version: 1, sql: '' }, { version: 2, sql: '' }]);
  assert.throws(() => migrate(db, [{ version: 1, sql: '' }]), (err) => err instanceof StoreError
    && /schema version 2 is newer than this foreman supports \(1\); upgrade foreman/.test(err.message));
});

test('a failing migration rolls back and keeps the previous version', () => {
  const db = new DatabaseSync(':memory:');
  migrate(db, [{ version: 1, sql: 'CREATE TABLE a (x INTEGER);' }]);
  const broken = [
    { version: 1, sql: 'CREATE TABLE a (x INTEGER);' },
    { version: 2, sql: 'CREATE TABLE half (x INTEGER); THIS IS NOT SQL;' },
  ];
  assert.throws(() => migrate(db, broken), /schema migration 2 failed/);
  assert.equal(version(db), 1);
  assert.ok(!tables(db).includes('half'));
});

test('a store whose migration fails is closed and reports StoreError', () => {
  const root = tmpDir();
  assert.throws(() => new Store(storePath(root), { migrations: [{ version: 1, sql: 'NOT SQL' }] }), StoreError);
});

test('tasks: create, list open ones by project and close them', () => {
  const s = store();
  const a = s.createTask({ project: 'p', title: 'A', notes: 'n', priority: 'high', assignee: 'me' });
  const b = s.createTask({ project: 'p', title: 'B' });
  s.createTask({ project: 'other', title: 'C' });
  assert.match(a, /^[0-9a-f]{8}$/);
  assert.deepEqual(s.openTasks('p'), [{ id: a, title: 'A', assignee: 'me' }, { id: b, title: 'B', assignee: '' }]);
  s.setTaskStatus(b, 'in_progress');
  s.setTaskStatus(a, 'done');
  assert.deepEqual(s.openTasks('p').map((t) => t.id), [b]);
  const task = s.getTask(a);
  assert.equal(task.priority, 'high');
  assert.equal(task.status, 'done');
  assert.throws(() => s.createTask({ project: 'p', title: 'x', priority: 'urgent' }), /CHECK constraint/);
  s.close();
});

test('runs: start and finish with duration, tool, model and status', () => {
  const s = store();
  const id = s.startRun({ kind: 'agent', name: 'dev', logDir: '/logs/x' });
  assert.equal(s.listRuns()[0].status, 'running');
  s.finishRun(id, { status: 'ok', tool: 'claude', model: 'sonnet', exitCode: 0, summary: 'done' });
  const [run] = s.listRuns({ kind: 'agent', name: 'dev' });
  assert.equal(run.status, 'ok');
  assert.equal(run.tool, 'claude');
  assert.equal(run.exit_code, 0);
  assert.equal(run.dry_run, 0);
  assert.equal(run.log_dir, '/logs/x');
  assert.ok(run.duration_ms >= 0);
  assert.match(run.ended_at, /T/);
  assert.deepEqual(s.listRuns({ kind: 'routine' }), []);
  s.close();
});

test('reports keep their findings with task ids and delete them in cascade', () => {
  const s = store();
  const runId = s.startRun({ kind: 'routine', name: 'audit' });
  const reportId = s.recordReport({
    runId, project: 'p', source: 'audit', title: 'audit 2026-11-23 10:00', status: 'issues', summary: 'S', body: 'B',
    findings: [
      { severity: 'high', title: 'One', evidence: 'e', proposal: 'p', task: 'abc12345' },
      { severity: 'low', title: 'Two', evidence: 'e', proposal: 'p' },
    ],
  });
  const report = s.getReport(reportId);
  assert.equal(report.run_id, runId);
  assert.deepEqual(report.findings.map((f) => [f.position, f.title, f.task_id]), [[0, 'One', 'abc12345'], [1, 'Two', null]]);
  assert.equal(s.listReports({ source: 'audit' }).length, 1);
  s.db.prepare('DELETE FROM reports WHERE id = ?').run(reportId);
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM findings').get().n, 0);
  assert.equal(s.getReport(reportId), null);
  s.close();
});

test('a report with an invalid finding is not stored at all', () => {
  const s = store();
  assert.throws(() => s.recordReport({
    project: 'p', source: 'audit', title: 't', status: 'issues', summary: 's', body: '',
    findings: [{ severity: 'critical', title: 'x', evidence: 'e', proposal: 'p' }],
  }), /CHECK constraint/);
  assert.equal(s.listReports().length, 0);
  s.close();
});

test('the local tracker keeps tasks in the store and leaves reports to the history', async () => {
  const s = store();
  const tracker = makeTracker({ type: 'local' }, '/unused', { store: s });
  assert.ok(tracker instanceof LocalTracker);
  const id = await tracker.createTask('p', 'Broken', 'Evidence', 'high', 'me');
  assert.deepEqual(await tracker.openTasks('p'), [{ id, title: 'Broken', assignee: 'me' }]);
  await tracker.publishReport('p', 'audit', 't', 'ok', 's', 'b', []);
  assert.equal(s.listReports().length, 0);
  await assert.rejects(tracker.createTask('p', 't', 'n', 'low', 'me'), /invalid priority/);
  assert.throws(() => makeTracker({ type: 'local' }, '/unused'), /needs the local store/);
  s.close();
});
