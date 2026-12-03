import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { main } from '../src/cli.js';
import { loadConfig } from '../src/config.js';
import { MIGRATIONS, migrate, openStore } from '../src/store.js';
import { FileTracker } from '../src/trackers/file.js';
import { renderUnits, manageUnits } from '../src/units.js';
import { renderPlist, manageLaunchd } from '../src/launchd.js';
import { isoNow } from '../src/rundir.js';
import { listRoutines } from '../src/routines.js';
import { parseDoneSince } from '../src/task-time.js';
import { makeWorkspace, sink, tmpDir } from './helpers.js';

const at = (value) => () => new Date(value);
const run = async (root, args, deps = {}) => {
  const stdout = sink();
  const stderr = sink();
  const code = await main(['task', ...args], { cwd: root, stdout, stderr, env: { USER: 'tester' }, ...deps });
  return { code, out: stdout.text(), err: stderr.text() };
};

test('migration 9 backfills updated_at and done_at from existing task timestamps', () => {
  const db = new DatabaseSync(':memory:');
  migrate(db, MIGRATIONS.slice(0, 8));
  const insert = db.prepare('INSERT INTO tasks (id, project, title, created_at, updated_at, status) VALUES (?, ?, ?, ?, ?, ?)');
  insert.run('a', 'p', 'A', '2026-01-01T08:00:00+01:00', '2026-01-03T08:00:00+01:00', 'done');
  insert.run('b', 'p', 'B', '2026-01-01T08:00:00+01:00', '', 'done');
  migrate(db);
  assert.equal(db.prepare('SELECT done_at FROM tasks WHERE id = ?').get('a').done_at, '2026-01-03T08:00:00+01:00');
  assert.equal(db.prepare('SELECT done_at FROM tasks WHERE id = ?').get('b').done_at, null);
  assert.equal(db.prepare('SELECT updated_at FROM tasks WHERE id = ?').get('b').updated_at, '2026-01-01T08:00:00+01:00');
  db.close();
});

test('local updated_at and done_at transition on change, comment, done and reopen', () => {
  const db = openStore(tmpDir());
  const id = db.createTask({ project: 'p', title: 'A' });
  assert.match(db.getTask(id).updated_at, /T.*[+-]\d\d:\d\d$/);
  assert.equal(db.getTask(id).done_at, null);
  db.updateTask(id, { title: 'B' });
  const updated = db.getTask(id).updated_at;
  db.addComment(id, { body: 'Hi' });
  assert.ok(db.getTask(id).updated_at >= updated);
  db.updateTask(id, { status: 'done' });
  const done = db.getTask(id);
  assert.equal(done.done_at, done.updated_at);
  db.updateTask(id, { notes: 'More' });
  assert.equal(db.getTask(id).done_at, done.done_at);
  db.updateTask(id, { status: 'open' });
  assert.equal(db.getTask(id).done_at, null);
  db.close();
});

test('file tracker stores timestamps and updates them on changes and comments', async () => {
  let clock = '2026-01-01T10:00:00Z';
  const tracker = new FileTracker(tmpDir(), { now: () => new Date(clock) });
  const id = await tracker.createTask('p', 'A', '', 'high', '');
  clock = '2026-01-02T10:00:00Z';
  await tracker.updateTask(id, { status: 'done' });
  assert.equal((await tracker.getTask(id)).done_at, isoNow(new Date('2026-01-02T10:00:00Z')));
  clock = '2026-01-03T10:00:00Z';
  await tracker.commentTask(id, 'me', 'Hi');
  assert.equal((await tracker.getTask(id)).updated_at, isoNow(new Date('2026-01-03T10:00:00Z')));
  assert.equal((await tracker.getTask(id)).done_at, isoNow(new Date('2026-01-02T10:00:00Z')));
  await tracker.updateTask(id, { status: 'open' });
  assert.equal((await tracker.getTask(id)).done_at, null);
  clock = '2026-01-04T10:00:00Z';
  await tracker.updateTask(id, { status: 'done' });
  assert.deepEqual((await tracker.listTasks({ doneSince: '2026-01-04' })).map((row) => row.id), [id]);
  assert.deepEqual(await tracker.listTasks({ status: 'done', doneSince: '2026-01-05' }), []);
});

