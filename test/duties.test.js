import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { main } from '../src/cli.js';
import { loadConfig } from '../src/config.js';
import { buildDutyPrompt, parseDutyReport, runDuty, tick } from '../src/duties.js';
import { renderPlist } from '../src/launchd.js';
import { isValidScope } from '../src/memory.js';
import { MIGRATIONS, migrate, openStore } from '../src/store.js';
import { renderUnits } from '../src/units.js';
import { answerWith, fakeLaunch, fakeTracker, makeWorkspace, sink, tmpDir } from './helpers.js';

const at = '2026-12-03T10:00:00.000Z';
const clock = () => Date.parse(at);
const response = (extra = {}) => answerWith({ summary: 'Checked progress', actions: ['Reviewed queue'],
  next_check_in_minutes: 60, status: 'active', memory: [], findings: [], ...extra });
function fixture() {
  const ws = makeWorkspace();
  return { ...ws, config: loadConfig(ws.configPath), db: openStore(ws.root) };
}
function add(db, extra = {}) { return db.createDuty({ goal: 'Keep queue short', title: 'Queue', ...extra }, at); }

test('duty migration applies to a current database and a fresh database', () => {
  for (const prior of [true, false]) {
    const file = path.join(tmpDir(), 'duty.db');
    const db = new DatabaseSync(file);
    if (prior) {
      assert.equal(migrate(db, MIGRATIONS.slice(0, -1)), 10);
      db.prepare("INSERT INTO tasks (id, project, title, created_at, updated_at) VALUES ('old', 'p', 'Old', ?, ?)").run(at, at);
    }
    assert.equal(migrate(db), 11);
    assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE name = 'duties'").get());
    assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE name = 'duty_runs'").get());
    db.prepare("INSERT INTO duties (id, title, goal, next_check_at, created_at, updated_at) VALUES ('nullable', 'Nullable', 'Goal', ?, ?, ?)").run(at, at, at);
    assert.equal(db.prepare("SELECT size FROM duties WHERE id = 'nullable'").get().size, null);
    if (prior) assert.equal(db.prepare("SELECT title FROM tasks WHERE id = 'old'").get().title, 'Old');
    db.close();
  }
});

test('duty CLI add list show pause resume and rm support JSON', async () => {
  const { root } = fixture();
  const call = async (...argv) => {
    const stdout = sink(); const stderr = sink();
    const code = await main(['duty', ...argv, '--json'], { cwd: root, stdout, stderr, now: clock });
    assert.equal(code, 0, stderr.text());
    return JSON.parse(stdout.text());
  };
  const created = await call('add', 'Keep queue short', '--title', 'Queue');
  assert.equal(created.status, 'active');
  assert.equal(created.size, null);
  assert.equal(created.next_check_at, at);
  assert.equal((await call('list')).length, 1);
  assert.deepEqual((await call('show', created.id)).runs, []);
  assert.equal((await call('pause', created.id)).status, 'paused');
  assert.equal((await call('list', '--status', 'active')).length, 0);
  assert.equal((await call('resume', created.id)).next_check_at, at);
  assert.equal((await call('rm', created.id)).removed, true);
  assert.equal((await call('list')).length, 0);
});

test('tick runs only due active duties and respects both locks', async () => {
  const f = fixture();
  const due = add(f.db);
  const paused = add(f.db); f.db.setDutyStatus(paused.id, 'paused', at);
  const done = add(f.db); f.db.setDutyStatus(done.id, 'done', at);
  const later = add(f.db); f.db.db.prepare('UPDATE duties SET next_check_at = ? WHERE id = ?').run('2026-12-04T10:00:00.000Z', later.id);
  const launch = fakeLaunch({ answer: response() });
  assert.equal(await tick(f.config, { store: f.db, clock, launch, tracker: fakeTracker(), stdout: sink() }), 0);
  assert.equal(launch.calls.length, 1);
  assert.equal(f.db.listDutyRuns(due.id).length, 1);
  for (const duty of [paused, done, later]) assert.equal(f.db.listDutyRuns(duty.id).length, 0);
  fs.mkdirSync(path.join(f.config.logsDir, 'duties'), { recursive: true });
  fs.writeFileSync(path.join(f.config.logsDir, 'duties', 'tick.lock'), `${process.pid}\n`);
  assert.equal(await tick(f.config, { store: f.db, clock, launch, stdout: sink() }), 0);
  assert.equal(launch.calls.length, 1);
  fs.rmSync(path.join(f.config.logsDir, 'duties', 'tick.lock'));
  fs.writeFileSync(path.join(f.config.logsDir, 'duties', `${due.id}.lock`), `${process.pid}\n`);
  assert.equal(await runDuty(f.config, due, { store: f.db, clock, launch, stdout: sink() }), 0);
  assert.equal(launch.calls.length, 1);
  f.db.close();
});

