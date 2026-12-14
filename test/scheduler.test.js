import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { acquireLock } from '../src/lock.js';
import { schedulerPass, startScheduler } from '../src/scheduler.js';
import { loadConfig } from '../src/config.js';
import { openStore } from '../src/store.js';
import { makeTaskWorkspace, makeWorkspace, sink } from './helpers.js';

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

test('scheduler enforces global max_parallel_agents across recurring tasks, teams, and members without starvation', async () => {
  const ws = makeWorkspace({ policy: { max_parallel_agents: 2 } });
  const config = loadConfig(ws.configPath);
  const db = openStore(ws.root);
  const now = '2026-12-14T10:00:00.000Z';
  const earlier = '2026-12-14T09:59:00.000Z';
  const clock = () => Date.parse(now);
  try {
    const teamA = db.createTeam({ name: 'Alpha' }, earlier);
    const teamB = db.createTeam({ name: 'Beta' }, now);
    const memberA = db.createMember({ name: 'WorkerA', team_id: teamA.id }, earlier);
    const memberB = db.createMember({ name: 'WorkerB', team_id: teamB.id }, now);

    // 2 due recurring tasks (assigned to non-lead members; use paused/no one-off tasks for their own shift)
    const taskOwner = db.createMember({ name: 'TaskOwner' }, earlier);
    const t1 = db.createTask({ title: 'Task 1', member_id: taskOwner.id, recurrence: 'every_minutes', every_minutes: 10, next_check_at: earlier }, { now: earlier });
    const t2 = db.createTask({ title: 'Task 2', member_id: taskOwner.id, recurrence: 'every_minutes', every_minutes: 10, next_check_at: now }, { now });
    // 2 due teams (via unread incoming message)
    db.deliver('team', teamA.id, { direction: 'in', kind: 'message', text: 'wake alpha', at: now });
    db.deliver('team', teamB.id, { direction: 'in', kind: 'message', text: 'wake beta', at: now });
    // 2 due members (via open one-off task)
    db.createTask({ title: 'Work A', member_id: memberA.id }, { now });
    db.createTask({ title: 'Work B', member_id: memberB.id }, { now });

    const launched = [];
    const passOpts = {
      store: db,
      clock,
      stderr: sink(),
      syncExtensions: {},
      spawnTask: (_cfg, id) => launched.push(`task:${id}`),
      spawnTeam: (_cfg, id) => launched.push(`team:${id}`),
      spawnMember: (_cfg, name) => launched.push(`member:${name}`),
    };

    // Pass 1: capped at 2 total; prioritizes recurring task and team first.
    await schedulerPass(config, passOpts);
    assert.equal(launched.length, 2);
    assert.deepEqual(launched, [`task:${t1.id}`, `team:${teamA.id}`]);

    // Pass 2: cursor rotated to member so member shifts are not starved under continuous contention.
    launched.length = 0;
    await schedulerPass(config, passOpts);
    assert.equal(launched.length, 2);
    assert.deepEqual(launched, ['member:WorkerA', `task:${t1.id}`]);

    // Pass 3: continues rotating so teams and members keep getting turns.
    launched.length = 0;
    await schedulerPass(config, passOpts);
    assert.equal(launched.length, 2);
    assert.deepEqual(launched, [`team:${teamA.id}`, 'member:WorkerA']);

    // Verify task 2 is also reachable when task 1 is locked.
    const releaseT1 = acquireLock(path.join(config.logsDir, 'tasks', `${t1.id}.lock`), { pid: process.pid });
    try {
      launched.length = 0;
      await schedulerPass(config, passOpts);
      assert.equal(launched.length, 1); // 1 active lock + 1 new launch = max_parallel_agents (2)
      assert.deepEqual(launched, [`task:${t2.id}`]);
    } finally {
      releaseT1?.();
    }
  } finally {
    db.close();
  }
});