test('done_since filters store and CLI while combining status filters', async () => {
  assert.equal(parseDoneSince('2026-01-02').getTime(), new Date(2026, 0, 2).getTime());
  assert.equal(parseDoneSince('2026-01-02T12:30').getTime(), new Date(2026, 0, 2, 12, 30).getTime());
  const { root } = makeWorkspace();
  const db = openStore(root);
  const open = db.createTask({ project: 'p', title: 'Open' });
  const old = db.createTask({ project: 'p', title: 'Old' });
  const recent = db.createTask({ project: 'p', title: 'Recent' });
  db.updateTask(old, { status: 'done' });
  db.updateTask(recent, { status: 'done' });
  db.db.prepare('UPDATE tasks SET done_at = ? WHERE id = ?').run('2026-01-01T00:00:00+00:00', old);
  db.db.prepare('UPDATE tasks SET done_at = ? WHERE id = ?').run('2026-01-03T00:00:00+00:00', recent);
  assert.deepEqual(db.listTasks({ doneSince: '2026-01-02' }).map((row) => row.id), [open, recent]);
  assert.deepEqual(db.listTasks({ doneSince: '2026-01-02T20:00:00-04:00' }).map((row) => row.id), [open, recent]);
  assert.deepEqual(db.listTasks({ status: 'done', doneSince: '2026-01-02' }).map((row) => row.id), [recent]);
  db.close();
  const listed = await run(root, ['list', '--json', '--done-since', '2026-01-02']);
  assert.equal(listed.code, 0);
  assert.deepEqual(JSON.parse(listed.out).map((row) => row.id), [open, recent]);
  assert.equal((await run(root, ['list', '--done-since', '2026-02-30'])).code, 2);
});

test('tidy selects by age, comments, dry runs, and skips missing updated_at', async () => {
  const { root } = makeWorkspace({ tasks: { stale_after_days: 7 } });
  const changed = [];
  const comments = [];
  const tasks = [
    { id: 'old', status: 'in_progress', updated_at: '2026-01-01T10:00:00+00:00' },
    { id: 'new', status: 'in_progress', updated_at: '2026-01-09T10:00:00+00:00' },
    { id: 'missing', status: 'in_progress' },
  ];
  const tracker = { listTasks: async () => tasks, getTask: async () => null,
    updateTask: async (id, changes) => { changed.push([id, changes]); return { id, ...changes }; },
    commentTask: async (id, author, body) => { comments.push([id, author, body]); return {}; } };
  const deps = { tracker, now: at('2026-01-10T12:00:00Z') };
  const preview = await run(root, ['tidy', '--dry-run', '--json'], deps);
  assert.equal(preview.code, 0);
  assert.deepEqual(JSON.parse(preview.out).changed.map((row) => row.id), ['old']);
  assert.deepEqual(JSON.parse(preview.out).skipped.map((row) => row.id), ['missing']);
  assert.deepEqual(changed, []);
  const result = await run(root, ['tidy'], deps);
  assert.equal(result.code, 0);
  assert.deepEqual(changed, [['old', { status: 'open' }]]);
  assert.deepEqual(comments, [['old', 'crewboss', 'Moved back to open by crewboss task tidy: no activity for 7 days (last update 2026-01-01).']]);
  assert.match(result.out, /skipped missing/);
});

test('tidy errors without stale days and validates explicit days', async () => {
  const { root } = makeWorkspace();
  assert.match((await run(root, ['tidy'])).err, /needs --stale-days/);
  assert.equal((await run(root, ['tidy', '--stale-days', '0'])).code, 2);
  assert.equal((await run(root, ['tidy', '--stale-days', '366'])).code, 2);
});

test('tasks config validates stale_after_days and unknown keys', () => {
  for (const tasks of [null, {}, { stale_after_days: 0 }, { stale_after_days: 366 }, { stale_after_days: 1.5 }, { extra: 1 }]) {
    const { configPath } = makeWorkspace({ tasks });
    assert.throws(() => loadConfig(configPath), /tasks must be an object/);
  }
  const { configPath } = makeWorkspace({ tasks: { stale_after_days: 30 } });
  assert.equal(loadConfig(configPath).tasks.stale_after_days, 30);
});

test('tidy systemd and launchd units install at 07:00 and uninstall', () => {
  const { configPath } = makeWorkspace({ tasks: { stale_after_days: 14 } });
  const config = loadConfig(configPath);
  const tidy = { name: 'tidy', schedule: '*-*-* 07:00:00', tidy: true };
  assert.match(renderUnits(config, tidy).service, /task tidy/);
  assert.match(renderUnits(config, tidy).timer, /OnCalendar=\*-\*-\* 07:00:00/);
  assert.match(renderPlist(config, tidy), /<key>Hour<\/key><integer>7<\/integer>/);
  const listing = sink();
  listRoutines(config, { stdout: listing });
  assert.match(listing.text(), /tidy\s+on\s+task tidy\s+\*-\*-\* 07:00:00/);
  const unitDir = tmpDir();
  const agentsDir = tmpDir();
  const systemctl = () => 0;
  const launchctl = () => 0;
  assert.deepEqual(manageUnits(config, { unitDir, systemctl }).installed, ['tidy', 'tick']);
  assert.ok(fs.existsSync(path.join(unitDir, 'crewboss-tidy.timer')));
  assert.deepEqual(manageUnits(config, { unitDir, systemctl, uninstall: true }).removed, ['tick', 'tidy']);
  assert.deepEqual(manageLaunchd(config, { agentsDir, launchctl }).installed, ['tidy', 'tick']);
  assert.ok(fs.existsSync(path.join(agentsDir, 'crewboss-tidy.plist')));
  assert.deepEqual(manageLaunchd(config, { agentsDir, launchctl, uninstall: true }).removed, ['tick', 'tidy']);
});
