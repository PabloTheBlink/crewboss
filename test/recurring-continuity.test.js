import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { loadConfig } from '../src/config.js';
import { buildTaskPrompt } from '../src/prompts.js';
import {
  DEFAULT_ROUND_TIMEOUT_MINUTES, planSession, SESSION_MAX_AGE_MS, SESSION_RESUME_WINDOW_MS,
} from '../src/recurring.js';
import { runRecurringTask } from '../src/round.js';
import { buildCommand } from '../src/runners/claude.js';
import { openStore } from '../src/store.js';
import { tick } from '../src/tick.js';
import { answerWith, fakeTracker, makeWorkspace, runCli, sink } from './helpers.js';

const T0 = Date.parse('2026-12-03T10:00:00.000Z');
const HOUR = 3_600_000;
const report = () => answerWith({
  summary: 'Checked', actions: [], next_check_in_minutes: 60, status: 'active', memory: [], findings: [],
});

function fixture() {
  const ws = makeWorkspace();
  const db = openStore(ws.root);
  const member = db.createMember({ name: 'Worker' }, new Date(T0).toISOString());
  const task = db.createRecurringTask({
    goal: 'Watch the queue', title: 'Queue', member_id: member.id,
  }, new Date(T0).toISOString());
  return { ...ws, config: loadConfig(ws.configPath), db, member, task };
}

/** Launcher that answers with `report()`; `plan` decides per call whether it fails. */
function scriptedLaunch(plan = () => 0) {
  const calls = [];
  const launch = async (candidate, prompt, runDir, workDir, opts) => {
    const returncode = plan(calls.length, opts);
    calls.push({ candidate, prompt, runDir, opts });
    const answer = returncode ? '' : report();
    fs.writeFileSync(path.join(runDir, 'answer.md'), answer);
    fs.appendFileSync(path.join(runDir, 'agent.log'), answer);
    return { returncode, duration: 1 };
  };
  launch.calls = calls;
  return launch;
}

async function round(f, launch, at, extra = {}) {
  const clock = () => at;
  const task = f.db.getRecurringTask(f.task.id);
  return runRecurringTask(f.config, task, {
    store: f.db, clock, launch, tracker: fakeTracker(), stdout: sink(), stderr: sink(), ...extra,
  });
}

// 1. planSession resumes only a recent healthy round of a young session
test('planSession resumes only a recent healthy round of a young session', () => {
  const now = new Date(T0 + HOUR);
  const owner = { session_id: 'sess-1', session_started_at: new Date(T0).toISOString() };
  const finishedAgo = (ms, status = 'ok') => ({ status, ended_at: new Date(now.getTime() - ms).toISOString() });
  const ids = () => 'fresh-id';
  assert.deepEqual(planSession(owner, finishedAgo(HOUR), now, ids), { id: 'sess-1', resume: true, startedAt: owner.session_started_at });
  assert.equal(planSession(owner, finishedAgo(SESSION_RESUME_WINDOW_MS - 1000), now, ids).resume, true);
  assert.equal(planSession(owner, finishedAgo(SESSION_RESUME_WINDOW_MS + 1000), now, ids).resume, false);
  assert.equal(planSession(owner, finishedAgo(60_000, 'error'), now, ids).resume, false);
  assert.equal(planSession(owner, finishedAgo(60_000, 'skipped'), now, ids).resume, false);
  assert.equal(planSession(owner, null, now, ids).resume, false);
  assert.equal(planSession({ ...owner, session_id: null }, finishedAgo(60_000), now, ids).id, 'fresh-id');
  const old = { ...owner, session_started_at: new Date(now.getTime() - SESSION_MAX_AGE_MS - 1000).toISOString() };
  assert.equal(planSession(old, finishedAgo(60_000), now, ids).resume, false);
});

// 2. claude runner passes --session-id for a new session and --resume for a continued one
test('claude runner passes --session-id for a new session and --resume for a continued one', () => {
  const candidate = { tool: 'claude', model: 'sonnet' };
  const fresh = buildCommand(candidate, 'p', { mode: 'read', session: { id: 'abc', resume: false } });
  assert.equal(fresh[fresh.indexOf('--session-id') + 1], 'abc');
  assert.ok(!fresh.includes('--resume'));
  const resumed = buildCommand(candidate, 'p', { mode: 'read', session: { id: 'abc', resume: true } });
  assert.equal(resumed[resumed.indexOf('--resume') + 1], 'abc');
  assert.ok(!resumed.includes('--session-id'));
  const none = buildCommand(candidate, 'p', { mode: 'read' });
  assert.ok(!none.includes('--resume') && !none.includes('--session-id'));
});