test('scheduler counts active locks, running rounds (without double-counting), and launched queued agents against max_parallel_agents', async () => {
  const ws = makeWorkspace({ policy: { max_parallel_agents: 2 } });
  const config = loadConfig(ws.configPath);
  const db = openStore(ws.root);
  const now = '2026-12-14T10:00:00.000Z';
  const earlier = '2026-12-14T09:59:00.000Z';
  const clock = () => Date.parse(now);
  try {
    const team = db.createTeam({ name: 'Ops' }, earlier);
    const member = db.createMember({ name: 'Worker', team_id: team.id }, earlier);
    const task1 = db.createTask({ title: 'Recurring 1', member_id: member.id, recurrence: 'every_minutes', every_minutes: 10, next_check_at: earlier }, { now: earlier });
    const task2 = db.createTask({ title: 'Recurring 2', member_id: member.id, recurrence: 'every_minutes', every_minutes: 10, next_check_at: now }, { now });
    db.deliver('team', team.id, { direction: 'in', kind: 'message', text: 'wake ops', at: now });

    // Simulate 1 active task that has BOTH a held lock AND a running row in runs (must count as 1, not 2).
    const releaseTask1 = acquireLock(path.join(config.logsDir, 'tasks', `${task1.id}.lock`), { pid: process.pid });
    const task1RunId = db.startRun({ kind: 'task', name: task1.title, taskId: task1.id, memberId: member.id });

    // Also leave a stale lock with a dead PID; it must NOT consume a slot.
    const staleLockDir = path.join(config.logsDir, 'teams');
    fs.mkdirSync(staleLockDir, { recursive: true });
    fs.writeFileSync(path.join(staleLockDir, 'stale-team.lock'), '999999\n', 'utf8');

    // Reserve 2 queued child agents; with 1 active task and max_parallel_agents=2, only 1 queued agent can launch,
    // leaving 0 slots for task2/team/member.
    const parent = db.startRun({ kind: 'agent', name: 'lead' });
    db.reserveQueuedAgent({ name: 'dev', task: 'child 1', options: { persona: 'dev' }, notify: `run:${parent}` });
    db.reserveQueuedAgent({ name: 'dev', task: 'child 2', options: { persona: 'dev' }, notify: `run:${parent}` });

    const agentCalls = [];
    const agentSpawn = (...args) => {
      agentCalls.push(args);
      const child = new EventEmitter();
      child.pid = 5000 + agentCalls.length;
      child.unref = () => {};
      return child;
    };
    const spawnedRounds = [];
    try {
      await schedulerPass(config, {
        store: db,
        clock,
        stderr: sink(),
        syncExtensions: {},
        lock: { isAlive: (pid) => pid === process.pid },
        agentSpawn,
        spawnTask: (_cfg, id) => spawnedRounds.push(`task:${id}`),
        spawnTeam: (_cfg, id) => spawnedRounds.push(`team:${id}`),
        spawnMember: (_cfg, name) => spawnedRounds.push(`member:${name}`),
      });
      assert.equal(agentCalls.length, 1);
      assert.equal(db.countLaunchedQueuedAgents(), 1);
      assert.deepEqual(spawnedRounds, []);

      // Finish task1 and release its lock -> 1 active queued agent remains -> 1 slot opens.
      db.finishRun(task1RunId, { status: 'ok', exitCode: 0, endedAt: now });
      db.updateTask(task1.id, { last_run_at: now, next_check_at: '2026-12-14T10:10:00.000Z' }, { now });
      releaseTask1?.();
      await schedulerPass(config, {
        store: db,
        clock,
        stderr: sink(),
        syncExtensions: {},
        lock: { isAlive: (pid) => pid === process.pid },
        agentSpawn,
        spawnTask: (_cfg, id) => spawnedRounds.push(`task:${id}`),
        spawnTeam: (_cfg, id) => spawnedRounds.push(`team:${id}`),
        spawnMember: (_cfg, name) => spawnedRounds.push(`member:${name}`),
      });
      // Queued agent #2 takes the newly freed slot (2 total launched queued agents), so rounds still wait.
      assert.equal(agentCalls.length, 2);
      assert.deepEqual(spawnedRounds, []);

      // Finish both queued agents -> 2 slots open -> task2 (task1 is in error backoff after orphan reap) and team launch.
      for (const run of db.listRunningRounds().filter((r) => r.kind === 'agent' && r.id !== parent)) {
        db.finishRun(run.id, { status: 'ok', exitCode: 0 });
      }
      await schedulerPass(config, {
        store: db,
        clock,
        stderr: sink(),
        syncExtensions: {},
        lock: { isAlive: (pid) => pid === process.pid },
        agentSpawn,
        spawnTask: (_cfg, id) => spawnedRounds.push(`task:${id}`),
        spawnTeam: (_cfg, id) => spawnedRounds.push(`team:${id}`),
        spawnMember: (_cfg, name) => spawnedRounds.push(`member:${name}`),
      });
      assert.deepEqual(spawnedRounds, [`task:${task2.id}`, `team:${team.id}`]);
    } finally {
      releaseTask1?.();
    }
  } finally {
    db.close();
  }
});

