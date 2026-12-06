import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { main } from '../src/cli.js';
import { loadConfig } from '../src/config.js';
import { claudeAllowedTools, communicationSection, recordFinished } from '../src/events.js';
import { sayToTask, sayToTeam } from '../src/recurring.js';
import { runRecurringTask } from '../src/round.js';
import { ownerFromAddress } from '../src/session.js';
import { openStore } from '../src/store.js';
import { tick } from '../src/tick.js';
import { answerWith, fakeTracker, makeWorkspace, sink } from './helpers.js';

const T0 = Date.parse('2026-12-03T10:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();
const report = () => answerWith({
  summary: 'Checked', actions: [], next_check_in_minutes: 600, status: 'active', memory: [], findings: [],
});

function fixture() {
  const ws = makeWorkspace();
  const db = openStore(ws.root);
  const member = db.createMember({ name: 'Worker' }, iso(T0));
  const task = db.createRecurringTask({
    goal: 'Watch the queue', title: 'Queue', member_id: member.id,
  }, iso(T0));
  // Push the next check far away so a wake is visible.
  db.updateRecurringTask(task.id, { next_check_at: iso(T0 + 86_400_000) }, iso(T0));
  return { ...ws, config: loadConfig(ws.configPath), db, member, task };
}

/** A finished agent run that was launched with `notify`. */
function agentRun(db, notify, { status = 'ok', exitCode = 0, logDir = null } = {}) {
  const id = db.startRun({ kind: 'agent', name: 'dev', workDir: '/ws/repos/shop', notify, logDir });
  db.finishRun(id, { status, exitCode, summary: 's' });
  return id;
}

// 1. ownerFromAddress understands duty:<id> and team:<id> and nothing else
test('ownerFromAddress understands task:<id>, team:<id>, and member:<id> and nothing else', () => {
  assert.deepEqual(ownerFromAddress('task:rt-ab12cd34'), { kind: 'task', id: 'rt-ab12cd34' });
  assert.deepEqual(ownerFromAddress('team:ab12cd34'), { kind: 'team', id: 'ab12cd34' });
  assert.deepEqual(ownerFromAddress('member:m1234567'), { kind: 'member', id: 'm1234567' });
  assert.equal(ownerFromAddress('uds:/tmp/cc-socks/1.sock'), null);
  assert.equal(ownerFromAddress('task:'), null);
  assert.equal(ownerFromAddress('team:'), null);
  assert.equal(ownerFromAddress('member:'), null);
  assert.equal(ownerFromAddress(null), null);
});

// 2. a duty round puts its own address in the environment of the agents it launches
test('a recurring task round puts its own task:<id> address in the environment of the agents it launches', async () => {
  const f = fixture();
  const envs = [];
  const launch = async (c, p, runDir, w, opts) => {
    envs.push(opts.env);
    fs.writeFileSync(path.join(runDir, 'answer.md'), report());
    return { returncode: 0, duration: 1 };
  };
  const code = await runRecurringTask(f.config, f.db.getRecurringTask(f.task.id), {
    store: f.db, clock: () => T0, launch, tracker: fakeTracker(), stdout: sink(), stderr: sink(),
  });
  assert.equal(code, 0);
  assert.equal(envs[0].CREWBOSS_NOTIFY, `task:${f.task.id}`);
  assert.equal(envs[0].CREWBOSS_CONFIG, f.config.path);
  f.db.close();
});

// 3. a duty or team address does not promise SendMessage to the agent
test('a task, team, or member address does not promise SendMessage to the agent', () => {
  assert.ok(!claudeAllowedTools([], { notify: 'task:rt-ab12cd34' }).includes('SendMessage'));
  assert.ok(!claudeAllowedTools([], { notify: 'team:ab12cd34' }).includes('SendMessage'));
  assert.ok(!claudeAllowedTools([], { notify: 'member:m1234567' }).includes('SendMessage'));
  assert.ok(claudeAllowedTools([], { notify: 'uds:/tmp/x.sock' }).includes('SendMessage'));
  assert.doesNotMatch(communicationSection('', { notify: 'task:rt-ab12cd34', claude: true }), /SendMessage/);
  assert.doesNotMatch(communicationSection('', { notify: 'team:ab12cd34', claude: true }), /SendMessage/);
  assert.doesNotMatch(communicationSection('', { notify: 'member:m1234567', claude: true }), /SendMessage/);
});

// 4. finishing a run launched by a duty wakes it with a reason; success and failure read differently
test('finishing a run launched by a recurring task wakes it with a reason; success and failure read differently', () => {
  const f = fixture();
  const ok = agentRun(f.db, `task:${f.task.id}`);
  recordFinished(f.db, ok, { answerPath: '/logs/answer.md' });
  const failed = agentRun(f.db, `task:${f.task.id}`, { status: 'error', exitCode: 1 });
  recordFinished(f.db, failed);
  const task = f.db.getRecurringTask(f.task.id);
  assert.equal(task.wake_reasons.length, 2);
  const [good, bad] = task.wake_reasons;
  assert.match(good, /^agent finished OK: dev@shop, ok, exit 0.*answer: \/logs\/answer\.md/);
  assert.match(bad, /^agent FAILED \(error\): dev@shop, error, exit 1/);
  assert.doesNotMatch(bad, /finished OK/);
  assert.ok(Date.parse(task.next_check_at) <= Date.now());
  f.db.close();
});

// 5. a run whose notify is a live session does not touch any duty
test('a run whose notify is a live session does not touch any recurring task', () => {
  const f = fixture();
  recordFinished(f.db, agentRun(f.db, 'uds:/tmp/cc-socks/9.sock'));
  assert.deepEqual(f.db.getRecurringTask(f.task.id).wake_reasons, []);
  f.db.close();
});

// 6. notify to a missing duty is logged in the run and never breaks the agent
test('notify to a missing recurring task is logged in the run and never breaks the agent', async () => {
  const f = fixture();
  const logDir = path.join(f.root, 'run-log');
  fs.mkdirSync(logDir);
  const id = agentRun(f.db, 'task:rt-nope1234', { logDir });
  recordFinished(f.db, id); // must not throw
  assert.match(fs.readFileSync(path.join(logDir, 'agent.log'), 'utf8'), /notify task:rt-nope1234 not delivered: task not found: rt-nope1234/);
  const stdout = sink(); const stderr = sink();
  const running = f.db.startRun({ kind: 'agent', name: 'dev', notify: 'task:rt-nope1234' });
  const code = await main(['--config', f.configPath, 'notify', '--run', String(running), 'hola'], { env: {}, cwd: f.root, stdout, stderr });
  assert.equal(code, 0);
  assert.match(stderr.text(), /task:rt-nope1234 not delivered/);
  f.db.close();
});

// 7. a paused duty is not woken and the miss is logged
test('a paused recurring task is not woken and the miss is logged', () => {
  const f = fixture();
  f.db.setRecurringTaskStatus(f.task.id, 'paused', iso(T0));
  const logDir = path.join(f.root, 'run-log');
  fs.mkdirSync(logDir);
  recordFinished(f.db, agentRun(f.db, `task:${f.task.id}`, { logDir }));
  assert.deepEqual(f.db.getRecurringTask(f.task.id).wake_reasons, []);
  assert.match(fs.readFileSync(path.join(logDir, 'agent.log'), 'utf8'), /only active tasks can be woken/);
  f.db.close();
});

// 8. crewboss notify from an agent wakes the duty that launched it
test('crewboss notify from an agent wakes the recurring task that launched it', async () => {
  const f = fixture();
  const running = f.db.startRun({ kind: 'agent', name: 'dev', workDir: '/ws/repos/shop', notify: `task:${f.task.id}` });
  const code = await main(['--config', f.configPath, 'notify', '--kind', 'blocked', '--run', String(running), 'need a token'],
    { env: {}, cwd: f.root, stdout: sink(), stderr: sink() });
  assert.equal(code, 0);
  assert.deepEqual(f.db.getRecurringTask(f.task.id).wake_reasons, ['agent blocked from dev@shop: need a token']);
  f.db.close();
});

// 9. ten agents finishing together make ten reasons but a single round
test('ten agents finishing together make ten reasons, one tick spawn, and a single round', async () => {
  const f = fixture();
  for (let i = 0; i < 10; i += 1) recordFinished(f.db, agentRun(f.db, `task:${f.task.id}`));
  assert.equal(f.db.getRecurringTask(f.task.id).wake_reasons.length, 10);
  const spawned = [];
  assert.equal(await tick(f.config, {
    store: f.db, clock: () => Date.now(), spawnTask: (_, id) => spawned.push(id), stdout: sink(), stderr: sink(),
  }), 0);
  assert.deepEqual(spawned, [f.task.id]);

  const prompts = [];
  const launch = async (c, p, runDir) => {
    prompts.push(p);
    fs.writeFileSync(path.join(runDir, 'answer.md'), report());
    return { returncode: 0, duration: 1 };
  };
  assert.equal(await runRecurringTask(f.config, f.db.getRecurringTask(f.task.id), {
    store: f.db, clock: () => Date.now(), launch, tracker: fakeTracker(), stdout: sink(), stderr: sink(),
  }), 0);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /\(10 avisos\)/);
  assert.deepEqual(f.db.getRecurringTask(f.task.id).wake_reasons, []);
  f.db.close();
});