// 3. round N+1 resumes the session of round N when it ended ok less than 3 hours ago
test('round N+1 resumes the session of round N when it ended ok less than 3 hours ago', async () => {
  const f = fixture();
  const launch = scriptedLaunch();
  assert.equal(await round(f, launch, T0), 0);
  const first = launch.calls[0].opts.session;
  assert.equal(first.resume, false);
  assert.equal(f.db.getRecurringTask(f.task.id).session_id, first.id);
  assert.equal(await round(f, launch, T0 + HOUR), 0);
  assert.deepEqual({ id: launch.calls[1].opts.session.id, resume: launch.calls[1].opts.session.resume }, { id: first.id, resume: true });
  assert.equal(f.db.getRecurringTask(f.task.id).session_started_at, new Date(T0).toISOString());
  f.db.close();
});

// 4. a new session starts after 3 hours without rounds
test('a new session starts after 3 hours without rounds', async () => {
  const f = fixture();
  const launch = scriptedLaunch();
  await round(f, launch, T0);
  await round(f, launch, T0 + 3 * HOUR + 60_000);
  const second = launch.calls[1].opts.session;
  assert.equal(second.resume, false);
  assert.notEqual(second.id, launch.calls[0].opts.session.id);
  f.db.close();
});

// 5. a new session starts after a failed round
test('a new session starts after a failed round', async () => {
  const f = fixture();
  let failing = false;
  const launch = scriptedLaunch(() => (failing ? 1 : 0));
  await round(f, launch, T0);
  failing = true; // the resume, its retry and any fallback candidate all fail
  assert.equal(await round(f, launch, T0 + HOUR), 1);
  failing = false;
  const before = launch.calls.length;
  assert.equal(f.db.listRuns({ kind: 'task', taskId: f.task.id, limit: 1 })[0].status, 'error');
  await round(f, launch, T0 + 2 * HOUR);
  const third = launch.calls[before].opts.session;
  assert.equal(third.resume, false);
  assert.notEqual(third.id, launch.calls[0].opts.session.id);
  f.db.close();
});

// 6. a session older than 24 hours is replaced even if rounds keep succeeding
test('a session older than 24 hours is replaced even if rounds keep succeeding', async () => {
  const f = fixture();
  const launch = scriptedLaunch();
  let at = T0;
  await round(f, launch, at);
  const firstId = launch.calls[0].opts.session.id;
  for (let i = 0; i < 10; i += 1) {
    at += 2.9 * HOUR; // always inside the 3 h window
    await round(f, launch, at);
  }
  const resumed = launch.calls.filter((c) => c.opts.session.resume);
  assert.ok(resumed.length >= 8);
  const reset = launch.calls.findIndex((c, i) => i > 0 && !c.opts.session.resume);
  assert.equal(reset, 9); // the round at 26.1 h
  assert.ok(launch.calls.slice(0, reset).every((c) => c.opts.session.id === firstId));
  assert.notEqual(launch.calls[reset].opts.session.id, firstId);
  f.db.close();
});

// 7. if resuming fails the round retries once with a new session and says so in the log
test('if resuming fails the round retries once with a new session and says so in the log', async () => {
  const f = fixture();
  const launch = scriptedLaunch((n, opts) => (opts.session?.resume ? 1 : 0));
  await round(f, launch, T0);
  const firstId = launch.calls[0].opts.session.id;
  assert.equal(await round(f, launch, T0 + HOUR), 0);
  assert.equal(launch.calls.length, 3);
  assert.equal(launch.calls[1].opts.session.resume, true);
  assert.equal(launch.calls[2].opts.session.resume, false);
  assert.notEqual(launch.calls[2].opts.session.id, firstId);
  const run = f.db.listRuns({ kind: 'task', taskId: f.task.id, limit: 1 })[0];
  assert.equal(run.status, 'ok');
  assert.match(fs.readFileSync(path.join(run.log_dir, 'agent.log'), 'utf8'), /Resuming session .* failed; retrying once with a new session/);
  assert.equal(f.db.getRecurringTask(f.task.id).session_id, launch.calls[2].opts.session.id);
  f.db.close();
});