test('a failed spawn does not consume a concurrency slot', async () => {
  const ws = makeWorkspace({ policy: { max_parallel_agents: 1 } });
  const config = loadConfig(ws.configPath);
  const db = openStore(ws.root);
  const now = '2026-12-14T10:00:00.000Z';
  const clock = () => Date.parse(now);
  try {
    const team = db.createTeam({ name: 'Ops' }, now);
    const owner = db.createMember({ name: 'Owner' }, now);
    db.createTask({ title: 'Broken task', member_id: owner.id, recurrence: 'every_minutes', every_minutes: 10, next_check_at: now }, { now });
    db.deliver('team', team.id, { direction: 'in', kind: 'message', text: 'wake ops', at: now });

    const launched = [];
    const stderr = sink();
    await schedulerPass(config, {
      store: db,
      clock,
      stderr,
      syncExtensions: {},
      spawnTask: () => { throw new Error('spawn failed'); },
      spawnTeam: (_cfg, id) => launched.push(`team:${id}`),
      spawnMember: (_cfg, name) => launched.push(`member:${name}`),
    });
    assert.deepEqual(launched, [`team:${team.id}`]);
    assert.match(stderr.text(), /spawn warning: spawn failed/);
  } finally {
    db.close();
  }
});

test('contended pass dispatches user-answering team and member first without exceeding cap or breaking round-robin', async () => {
  const ws = makeWorkspace({ policy: { max_parallel_agents: 2 } });
  const config = loadConfig(ws.configPath);
  const db = openStore(ws.root);
  const now = '2026-12-14T10:00:00.000Z';
  const earlier = '2026-12-14T09:59:00.000Z';
  const clock = () => Date.parse(now);
  try {
    const teamOther = db.createTeam({ name: 'Alpha' }, earlier);
    const teamUser = db.createTeam({ name: 'Support' }, now);
    const taskOwner = db.createMember({ name: 'TaskOwner' }, earlier);
    const memberA = db.createMember({ name: 'WorkerA', team_id: teamOther.id }, earlier);
    const memberB = db.createMember({ name: 'WorkerB', team_id: teamUser.id }, now);

    const t1 = db.createTask({ title: 'Task 1', member_id: taskOwner.id, recurrence: 'every_minutes', every_minutes: 10, next_check_at: earlier }, { now: earlier });
    db.deliver('team', teamOther.id, { direction: 'in', kind: 'message', origin: 'system', text: 'wake alpha', at: earlier });
    const userMsg = db.deliver('team', teamUser.id, { direction: 'in', kind: 'message', origin: 'user', text: 'hello support', at: now });
    db.createTask({ title: 'Work A', member_id: memberA.id }, { now: earlier });
    db.createTask({ title: 'Work B', member_id: memberB.id }, { now });

    const launched = [];
    const passOpts = {
      store: db,
      clock,
      stderr: sink(),
      syncExtensions: {},
      spawnTask: (_cfg, id) => launched.push(`task:${id}`),
      spawnTeam: (_cfg, id) => launched.push(`team:${id}`),
      spawnMember: (_cfg, name) => launched.push(`member:${name}`),
    };

    // Pass 1: contended (5 due items, cap 2) -> user-answering team goes first; round-robin gives remaining slot to task.
    await schedulerPass(config, passOpts);
    assert.deepEqual(launched, [`team:${teamUser.id}`, `task:${t1.id}`]);

    // Mark the user message read so Support is no longer due -> round-robin continues at teams -> members.
    db.markMessagesRead([userMsg.id], now);
    launched.length = 0;
    await schedulerPass(config, passOpts);
    assert.deepEqual(launched, [`team:${teamOther.id}`, 'member:WorkerA']);

    // Pass 3: user sends a direct message to WorkerB -> WorkerB jumps ahead of round-robin (which is back at tasks).
    const memberUserMsg = db.deliver('member', memberB.id, { direction: 'in', kind: 'message', origin: 'user', text: 'quick question', at: now });
    launched.length = 0;
    await schedulerPass(config, passOpts);
    assert.deepEqual(launched, ['member:WorkerB', `task:${t1.id}`]);
    db.markMessagesRead([memberUserMsg.id], now);
  } finally {
    db.close();
  }
});

