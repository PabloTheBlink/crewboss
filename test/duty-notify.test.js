import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { loadConfig } from '../src/config.js';
import { runDuty, sayToDuty, sayToTeam, tick } from '../src/duties.js';
import { claudeAllowedTools, communicationSection, recordFinished } from '../src/events.js';
import { ownerFromAddress } from '../src/session.js';
import { main } from '../src/cli.js';
import { openStore } from '../src/store.js';
import { answerWith, fakeTracker, makeWorkspace, sink } from './helpers.js';

const T0 = Date.parse('2026-12-03T10:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();
const report = () => answerWith({ summary: 'Checked', actions: [], next_check_in_minutes: 600, status: 'active', memory: [], findings: [] });

function fixture() {
  const ws = makeWorkspace();
  const db = openStore(ws.root);
  const duty = db.createDuty({ goal: 'Watch the queue', title: 'Queue' }, iso(T0));
  // Push the next check far away so a wake is visible.
  db.db.prepare('UPDATE duties SET next_check_at = ? WHERE id = ?').run(iso(T0 + 86_400_000), duty.id);
  return { ...ws, config: loadConfig(ws.configPath), db, duty };
}

/** A finished agent run that was launched with `notify`. */
function agentRun(db, notify, { status = 'ok', exitCode = 0, logDir = null } = {}) {
  const id = db.startRun({ kind: 'agent', name: 'dev', workDir: '/ws/repos/shop', notify, logDir });
  db.finishRun(id, { status, exitCode, summary: 's' });
  return id;
}

test('ownerFromAddress understands duty:<id> and team:<id> and nothing else', () => {
  assert.deepEqual(ownerFromAddress('duty:ab12cd34'), { kind: 'duty', id: 'ab12cd34' });
  assert.deepEqual(ownerFromAddress('team:ab12cd34'), { kind: 'team', id: 'ab12cd34' });
  assert.equal(ownerFromAddress('uds:/tmp/cc-socks/1.sock'), null);
  assert.equal(ownerFromAddress('duty:'), null);
  assert.equal(ownerFromAddress('team:'), null);
  assert.equal(ownerFromAddress(null), null);
});

test('a duty round puts its own address in the environment of the agents it launches', async () => {
  const f = fixture();
  const envs = [];
  const launch = async (c, p, runDir, w, opts) => {
    envs.push(opts.env);
    fs.writeFileSync(path.join(runDir, 'answer.md'), report());
    return { returncode: 0, duration: 1 };
  };
  const code = await runDuty(f.config, f.db.getDuty(f.duty.id), {
    store: f.db, clock: () => T0, launch, tracker: fakeTracker(), stdout: sink(), stderr: sink(),
  });
  assert.equal(code, 0);
  assert.equal(envs[0].CREWBOSS_NOTIFY, `duty:${f.duty.id}`);
  assert.equal(envs[0].CREWBOSS_CONFIG, f.config.path);
});

test('a duty or team address does not promise SendMessage to the agent', () => {
  assert.ok(!claudeAllowedTools([], { notify: 'duty:ab12cd34' }).includes('SendMessage'));
  assert.ok(!claudeAllowedTools([], { notify: 'team:ab12cd34' }).includes('SendMessage'));
  assert.ok(claudeAllowedTools([], { notify: 'uds:/tmp/x.sock' }).includes('SendMessage'));
  assert.doesNotMatch(communicationSection('', { notify: 'duty:ab12cd34', claude: true }), /SendMessage/);
  assert.doesNotMatch(communicationSection('', { notify: 'team:ab12cd34', claude: true }), /SendMessage/);
});

test('finishing a run launched by a duty wakes it with a reason; success and failure read differently', () => {
  const f = fixture();
  const ok = agentRun(f.db, `duty:${f.duty.id}`);
  recordFinished(f.db, ok, { answerPath: '/logs/answer.md' });
  const failed = agentRun(f.db, `duty:${f.duty.id}`, { status: 'error', exitCode: 1 });
  recordFinished(f.db, failed);
  const duty = f.db.getDuty(f.duty.id);
  assert.equal(duty.wake_reasons.length, 2);
  const [good, bad] = duty.wake_reasons;
  assert.match(good, /^agent finished OK: dev@shop, ok, exit 0.*answer: \/logs\/answer\.md/);
  assert.match(bad, /^agent FAILED \(error\): dev@shop, error, exit 1/);
  assert.doesNotMatch(bad, /finished OK/);
  assert.ok(Date.parse(duty.next_check_at) <= Date.now());
});

test('a run whose notify is a live session does not touch any duty', () => {
  const f = fixture();
  recordFinished(f.db, agentRun(f.db, 'uds:/tmp/cc-socks/9.sock'));
  assert.deepEqual(f.db.getDuty(f.duty.id).wake_reasons, []);
});

test('notify to a missing duty is logged in the run and never breaks the agent', async () => {
  const f = fixture();
  const logDir = path.join(f.root, 'run-log');
  fs.mkdirSync(logDir);
  const id = agentRun(f.db, 'duty:nope1234', { logDir });
  recordFinished(f.db, id); // must not throw
  assert.match(fs.readFileSync(path.join(logDir, 'agent.log'), 'utf8'), /notify duty:nope1234 not delivered: duty not found: nope1234/);
  const stdout = sink(); const stderr = sink();
  const running = f.db.startRun({ kind: 'agent', name: 'dev', notify: 'duty:nope1234' });
  const code = await main(['--config', f.configPath, 'notify', '--run', String(running), 'hola'], { env: {}, cwd: f.root, stdout, stderr });
  assert.equal(code, 0);
  assert.match(stderr.text(), /duty:nope1234 not delivered/);
});

test('a paused duty is not woken and the miss is logged', () => {
  const f = fixture();
  f.db.setDutyStatus(f.duty.id, 'paused', iso(T0));
  const logDir = path.join(f.root, 'run-log');
  fs.mkdirSync(logDir);
  recordFinished(f.db, agentRun(f.db, `duty:${f.duty.id}`, { logDir }));
  assert.deepEqual(f.db.getDuty(f.duty.id).wake_reasons, []);
  assert.match(fs.readFileSync(path.join(logDir, 'agent.log'), 'utf8'), /only active duties can be woken/);
});

test('crewboss notify from an agent wakes the duty that launched it', async () => {
  const f = fixture();
  const running = f.db.startRun({ kind: 'agent', name: 'dev', workDir: '/ws/repos/shop', notify: `duty:${f.duty.id}` });
  const code = await main(['--config', f.configPath, 'notify', '--kind', 'blocked', '--run', String(running), 'need a token'],
    { env: {}, cwd: f.root, stdout: sink(), stderr: sink() });
  assert.equal(code, 0);
  assert.deepEqual(f.db.getDuty(f.duty.id).wake_reasons, ['agent blocked from dev@shop: need a token']);
});

test('ten agents finishing together make ten reasons but a single round', async () => {
  const f = fixture();
  for (let i = 0; i < 10; i += 1) recordFinished(f.db, agentRun(f.db, `duty:${f.duty.id}`));
  assert.equal(f.db.getDuty(f.duty.id).wake_reasons.length, 10);
  const prompts = [];
  const launch = async (c, p, runDir) => {
    prompts.push(p);
    fs.writeFileSync(path.join(runDir, 'answer.md'), report());
    return { returncode: 0, duration: 1 };
  };
  const code = await tick(f.config, { store: f.db, clock: () => Date.now(), launch, tracker: fakeTracker(), stdout: sink(), stderr: sink() });
  assert.equal(code, 0);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /\(10 avisos\)/);
  assert.deepEqual(f.db.getDuty(f.duty.id).wake_reasons, []);
});

