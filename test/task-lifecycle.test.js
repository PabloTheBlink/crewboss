import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { main } from '../src/cli.js';
import { loadConfig } from '../src/config.js';
import { MIGRATIONS, migrate, openStore } from '../src/store.js';
import { FileSync } from '../src/sync/index.js';
import { renderUnits, manageUnits } from '../src/units.js';
import { renderPlist, manageLaunchd } from '../src/launchd.js';
import { isoNow } from '../src/rundir.js';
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
  const { id } = db.createTask({ project: 'p', title: 'A' });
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

test('file sync mirrors timestamps and updates them on changes and comments', async () => {
  let clock = '2026-01-01T10:00:00Z';
  const dir = tmpDir();
  const ext = new FileSync(dir, { now: () => new Date(clock) });
  await ext.upsertTask({ task: { id: 'a1b2c3d4', project: 'p', title: 'A', priority: 'high', status: 'open', created_at: isoNow(new Date(clock)), updated_at: isoNow(new Date(clock)), done_at: null } });
  clock = '2026-01-02T10:00:00Z';
  await ext.upsertTask({ ref: 'a1b2c3d4', task: { id: 'a1b2c3d4', project: 'p', title: 'A', priority: 'high', status: 'done', updated_at: isoNow(new Date(clock)), done_at: isoNow(new Date(clock)) } });
  assert.equal(ext.readTasks()[0].done_at, isoNow(new Date('2026-01-02T10:00:00Z')));
  clock = '2026-01-03T10:00:00Z';
  await ext.commentTask({ ref: 'a1b2c3d4', author: 'me', body: 'Hi' });
  assert.equal(ext.readTasks()[0].updated_at, isoNow(new Date('2026-01-03T10:00:00Z')));
  assert.equal(ext.readTasks()[0].done_at, isoNow(new Date('2026-01-02T10:00:00Z')));
});

test('done_since filters store and CLI while combining status filters', async () => {
  assert.equal(parseDoneSince('2026-01-02').getTime(), new Date(2026, 0, 2).getTime());
  assert.equal(parseDoneSince('2026-01-02T12:30').getTime(), new Date(2026, 0, 2, 12, 30).getTime());
  const { root } = makeWorkspace();
  const db = openStore(root);
  const open = db.createTask({ project: 'p', title: 'Open' }).id;
  const old = db.createTask({ project: 'p', title: 'Old' }).id;
  const recent = db.createTask({ project: 'p', title: 'Recent' }).id;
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
  const { root } = makeWorkspace({ tidy: { stale_after_days: 7 } });
  const db = openStore(root);
  const old = db.createTask({ project: 'p', title: 'Old', status: 'in_progress' }, { now: '2026-01-01T10:00:00+00:00' }).id;
  const fresh = db.createTask({ project: 'p', title: 'New', status: 'in_progress' }, { now: '2026-01-09T10:00:00+00:00' }).id;
  const missing = db.createTask({ project: 'p', title: 'Missing', status: 'in_progress' }, { now: '' }).id;
  const deps = { store: db, now: at('2026-01-10T12:00:00Z') };
  const preview = await run(root, ['tidy', '--dry-run', '--json'], deps);
  assert.equal(preview.code, 0);
  assert.deepEqual(JSON.parse(preview.out).changed.map((row) => row.id), [old]);
  assert.deepEqual(JSON.parse(preview.out).skipped.map((row) => row.id), [missing]);
  assert.equal(db.getTask(old).status, 'in_progress');
  const result = await run(root, ['tidy'], deps);
  assert.equal(result.code, 0);
  assert.equal(db.getTask(old).status, 'open');
  assert.equal(db.getTask(fresh).status, 'in_progress');
  assert.equal(db.comments(old)[0].author, 'crewboss');
  assert.equal(db.comments(old)[0].body, 'Moved back to open by crewboss task tidy: no activity for 7 days (last update 2026-01-01).');
  assert.match(result.out, new RegExp(`skipped ${missing}`));
  db.close();
});

test('tidy errors without stale days and validates explicit days', async () => {
  const { root } = makeWorkspace();
  assert.match((await run(root, ['tidy'])).err, /needs --stale-days/);
  assert.equal((await run(root, ['tidy', '--stale-days', '0'])).code, 2);
  assert.equal((await run(root, ['tidy', '--stale-days', '366'])).code, 2);
});

test('tidy config validates stale_after_days and unknown keys', () => {
  for (const tidy of [null, {}, { stale_after_days: 0 }, { stale_after_days: 366 }, { stale_after_days: 1.5 }, { extra: 1 }]) {
    const { configPath } = makeWorkspace({ tidy });
    assert.throws(() => loadConfig(configPath), /tidy must be an object/);
  }
  const { configPath } = makeWorkspace({ tidy: { stale_after_days: 30 } });
  assert.equal(loadConfig(configPath).tidy.stale_after_days, 30);
});

test('tidy systemd and launchd units install at 07:00 and uninstall', () => {
  const { configPath } = makeWorkspace({ tidy: { stale_after_days: 14 } });
  const config = loadConfig(configPath);
  const tidy = { name: 'tidy', schedule: '*-*-* 07:00:00', tidy: true };
  assert.match(renderUnits(config, tidy).service, /task tidy/);
  assert.match(renderUnits(config, tidy).timer, /OnCalendar=\*-\*-\* 07:00:00/);
  assert.match(renderPlist(config, tidy), /<key>Hour<\/key><integer>7<\/integer>/);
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