test('duty prompt includes goal previous actions and duty memory', () => {
  const f = fixture();
  const duty = add(f.db);
  f.db.addMemory({ scope: `duty:${duty.id}`, text: 'Check the oldest first' });
  const prompt = buildDutyPrompt(f.config, duty, { memory: `# Memory\n- [duty:${duty.id}] Check the oldest first`,
    runs: [{ started_at: at, status: 'ok', summary: 'Earlier check', actions: ['Closed duplicate'] }], now: new Date(at) });
  for (const phrase of ['Keep queue short', 'Earlier check', 'Closed duplicate', 'Check the oldest first']) assert.match(prompt, new RegExp(phrase));
  assert.equal(isValidScope(`duty:${duty.id}`), true);
  assert.doesNotMatch(prompt, /# Communication|crewboss notify/);
  f.db.close();
});

test('duty explicit size overrides persona size and write instructions shape the run prompt', async () => {
  const ws = makeWorkspace({ write_instructions: 'Record edits before finishing.' });
  const config = loadConfig(ws.configPath);
  const db = openStore(ws.root);
  const duty = add(db, { persona: 'dev', size: 'small', mode: 'write' });
  const launch = fakeLaunch({ answer: response() });
  assert.equal(await runDuty(config, duty, { store: db, clock, launch, stdout: sink() }), 0);
  assert.equal(launch.calls[0].candidate.model, 'haiku');
  assert.match(launch.calls[0].prompt, /Executing dev soul/);
  assert.match(launch.calls[0].prompt, /Record edits before finishing/);
  assert.equal(launch.calls[0].opts.mode, 'write');
  db.close();
});

test('duty without explicit size uses persona size', async () => {
  const f = fixture();
  const duty = add(f.db, { persona: 'dev' });
  assert.equal(duty.size, null);
  const launch = fakeLaunch({ answer: response() });
  assert.equal(await runDuty(f.config, duty, { store: f.db, clock, launch, stdout: sink() }), 0);
  assert.equal(launch.calls[0].candidate.model, 'sonnet');
  f.db.close();
});

test('duty quota skips candidates and paid-only tiers do not launch', async () => {
  const f = fixture();
  const medium = add(f.db);
  const paid = add(f.db, { size: 'large' });
  const launch = fakeLaunch({ answer: response() });
  const quota = async (candidate) => candidate.model === 'sonnet' ? 'over quota' : null;
  await runDuty(f.config, medium, { store: f.db, clock, launch, quota, stdout: sink() });
  assert.equal(launch.calls[0].candidate.model, 'opus');
  await runDuty(f.config, paid, { store: f.db, clock, launch, stdout: sink() });
  assert.equal(launch.calls.length, 1);
  assert.equal(f.db.listDutyRuns(paid.id)[0].status, 'skipped');
  f.db.close();
});

test('duty report clamps short and long checks and defaults missing checks', () => {
  const now = new Date(at);
  const read = (minutes) => parseDutyReport(response({ next_check_in_minutes: minutes }), now);
  assert.equal(read(1).nextCheckAt, new Date(now.getTime() + 15 * 60_000).toISOString());
  assert.equal(read(20_000).nextCheckAt, new Date(now.getTime() + 7 * 24 * 60 * 60_000).toISOString());
  assert.equal(read(undefined).nextCheckAt, new Date(now.getTime() + 24 * 60 * 60_000).toISOString());
  assert.match(read(undefined).warning, /Invalid or missing/);
});

test('duty invalid next check leaves a warning in the run log', async () => {
  const f = fixture(); const duty = add(f.db);
  const launch = fakeLaunch({ answer: response({ next_check_in_minutes: undefined }) });
  await runDuty(f.config, duty, { store: f.db, clock, launch, stdout: sink() });
  const run = f.db.listDutyRuns(duty.id)[0];
  assert.equal(run.next_check_at, new Date(clock() + 24 * 60 * 60_000).toISOString());
  assert.match(fs.readFileSync(path.join(run.log_dir, 'agent.log'), 'utf8'), /using 24 hours/);
  f.db.close();
});

test('duty run stores done status and scoped memory', async () => {
  const f = fixture(); const duty = add(f.db);
  const launch = fakeLaunch({ answer: response({ status: 'done', memory: ['Keep examples short'] }) });
  assert.equal(await runDuty(f.config, duty, { store: f.db, clock, launch, stdout: sink() }), 0);
  assert.equal(f.db.getDuty(duty.id).status, 'done');
  assert.equal(f.db.listDutyRuns(duty.id)[0].status, 'ok');
  assert.equal(f.db.listMemory({ scopes: [`duty:${duty.id}`] })[0].text, 'Keep examples short');
  f.db.close();
});

test('duty findings create deduplicated tasks only with a project', async () => {
  const f = fixture(); const withProject = add(f.db, { project: 'p' }); const without = add(f.db);
  const finding = { severity: 'high', title: 'Fix queue', evidence: 'Too many items', proposal: 'Triage now' };
  const launch = fakeLaunch({ answer: response({ findings: [finding] }) });
  const tracker = fakeTracker();
  await runDuty(f.config, withProject, { store: f.db, clock, launch, tracker, stdout: sink() });
  await runDuty(f.config, withProject, { store: f.db, clock, launch, tracker, stdout: sink() });
  await runDuty(f.config, without, { store: f.db, clock, launch, tracker, stdout: sink() });
  assert.equal(tracker.calls.filter(([op]) => op === 'createTask').length, 1);
  assert.equal(tracker.calls.filter(([op]) => op === 'publishReport').length, 2);
  f.db.close();
});

test('duty startup fallback tries the next nonpaid candidate', async () => {
  const f = fixture(); const duty = add(f.db); let calls = 0;
  const launch = async (candidate, prompt, dir) => {
    calls += 1;
    fs.writeFileSync(path.join(dir, 'answer.md'), response());
    return { returncode: calls === 1 ? 1 : 0, duration: 1 };
  };
  assert.equal(await runDuty(f.config, duty, { store: f.db, clock, launch, stdout: sink(), stderr: sink() }), 0);
  assert.equal(calls, 2);
  f.db.close();
});

test('duty dry run prints candidate and prompt without launching or writing history', async () => {
  const f = fixture(); const duty = add(f.db); const output = sink(); const launch = fakeLaunch();
  await runDuty(f.config, duty, { store: f.db, clock, launch, dryRun: true, stdout: output });
  assert.equal(launch.calls.length, 0);
  assert.deepEqual(f.db.listDutyRuns(duty.id), []);
  assert.match(output.text(), /Keep queue short/);
  assert.match(output.text(), /sonnet/);
  f.db.close();
});

test('duty CLI run with JSON emits one object and records an error retry', async () => {
  const f = fixture(); const duty = add(f.db); const out = sink(); const err = sink();
  const launch = fakeLaunch({ error: new Error('runner unavailable') });
  const code = await main(['duty', 'run', duty.id, '--json'], { cwd: f.root, store: f.db, launch,
    stdout: out, stderr: err, clock });
  assert.equal(code, 1);
  const shown = JSON.parse(out.text());
  assert.equal(shown.runs[0].status, 'error');
  assert.equal(shown.runs[0].next_check_at, new Date(clock() + 60 * 60_000).toISOString());
  f.db.close();
});

test('duty CLI dry run keeps its real store open through prompt preparation', async () => {
  const f = fixture(); const duty = add(f.db); f.db.close();
  const stdout = sink(); const stderr = sink();
  const code = await main(['duty', 'run', duty.id, '--dry-run'], { cwd: f.root, stdout, stderr, clock });
  assert.equal(code, 0, stderr.text());
  assert.match(stdout.text(), /Keep queue short/);
  assert.doesNotMatch(stderr.text(), /database is not open/);
  const db = openStore(f.root);
  assert.deepEqual(db.listDutyRuns(duty.id), []);
  db.close();
});

test('duty CLI run with a real store records an injected launcher result', async () => {
  const f = fixture(); const duty = add(f.db); f.db.close();
  const launch = fakeLaunch({ answer: response() }); const stdout = sink(); const stderr = sink();
  const code = await main(['duty', 'run', duty.id], { cwd: f.root, launch, stdout, stderr, clock });
  assert.equal(code, 0, stderr.text());
  assert.equal(launch.calls.length, 1);
  const db = openStore(f.root);
  assert.equal(db.listDutyRuns(duty.id)[0].summary, 'Checked progress');
  db.close();
});

test('duty CLI dry run reports missing persona through the normal error path', async () => {
  const f = fixture(); const duty = add(f.db, { persona: 'nobody' }); f.db.close();
  const stderr = sink();
  const code = await main(['duty', 'run', duty.id, '--dry-run'], { cwd: f.root, stdout: sink(), stderr, clock });
  assert.equal(code, 1);
  assert.match(stderr.text(), /^crewboss: error: persona file not found:/);
  assert.doesNotMatch(stderr.text(), /\n\s+at |Error: database is not open/);
});

test('duty CLI rejects a missing persona at creation', async () => {
  const f = fixture(); f.db.close();
  const stderr = sink();
  const code = await main(['duty', 'add', 'Watch queue', '--persona', 'nobody'], { cwd: f.root, stdout: sink(), stderr });
  assert.equal(code, 1);
  assert.match(stderr.text(), /duty persona 'nobody': persona file not found/);
  const db = openStore(f.root);
  assert.deepEqual(db.listDuties(), []);
  db.close();
});

test('duty show prints details and recent runs in human output', async () => {
  const f = fixture(); const duty = add(f.db, { persona: 'dev', project: 'demo', size: 'small' });
  const runId = f.db.startDutyRun(duty.id, '/tmp/duty-test', at);
  f.db.finishDutyRun(runId, { status: 'ok', summary: 'Checked progress', actions: ['Reviewed queue'], nextCheckAt: at }, at);
  f.db.close();
  const stdout = sink(); const stderr = sink();
  assert.equal(await main(['duty', 'show', duty.id], { cwd: f.root, stdout, stderr }), 0, stderr.text());
  for (const phrase of ['Queue', 'Status: active', 'Mode: read', 'Size: small', 'Persona: dev', 'Project: demo',
    'Next check:', 'Last run:', 'Goal: Keep queue short', 'Last runs:', '[ok] Checked progress', 'Actions: Reviewed queue']) {
    assert.ok(stdout.text().includes(phrase), phrase);
  }
  assert.match(stdout.text(), /Next check: .+\d/);
});

test('tick records preparation errors and continues to the next duty', async () => {
  const f = fixture();
  const failing = add(f.db, { project: 'p' });
  const next = add(f.db);
  const launch = fakeLaunch({ answer: response() });
  const tracker = { async openTasks() { throw new Error('tracker unavailable'); } };
  assert.equal(await tick(f.config, { store: f.db, clock, launch, tracker, stdout: sink(), stderr: sink() }), 1);
  assert.equal(f.db.listDutyRuns(failing.id)[0].status, 'error');
  assert.equal(f.db.listDutyRuns(next.id)[0].status, 'ok');
  assert.equal(launch.calls.length, 1);
  f.db.close();
});

test('tick units render every five minutes on systemd and launchd', () => {
  const f = fixture(); const entry = { name: 'tick', tick: true, schedule: '*-*-* *:00/5:00' };
  const opts = { env: { PATH: '/bin', HOME: '/tmp' }, nodeCommand: ['/usr/bin/node'], binPath: '/opt/crewboss/bin/crewboss.js' };
  const { service, timer } = renderUnits(f.config, entry, opts);
  assert.match(service, /--config .* tick$/m);
  assert.match(timer, /OnCalendar=\*-\*-\* \*:00\/5:00/);
  assert.match(timer, /Persistent=true/);
  const plist = renderPlist(f.config, entry, opts);
  assert.match(plist, /<key>StartInterval<\/key><integer>300<\/integer>/);
  assert.match(plist, /<string>tick<\/string>/);
  f.db.close();
});