test('a message to a responsibility wakes it via mailbox without starting a round; a team message starts one', () => {
  const f = fixture();
  const started = [];
  const spawnTeam = (config, id) => started.push(id);
  const message = sayToDuty(f.config, f.db, f.duty.id, '  mira la cola  ', { now: iso(T0) });
  assert.equal(message.text, 'mira la cola');
  assert.deepEqual(started, []);
  const duty = f.db.getDuty(f.duty.id);
  assert.equal(duty.next_check_at, iso(T0));
  assert.deepEqual(f.db.unreadMessages('duty', f.duty.id).map((m) => [m.kind, m.text]), [['message', 'mira la cola']]);

  const team = f.db.createTeam({ name: 'ana' }, iso(T0));
  sayToTeam(f.config, f.db, team.id, 'hola', { now: iso(T0), spawnTeam });
  assert.deepEqual(started, [team.id]);
  assert.deepEqual(f.db.pendingWakeReasons('team', team.id), []);
});

test('a message to a paused responsibility is stored without waking it', () => {
  const f = fixture();
  f.db.setDutyStatus(f.duty.id, 'paused', iso(T0));
  sayToDuty(f.config, f.db, f.duty.id, 'hola', { now: iso(T0) });
  assert.equal(f.db.getDuty(f.duty.id).status, 'paused');
  assert.deepEqual(f.db.pendingWakeReasons('duty', f.duty.id), []);
});
