import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { spawn } from 'node:child_process';

import { StoreError } from '../src/errors.js';
import { MIGRATIONS, Store, migrate, openStore, storePath } from '../src/store.js';
import { tmpDir } from './helpers.js';

const store = () => openStore(tmpDir());
const version = (db) => Number(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get().value);
const tables = (db) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((r) => r.name);

test('migrations are numbered 1..n without gaps', () => {
  assert.deepEqual(MIGRATIONS.map((m) => m.version), MIGRATIONS.map((_, i) => i + 1));
});

test('migration 31 defaults existing messages to system origin', () => {
  const db = new Store(path.join(tmpDir(), 'origin.db'), { migrations: MIGRATIONS.slice(0, 30) });
  const team = db.createTeam({ name: 'Research' }, '2026-12-07T10:00:00.000Z');
  db.db.prepare(`INSERT INTO messages (owner_kind, owner_id, direction, kind, text, at)
    VALUES ('team', ?, 'in', 'message', 'Existing message', '2026-12-07T10:00:00.000Z')`).run(team.id);
  assert.equal(migrate(db.db, MIGRATIONS), 31);
  assert.equal(db.db.prepare("SELECT origin FROM messages WHERE text = 'Existing message'").get().origin, 'system');
  db.close();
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
  assert.equal(s.db.prepare('PRAGMA busy_timeout').get().timeout, 5000);
  assert.equal(s.version, MIGRATIONS.at(-1).version);
  const names = tables(s.db);
  for (const name of ['findings', 'memory', 'meta', 'reports', 'runs', 'task_comments', 'tasks']) assert.ok(names.includes(name), name);
  s.close();
  s.close();
});

test('reopening an up-to-date database applies nothing and keeps data', () => {
  const root = tmpDir();
  const first = openStore(root);
  const task = first.createTask({ project: 'p', title: 'Keep me' });
  first.close();
  const second = openStore(root);
  assert.equal(second.getTask(task.id).title, 'Keep me');
  assert.equal(second.version, MIGRATIONS.at(-1).version);
  second.close();
});