test('team whose lead received a user message waits when all slots are busy and is first in line on the next pass', async () => {
  const ws = makeWorkspace({ policy: { max_parallel_agents: 2 } });
  const config = loadConfig(ws.configPath);
  const db = openStore(ws.root);
  const now = '2026-12-14T10:00:00.000Z';
  const earlier = '2026-12-14T09:59:00.000Z';
  const clock = () => Date.parse(now);
  try {
    const team = db.createTeam({ name: 'Support', lead: 'LeadAlice' }, earlier);
    const lead = db.getTeamLead(team.id);
    const m1 = db.createMember({ name: 'Worker1', team_id: team.id }, earlier);
    const m2 = db.createMember({ name: 'Worker2', team_id: team.id }, earlier);
    const m3 = db.createMember({ name: 'Worker3', team_id: team.id }, now);

    db.createTask({ title: 'Shift 1', member_id: m1.id }, { now: earlier });
    db.createTask({ title: 'Shift 2', member_id: m2.id }, { now: earlier });
    db.createTask({ title: 'Shift 3', member_id: m3.id }, { now });

    // Simulate 2 active non-user member shifts filling all slots, plus round-robin pointing at members (index 2).
    const releaseM1 = acquireLock(path.join(config.logsDir, 'members', `${m1.id}.lock`), { pid: process.pid });
    const releaseM2 = acquireLock(path.join(config.logsDir, 'members', `${m2.id}.lock`), { pid: process.pid });
    db.setMeta('scheduler_rr_cursor', '2');

    // Deliver a user message directly to the team lead's inbox, and also queue a delegated child agent.
    db.deliver('member', lead.id, { direction: 'in', kind: 'message', origin: 'user', text: 'urgent user question', at: now });
    const parent = db.startRun({ kind: 'agent', name: 'caller' });
    db.reserveQueuedAgent({ name: 'dev', task: 'background child', options: { persona: 'dev' }, notify: `run:${parent}` });

    const launched = [];
    const agentCalls = [];
    const agentSpawn = (...args) => {
      agentCalls.push(args);
      const child = new EventEmitter();
      child.pid = 6000 + agentCalls.length;
      child.unref = () => {};
      return child;
    };
    const passOpts = {
      store: db,
      clock,
      stderr: sink(),
      syncExtensions: {},
      lock: { isAlive: (pid) => pid === process.pid },
      agentSpawn,
      spawnTask: (_cfg, id) => launched.push(`task:${id}`),
      spawnTeam: (_cfg, id) => launched.push(`team:${id}`),
      spawnMember: (_cfg, name) => launched.push(`member:${name}`),
    };

    try {
      // Pass 1: all 2 slots are occupied by non-user member shifts -> cap is never exceeded, team waits.
      await schedulerPass(config, passOpts);
      assert.deepEqual(launched, []);
      assert.equal(agentCalls.length, 0);

      // Pass 2: one member shift finishes -> 1 slot opens -> user-answering team goes first (ahead of member shifts & queued agents).
      releaseM1?.();
      await schedulerPass(config, passOpts);
      assert.deepEqual(launched, [`team:${team.id}`]);
      assert.equal(agentCalls.length, 0);
      // Round-robin cursor was preserved because the single slot went to user-priority work.
      assert.equal(db.getMeta('scheduler_rr_cursor'), '2');
    } finally {
      releaseM1?.();
      releaseM2?.();
    }
  } finally {
    db.close();
  }
});
