import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { loadConfig } from '../src/config.js';
import { buildTaskPrompt, roundKindSection } from '../src/prompts.js';
import { planRound, validateRecurringTask, validateRecurringTaskUpdate } from '../src/recurring.js';
import { runRecurringTask } from '../src/round.js';
import { openStore } from '../src/store.js';
import { answerWith, fakeTracker, makeWorkspace, runCli, sink } from './helpers.js';

// A few minutes past the hour, so the "first round of the hour" rule is easy to place.
const H0 = Date.parse('2026-12-03T10:05:00.000Z');
const MIN = 60_000;
const HOUR = 60 * MIN;
const report = () => answerWith({
  summary: 'Checked', actions: [], next_check_in_minutes: 60, status: 'active', memory: [], findings: [],
});

function fixture(taskFields = {}, config = {}) {
  const ws = makeWorkspace(config);
  const db = openStore(ws.root);
  const member = db.createMember({ name: 'Worker' }, new Date(H0).toISOString());
  const task = db.createRecurringTask({
    goal: 'Watch the queue', title: 'Queue', member_id: member.id, size: 'small', ...taskFields,
  }, new Date(H0).toISOString());
  return { ...ws, config: loadConfig(ws.configPath), db, member, task };
}

function scriptedLaunch() {
  const calls = [];
  const launch = async (candidate, prompt, runDir) => {
    calls.push({ candidate, prompt, runDir });
    fs.writeFileSync(path.join(runDir, 'answer.md'), report());
    fs.appendFileSync(path.join(runDir, 'agent.log'), report());
    return { returncode: 0, duration: 1 };
  };
  launch.calls = calls;
  return launch;
}

async function round(f, launch, at, extra = {}) {
  const task = f.db.getRecurringTask(f.task.id);
  const code = await runRecurringTask(f.config, task, {
    store: f.db, clock: () => at, launch, tracker: fakeTracker(), stdout: sink(), stderr: sink(), ...extra,
  });
  assert.equal(code, 0);
  return f.db.listRuns({ kind: 'task', taskId: f.task.id, limit: 1 })[0];
}

const wake = (f, at, reason = 'something happened') => f.db.wakeRecurringTask(f.task.id, reason, new Date(at).toISOString());
const DEEP = { deep_size: 'large', deep_allow_paid: true };

// 1. a duty without deep_size never escalates and its prompt has no round line
test('a recurring task without deep_size never escalates and its prompt has no round line', async () => {
  const f = fixture({ deep_allow_paid: true });
  const launch = scriptedLaunch();
  wake(f, H0);
  const run = await round(f, launch, H0);
  assert.equal(run.deep, false);
  assert.equal(run.tier, 'small');
  assert.equal(run.model, 'claude:haiku');
  assert.doesNotMatch(launch.calls[0].prompt, /Round type|Tipo de ronda/);
  assert.ok(!launch.calls[0].candidate.paid);
  f.db.close();
});

