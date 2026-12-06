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

test('migration 18 keeps existing duty messages with null authors', () => {
  const db = new DatabaseSync(path.join(tmpDir(), 'messages.db'));
  assert.equal(migrate(db, MIGRATIONS.slice(0, 17)), 17);
  db.prepare("INSERT INTO duties (id, title, goal, created_at, updated_at) VALUES ('duty', 'Duty', 'Goal', ?, ?)")
    .run('2026-12-03T10:00:00.000Z', '2026-12-03T10:00:00.000Z');
  db.prepare("INSERT INTO duty_messages (duty_id, at, direction, kind, text) VALUES ('duty', ?, 'in', 'message', 'Existing')")
    .run('2026-12-03T10:00:00.000Z');
  assert.equal(migrate(db, MIGRATIONS.slice(0, 18)), 18);
  assert.equal(db.prepare("SELECT author FROM duty_messages WHERE duty_id = 'duty'").get().author, null);
  db.close();
});

test('opening a root creates .crewboss/crewboss.db with WAL, foreign keys and the latest schema', () => {
  const root = tmpDir();
  const s = openStore(root);
  assert.equal(s.file, path.join(root, '.crewboss', 'crewboss.db'));
  assert.equal(storePath(root), s.file);
  assert.ok(fs.existsSync(s.file));
  assert.equal(s.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  assert.equal(s.db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  assert.equal(s.version, MIGRATIONS.at(-1).version);
  const names = tables(s.db);
  for (const name of ['findings', 'memory', 'meta', 'reports', 'runs', 'task_comments', 'tasks']) assert.ok(names.includes(name), name);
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
    && /schema version 2 is newer than this crewboss supports \(1\); upgrade crewboss/.test(err.message));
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

test('a version 1 database is upgraded to the latest schema and keeps its data', () => {
  const root = tmpDir();
  const v1 = new Store(storePath(root), { migrations: MIGRATIONS.slice(0, 1) });
  const id = v1.createTask({ project: 'p', title: 'From v1' });
  v1.db.prepare("INSERT INTO runs (kind, name, status, started_at) VALUES ('agent', 'dev', 'running', 'x')").run();
  assert.equal(v1.version, 1);
  v1.close();
  const v2 = openStore(root, { isAlive: () => false });
  assert.equal(v2.version, MIGRATIONS.at(-1).version);
  assert.equal(v2.getTask(id).title, 'From v1');
  assert.ok(tables(v2.db).includes('task_comments'));
  const [run] = v2.listRuns();
  assert.equal(run.pid, null);
  assert.equal(run.status, 'running', 'runs without a pid are left alone');
  v2.close();
});

test('migration 21 moves duty rounds into runs and preserves run references', () => {
  const file = path.join(tmpDir(), 'rounds.db');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON');
  assert.equal(migrate(db, MIGRATIONS.slice(0, 20)), 20);
  db.prepare("INSERT INTO duties (id, title, goal, created_at, updated_at) VALUES ('duty-a', 'Queue', 'Keep it moving', ?, ?)").run('2026-12-03T09:00:00.000Z', '2026-12-03T09:00:00.000Z');
  db.prepare("INSERT INTO runs (id, kind, name, started_at) VALUES (10, 'agent', 'dev', ?)").run('2026-12-03T09:00:00.000Z');
  db.prepare("INSERT INTO run_events (run_id, at, direction, kind, message) VALUES (10, ?, 'out', 'note', 'PLAN: work')").run('2026-12-03T09:01:00.000Z');
  db.prepare("INSERT INTO reports (run_id, project, source, title, status, summary, body, created_at) VALUES (10, 'p', 'dev', 'Result', 'ok', 'done', '', ?)").run('2026-12-03T09:02:00.000Z');
  db.prepare("INSERT INTO duty_runs (id, duty_id, started_at, finished_at, status, summary, actions, next_check_at, log_dir, deep, tier, model) VALUES (4, 'duty-a', ?, ?, 'ok', 'Checked', '[\"Reviewed\"]', ?, '/logs/4', 1, 'large', 'claude:opus')")
    .run('2026-12-03T09:00:00.000Z', '2026-12-03T09:05:00.000Z', '2026-12-03T10:00:00.000Z');
  assert.equal(migrate(db, MIGRATIONS.slice(0, 21)), 21);
  const round = db.prepare("SELECT * FROM runs WHERE kind = 'duty'").get();
  assert.equal(round.id, 11);
  assert.equal(round.name, 'Queue');
  assert.equal(round.duty_id, 'duty-a');
  assert.equal(round.ended_at, '2026-12-03T09:05:00.000Z');
  assert.equal(round.duration_ms, 300000);
  assert.deepEqual(JSON.parse(round.actions), ['Reviewed']);
  assert.equal(round.next_check_at, '2026-12-03T10:00:00.000Z');
  assert.equal(round.deep, 1);
  assert.equal(round.tier, 'large');
  assert.equal(round.model, 'claude:opus');
  assert.equal(db.prepare('SELECT run_id FROM run_events').get().run_id, 10);
  assert.equal(db.prepare('SELECT run_id FROM reports').get().run_id, 10);
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name = 'duty_runs'").get(), undefined);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  db.close();
});

test('runs record the pid of the process that started them', () => {
  const root = tmpDir();
  const s = openStore(root, { pid: 4321 });
  s.startRun({ kind: 'routine', name: 'audit' });
  assert.equal(s.listRuns()[0].pid, 4321);
  s.close();
  const real = openStore(tmpDir());
  real.startRun({ kind: 'agent', name: 'dev' });
  assert.equal(real.listRuns()[0].pid, process.pid);
  real.close();
});

test('opening the store marks running runs of dead processes as errors', () => {
  const root = tmpDir();
  const dead = openStore(root, { pid: 1111 });
  const orphan = dead.startRun({ kind: 'routine', name: 'audit' });
  dead.close();
  const alive = openStore(root, { pid: 2222, isAlive: () => true });
  const live = alive.startRun({ kind: 'agent', name: 'dev' });
  const done = alive.startRun({ kind: 'agent', name: 'dev' });
  alive.finishRun(done, { status: 'ok' });
  alive.close();

  const checked = [];
  const s = openStore(root, { isAlive: (pid) => { checked.push(pid); return pid === 2222; } });
  const byId = Object.fromEntries(s.listRuns().map((r) => [r.id, r]));
  assert.deepEqual(checked.sort(), [1111, 2222]);
  assert.equal(byId[orphan].status, 'error');
  assert.equal(byId[orphan].summary, 'process gone');
  assert.match(byId[orphan].ended_at, /T/);
  assert.equal(byId[live].status, 'running');
  assert.equal(byId[done].status, 'ok');
  s.close();
});

test('opening a store inside an agent does not reap a launcher pid outside its namespace', () => {
  const root = tmpDir();
  const launcher = openStore(root, { pid: 98765 });
  const runId = launcher.startRun({ kind: 'agent', name: 'worker' });
  launcher.close();
  const previous = process.env.CREWBOSS_RUN_ID;
  process.env.CREWBOSS_RUN_ID = String(runId);
  try {
    const agent = openStore(root, { reap: true, isAlive: () => false });
    assert.equal(agent.getRun(runId).status, 'running');
    agent.close();
  } finally {
    if (previous === undefined) delete process.env.CREWBOSS_RUN_ID;
    else process.env.CREWBOSS_RUN_ID = previous;
  }
});

test('tasks: filtered lists, partial updates and comments', () => {
  const s = store();
  const a = s.createTask({ project: 'p', title: 'A', assignee: 'ana' });
  const b = s.createTask({ project: 'p', title: 'B' });
  s.updateTask(b, { status: 'done' });
  assert.deepEqual(s.listTasks().map((t) => t.id), [a]);
  assert.deepEqual(s.listTasks({ status: 'all' }).map((t) => t.id), [a, b]);
  assert.deepEqual(s.listTasks({ ids: [b], status: 'all' }).map((t) => t.id), [b]);
  assert.deepEqual(s.listTasks({ ids: [] }), []);
  assert.deepEqual(s.listTasks({ assignee: 'ana' }).map((t) => t.id), [a]);
  const updated = s.updateTask(a, { title: 'A2', notes: undefined });
  assert.equal(updated.title, 'A2');
  assert.equal(s.updateTask('missing', { title: 'x' }), null);
  const comment = s.addComment(a, { author: 'bob', body: 'Hi' });
  assert.equal(comment.task_id, a);
  assert.deepEqual(s.comments(a).map((c) => [c.author, c.body]), [['bob', 'Hi']]);
  assert.equal(s.addComment('missing', { body: 'x' }), null);
  s.db.prepare('DELETE FROM tasks WHERE id = ?').run(a);
  assert.deepEqual(s.comments(a), []);
  s.close();
});

test('task due dates survive store reopen and can be cleared', () => {
  const root = tmpDir();
  const first = openStore(root);
  const id = first.createTask({ project: 'p', title: 'A', due: '2028-02-29' });
  assert.equal(first.listTasks()[0].due, '2028-02-29');
  first.close();
  const second = openStore(root);
  assert.equal(second.getTask(id).due, '2028-02-29');
  assert.equal(second.updateTask(id, { due: null }).due, null);
  assert.equal(second.listTasks()[0].due, null);
  second.close();
});

test('task due dates reject invalid store values', () => {
  const s = store();
  const id = s.createTask({ project: 'p', title: 'A' });
  assert.throws(() => s.createTask({ project: 'p', title: 'B', due: '2026-02-30' }), /invalid due date/);
  assert.throws(() => s.updateTask(id, { due: 123 }), /invalid due date/);
  assert.equal(s.getTask(id).due, null);
  s.close();
});

test('migration 8 adds due dates to existing tasks', () => {
  const root = tmpDir();
  const old = new Store(storePath(root), { migrations: MIGRATIONS.slice(0, 7) });
  const id = old.createTask({ project: 'p', title: 'Old' });
  old.close();
  const current = openStore(root);
  assert.equal(current.getTask(id).due, null);
  assert.equal(current.updateTask(id, { due: '2026-11-24' }).due, '2026-11-24');
  current.close();
});

test('the local tracker keeps tasks in the store and leaves reports to the history', async () => {
  const s = store();
  const tracker = makeTracker({ type: 'local' }, '/unused', { store: s });
  assert.ok(tracker instanceof LocalTracker);
  const id = await tracker.createTask('p', 'Broken', 'Evidence', 'high', 'me');
  assert.deepEqual(await tracker.openTasks('p'), [{ id, title: 'Broken', assignee: 'me' }]);
  await tracker.publishReport('p', 'audit', 't', 'ok', 's', 'b', []);
  assert.equal(s.listReports().length, 0);
  await assert.rejects(tracker.createTask('p', 't', 'n', 'urgent', 'me'), /invalid priority/);
  assert.throws(() => makeTracker({ type: 'local' }, '/unused'), /needs the local store/);
  s.close();
});