test('two store connections write concurrently without SQLITE_BUSY', async () => {
  const file = path.join(tmpDir(), 'concurrent.db');
  const initialized = new Store(file, { reap: false });
  initialized.close();

  const source = `
    import { Store } from ${JSON.stringify(new URL('../src/store.js', import.meta.url).href)};
    const store = new Store(process.env.TEST_DB_PATH, { reap: false });
    if (process.env.TEST_HOLD_LOCK) {
      store.db.exec('BEGIN IMMEDIATE');
      store.db.prepare("UPDATE meta SET value = value WHERE key = 'schema_version'").run();
      process.stdout.write('holding\\n');
      await new Promise((resolve) => process.stdin.once('data', resolve));
      store.db.exec('COMMIT');
    } else {
      process.stdout.write('writing\\n');
      store.db.prepare("UPDATE meta SET value = value WHERE key = 'schema_version'").run();
    }
    store.close();
    process.stdout.write('done\\n');
  `;
  const launchWriter = (holdLock) => {
    const env = { ...process.env, TEST_DB_PATH: file };
    delete env.CREWBOSS_CONFIG;
    delete env.CREWBOSS_RUN_ID;
    if (holdLock) env.TEST_HOLD_LOCK = '1';
    const child = spawn(process.execPath, ['--input-type=module', '--eval', source], {
      env,
      stdio: [holdLock ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    let output = '';
    let errors = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { errors += chunk; });
    const exit = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => resolve({ code, signal, errors }));
    });
    const waitForLine = async (expected) => {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (output.split(/\r?\n/).includes(expected)) return;
        if (child.exitCode !== null) throw new Error(`child exited ${child.exitCode} before ${expected}: ${errors}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`timed out waiting for ${expected}: ${errors}`);
    };
    return { child, exit, waitForLine };
  };

  const first = launchWriter(true);
  try {
    await first.waitForLine('holding');
    const second = launchWriter(false);
    await second.waitForLine('writing');
    await new Promise((resolve) => setTimeout(resolve, 100));
    first.child.stdin.end('release');
    await Promise.all([first.waitForLine('done'), second.waitForLine('done')]);
    assert.deepEqual(await Promise.all([first.exit, second.exit]), [
      { code: 0, signal: null, errors: '' },
      { code: 0, signal: null, errors: '' },
    ]);
  } finally {
    if (first.child.exitCode === null) first.child.stdin.end('release');
  }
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
  const me = s.createMember({ name: 'me' });
  const a = s.createTask({ project: 'p', title: 'A', notes: 'n', priority: 'high', member_id: me.id });
  const b = s.createTask({ project: 'p', title: 'B' });
  s.createTask({ project: 'other', title: 'C' });
  assert.match(a.id, /^[0-9a-f]{8}$/);
  assert.deepEqual(s.openTasks('p'), [
    { id: a.id, title: 'A', member_id: me.id, assignee: 'me' },
    { id: b.id, title: 'B', member_id: null, assignee: '' },
  ]);
  s.setTaskStatus(b.id, 'in_progress');
  s.setTaskStatus(a.id, 'done');
  assert.deepEqual(s.openTasks('p').map((t) => t.id), [b.id]);
  const task = s.getTask(a.id);
  assert.equal(task.priority, 'high');
  assert.equal(task.status, 'done');
  assert.throws(() => s.createTask({ project: 'p', title: 'x', priority: 'urgent' }), /invalid task priority/);
  assert.throws(() => s.createTask({ project: 'p', title: 'x', member_id: 'ghost' }), /member not found/);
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
  assert.deepEqual(s.listRuns({ kind: 'task' }), []);
  s.close();
});

test('reports keep their findings with task ids and delete them in cascade', () => {
  const s = store();
  const runId = s.startRun({ kind: 'task', name: 'audit' });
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
  const { id } = v1.createTask({ project: 'p', title: 'From v1' });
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
  s.startRun({ kind: 'agent', name: 'audit' });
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
  const orphan = dead.startRun({ kind: 'agent', name: 'audit' });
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

test('opening the store reaps an orphan run whose namespace PID collides with a system or non-crewboss process', () => {
  const root = tmpDir();
  const sandboxed = openStore(root, { pid: 2, reap: false });
  const orphan = sandboxed.startRun({ kind: 'agent', name: 'gala' });
  sandboxed.close();

  const host = openStore(root);
  const run = host.getRun(orphan);
  assert.equal(run.status, 'error');
  assert.equal(run.summary, 'process gone');
  assert.match(run.ended_at, /T/);
  host.close();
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
  const ana = s.createMember({ name: 'ana' });
  const a = s.createTask({ project: 'p', title: 'A', member_id: ana.id });
  const b = s.createTask({ project: 'p', title: 'B' });
  s.updateTask(b.id, { status: 'done' });
  assert.deepEqual(s.listTasks().map((t) => t.id), [a.id]);
  assert.deepEqual(s.listTasks({ status: 'all' }).map((t) => t.id), [a.id, b.id]);
  assert.deepEqual(s.listTasks({ ids: [b.id], status: 'all' }).map((t) => t.id), [b.id]);
  assert.deepEqual(s.listTasks({ ids: [] }), []);
  assert.deepEqual(s.listTasks({ memberId: ana.id }).map((t) => t.id), [a.id]);
  const updated = s.updateTask(a.id, { title: 'A2', notes: undefined });
  assert.equal(updated.title, 'A2');
  assert.equal(s.updateTask('missing', { title: 'x' }), null);
  const comment = s.addComment(a.id, { author: 'bob', body: 'Hi' });
  assert.equal(comment.task_id, a.id);
  assert.deepEqual(s.comments(a.id).map((c) => [c.author, c.body]), [['bob', 'Hi']]);
  assert.equal(s.addComment('missing', { body: 'x' }), null);
  s.db.prepare('DELETE FROM tasks WHERE id = ?').run(a.id);
  assert.deepEqual(s.comments(a.id), []);
  s.close();
});

test('task due dates survive store reopen and can be cleared', () => {
  const root = tmpDir();
  const first = openStore(root);
  const { id } = first.createTask({ project: 'p', title: 'A', due: '2028-02-29' });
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
  const { id } = s.createTask({ project: 'p', title: 'A' });
  assert.throws(() => s.createTask({ project: 'p', title: 'B', due: '2026-02-30' }), /invalid due date/);
  assert.throws(() => s.updateTask(id, { due: 123 }), /invalid due date/);
  assert.equal(s.getTask(id).due, null);
  s.close();
});

test('migration 8 adds due dates to existing tasks', () => {
  const root = tmpDir();
  const old = new Store(storePath(root), { migrations: MIGRATIONS.slice(0, 7) });
  const { id } = old.createTask({ project: 'p', title: 'Old' });
  old.close();
  const current = openStore(root);
  assert.equal(current.getTask(id).due, null);
  assert.equal(current.updateTask(id, { due: '2026-11-24' }).due, '2026-11-24');
  current.close();
});

test('migration 25 merges recurring_tasks into tasks, remaps rt-* IDs and references, and preserves all data', () => {
  const root = tmpDir();
  const dbPath = storePath(root);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON');
  assert.equal(migrate(db, MIGRATIONS.slice(0, 24)), 24);
  const t = '2026-12-05T10:00:00.000Z';

  // Existing member + one-off task with existing member + one-off task with free-text assignee + colliding ID!
  db.prepare("INSERT INTO members (id, name, team_id, role, lead, created_at, updated_at) VALUES ('m1111111', 'Alice', NULL, NULL, 0, ?, ?)").run(t, t);
  db.prepare("INSERT INTO tasks (id, project, title, notes, status, priority, assignee, due, created_at, updated_at) VALUES ('deadbeef', 'web', 'One-off colliding', 'n1', 'open', 'high', 'Alice', '2026-12-10', ?, ?)").run(t, t);
  db.prepare("INSERT INTO tasks (id, project, title, notes, status, priority, assignee, created_at, updated_at) VALUES ('11112222', 'web', 'One-off legacy assignee', 'n2', 'in_progress', 'low', 'LegacyBob', ?, ?)").run(t, t);
  db.prepare("INSERT INTO task_comments (task_id, author, body, created_at) VALUES ('deadbeef', 'Alice', 'Keep comment', ?)").run(t);

  // Two recurring tasks: one non-colliding (rt-aaaa1111 -> aaaa1111) and one colliding (rt-deadbeef -> fresh 8-hex).
  db.prepare(`INSERT INTO recurring_tasks
    (id, name, title, goal, member_id, schedule, status, source, created_at, updated_at)
    VALUES ('rt-aaaa1111', 'audit', 'Hourly audit', 'Audit all', 'm1111111', 'hourly', 'active', 'config', ?, ?)`).run(t, t);
  db.prepare(`INSERT INTO recurring_tasks
    (id, title, goal, member_id, every_minutes, status, source, created_at, updated_at)
    VALUES ('rt-deadbeef', 'Colliding recurring', 'Watch queue', 'm1111111', 30, 'paused', 'store', ?, ?)`).run(t, t);

  // Linked memory, mailbox messages, runs, and reports referencing rt-* IDs.
  db.prepare("INSERT INTO memory (scope, text, author, created_at, updated_at) VALUES ('task:rt-aaaa1111', 'Remember audit', 'task:rt-aaaa1111', ?, ?)").run(t, t);
  db.prepare("INSERT INTO memory (scope, text, author, created_at, updated_at) VALUES ('task:rt-deadbeef', 'Remember colliding', 'task:rt-deadbeef', ?, ?)").run(t, t);
  db.prepare("INSERT INTO messages (owner_kind, owner_id, direction, kind, text, at) VALUES ('task', 'rt-aaaa1111', 'in', 'message', 'Hello audit', ?)").run(t);
  db.prepare("INSERT INTO messages (owner_kind, owner_id, direction, kind, text, at) VALUES ('task', 'rt-deadbeef', 'out', 'message', 'Hello colliding', ?)").run(t);
  db.prepare("INSERT INTO runs (id, kind, name, status, started_at, notify, task_id, member_id) VALUES (50, 'task', 'audit', 'ok', ?, 'task:rt-aaaa1111', 'rt-aaaa1111', 'm1111111')").run(t);
  db.prepare("INSERT INTO runs (id, kind, name, status, started_at, notify, task_id, member_id) VALUES (51, 'task', 'Colliding recurring', 'ok', ?, 'task:rt-deadbeef', 'rt-deadbeef', 'm1111111')").run(t);
  db.prepare("INSERT INTO reports (run_id, project, source, title, status, summary, body, created_at) VALUES (51, 'web', 'task:rt-deadbeef', 'R1', 'ok', 's', 'b', ?)").run(t);
  db.close();

  // Pin this fixture to migration 25; later migrations are tested separately.
  const s = new Store(dbPath, { migrations: MIGRATIONS.slice(0, 25) });
  assert.equal(s.version, 25);
  assert.ok(!tables(s.db).includes('recurring_tasks'));
  assert.deepEqual(s.db.prepare('PRAGMA foreign_key_check').all(), []);

  // One-off tasks kept intact with member_id FK and comments.
  const oneOff1 = s.getTask('deadbeef');
  assert.equal(oneOff1.title, 'One-off colliding');
  assert.equal(oneOff1.recurrence, null);
  assert.equal(oneOff1.member_id, 'm1111111');
  assert.equal(oneOff1.member_name, 'Alice');
  assert.equal(s.comments('deadbeef').length, 1);

  const oneOff2 = s.getTask('11112222');
  assert.equal(oneOff2.member_name, 'LegacyBob');
  assert.ok(oneOff2.member_id);
  assert.equal(s.getMember('LegacyBob').id, oneOff2.member_id);

  // Non-colliding recurring task stripped rt- prefix and kept old ID resolving.
  const rec1 = s.getTask('aaaa1111');
  assert.equal(rec1.id, 'aaaa1111');
  assert.equal(rec1.status, 'open');
  assert.equal(rec1.recurrence, 'schedule');
  assert.equal(s.getTask('rt-aaaa1111').id, 'aaaa1111');
  assert.equal(s.getTask('audit').id, 'aaaa1111');

  // Colliding recurring task got a fresh 8-hex ID without overwriting one-off deadbeef, and rt-deadbeef still resolves!
  const rec2 = s.getTask('rt-deadbeef');
  assert.match(rec2.id, /^[a-f0-9]{8}$/);
  assert.notEqual(rec2.id, 'deadbeef');
  assert.equal(rec2.status, 'paused');
  assert.equal(rec2.recurrence, 'every_minutes');
  assert.equal(rec2.every_minutes, 30);

  // Memory, messages, runs, and reports all rewritten consistently!
  assert.equal(s.listMemory({ scopes: ['task:aaaa1111'] })[0].text, 'Remember audit');
  assert.equal(s.listMemory({ scopes: ['task:aaaa1111'] })[0].author, 'task:aaaa1111');
  assert.equal(s.listMemory({ scopes: [`task:${rec2.id}`] })[0].text, 'Remember colliding');
  assert.equal(s.listMessages('task', 'aaaa1111')[0].text, 'Hello audit');
  assert.equal(s.listMessages('task', rec2.id)[0].text, 'Hello colliding');
  assert.equal(s.getRun(50).task_id, 'aaaa1111');
  assert.equal(s.getRun(50).notify, 'task:aaaa1111');
  assert.equal(s.getRun(51).task_id, rec2.id);
  assert.equal(s.getRun(51).notify, `task:${rec2.id}`);
  assert.equal(s.listReports({ source: `task:${rec2.id}` }).length, 1);
  s.close();
});