// 10. a message to a responsibility wakes it via mailbox without starting a round; a team message starts one
test('a message to a recurring task wakes it via mailbox without starting a round; a team message starts one', () => {
  const f = fixture();
  const started = [];
  const spawnTeam = (config, id) => started.push(id);
  const message = sayToTask(f.config, f.db, f.task.id, '  mira la cola  ', { now: iso(T0) });
  assert.equal(message.text, 'mira la cola');
  assert.deepEqual(started, []);
  const task = f.db.getRecurringTask(f.task.id);
  assert.equal(task.next_check_at, iso(T0));
  assert.deepEqual(f.db.unreadMessages('task', f.task.id).map((m) => [m.kind, m.text]), [['message', 'mira la cola']]);

  const team = f.db.createTeam({ name: 'ana' }, iso(T0));
  sayToTeam(f.config, f.db, team.id, 'hola', { now: iso(T0), spawnTeam });
  assert.deepEqual(started, [team.id]);
  assert.deepEqual(f.db.pendingWakeReasons('team', team.id), []);
  f.db.close();
});

// 11. a message to a paused responsibility is stored without waking it
test('a message to a paused recurring task is stored without waking it', () => {
  const f = fixture();
  f.db.setRecurringTaskStatus(f.task.id, 'paused', iso(T0));
  sayToTask(f.config, f.db, f.task.id, 'hola', { now: iso(T0) });
  assert.equal(f.db.getRecurringTask(f.task.id).status, 'paused');
  assert.deepEqual(f.db.pendingWakeReasons('task', f.task.id), []);
  f.db.close();
});
