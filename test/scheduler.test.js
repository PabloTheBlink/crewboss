import assert from 'node:assert/strict';
import { test } from 'node:test';
import { schedulerPass, startScheduler } from '../src/scheduler.js';
import { loadConfig } from '../src/config.js';
import { openStore } from '../src/store.js';
import { makeTaskWorkspace, sink } from './helpers.js';

function fakeTimers() {
  const intervals = [];
  return { intervals, setInterval(fn, ms) { const item = { fn, ms }; intervals.push(item); return item; },
    clearInterval(item) { intervals.splice(intervals.indexOf(item), 1); } };
}
const flush = () => new Promise((resolve) => setImmediate(resolve));
test('scheduler starts immediately, repeats every 60 seconds, coalesces writes, and never overlaps', async () => {
  const timers = fakeTimers();
  const releases = [];
  const seen = [];
  const loop = startScheduler({ name: 'one' }, { timers, stderr: sink(), pass: async (config) => {
    seen.push(config.name);
    await new Promise((resolve) => releases.push(resolve));
  } });
  assert.deepEqual(seen, ['one']);
  assert.equal(timers.intervals[0].ms, 60_000);
  loop.trigger(); loop.trigger(); timers.intervals[0].fn();
  assert.equal(seen.length, 1);
  releases.shift()(); await flush();
  assert.deepEqual(seen, ['one', 'one']);
  loop.setConfig({ name: 'two' });
  releases.shift()(); await flush();
  assert.deepEqual(seen, ['one', 'one', 'two']);
  releases.shift()(); await loop.stop();
  assert.equal(timers.intervals.length, 0);
});
test('scheduler pulls sync extensions at most every five minutes while passing every minute', async () => {
  const timers = fakeTimers();
  const pulls = [];
  let now = 0;
  const loop = startScheduler({}, { timers, stderr: sink(), clock: () => now, pass: async (_config, options) => {
    pulls.push(options.pullSyncDue);
  } });
  await flush();
  now += 60_000;
  timers.intervals[0].fn(); await flush();
  now += 60_000;
  timers.intervals[0].fn(); await flush();
  now += 60_000;
  timers.intervals[0].fn(); await flush();
  now += 60_000;
  timers.intervals[0].fn(); await flush();
  assert.deepEqual(pulls, [true, false, false, false, false]);
  now += 60_000;
  timers.intervals[0].fn(); await flush();
  assert.deepEqual(pulls, [true, false, false, false, false, true]);
  await loop.stop();
});
test('daily tidy persists its local day across scheduler restarts', async () => {
  const ws = makeTaskWorkspace([], { tidy: { stale_after_days: 1 } });
  const config = loadConfig(ws.configPath);
  let db = openStore(ws.root);
  const member = db.createMember({ name: 'Worker' });
  const task = db.createTask({ title: 'Old task', member_id: member.id });
  db.updateTask(task.id, { status: 'in_progress' }, { now: '2026-12-01T00:00:00.000Z' });
  const opts = { stderr: sink(), spawnTask: () => {}, spawnMember: () => {}, spawnTeam: () => {}, syncExtensions: {} };
  await schedulerPass(config, { ...opts, store: db, clock: () => new Date(2026, 11, 13, 6, 59).getTime() });
  assert.equal(db.db.prepare("SELECT value FROM meta WHERE key = 'last_tidy_at'").get(), undefined);
  await schedulerPass(config, { ...opts, store: db, clock: () => new Date(2026, 11, 13, 7).getTime() });
  assert.equal(db.getTask(task.id).status, 'open');
  const stamp = db.db.prepare("SELECT value FROM meta WHERE key = 'last_tidy_at'").get().value;
  assert.equal(stamp, new Date(2026, 11, 13, 7).toISOString());
  const commentsBefore = db.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE owner_kind = 'task' AND owner_id = ?").get(task.id).n;
  db.close();
  db = openStore(ws.root);
  await schedulerPass(config, { ...opts, store: db, clock: () => new Date(2026, 11, 13, 8).getTime() });
  assert.equal(db.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE owner_kind = 'task' AND owner_id = ?").get(task.id).n, commentsBefore);
  assert.equal(db.db.prepare("SELECT value FROM meta WHERE key = 'last_tidy_at'").get().value, stamp);
  db.close();
});