// 2. pending wake reasons make the round deep
test('pending wake reasons make the round deep', async () => {
  const f = fixture(DEEP);
  const launch = scriptedLaunch();
  await round(f, launch, H0); // first of the hour: deep, uses up that trigger
  wake(f, H0 + 10 * MIN, 'deploy failed');
  const run = await round(f, launch, H0 + 10 * MIN);
  assert.equal(run.deep, true);
  assert.equal(run.tier, 'large');
  assert.equal(run.model, 'claude:opus');
  assert.equal(launch.calls[1].candidate.paid, true);
  assert.match(launch.calls[1].prompt, /# Round type: deep/);
  assert.match(launch.calls[1].prompt, /deploy failed/);
  f.db.close();
});

// 3. the first round of the clock hour is deep, the rest of that hour are sweeps
test('the first round of the clock hour is deep, the rest of that hour are sweeps', async () => {
  const f = fixture(DEEP);
  const launch = scriptedLaunch();
  const first = await round(f, launch, H0);
  const second = await round(f, launch, H0 + 20 * MIN);
  const nextHour = await round(f, launch, H0 + HOUR);
  assert.deepEqual([first.deep, second.deep, nextHour.deep], [true, false, true]);
  assert.deepEqual([first.model, second.model, nextHour.model], ['claude:opus', 'claude:haiku', 'claude:opus']);
  assert.match(launch.calls[0].prompt, /# Round type: deep/);
  assert.match(launch.calls[1].prompt, /# Round type: quick sweep/);
  assert.doesNotMatch(launch.calls[1].prompt, /# Round type: deep/);
  assert.equal(second.tier, 'small');
  assert.ok(!launch.calls[1].candidate.paid);
  f.db.close();
});

// 4. deep_max_per_hour caps deep rounds: the fifth with the default no longer escalates
test('deep_max_per_hour caps deep rounds: the fifth with the default no longer escalates', async () => {
  const f = fixture(DEEP);
  assert.equal(f.task.deep_max_per_hour, 4);
  const launch = scriptedLaunch();
  const runs = [];
  for (let i = 0; i < 6; i += 1) {
    wake(f, H0 + i * MIN);
    runs.push(await round(f, launch, H0 + i * MIN));
  }
  assert.deepEqual(runs.map((r) => r.deep), [true, true, true, true, false, false]);
  assert.equal(runs[4].model, 'claude:haiku');
  assert.match(fs.readFileSync(path.join(runs[4].log_dir, 'agent.log'), 'utf8'), /Deep round skipped: 4 deep rounds already in the last hour/);
  // An hour later the budget is back.
  wake(f, H0 + 2 * HOUR);
  assert.equal((await round(f, launch, H0 + 2 * HOUR)).deep, true);
  f.db.close();
});

// 5. deep_max_per_hour is configurable, and 0 never escalates
test('deep_max_per_hour is configurable, and 0 never escalates', async () => {
  const f = fixture({ ...DEEP, deep_max_per_hour: 1 });
  const launch = scriptedLaunch();
  assert.equal((await round(f, launch, H0)).deep, true);
  wake(f, H0 + MIN);
  assert.equal((await round(f, launch, H0 + MIN)).deep, false);
  f.db.close();
  const g = fixture({ ...DEEP, deep_max_per_hour: 0 });
  assert.equal((await round(g, scriptedLaunch(), H0)).deep, false);
  g.db.close();
});

// 6. without deep_allow_paid a deep round never gets a paid candidate and falls back to the normal size
test('without deep_allow_paid a deep round never gets a paid candidate and falls back to the normal size', async () => {
  const f = fixture({ deep_size: 'large' });
  const launch = scriptedLaunch();
  const run = await round(f, launch, H0);
  assert.equal(launch.calls.length, 1, 'the round still runs');
  assert.equal(launch.calls[0].candidate.model, 'haiku');
  assert.ok(!launch.calls[0].candidate.paid);
  assert.equal(run.deep, false);
  assert.equal(run.tier, 'small');
  assert.equal(run.status, 'ok');
  const log = fs.readFileSync(path.join(run.log_dir, 'agent.log'), 'utf8');
  assert.match(log, /Deep round wanted \(large\) but no usable candidate.*paid model not allowed.*running as small/);
  assert.match(launch.calls[0].prompt, /# Round type: quick sweep/);
  // A wake reason does not open the paid door either.
  wake(f, H0 + MIN);
  await round(f, launch, H0 + MIN);
  assert.ok(launch.calls.every((c) => !c.candidate.paid));
  f.db.close();
});

// 7. a deep tier whose candidates are all skipped by quota falls back to the normal size
test('a deep tier whose candidates are all skipped by quota falls back to the normal size', async () => {
  const f = fixture({ deep_size: 'medium' });
  const launch = scriptedLaunch();
  const quota = async (candidate) => (candidate.model === 'haiku' ? null : 'out of budget');
  const run = await round(f, launch, H0, { quota });
  assert.equal(run.status, 'ok');
  assert.equal(run.deep, false);
  assert.equal(launch.calls[0].candidate.model, 'haiku');
  assert.match(fs.readFileSync(path.join(run.log_dir, 'agent.log'), 'utf8'), /Deep round wanted \(medium\).*out of budget.*running as small/);
  f.db.close();
});

// 8. a normal round of a duty with deep_allow_paid still excludes paid models
test('a normal round of a recurring task with deep_allow_paid still excludes paid models', async () => {
  const f = fixture({ ...DEEP, size: 'large' });
  const launch = scriptedLaunch();
  await round(f, launch, H0); // deep: allowed, first candidate is the paid one
  const run = await round(f, launch, H0 + 5 * MIN); // sweep at size large: paid is skipped
  assert.equal(launch.calls[0].candidate.paid, true);
  assert.equal(run.status, 'skipped');
  assert.match(run.summary, /paid model not allowed/);
  assert.equal(launch.calls.length, 1);
  f.db.close();
});

// 9. the round line follows the round type and the language of the preamble
test('the round line follows the round type and the language of the preamble', () => {
  const f = fixture({}, { preamble: 'Reglas del workspace: habla con el usuario en español y no toques la producción.' });
  const deepEn = buildTaskPrompt({ ...f.config, preamble: 'Workspace rules.' }, f.task, { member: f.member, roundKind: 'deep', now: new Date(H0) }).prompt;
  const sweepEn = buildTaskPrompt({ ...f.config, preamble: 'Workspace rules.' }, f.task, { member: f.member, roundKind: 'sweep', now: new Date(H0) }).prompt;
  assert.match(deepEn, /pick ONE issue and exhaust it/);
  assert.match(deepEn, /even if it ends in nothing/);
  assert.match(sweepEn, /do NOT get into long investigations/);
  assert.doesNotMatch(sweepEn, /exhaust/);
  const deepEs = buildTaskPrompt(f.config, f.task, { member: f.member, roundKind: 'deep', now: new Date(H0) }).prompt;
  const sweepEs = buildTaskPrompt(f.config, f.task, { member: f.member, roundKind: 'sweep', now: new Date(H0) }).prompt;
  assert.match(deepEs, /coge UN asunto y agótalo/);
  assert.match(sweepEs, /NO te metas en investigaciones largas/);
  assert.notEqual(deepEs, sweepEs);
  assert.equal(roundKindSection('x', null), '');
  assert.doesNotMatch(buildTaskPrompt(f.config, f.task, { member: f.member, now: new Date(H0) }).prompt, /ronda/);
  f.db.close();
});

// 10. planRound is deep for wake reasons or the first round of the hour and respects the cap
test('planRound is deep for wake reasons or the first round of the hour and respects the cap', () => {
  const f = fixture(DEEP);
  const at = new Date(H0);
  assert.deepEqual(planRound(f.db, f.db.getRecurringTask(f.task.id), { now: at }), { deep: true, capped: false });
  const run = f.db.startRun({ kind: 'task', taskId: f.task.id, memberId: f.member.id, name: f.task.title, logDir: '/x', startedAt: at.toISOString() });
  const later = new Date(H0 + 10 * MIN);
  const task = f.db.getRecurringTask(f.task.id);
  assert.equal(planRound(f.db, task, { now: later }).deep, false);
  assert.equal(planRound(f.db, task, { now: later, wakeReasons: ['x'] }).deep, true);
  // Excluding the only round of the hour (the one being started) leaves it as the first.
  assert.equal(planRound(f.db, task, { now: later, runId: run }).deep, true);
  assert.equal(planRound(f.db, { ...task, deep_size: null }, { now: at, wakeReasons: ['x'] }).deep, false);
  f.db.close();
});

// 11. dry run reports whether the round would be deep
test('dry run reports whether the round would be deep', async () => {
  const f = fixture(DEEP);
  const stdout = sink();
  await round(f, scriptedLaunch(), H0, { dryRun: true, stdout }).catch(() => {});
  const out = JSON.parse(stdout.text());
  assert.equal(out.deep, true);
  assert.equal(out.candidate.model, 'opus');
  assert.equal(f.db.listRuns({ kind: 'task', taskId: f.task.id }).length, 0);
  f.db.close();
});

// 12. validation of the deep fields, shared by CLI, MCP and API
test('validation of the deep fields, shared by CLI, MCP and API', () => {
  const ok = validateRecurringTask({ title: 'T', goal: 'g', member: 'Worker' });
  assert.deepEqual([ok.deep_size, ok.deep_allow_paid, ok.deep_max_per_hour], [null, false, 4]);
  assert.throws(() => validateRecurringTask({ title: 'T', goal: 'g', member: 'Worker', deep_size: 'huge' }), /deep_size/);
  assert.throws(() => validateRecurringTask({ title: 'T', goal: 'g', member: 'Worker', deep_allow_paid: 'yes' }), /deep_allow_paid/);
  assert.throws(() => validateRecurringTask({ title: 'T', goal: 'g', member: 'Worker', deep_max_per_hour: -1 }), /deep_max_per_hour/);
  assert.throws(() => validateRecurringTask({ title: 'T', goal: 'g', member: 'Worker', deep_max_per_hour: 1.5 }), /deep_max_per_hour/);
  assert.deepEqual(validateRecurringTaskUpdate({ deep_size: null, deep_allow_paid: true, deep_max_per_hour: '3' }),
    { deep_size: null, deep_allow_paid: true, deep_max_per_hour: 3 });
  assert.throws(() => validateRecurringTaskUpdate({ deep_allow_paid: null }), /deep_allow_paid/);
  assert.throws(() => validateRecurringTaskUpdate({ deep_max_per_hour: null }), /deep_max_per_hour/);
});

// 13. CLI: duty add/update set the deep fields and show prints them with the audit of each round
test('CLI: task add/update set the deep fields and show prints them with the audit of each round', async () => {
  const f = fixture();
  const cli = async (...argv) => {
    const stdout = sink(); const stderr = sink();
    const code = await runCli(['task', ...argv], { cwd: f.root, stdout, stderr, now: () => H0 });
    return { code, out: stdout.text(), err: stderr.text() };
  };
  const added = await cli('add', 'Watch more', '--member', 'Worker', '--adaptive', '--deep-size', 'large', '--deep-allow-paid', '--deep-max-per-hour', '2', '--json');
  assert.equal(added.code, 0, added.err);
  const task = JSON.parse(added.out);
  assert.deepEqual([task.deep_size, task.deep_allow_paid, task.deep_max_per_hour], ['large', true, 2]);

  const off = JSON.parse((await cli('update', task.id, '--no-deep-allow-paid', '--deep-max-per-hour', '6', '--json')).out);
  assert.deepEqual([off.deep_size, off.deep_allow_paid, off.deep_max_per_hour], ['large', false, 6]);
  const cleared = JSON.parse((await cli('update', task.id, '--no-deep-size', '--deep-allow-paid', '--json')).out);
  assert.deepEqual([cleared.deep_size, cleared.deep_allow_paid], [null, true]);
  assert.notEqual((await cli('update', task.id, '--deep-size', 'huge')).code, 0);
  assert.notEqual((await cli('update', task.id, '--deep-allow-paid', '--no-deep-allow-paid')).code, 0);
  assert.notEqual((await cli('add', 'x', '--member', 'Worker', '--adaptive', '--deep-max-per-hour', 'many')).code, 0);

  await cli('update', f.task.id, '--deep-size', 'large', '--deep-allow-paid');
  await round(f, scriptedLaunch(), H0);
  const text = (await cli('show', f.task.id)).out;
  assert.match(text, /Deep rounds: large, paid models allowed, at most 4 per hour/);
  assert.match(text, /\[ok\] \(deep, large, claude:opus\)/);
  const json = JSON.parse((await cli('show', f.task.id, '--json')).out);
  assert.equal(json.runs[0].deep, true);
  assert.equal(json.runs[0].tier, 'large');
  assert.equal(json.runs[0].model, 'claude:opus');
  assert.equal(json.deep_max_per_hour, 4);
  assert.match((await cli('show', task.id)).out, /Deep rounds: off/);
  f.db.close();
});