// 8. duty wake errors on a missing or inactive duty and exits non-zero
test('task wake errors on a missing or inactive recurring task and exits non-zero', async () => {
  const f = fixture();
  const stderr = sink();
  assert.notEqual(await runCli(['task', 'wake', 'nope'], { cwd: f.root, stdout: sink(), stderr, now: () => T0 }), 0);
  assert.match(stderr.text(), /task not found: nope/);
  f.db.setRecurringTaskStatus(f.task.id, 'paused', new Date(T0).toISOString());
  const stderr2 = sink();
  assert.notEqual(await runCli(['task', 'wake', f.task.id], { cwd: f.root, stdout: sink(), stderr: stderr2, now: () => T0 }), 0);
  assert.match(stderr2.text(), /only active tasks can be woken/);
  f.db.close();
});

// 9. duty wake accumulates reasons, shows them, reaches the prompt and is cleared when the round starts
test('task wake accumulates reasons, shows them, reaches the prompt and is cleared when the round runs', async () => {
  const f = fixture();
  await round(f, scriptedLaunch(), T0); // pushes next_check_at to +60 min
  const later = T0 + 10 * 60_000;
  const call = async (...argv) => {
    const stdout = sink(); const stderr = sink();
    const code = await runCli(['task', ...argv, '--json'], { cwd: f.root, stdout, stderr, now: () => later });
    assert.equal(code, 0, stderr.text());
    return JSON.parse(stdout.text());
  };
  assert.ok(Date.parse(f.db.getRecurringTask(f.task.id).next_check_at) > later);
  await call('wake', f.task.id, '--reason', 'deploy failed');
  await call('wake', f.task.id);
  const woken = await call('wake', f.task.id, '--reason', 'queue is at 500');
  assert.equal(woken.next_check_at, new Date(later).toISOString());
  assert.deepEqual((await call('show', f.task.id)).wake_reasons, ['deploy failed', 'queue is at 500']);

  const spawned = [];
  assert.equal(await tick(f.config, { store: f.db, clock: () => later, spawnTask: (_, id) => spawned.push(id), stdout: sink(), stderr: sink() }), 0);
  assert.deepEqual(spawned, [f.task.id]);

  const launch = scriptedLaunch();
  assert.equal(await round(f, launch, later), 0);
  assert.equal(launch.calls.length, 1);
  assert.match(launch.calls[0].prompt, /Te han despertado antes de tiempo \(2 avisos\):\n- deploy failed\n- queue is at 500/);
  assert.deepEqual(f.db.getRecurringTask(f.task.id).wake_reasons, []);

  // A later normal round has no wake line.
  await round(f, launch, later + 2 * HOUR);
  assert.doesNotMatch(launch.calls[1].prompt, /Te han despertado/);
  f.db.close();
});

// 10. a single wake reason is one line and no reason adds nothing to the prompt
test('a single wake reason is one line and no reason adds nothing to the prompt', () => {
  const f = fixture();
  const { prompt: one } = buildTaskPrompt(f.config, f.task, { member: f.member, wakeReasons: ['deploy failed'], now: new Date(T0) });
  assert.match(one, /^Te han despertado antes de tiempo: deploy failed$/m);
  const { prompt: none } = buildTaskPrompt(f.config, f.task, { member: f.member, now: new Date(T0) });
  assert.doesNotMatch(none, /Te han despertado/);
  f.db.close();
});

// 11. the round time limit defaults to one hour and is configurable per duty
test('the round time limit defaults to one hour and is configurable per recurring task', async () => {
  const f = fixture();
  const launch = scriptedLaunch();
  await round(f, launch, T0);
  assert.equal(DEFAULT_ROUND_TIMEOUT_MINUTES, 60);
  const timeouts = [];
  const spy = async (c, p, d, w, opts) => { timeouts.push(opts.timeoutSeconds); return launch(c, p, d, w, opts); };
  await round(f, spy, T0 + 4 * HOUR);
  const stdout = sink(); const stderr = sink();
  assert.equal(await runCli(['task', 'update', f.task.id, '--timeout-minutes', '180', '--json'], { cwd: f.root, stdout, stderr, now: () => T0 }), 0, stderr.text());
  assert.equal(JSON.parse(stdout.text()).timeout_minutes, 180);
  await round(f, spy, T0 + 8 * HOUR);
  assert.deepEqual(timeouts, [3600, 10_800]);
  const bad = sink();
  assert.notEqual(await runCli(['task', 'update', f.task.id, '--timeout-minutes', '0'], { cwd: f.root, stdout: sink(), stderr: bad, now: () => T0 }), 0);
  assert.match(bad.text(), /timeout_minutes/);
  f.db.close();
});
