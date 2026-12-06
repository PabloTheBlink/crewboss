import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { loadChannel, loadConfig } from '../src/config.js';
import { buildDutyPrompt, runDuty, runTeam, tick } from '../src/duties.js';
import { parseReport } from '../src/report-parser.js';
import { startMcpServer } from '../src/mcp.js';
import { makeRoutes } from '../src/server.js';
import { renderPlist } from '../src/launchd.js';
import { isValidScope, memorySection } from '../src/memory.js';
import { MIGRATIONS, ORPHAN_SUMMARY, migrate, openStore } from '../src/store.js';
import { renderUnits } from '../src/units.js';
import { answerWith, fakeLaunch, fakeTracker, json, makeWorkspace, pluginSpawn, runCli, sink, tmpDir } from './helpers.js';

const parseDuty = (answer, now, options = {}) => parseReport(answer, { kind: 'duty', now, ...options });
const at = '2026-12-03T10:00:00.000Z';
const clock = () => Date.parse(at);
const response = (extra = {}) => answerWith({ summary: 'Checked progress', actions: ['Reviewed queue'],
  next_check_in_minutes: 60, status: 'active', memory: [], findings: [], ...extra });
function fixture() {
  const ws = makeWorkspace();
  return { ...ws, config: loadConfig(ws.configPath), db: openStore(ws.root) };
}
function add(db, extra = {}) { return db.createDuty({ goal: 'Keep queue short', title: 'Queue', ...extra }, at); }

test('duty migrations 11 and 12 apply to a phase-1 database and a fresh database', () => {
  for (const prior of [true, false]) {
    const file = path.join(tmpDir(), 'duty.db');
    const db = new DatabaseSync(file);
    db.exec('PRAGMA foreign_keys = ON');
    if (prior) {
      assert.equal(migrate(db, MIGRATIONS.slice(0, 11)), 11);
      db.prepare("INSERT INTO tasks (id, project, title, created_at, updated_at) VALUES ('old', 'p', 'Old', ?, ?)").run(at, at);
      db.prepare("INSERT INTO duties (id, title, goal, next_check_at, created_at, updated_at) VALUES ('old-duty', 'Old duty', 'Goal', ?, ?, ?)").run(at, at, at);
      db.prepare("INSERT INTO duty_runs (duty_id, started_at, status) VALUES ('old-duty', ?, 'ok')").run(at);
    }
    assert.equal(migrate(db, MIGRATIONS.slice(0, 12)), 12);
    assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE name = 'duties'").get());
    assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE name = 'duty_runs'").get());
    assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE name = 'duty_messages'").get());
    db.prepare("INSERT INTO duties (id, title, goal, next_check_at, created_at, updated_at) VALUES ('nullable', 'Nullable', 'Goal', ?, ?, ?)").run(at, at, at);
    assert.equal(db.prepare("SELECT size FROM duties WHERE id = 'nullable'").get().size, null);
    assert.equal(db.prepare("SELECT awaiting_reply FROM duties WHERE id = 'nullable'").get().awaiting_reply, 0);
    db.prepare("INSERT INTO duty_messages (duty_id, at, direction, kind, text) VALUES ('nullable', ?, 'out', 'message', 'Hello')").run(at);
    db.prepare("DELETE FROM duties WHERE id = 'nullable'").run();
    assert.equal(db.prepare("SELECT count(*) AS n FROM duty_messages WHERE duty_id = 'nullable'").get().n, 0);
    if (prior) {
      assert.equal(db.prepare("SELECT title FROM tasks WHERE id = 'old'").get().title, 'Old');
      assert.equal(db.prepare("SELECT duty_id FROM duty_runs WHERE duty_id = 'old-duty'").get().duty_id, 'old-duty');
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    }
    db.close();
  }
});

test('migration 19 adds a nullable digest to an existing duty store', () => {
  const db = new DatabaseSync(path.join(tmpDir(), 'digest.db'));
  db.exec('PRAGMA foreign_keys = ON');
  assert.equal(migrate(db, MIGRATIONS.slice(0, 18)), 18);
  db.prepare("INSERT INTO duties (id, title, goal, created_at, updated_at) VALUES ('old-duty', 'Old', 'Keep going', ?, ?)").run(at, at);
  assert.equal(migrate(db, MIGRATIONS.slice(0, 19)), 19);
  assert.equal(db.prepare("SELECT digest FROM duties WHERE id = 'old-duty'").get().digest, null);
  db.prepare("UPDATE duties SET digest = 'Decision retained' WHERE id = 'old-duty'").run();
  assert.equal(db.prepare("SELECT digest FROM duties WHERE id = 'old-duty'").get().digest, 'Decision retained');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  db.close();
});

test('duty CLI add list show pause resume and rm support JSON', async () => {
  const { root } = fixture();
  const call = async (...argv) => {
    const stdout = sink(); const stderr = sink();
    const code = await runCli(['duty', ...argv, '--json'], { cwd: root, stdout, stderr, now: clock });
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

test('duty runs CLI orders after and recent limits oldest first with joined duty and team fields', async () => {
  const f = fixture();
  const team = f.db.createTeam({ name: 'Test team', lead_role: 'helper' }, at);
  const responsibility = add(f.db, { title: 'Review queue', member_id: team.lead.id });
  const standalone = add(f.db, { title: 'Check logs' });
  const first = f.db.startRun({ kind: 'team', teamId: team.id, name: team.name, logDir: null, startedAt: at });
  const second = f.db.startRun({ kind: 'duty', dutyId: responsibility.id, name: 'Queue', logDir: null, startedAt: '2026-12-03T10:01:00.000Z' });
  const third = f.db.startRun({ kind: 'duty', dutyId: standalone.id, name: 'Queue', logDir: null, startedAt: '2026-12-03T10:02:00.000Z' });
  f.db.setRunPlan(second, { deep: true, tier: 'large', model: 'example:model' });
  f.db.db.prepare('UPDATE runs SET status = ?, summary = ?, actions = ?, ended_at = ? WHERE id = ?')
    .run('ok', 'Reviewed the queue', '["Checked items"]', '2026-12-03T10:03:00.000Z', second);
  const call = async (...argv) => {
    const stdout = sink(); const stderr = sink();
    const code = await runCli(['duty', 'runs', ...argv, '--json'], { cwd: f.root, stdout, stderr, now: clock });
    assert.equal(code, 0, stderr.text());
    return JSON.parse(stdout.text());
  };
  assert.deepEqual((await call('--limit', '2')).map((run) => run.id), [second, third]);
  assert.deepEqual((await call('--after', String(first), '--limit', '1')).map((run) => run.id), [second]);
  assert.deepEqual((await call('--team', team.name)).map((run) => run.id), [first, second]);
  assert.deepEqual((await call('--team', team.id)).map((run) => run.id), [first, second]);
  const [run] = await call('--after', String(first), '--limit', '1');
  assert.deepEqual(run.duty, { id: responsibility.id, title: 'Review queue', persona: null });
  assert.deepEqual(run.team, { id: team.id, name: team.name });
  assert.deepEqual(run.actions, ['Checked items']);
  assert.equal(run.deep, true);
  assert.equal(run.tier, 'large');
  assert.equal(run.model, 'example:model');
  assert.equal((await call('--after', String(second)))[0].team, null);
  const stdout = sink(); const stderr = sink();
  assert.equal(await runCli(['duty', 'runs', '--after', String(first)], { cwd: f.root, stdout, stderr }), 0);
  assert.match(stdout.text(), new RegExp(`#${second} Test team · Review queue \\[ok\\]`));
});

test('duty runs changed-since returns an older run finished after the poll time', async () => {
  const f = fixture();
  const duty = add(f.db);
  const old = f.db.startRun({ kind: 'duty', dutyId: duty.id, name: 'Queue', logDir: null, startedAt: '2026-12-03T09:00:00.000Z' });
  f.db.startRun({ kind: 'duty', dutyId: duty.id, name: 'Queue', logDir: null, startedAt: '2026-12-03T09:10:00.000Z' });
  f.db.db.prepare('UPDATE runs SET status = ?, ended_at = ? WHERE id = ?')
    .run('ok', '2026-12-03T10:05:00.000Z', old);
  const stdout = sink(); const stderr = sink();
  assert.equal(await runCli(['duty', 'runs', '--changed-since', '2026-12-03T10:00:00Z', '--json'],
    { cwd: f.root, stdout, stderr }), 0, stderr.text());
  assert.deepEqual(JSON.parse(stdout.text()).map((run) => run.id), [old]);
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
  assert.equal(f.db.listRuns({ kind: 'duty', dutyId: due.id }).length, 1);
  for (const duty of [paused, done, later]) assert.equal(f.db.listRuns({ kind: 'duty', dutyId: duty.id }).length, 0);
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

test('tick marks an orphaned running duty round as error and can run the duty again', async () => {
  const f = fixture();
  const duty = add(f.db);
  const interrupted = f.db.startRun({ kind: 'duty', dutyId: duty.id, name: duty.title, logDir: path.join(f.config.logsDir, 'duties', duty.id, 'interrupted'), startedAt: at });
  const launch = fakeLaunch({ answer: response() });
  assert.equal(await tick(f.config, { store: f.db, clock, launch, stdout: sink() }), 0);
  const runs = f.db.listRuns({ kind: 'duty', dutyId: duty.id });
  const orphan = runs.find((run) => run.id === interrupted);
  assert.equal(orphan.status, 'error');
  assert.equal(orphan.summary, ORPHAN_SUMMARY);
  assert.match(orphan.ended_at, /T/);
  assert.equal(launch.calls.length, 1);
  assert.equal(f.db.getDuty(duty.id).status, 'active');
  f.db.close();
});

test('tick leaves a running duty round alone while its lock is held', async () => {
  const f = fixture();
  const duty = add(f.db);
  const running = f.db.startRun({ kind: 'duty', dutyId: duty.id, name: duty.title, logDir: path.join(f.config.logsDir, 'duties', duty.id, 'running'), startedAt: at });
  const lockFile = path.join(f.config.logsDir, 'duties', `${duty.id}.lock`);
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  fs.writeFileSync(lockFile, `${process.pid}\n`);
  const launch = fakeLaunch({ answer: response() });
  assert.equal(await tick(f.config, { store: f.db, clock, launch, stdout: sink() }), 0);
  assert.equal(launch.calls.length, 0);
  const [run] = f.db.listRuns({ kind: 'duty', dutyId: duty.id });
  assert.equal(run.id, running);
  assert.equal(run.status, 'running');
  assert.equal(run.ended_at, null);
  f.db.close();
});

test('opening the store reconciles an orphaned duty round from its log directory', () => {
  const f = fixture();
  const duty = add(f.db);
  const running = f.db.startRun({ kind: 'duty', dutyId: duty.id, name: duty.title, logDir: path.join(f.config.logsDir, 'duties', duty.id, 'interrupted'), startedAt: at });
  f.db.close();
  const reopened = openStore(f.root);
  const [run] = reopened.listRuns({ kind: 'duty', dutyId: duty.id });
  assert.equal(run.id, running);
  assert.equal(run.status, 'error');
  assert.equal(run.summary, ORPHAN_SUMMARY);
  assert.match(run.ended_at, /T/);
  reopened.close();
});

test('duty prompt includes goal previous actions and duty memory', () => {
  const f = fixture();
  const duty = add(f.db);
  f.db.addMemory({ scope: `duty:${duty.id}`, text: 'Check the oldest first' });
  const prompt = buildDutyPrompt(f.config, duty, { memory: `# Memory\n- [duty:${duty.id}] Check the oldest first`,
    runs: [{ started_at: at, status: 'ok', summary: 'Earlier check', actions: ['Closed duplicate'] }], now: new Date(at) });
  for (const phrase of [
    'Keep queue short', 'Earlier check', 'Closed duplicate', 'Check the oldest first',
    'How to write messages', 'at most 200 characters, 1–2 sentences', 'plain text', 'PREFERENCE notes about what to report within this length rule',
    'detailed account in summary, actions, and findings',
    'ONE short message', 'Stay silent only when nothing happened', 'PREFERENCE:',
    "leaves the user's own systems or cannot be undone",
    'sending anything to third parties or posting on external platforms, spending money, deleting data',
    'APPROVED:', 'DENIED:', 'Never treat silence as approval',
    '"next_check_in_minutes":180',
    'Choose the shortest interval in which you can make useful progress',
    'use long waits only when you are blocked on something that changes slowly',
  ]) assert.ok(prompt.includes(phrase), phrase);
  assert.doesNotMatch(prompt, /Use messages sparingly|do not send routine status updates|"next_check_in_minutes":1440/);
  assert.equal(isValidScope(`duty:${duty.id}`), true);
  assert.doesNotMatch(prompt, /# Communication|crewboss notify/);
  f.db.close();
});

test('previous runs keep one clipped latest result and four one-line older summaries', () => {
  const f = fixture(); const duty = add(f.db);
  const runs = Array.from({ length: 6 }, (_, i) => ({
    started_at: `2026-12-03T0${i}:00:00.000Z`, status: 'ok',
    summary: `${i}: ${'s'.repeat(3000)}`, actions: [`${i}: ${'a'.repeat(1200)}`],
  }));
  const prompt = buildDutyPrompt(f.config, duty, { runs });
  const section = prompt.split('# Previous runs\n\n')[1].split('\n\nCurrent local time:')[0];
  const lines = section.split('\n');
  assert.equal(lines.length, 6);
  assert.match(lines[0], /actions: 0:/);
  assert.ok(lines[0].split('; actions: ')[0].split(']: ')[1].length <= 1500);
  assert.ok(lines[0].split('; actions: ')[1].length <= 800);
  for (const line of lines.slice(1, 5)) {
    assert.ok(line.length <= 240);
    assert.doesNotMatch(line, /actions:/);
    assert.match(line, /\[truncated\]/);
  }
  assert.equal(lines[5], `Details: crewboss duty show ${duty.id}`);
  assert.doesNotMatch(section, /0[5]:00:00/);
  f.db.close();
});

test('store updateDuty changes fields, clears nullable fields with null, and updates updated_at', () => {
  const f = fixture();
  const later = '2026-12-03T11:00:00.000Z';
  const later2 = '2026-12-03T12:00:00.000Z';
  const duty = add(f.db, { persona: 'dev', size: 'small', mode: 'read', project: 'p1', assignee: 'alice' });
  const updated = f.db.updateDuty(duty.id, {
    title: 'New queue', goal: 'Keep queue empty', persona: 'dev', size: 'large', mode: 'write', project: 'p2', assignee: 'bob',
  }, later);
  assert.equal(updated.title, 'New queue');
  assert.equal(updated.goal, 'Keep queue empty');
  assert.equal(updated.persona, 'dev');
  assert.equal(updated.size, 'large');
  assert.equal(updated.mode, 'write');
  assert.equal(updated.project, 'p2');
  assert.equal(updated.assignee, 'bob');
  assert.equal(updated.updated_at, later);
  assert.equal(updated.created_at, at);
  assert.equal(updated.status, 'active');
  const cleared = f.db.updateDuty(duty.id, { persona: null, size: null, project: null, assignee: null }, later2);
  assert.equal(cleared.persona, null);
  assert.equal(cleared.size, null);
  assert.equal(cleared.project, null);
  assert.equal(cleared.assignee, null);
  assert.equal(cleared.title, 'New queue');
  assert.equal(cleared.updated_at, later2);
  assert.equal(f.db.updateDuty('missing', { title: 'Nope' }, later2), null);
  f.db.close();
});

test('duty CLI update edits fields, clears with --no-* flags, validates persona, and rejects empty updates', async () => {
  const f = fixture(); f.db.close();
  const later = () => Date.parse('2026-12-03T11:00:00.000Z');
  const call = async (argv, expected = 0, now = clock) => {
    const stdout = sink(); const stderr = sink();
    const code = await runCli(['duty', ...argv], { cwd: f.root, stdout, stderr, now });
    assert.equal(code, expected, stderr.text());
    return { out: stdout.text(), err: stderr.text() };
  };
  const created = JSON.parse((await call(['add', 'Keep queue short', '--title', 'Queue', '--persona', 'dev',
    '--size', 'small', '--project', 'demo', '--assignee', 'alice', '--json'])).out);
  const edited = JSON.parse((await call(['update', created.id, '--title', 'Updated queue', '--goal', 'Keep queue clear',
    '--mode', 'write', '--size', 'large', '--json'], 0, later)).out);
  assert.equal(edited.title, 'Updated queue');
  assert.equal(edited.goal, 'Keep queue clear');
  assert.equal(edited.mode, 'write');
  assert.equal(edited.size, 'large');
  assert.equal(edited.updated_at, '2026-12-03T11:00:00.000Z');
  const cleared = JSON.parse((await call(['update', created.id, '--no-persona', '--no-size', '--no-project', '--no-assignee', '--json'])).out);
  assert.equal(cleared.persona, null);
  assert.equal(cleared.size, null);
  assert.equal(cleared.project, null);
  assert.equal(cleared.assignee, null);
  const badPersona = await call(['update', created.id, '--persona', 'nobody'], 1);
  assert.match(badPersona.err, /duty persona 'nobody': persona file not found/);
  const noChanges = await call(['update', created.id], 2);
  assert.match(noChanges.err, /duty update needs at least one/);
  assert.match((await call(['update', created.id, '--persona', 'dev', '--no-persona'], 2)).err, /cannot be combined/);
  assert.match((await call(['update', created.id, '--mode', 'invalid'], 2)).err, /duty mode must be read or write/);
  const db = openStore(f.root);
  const stored = db.getDuty(created.id);
  assert.equal(stored.title, 'Updated queue');
  assert.equal(stored.persona, null);
  db.close();
});

test('duty CLI test without --config never touches a store named by an inherited CREWBOSS_CONFIG', async () => {
  const inherited = makeWorkspace();
  const local = makeWorkspace();
  const prevConfig = process.env.CREWBOSS_CONFIG;
  const prevRunId = process.env.CREWBOSS_RUN_ID;
  process.env.CREWBOSS_CONFIG = inherited.configPath;
  process.env.CREWBOSS_RUN_ID = '999';
  try {
    const stdout = sink(); const stderr = sink();
    const code = await runCli(['duty', 'add', 'Local goal', '--json'], { cwd: local.root, stdout, stderr, now: clock });
    assert.equal(code, 0, stderr.text());
    assert.equal(JSON.parse(stdout.text()).goal, 'Local goal');
  } finally {
    if (prevConfig === undefined) delete process.env.CREWBOSS_CONFIG; else process.env.CREWBOSS_CONFIG = prevConfig;
    if (prevRunId === undefined) delete process.env.CREWBOSS_RUN_ID; else process.env.CREWBOSS_RUN_ID = prevRunId;
  }
  const localDb = openStore(local.root);
  assert.equal(localDb.listDuties().length, 1);
  localDb.close();
  assert.equal(fs.existsSync(path.join(inherited.root, '.crewboss', 'crewboss.db')), false);
});

test('duty prompt keeps the last 10 recent messages', () => {
  const f = fixture(); const duty = add(f.db);
  const messages = Array.from({ length: 35 }, (_, i) => ({ id: i + 1, at, direction: 'out', kind: 'message', text: `message ${i + 1}` }));
  const prompt = buildDutyPrompt(f.config, duty, { messages });
  assert.doesNotMatch(prompt, /#25 /);
  assert.match(prompt, /#26 .*message 26/);
  assert.match(prompt, /#35 .*message 35/);
  f.db.close();
});

test('duty prompt caps conversation bytes and truncates a huge message', () => {
  const f = fixture(); const duty = add(f.db);
  const messages = [{ id: 1, at, direction: 'out', kind: 'message', text: 'é'.repeat(10_000) }];
  const prompt = buildDutyPrompt(f.config, duty, { messages });
  const section = prompt.split('# Conversation\n\n')[1].split('\n\nCurrent local time:')[0];
  assert.ok(Buffer.byteLength(section) <= 4096);
  assert.match(section, /\[truncated\]/);
  f.db.close();
});

test('duty prompt preserves unread user messages when dropping old context', () => {
  const f = fixture(); const duty = add(f.db);
  const messages = Array.from({ length: 30 }, (_, i) => ({ id: i + 1, at, direction: 'out', kind: 'message', text: 'x'.repeat(400) }));
  const unread = [{ id: 31, text: 'Important reply' }, { id: 32, text: 'z'.repeat(12_000) }];
  const prompt = buildDutyPrompt(f.config, duty, { messages, unread });
  assert.match(prompt, /#31 Important reply/);
  assert.match(prompt, /#32 .*\[truncated\]/);
  assert.doesNotMatch(prompt, /#1 2026/);
  f.db.close();
});

test('conversation shows a digest, ten recent messages, and every unread message', () => {
  const f = fixture(); const duty = add(f.db);
  const messages = Array.from({ length: 30 }, (_, i) => ({ id: i + 1, at, direction: 'out', kind: 'message', text: `message ${i + 1}` }));
  const unread = [{ id: 31, text: 'First unread' }, { id: 32, text: 'Second unread' }];
  const prompt = buildDutyPrompt(f.config, { ...duty, digest: 'Approved the review; answer still pending' }, { messages, unread });
  const section = prompt.split('# Conversation\n\n')[1].split('\n\nCurrent local time:')[0];
  assert.match(section, /^Summary so far: Approved the review; answer still pending/);
  assert.doesNotMatch(section, /#20 /);
  assert.match(section, /#21 .*message 21/);
  assert.match(section, /#30 .*message 30/);
  assert.match(section, /#31 First unread/);
  assert.match(section, /#32 Second unread/);
  assert.ok(Buffer.byteLength(section) <= 4096);
  f.db.close();
});

test('five long runs, thirty messages, and near-cap memory fit under 16 KB', () => {
  const ws = makeWorkspace({ memory_max_bytes: 5120 });
  const config = loadConfig(ws.configPath); const db = openStore(ws.root);
  const duty = add(db);
  for (let i = 0; i < 26; i++) db.addMemory({ scope: `duty:${duty.id}`, text: `Memory ${i}: ${'m'.repeat(180)}` });
  const runs = Array.from({ length: 5 }, (_, i) => ({ started_at: at, status: 'ok',
    summary: `Run ${i}: ${'s'.repeat(3000)}`, actions: Array.from({ length: 10 }, (_, j) => `Action ${j}: ${'a'.repeat(120)}`) }));
  const messages = Array.from({ length: 30 }, (_, i) => ({ id: i + 1, at, direction: 'in', kind: 'message', text: `Message ${i}: ${'c'.repeat(260)}` }));
  const prompt = buildDutyPrompt(config, duty, { runs, messages,
    memory: memorySection(db, [`duty:${duty.id}`], config.memoryMaxBytes), now: new Date(at) });
  assert.ok(Buffer.byteLength(prompt) < 16 * 1024, `prompt was ${Buffer.byteLength(prompt)} bytes`);
  db.close();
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

function toolsPersona(root, extra = '') {
  fs.mkdirSync(path.join(root, 'tools/sec'), { recursive: true });
  fs.writeFileSync(path.join(root, 'agents/supervisor.md'), [
    '---', 'name: supervisor', 'size: medium', 'dir: tools/sec', 'allowed_tools:', '  - Bash(php:*)',
    'disallowed_tools:', '  - Write', extra, '---', 'Supervisor soul.', '',
  ].join('\n'), 'utf8');
}

test('duty with persona passes its tool lists and dir to the runner', async () => {
  const f = fixture();
  toolsPersona(f.root);
  const duty = add(f.db, { persona: 'supervisor' });
  const launch = fakeLaunch({ answer: response() });
  assert.equal(await runDuty(f.config, duty, { store: f.db, clock, launch, stdout: sink() }), 0);
  assert.deepEqual(launch.calls[0].opts.allowedTools, ['Bash(php:*)']);
  assert.deepEqual(launch.calls[0].opts.disallowedTools, ['Write']);
  assert.equal(launch.calls[0].workDir, path.resolve(f.config.root, 'tools/sec'));
  f.db.close();
});

test('duty without persona keeps empty tool lists and the workspace root', async () => {
  const f = fixture();
  const duty = add(f.db);
  const launch = fakeLaunch({ answer: response() });
  assert.equal(await runDuty(f.config, duty, { store: f.db, clock, launch, stdout: sink() }), 0);
  assert.deepEqual(launch.calls[0].opts.allowedTools, []);
  assert.deepEqual(launch.calls[0].opts.disallowedTools, []);
  assert.equal(launch.calls[0].workDir, f.config.root);
  f.db.close();
});

test('duty inheriting the team persona gets its tools and dir, on both the responsibility and the team round', async () => {
  const f = fixture();
  toolsPersona(f.root);
  const team = f.db.createTeam({ name: 'Nova', lead_role: 'supervisor' }, at);
  const resp = f.db.createDuty({ goal: 'Watch', title: 'W', member_id: team.lead.id }, at);
  const respLaunch = fakeLaunch({ answer: response() });
  assert.equal(await runDuty(f.config, resp, { store: f.db, clock, launch: respLaunch, stdout: sink() }), 0);
  const teamLaunch = fakeLaunch({ answer: response() });
  assert.equal(await runTeam(f.config, team, { store: f.db, clock, launch: teamLaunch, stdout: sink(), brief: false }), 0);
  for (const launch of [respLaunch, teamLaunch]) {
    assert.deepEqual(launch.calls[0].opts.allowedTools, ['Bash(php:*)']);
    assert.deepEqual(launch.calls[0].opts.disallowedTools, ['Write']);
    assert.equal(launch.calls[0].workDir, path.resolve(f.config.root, 'tools/sec'));
  }
  f.db.close();
});

test('duty persona forbidding crewboss communication fails visibly with claude', async () => {
  const f = fixture();
  toolsPersona(f.root, '  - Bash(crewboss notify:*)');
  const duty = add(f.db, { persona: 'supervisor' });
  const launch = fakeLaunch({ answer: response() });
  await runDuty(f.config, duty, { store: f.db, clock, launch, stdout: sink() });
  assert.equal(launch.calls.length, 0);
  assert.match(f.db.listRuns({ kind: 'duty', dutyId: duty.id, limit: 1 })[0].summary, /forbids/);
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
  assert.equal(f.db.listRuns({ kind: 'duty', dutyId: paid.id })[0].status, 'skipped');
  f.db.close();
});

test('duty report clamps short and long checks and defaults missing checks', () => {
  const now = new Date(at);
  const read = (minutes) => parseDuty(response({ next_check_in_minutes: minutes }), now);
  assert.equal(read(1).nextCheckAt, new Date(now.getTime() + 15 * 60_000).toISOString());
  assert.equal(read(20_000).nextCheckAt, new Date(now.getTime() + 7 * 24 * 60 * 60_000).toISOString());
  assert.equal(read(undefined).nextCheckAt, new Date(now.getTime() + 24 * 60 * 60_000).toISOString());
  assert.match(read(undefined).warning, /Invalid or missing/);
});

test('duty report defaults omitted findings memory and actions to empty arrays', () => {
  const parsed = parseDuty(answerWith({ summary: 'Nothing new', status: 'active', next_check_in_minutes: 60 }), new Date(at));
  assert.deepEqual(parsed.findings, []);
  assert.deepEqual(parsed.memory, []);
  assert.deepEqual(parsed.actions, []);
});

test('duty report clips valid digest and ignores empty or invalid digest', () => {
  const parsed = parseDuty(response({ digest: 'D'.repeat(1300) }), new Date(at));
  assert.equal(parsed.digest, 'D'.repeat(1200));
  for (const digest of ['', '   ', null, 42, { note: 'wrong type' }]) {
    assert.equal(parseDuty(response({ digest }), new Date(at)).digest, undefined);
  }
  assert.equal(parseDuty(response({ summary: 'S'.repeat(2000) }), new Date(at)).summary.length, 2000);
});

test('duty digest is stored with the full summary and appears in the next round', async () => {
  const f = fixture(); const duty = add(f.db);
  const first = fakeLaunch({ answer: response({ summary: 'S'.repeat(2000), digest: 'Decision: review approved' }) });
  assert.equal(await runDuty(f.config, duty, { store: f.db, clock, launch: first, stdout: sink() }), 0);
  assert.equal(f.db.listRuns({ kind: 'duty', dutyId: duty.id })[0].summary.length, 2000);
  assert.equal(f.db.getDuty(duty.id).digest, 'Decision: review approved');
  const second = fakeLaunch({ answer: response({ digest: '' }) });
  assert.equal(await runDuty(f.config, f.db.getDuty(duty.id), { store: f.db, clock, launch: second, stdout: sink() }), 0);
  assert.match(second.calls[0].prompt, /Summary so far: Decision: review approved/);
  assert.equal(f.db.getDuty(duty.id).digest, 'Decision: review approved');
  f.db.close();
});

test('duty run accepts a report without findings memory or actions', async () => {
  const f = fixture(); const duty = add(f.db);
  const answer = answerWith({ summary: 'Nothing new', status: 'active', next_check_in_minutes: 60 });
  assert.equal(await runDuty(f.config, duty, { store: f.db, clock, launch: fakeLaunch({ answer }), stdout: sink() }), 0);
  assert.equal(f.db.listRuns({ kind: 'duty', dutyId: duty.id })[0].status, 'ok');
  assert.deepEqual(f.db.listRuns({ kind: 'duty', dutyId: duty.id })[0].actions, []);
  f.db.close();
});

test('duty report drops invalid entries and keeps valid actions memory and findings', () => {
  const base = { summary: 'Checked progress', status: 'active', next_check_in_minutes: 60 };
  for (const [key, value] of [['findings', null], ['memory', 'remember'], ['actions', null]])
    assert.match(parseDuty(answerWith({ ...base, [key]: value }), new Date(at)).warning, /dropped 1 invalid/);
  const parsed = parseDuty(answerWith({ ...base, findings: ['Minor observation', {}], memory: [null, 'Useful'], actions: [4, 'Checked'] }), new Date(at));
  assert.deepEqual(parsed.findings, [{ severity: 'low', title: 'Minor observation', evidence: '', proposal: '' }]);
  assert.deepEqual(parsed.memory, ['Useful']);
  assert.deepEqual(parsed.actions, ['Checked']);
  assert.match(parsed.warning, /dropped 1 invalid findings/);
  assert.match(parsed.warning, /dropped 1 invalid actions/);
  assert.match(parsed.warning, /dropped 1 invalid memory entries/);
});

test('team run delivers after string finding and logs dropped finding', async () => {
  const f = fixture(); const team = f.db.createTeam({ name: 'Nova' }, at);
  const answer = response({ messages: ['Your visits are up today.'], findings: ['Últimas 24h: 8 visitas…', {}] });
  assert.equal(await runTeam(f.config, team, { store: f.db, clock, launch: fakeLaunch({ answer }), stdout: sink() }), 0);
  assert.equal(f.db.listRuns({ kind: 'team', teamId: team.id })[0].status, 'issues');
  assert.equal(f.db.listMessages('team', team.id, { conversationOnly: true }).find((m) => m.direction === 'out').text, 'Your visits are up today.');
  assert.match(fs.readFileSync(path.join(f.db.listRuns({ kind: 'team', teamId: team.id })[0].log_dir, 'agent.log'), 'utf8'), /dropped 1 invalid findings/);
  f.db.close();
});

test('failed team notice follows the latest incoming language and keeps the raw failure in the run', async () => {
  for (const [incoming, expected] of [
    ['Please review the queue', "I couldn't finish that; I'll retry shortly."],
    ['Por favor, revisa la cola', 'No he podido terminarlo; lo reintento en un rato.'],
  ]) {
    const f = fixture(); const team = f.db.createTeam({ name: 'Nova' }, at);
    f.db.deliver('team', team.id, { direction: 'in', kind: 'message', text: incoming, at });
    await runTeam(f.config, team, { store: f.db, clock, launch: fakeLaunch({ error: new Error('invalid finding') }), stdout: sink() });
    assert.equal(f.db.listMessages('team', team.id, { conversationOnly: true }).find((m) => m.kind === 'error').text, expected);
    assert.match(f.db.listRuns({ kind: 'team', teamId: team.id })[0].summary, /all candidates failed at startup/);
    f.db.close();
  }
});

test('duty invalid next check leaves a warning in the run log', async () => {
  const f = fixture(); const duty = add(f.db);
  const launch = fakeLaunch({ answer: response({ next_check_in_minutes: undefined }) });
  await runDuty(f.config, duty, { store: f.db, clock, launch, stdout: sink() });
  const run = f.db.listRuns({ kind: 'duty', dutyId: duty.id })[0];
  assert.equal(run.next_check_at, new Date(clock() + 24 * 60 * 60_000).toISOString());
  assert.match(fs.readFileSync(path.join(run.log_dir, 'agent.log'), 'utf8'), /using 24 hours/);
  f.db.close();
});

test('duty run stores done status and scoped memory', async () => {
  const f = fixture(); const duty = add(f.db);
  const launch = fakeLaunch({ answer: response({ status: 'done', memory: ['Keep examples short'] }) });
  assert.equal(await runDuty(f.config, duty, { store: f.db, clock, launch, stdout: sink() }), 0);
  assert.equal(f.db.getDuty(duty.id).status, 'done');
  assert.equal(f.db.listRuns({ kind: 'duty', dutyId: duty.id })[0].status, 'ok');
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
  assert.deepEqual(f.db.listRuns({ kind: 'duty', dutyId: duty.id }), []);
  assert.match(output.text(), /Keep queue short/);
  assert.match(output.text(), /sonnet/);
  f.db.close();
});

test('duty CLI run with JSON emits one object and records an error retry', async () => {
  const f = fixture(); const duty = add(f.db); const out = sink(); const err = sink();
  const launch = fakeLaunch({ error: new Error('runner unavailable') });
  const code = await runCli(['duty', 'run', duty.id, '--json'], { cwd: f.root, store: f.db, launch,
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
  const code = await runCli(['duty', 'run', duty.id, '--dry-run'], { cwd: f.root, stdout, stderr, clock });
  assert.equal(code, 0, stderr.text());
  assert.match(stdout.text(), /Keep queue short/);
  assert.doesNotMatch(stderr.text(), /database is not open/);
  const db = openStore(f.root);
  assert.deepEqual(db.listRuns({ kind: 'duty', dutyId: duty.id }), []);
  db.close();
});

test('duty CLI run with a real store records an injected launcher result', async () => {
  const f = fixture(); const duty = add(f.db); f.db.close();
  const launch = fakeLaunch({ answer: response() }); const stdout = sink(); const stderr = sink();
  const code = await runCli(['duty', 'run', duty.id], { cwd: f.root, launch, stdout, stderr, clock });
  assert.equal(code, 0, stderr.text());
  assert.equal(launch.calls.length, 1);
  const db = openStore(f.root);
  assert.equal(db.listRuns({ kind: 'duty', dutyId: duty.id })[0].summary, 'Checked progress');
  db.close();
});

test('duty CLI dry run reports missing persona through the normal error path', async () => {
  const f = fixture(); const duty = add(f.db, { persona: 'nobody' }); f.db.close();
  const stderr = sink();
  const code = await runCli(['duty', 'run', duty.id, '--dry-run'], { cwd: f.root, stdout: sink(), stderr, clock });
  assert.equal(code, 1);
  assert.match(stderr.text(), /^crewboss: error: persona file not found:/);
  assert.doesNotMatch(stderr.text(), /\n\s+at |Error: database is not open/);
});

test('duty CLI rejects a missing persona at creation', async () => {
  const f = fixture(); f.db.close();
  const stderr = sink();
  const code = await runCli(['duty', 'add', 'Watch queue', '--persona', 'nobody'], { cwd: f.root, stdout: sink(), stderr });
  assert.equal(code, 1);
  assert.match(stderr.text(), /duty persona 'nobody': persona file not found/);
  const db = openStore(f.root);
  assert.deepEqual(db.listDuties(), []);
  db.close();
});

test('duty show prints details and recent runs in human output', async () => {
  const f = fixture(); const duty = add(f.db, { persona: 'dev', project: 'demo', size: 'small' });
  const runId = f.db.startRun({ kind: 'duty', dutyId: duty.id, name: 'Queue', logDir: '/tmp/duty-test', startedAt: at });
  f.db.finishRun(runId, { status: 'ok', summary: 'Checked progress', actions: ['Reviewed queue'], nextCheckAt: at, endedAt: at });
  f.db.close();
  const stdout = sink(); const stderr = sink();
  assert.equal(await runCli(['duty', 'show', duty.id], { cwd: f.root, stdout, stderr }), 0, stderr.text());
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
  assert.equal(f.db.listRuns({ kind: 'duty', dutyId: failing.id })[0].status, 'error');
  assert.equal(f.db.listRuns({ kind: 'duty', dutyId: next.id })[0].status, 'ok');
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

test('duty say and messages CLI use a real store and wake a waiting or done duty', async () => {
  const f = fixture(); const duty = add(f.db);
  f.db.setDutyAwaitingReply(duty.id, true, at);
  f.db.setDutyStatus(duty.id, 'done', at);
  f.db.close();
  const call = async (...argv) => {
    const stdout = sink(); const stderr = sink();
    const code = await runCli(['duty', ...argv, '--json'], { cwd: f.root, stdout, stderr, now: clock });
    assert.equal(code, 0, stderr.text());
    return JSON.parse(stdout.text());
  };
  const message = await call('say', duty.id, 'Proceed with the approved step');
  assert.equal(message.direction, 'in');
  assert.equal(message.text, 'Proceed with the approved step');
  assert.equal((await call('messages', duty.id, '--limit', '1'))[0].id, message.id);
  const db = openStore(f.root);
  assert.equal(db.getDuty(duty.id).status, 'active');
  assert.equal(db.getDuty(duty.id).awaiting_reply, 0);
  assert.equal(db.getDuty(duty.id).next_check_at, at);
  db.close();
});

test('duty messages after returns only newer messages in order and respects limit', async () => {
  const f = fixture(); const duty = add(f.db);
  const ids = ['First', 'Second', 'Third'].map((text) => f.db.deliver('duty', duty.id, { direction: 'in', kind: 'message', text, at }).id);
  const stdout = sink(); const stderr = sink();
  assert.equal(await runCli(['duty', 'messages', duty.id, '--after', String(ids[0]), '--limit', '2', '--json'],
    { cwd: f.root, store: f.db, stdout, stderr }), 0, stderr.text());
  assert.deepEqual(JSON.parse(stdout.text()).map((m) => m.id), ids.slice(1));
  for (const after of ['0', '-1', '1.2', '99999999999999999999']) {
    assert.equal(await runCli(['duty', 'messages', duty.id, '--after', after],
      { cwd: f.root, store: f.db, stdout: sink(), stderr: sink() }), 2);
  }
  f.db.close();
});

test('duty say --ref routes replies and rejects unknown refs', async () => {
  const f = fixture(); const first = add(f.db); const second = add(f.db);
  const outbound = f.db.deliver('duty', second.id, { direction: 'out', kind: 'question', text: 'Continue?', at });
  f.db.markMessageDelivered(outbound.id, 'external-2', at);
  f.db.close();
  const stdout = sink(); const stderr = sink();
  assert.equal(await runCli(['duty', 'say', '--ref', 'external-2', 'Yes', '--json'],
    { cwd: f.root, stdout, stderr, now: clock }), 0, stderr.text());
  assert.equal(JSON.parse(stdout.text()).owner_id, second.id);
  const bad = sink();
  assert.equal(await runCli(['duty', 'say', '--ref', 'missing', 'No'], { cwd: f.root, stdout: sink(), stderr: bad }), 1);
  assert.match(bad.text(), /ref not found/);
  const db = openStore(f.root);
  assert.equal(db.listMessages('duty', first.id).length, 0);
  db.close();
});

test('duty reports create outbound messages and questions suspend tick until say', async () => {
  const f = fixture(); const duty = add(f.db);
  const launch = fakeLaunch({ answer: response({ messages: ['A useful finding'], question: 'May I publish?' }) });
  assert.equal(await tick(f.config, { store: f.db, clock, launch, stdout: sink() }), 0);
  assert.deepEqual(f.db.listMessages('duty', duty.id, { conversationOnly: true }).map((m) => m.kind), ['message', 'question']);
  assert.equal(f.db.getDuty(duty.id).awaiting_reply, 1);
  assert.equal(f.db.getDuty(duty.id).next_check_at, null);
  const shown = sink();
  assert.equal(await runCli(['duty', 'show', duty.id], { cwd: f.root, store: f.db, stdout: shown, stderr: sink() }), 0);
  assert.match(shown.text(), /Status: waiting for reply/);
  assert.match(shown.text(), /May I publish\?/);
  assert.equal(await tick(f.config, { store: f.db, clock, launch, stdout: sink() }), 0);
  assert.equal(launch.calls.length, 1);
  f.db.deliver('duty', duty.id, { direction: 'in', kind: 'message', text: 'Yes', at });
  assert.equal(await tick(f.config, { store: f.db, clock, launch: fakeLaunch({ answer: response() }), stdout: sink() }), 0);
  assert.equal(f.db.listRuns({ kind: 'duty', dutyId: duty.id }).length, 2);
  f.db.close();
});

test('duty error notification occurs once per error streak', async () => {
  const f = fixture(); const duty = add(f.db);
  const failed = fakeLaunch({ error: new Error('runner unavailable') });
  await runDuty(f.config, duty, { store: f.db, clock, launch: failed, stderr: sink(), stdout: sink() });
  await runDuty(f.config, duty, { store: f.db, clock, launch: failed, stderr: sink(), stdout: sink() });
  assert.equal(f.db.listMessages('duty', duty.id).filter((m) => m.kind === 'error').length, 1);
  await runDuty(f.config, duty, { store: f.db, clock, launch: fakeLaunch({ answer: response() }), stdout: sink() });
  await runDuty(f.config, duty, { store: f.db, clock, launch: failed, stderr: sink(), stdout: sink() });
  assert.equal(f.db.listMessages('duty', duty.id).filter((m) => m.kind === 'error').length, 2);
  f.db.close();
});

test('duty prompt includes unread messages and only a real run marks them read', async () => {
  const f = fixture(); const duty = add(f.db);
  f.db.deliver('duty', duty.id, { direction: 'in', kind: 'message', text: 'Remember this answer', at });
  const dry = sink();
  await runDuty(f.config, duty, { store: f.db, clock, dryRun: true, stdout: dry });
  assert.match(dry.text(), /# Conversation/);
  assert.match(dry.text(), /Unread user messages.*Remember this answer/s);
  assert.equal(f.db.unreadMessages('duty', duty.id).length, 1);
  const launch = fakeLaunch({ answer: response() });
  await runDuty(f.config, duty, { store: f.db, clock, launch, stdout: sink() });
  assert.match(launch.calls[0].prompt, /Remember this answer/);
  assert.equal(f.db.unreadMessages('duty', duty.id).length, 0);
  assert.equal(f.db.getDuty(duty.id).next_check_at, new Date(clock() + 60 * 60_000).toISOString());
  f.db.close();
});

test('duty reply during a run stays due and appears in the next tick prompt', async () => {
  const f = fixture(); const duty = add(f.db);
  const first = async (candidate, prompt, dir) => {
    assert.doesNotMatch(prompt, /Reply during run/);
    f.db.deliver('duty', duty.id, { direction: 'in', kind: 'message', text: 'Reply during run', at });
    fs.writeFileSync(path.join(dir, 'answer.md'), response({ next_check_in_minutes: 7 * 24 * 60, question: 'Continue?' }));
    return { returncode: 0, duration: 1 };
  };
  assert.equal(await tick(f.config, { store: f.db, clock, launch: first, stdout: sink() }), 0);
  assert.equal(f.db.getDuty(duty.id).next_check_at, at);
  assert.equal(f.db.getDuty(duty.id).awaiting_reply, 0);
  assert.equal(f.db.unreadMessages('duty', duty.id).length, 1);
  const next = fakeLaunch({ answer: response() });
  assert.equal(await tick(f.config, { store: f.db, clock, launch: next, stdout: sink() }), 0);
  assert.equal(next.calls.length, 1);
  assert.match(next.calls[0].prompt, /Unread user messages \(newest last\):\n- #[0-9]+ Reply during run/);
  assert.equal(f.db.unreadMessages('duty', duty.id).length, 0);
  f.db.close();
});

test('duty channel sends, stores refs, retries failures, and stays idle when absent', async () => {
  const f = fixture(); const duty = add(f.db);
  f.db.setDutyStatus(duty.id, 'paused', at);
  f.config.channel = { command: ['channel'], options: { room: 'test' }, timeout_seconds: 30 };
  const message = f.db.deliver('duty', duty.id, { direction: 'out', kind: 'message', text: 'Hello', at });
  let fails = true;
  const spawn = pluginSpawn((input) => fails ? json({ error: 'unavailable' }) : json({ result: { ref: 'ref-1' } }));
  const warning = sink();
  await tick(f.config, { store: f.db, clock, channelSpawn: spawn, stderr: warning, stdout: sink() });
  assert.match(warning.text(), /channel warning: unavailable/);
  assert.equal(f.db.listMessages('duty', duty.id)[0].delivered_at, null);
  fails = false;
  await tick(f.config, { store: f.db, clock, channelSpawn: spawn, stdout: sink() });
  const delivered = f.db.listMessages('duty', duty.id)[0];
  assert.equal(delivered.ref, 'ref-1');
  assert.equal(delivered.delivered_at, at);
  assert.deepEqual(JSON.parse(spawn.calls[0].input), { op: 'send', options: { room: 'test' },
    args: { duty: { id: duty.id, title: duty.title }, team: null, kind: 'message', text: 'Hello', message_id: message.id } });
  f.config.channel = null;
  f.db.deliver('duty', duty.id, { direction: 'out', kind: 'message', text: 'Stored only', at });
  await tick(f.config, { store: f.db, clock, channelSpawn: spawn, stdout: sink() });
  assert.equal(spawn.calls.length, 2);
  assert.equal(f.db.undeliveredMessages().length, 1);
  f.db.close();
});

test('duty run delivers newly reported messages through the channel', async () => {
  const f = fixture(); const duty = add(f.db);
  f.config.channel = { command: ['channel'], options: {}, timeout_seconds: 30 };
  const spawn = pluginSpawn(({ args }) => json({ result: { ref: `ref-${args.message_id}` } }));
  await runDuty(f.config, duty, { store: f.db, clock, launch: fakeLaunch({ answer: response({ messages: ['A finding'] }) }),
    channelSpawn: spawn, stdout: sink() });
  assert.equal(spawn.calls.length, 1);
  const message = f.db.listMessages('duty', duty.id)[0];
  assert.equal(message.ref, `ref-${message.id}`);
  assert.equal(message.delivered_at, at);
  f.db.close();
});

test('long outgoing messages are logged and delivered intact', async () => {
  const f = fixture(); const duty = add(f.db);
  f.config.channel = { command: ['channel'], options: {}, timeout_seconds: 30 };
  const longText = 'x'.repeat(301);
  const spawn = pluginSpawn(({ args }) => {
    assert.equal(args.text, longText);
    return json({ result: { ref: 'long-ref' } });
  });
  await runDuty(f.config, duty, { store: f.db, clock, launch: fakeLaunch({ answer: response({ messages: [longText] }) }),
    channelSpawn: spawn, stdout: sink() });
  const run = f.db.listRuns({ kind: 'duty', dutyId: duty.id })[0];
  assert.match(fs.readFileSync(path.join(run.log_dir, 'agent.log'), 'utf8'), /long message: 301 chars/);
  assert.equal(f.db.listMessages('duty', duty.id)[0].text, longText);
  f.db.close();
});

test('channel config validates command options timeout and unknown keys', () => {
  assert.deepEqual(loadChannel({ command: ['channel'] }), { command: ['channel'], options: {}, timeout_seconds: 30 });
  assert.throws(() => loadChannel({ command: ['channel'], extra: true }), /unknown keys/);
  assert.throws(() => loadChannel({ command: ['channel'], options: [] }), /options must be an object/);
  assert.throws(() => loadChannel({ command: [] }), /command must be a nonempty/);
  assert.throws(() => loadChannel({ command: ['channel'], timeout_seconds: 0 }), /positive integer/);
  const ws = makeWorkspace({ channel: { command: ['channel'], options: { room: 'x' } } });
  assert.deepEqual(loadConfig(ws.configPath).channel.options, { room: 'x' });
});

test('duty MCP say and messages expose the stored conversation', async () => {
  const f = fixture(); const duty = add(f.db); f.db.close();
  const stdin = new PassThrough(); const stdout = sink();
  const done = startMcpServer(f.config, { stdin, stdout, stderr: sink() });
  for (const [id, name, args] of [[1, 'duty_say', { id: duty.id, text: 'Go ahead', author: 'Team member' }],
    [2, 'duty_messages', { id: duty.id }],
    [3, 'duty_say', { id: duty.id, text: 'Follow up' }],
    [4, 'duty_messages', { id: duty.id, after: 1 }]]) {
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })}\n`);
  }
  stdin.end(); await done;
  const [said, listed, followup, newer] = stdout.text().trim().split('\n').map(JSON.parse);
  assert.equal(said.result.structuredContent.direction, 'in');
  assert.equal(said.result.structuredContent.author, 'Team member');
  assert.equal(listed.result.structuredContent.items[0].text, 'Go ahead');
  assert.equal(followup.result.structuredContent.author, null);
  assert.deepEqual(newer.result.structuredContent.items.map((m) => m.text), ['Follow up']);
});

test('duty API say and messages routes validate and store replies', async () => {
  const f = fixture(); const duty = add(f.db);
  const routes = makeRoutes({ config: f.config, store: f.db, tracker: () => fakeTracker() });
  const invoke = (method, url, body = {}, query = new URLSearchParams()) => {
    const route = routes.find(([m, pattern]) => m === method && pattern.test(url));
    const match = route[1].exec(url);
    return route[2](match.slice(1), query, body, {});
  };
  const [status, message] = invoke('POST', `/api/duties/${duty.id}/messages`, { text: 'Proceed' });
  assert.equal(status, 201);
  assert.equal(message.direction, 'in');
  assert.equal(invoke('GET', `/api/duties/${duty.id}/messages`)[0].text, 'Proceed');
  assert.throws(() => invoke('POST', `/api/duties/${duty.id}/messages`, { text: 'x'.repeat(10_001) }), /10000/);
  f.db.close();
});

test('duty API stores authors, rejects invalid authors, and pages after a message ID', () => {
  const f = fixture(); const duty = add(f.db);
  const routes = makeRoutes({ config: f.config, store: f.db, tracker: () => fakeTracker() });
  const invoke = (method, body = {}, query = new URLSearchParams()) => {
    const url = `/api/duties/${duty.id}/messages`;
    const route = routes.find(([m, pattern]) => m === method && pattern.test(url));
    return route[2]([duty.id], query, body, {});
  };
  const first = invoke('POST', { text: 'First', author: 'Team member' })[1];
  const second = invoke('POST', { text: 'Second' })[1];
  assert.equal(first.author, 'Team member');
  assert.equal(second.author, null);
  assert.deepEqual(invoke('GET', {}, new URLSearchParams(`after=${first.id}&limit=1`)).map((m) => m.id), [second.id]);
  for (const author of ['Line\nbreak', '  ', 'x'.repeat(81)]) {
    assert.throws(() => invoke('POST', { text: 'Invalid', author }), (err) => err.status === 400);
  }
  assert.throws(() => invoke('GET', {}, new URLSearchParams('after=0')), (err) => err.status === 400);
  f.db.close();
});
