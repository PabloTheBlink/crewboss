import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { loadConfig } from '../src/config.js';
import { buildDutyPrompt, runDuty, sayToDuty, tick } from '../src/duties.js';
import { parseReport } from '../src/report-parser.js';
import { deliverToDuty } from '../src/events.js';
import { startMcpServer } from '../src/mcp.js';
import { isValidScope } from '../src/memory.js';
import { makeRoutes, startServer } from '../src/server.js';
import { MIGRATIONS, migrate, openStore } from '../src/store.js';
import { answerWith, fakeLaunch, json, makeWorkspace, pluginSpawn, runCli, sink, tmpDir } from './helpers.js';

const parseDuty = (answer, now, options = {}) => parseReport(answer, { kind: 'duty', now, ...options });
const at = '2026-12-03T10:00:00.000Z';
const clock = () => Date.parse(at);

function fixture(config = {}) {
  const ws = makeWorkspace(config);
  return { ...ws, config: loadConfig(ws.configPath), db: openStore(ws.root) };
}

function fakeDetachedSpawn() {
  const calls = [];
  const spawn = (command, args, options) => {
    calls.push({ command, args, options });
    return { pid: 5151 + calls.length, on() {}, unref() {} };
  };
  spawn.calls = calls;
  return spawn;
}

function dotResponse(extra = {}) {
  return answerWith({
    summary: 'Answered user',
    actions: ['Replied'],
    messages: ['On it!'],
    status: 'active',
    ...extra,
  });
}

function httpRequest(srv, method, urlPath, { headers = {}, body = undefined, auth = 'bearer', contentType = 'application/json' } = {}) {
  return new Promise((resolve, reject) => {
    const reqHeaders = { ...headers };
    if (auth === 'bearer' && srv.token) reqHeaders.Authorization = `Bearer ${srv.token}`;
    let payload = null;
    if (body !== undefined) {
      payload = typeof body === 'string' ? body : JSON.stringify(body);
      reqHeaders['Content-Type'] = contentType;
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request({ host: '127.0.0.1', port: srv.port, path: urlPath, method, headers: reqHeaders }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try { parsed = JSON.parse(text); } catch { /* non-json */ }
        resolve({ status: res.statusCode, text, json: parsed });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

test('migration 13 upgrades a pre-13 database and applies cleanly to a fresh database', () => {
  for (const prior of [true, false]) {
    const file = path.join(tmpDir(), 'dots.db');
    const db = new DatabaseSync(file);
    db.exec('PRAGMA foreign_keys = ON');
    if (prior) {
      assert.equal(migrate(db, MIGRATIONS.slice(0, 12)), 12);
      db.prepare("INSERT INTO duties (id, title, goal, next_check_at, created_at, updated_at) VALUES ('pre13dut', 'Existing', 'Keep running', ?, ?, ?)").run(at, at, at);
      db.prepare("INSERT INTO duty_messages (duty_id, at, direction, kind, text) VALUES ('pre13dut', ?, 'out', 'message', 'Hi')").run(at);
    }
    assert.equal(migrate(db, MIGRATIONS.slice(0, 13)), 13);
    assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'dots'").get());
    db.prepare("INSERT INTO dots (id, name, created_at, updated_at) VALUES ('11111111', 'Nova', ?, ?)").run(at, at);
    db.prepare("INSERT INTO duties (id, title, goal, dot_id, role, next_check_at, created_at, updated_at) VALUES ('22222222', 'Watch', 'Watch logs', '11111111', 'responsibility', ?, ?, ?)").run(at, at, at);
    db.prepare("DELETE FROM dots WHERE id = '11111111'").run();
    assert.equal(db.prepare("SELECT dot_id FROM duties WHERE id = '22222222'").get().dot_id, null);
    if (prior) {
      const existing = db.prepare("SELECT dot_id, role FROM duties WHERE id = 'pre13dut'").get();
      assert.equal(existing.dot_id, null);
      assert.equal(existing.role, 'responsibility');
      assert.equal(db.prepare("SELECT count(*) AS n FROM duty_messages WHERE duty_id = 'pre13dut'").get().n, 1);
    }
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    db.close();
  }
});

test('migration 15 preserves duty messages and accepts private updates', () => {
  const db = new DatabaseSync(path.join(tmpDir(), 'updates.db'));
  db.exec('PRAGMA foreign_keys = ON');
  assert.equal(migrate(db, MIGRATIONS.slice(0, 14)), 14);
  db.prepare("INSERT INTO duties (id, title, goal, created_at, updated_at) VALUES ('old-duty', 'Old', 'Keep going', ?, ?)").run(at, at);
  db.prepare("INSERT INTO duty_messages (duty_id, at, direction, kind, text, ref) VALUES ('old-duty', ?, 'out', 'question', 'Ready?', 'old-ref')").run(at);
  db.prepare("INSERT INTO dots (id, name, created_at, updated_at) VALUES ('old-dot', 'Old Dot', ?, ?)").run(at, at);
  db.prepare("INSERT INTO duties (id, title, goal, dot_id, created_at, updated_at) VALUES ('old-resp', 'Watch', 'Watch', 'old-dot', ?, ?)").run(at, at);
  db.prepare("INSERT INTO duty_messages (duty_id, at, direction, kind, text) VALUES ('old-resp', ?, 'out', 'message', 'Pending note')").run(at);
  assert.equal(migrate(db, MIGRATIONS.slice(0, 15)), 15);
  assert.equal(db.prepare("SELECT ref FROM duty_messages WHERE duty_id = 'old-duty'").get().ref, 'old-ref');
  assert.equal(db.prepare("SELECT kind FROM duty_messages WHERE duty_id = 'old-resp'").get().kind, 'update');
  db.prepare("INSERT INTO duty_messages (duty_id, at, direction, kind, text) VALUES ('old-duty', ?, 'out', 'update', 'Done')").run(at);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  db.prepare("DELETE FROM duties WHERE id = 'old-duty'").run();
  db.prepare("DELETE FROM duties WHERE id = 'old-resp'").run();
  assert.equal(db.prepare('SELECT count(*) AS n FROM duty_messages').get().n, 0);
  db.close();
});

test('dot say author appears in the home prompt while unlabelled messages remain User', async () => {
  const f = fixture();
  const dot = f.db.createDot({ name: 'Helper' }, at);
  const spawn = fakeDetachedSpawn();
  const call = async (args) => {
    const stdout = sink(); const stderr = sink();
    assert.equal(await runCli(['dot', 'say', 'Helper', ...args, '--json'],
      { cwd: f.root, store: f.db, stdout, stderr, now: clock, spawn }), 0, stderr.text());
    return JSON.parse(stdout.text());
  };
  const named = await call(['First', '--author', 'Team member']);
  const plain = await call(['Second']);
  assert.equal(named.author, 'Team member');
  assert.equal(plain.author, null);
  const messages = f.db.listDutyMessages(dot.home_duty_id);
  const prompt = buildDutyPrompt(f.config, f.db.getDuty(dot.home_duty_id),
    { dot, messages, unread: messages });
  assert.match(prompt, new RegExp(`#${named.id} .*Team member \\(message\\): First`));
  assert.match(prompt, new RegExp(`#${plain.id} .*User \\(message\\): Second`));
  assert.match(prompt, new RegExp(`#${named.id} Team member: First`));
  assert.match(prompt, new RegExp(`#${plain.id} Second`));
  f.db.close();
});

test('dot and duty CLI reject invalid message authors', async () => {
  const f = fixture();
  const dot = f.db.createDot({ name: 'Helper' }, at);
  const commands = [['dot', 'say', 'Helper', 'Hello'], ['duty', 'say', dot.home_duty_id, 'Hello']];
  for (const command of commands) for (const author of ['Line\nbreak', '  ', 'x'.repeat(81)]) {
    const stderr = sink();
    assert.equal(await runCli([...command, '--author', author], { cwd: f.root, store: f.db, stdout: sink(), stderr }), 2);
    assert.match(stderr.text(), /author/);
  }
  assert.deepEqual(f.db.listDutyMessages(dot.home_duty_id), []);
  f.db.close();
});

test('dot messages after lists newer home messages in order', async () => {
  const f = fixture(); const dot = f.db.createDot({ name: 'Helper' }, at);
  const ids = ['First', 'Second', 'Third'].map((text) => f.db.sayToDuty(dot.home_duty_id, text, at).id);
  const stdout = sink(); const stderr = sink();
  assert.equal(await runCli(['dot', 'messages', 'Helper', '--after', String(ids[0]), '--limit', '2', '--json'],
    { cwd: f.root, store: f.db, stdout, stderr }), 0, stderr.text());
  assert.deepEqual(JSON.parse(stdout.text()).map((m) => m.id), ids.slice(1));
  assert.equal(await runCli(['dot', 'messages', 'Helper', '--after', '0'],
    { cwd: f.root, store: f.db, stdout: sink(), stderr: sink() }), 2);
  f.db.close();
});

test('dot API stores authors, rejects invalid authors, and pages after a message ID', () => {
  const f = fixture(); const dot = f.db.createDot({ name: 'Helper' }, at);
  const routes = makeRoutes({ config: f.config, store: f.db, spawnDuty: () => 1 });
  const url = `/api/dots/${dot.id}/messages`;
  const invoke = (method, body = {}, query = new URLSearchParams()) => {
    const route = routes.find(([m, pattern]) => m === method && pattern.test(url));
    return route[2]([dot.id], query, body, {});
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

test('dot add creates its home duty and keeps it separate from responsibility lists', () => {
  const f = fixture();
  const dot = f.db.createDot({ name: 'Nova', rules: 'allow: publish locally', brief_at: '09:00' }, at);
  assert.match(dot.id, /^[a-f0-9]{8}$/);
  assert.equal(dot.mode, 'write');
  assert.ok(dot.home_duty_id);
  const home = f.db.getDuty(dot.home_duty_id);
  assert.equal(home.role, 'home');
  assert.equal(home.dot_id, dot.id);
  assert.equal(home.goal, "be Nova's home conversation");
  assert.equal(home.status, 'active');
  assert.equal(home.next_check_at, null);
  assert.equal(f.db.listDuties().length, 0);
  assert.equal(f.db.listDuties({ role: 'home' }).length, 1);
  assert.throws(() => f.db.createDot({ name: 'Nova' }, at), /dot already exists: Nova/);
  assert.throws(() => f.db.removeDuty(home.id), /home duty/);
  assert.equal(isValidScope(`dot:${dot.id}`), true);
  assert.equal(isValidScope('dot:not-hex'), false);
  f.db.close();
});

test('dot say and duty say to a home duty store message and spawn detached duty run', async () => {
  const f = fixture();
  const dot = f.db.createDot({ name: 'Nova' }, at);
  const resp = f.db.createDuty({ goal: 'Watch queue', title: 'Queue', dot_id: dot.id }, at);
  f.db.close();

  const spawn = fakeDetachedSpawn();
  const stdout = sink(); const stderr = sink();
  const code = await runCli(['dot', 'say', 'Nova', 'Please watch our builds', '--json'],
    { cwd: f.root, stdout, stderr, now: clock, spawn });
  assert.equal(code, 0, stderr.text());
  const msg = JSON.parse(stdout.text());
  assert.equal(msg.duty_id, dot.home_duty_id);
  assert.equal(msg.direction, 'in');
  assert.equal(msg.text, 'Please watch our builds');
  assert.equal(spawn.calls.length, 1);
  assert.deepEqual(spawn.calls[0].args.slice(-3), ['duty', 'run', dot.home_duty_id]);
  assert.equal(spawn.calls[0].options.detached, true);
  assert.equal(spawn.calls[0].options.stdio, 'ignore');

  // duty say to a home duty via --ref also spawns; duty say to a responsibility does not spawn.
  const db = openStore(f.root);
  const out = db.addDutyMessage(dot.home_duty_id, 'out', 'message', 'Working on it', at);
  db.markDutyMessageDelivered(out.id, 'home-ref-1', at);
  db.close();

  assert.equal(await runCli(['duty', 'say', '--ref', 'home-ref-1', 'Thanks', '--json'],
    { cwd: f.root, stdout: sink(), stderr: sink(), now: clock, spawn }), 0);
  assert.equal(spawn.calls.length, 2);

  assert.equal(await runCli(['duty', 'say', resp.id, 'Keep going', '--json'],
    { cwd: f.root, stdout: sink(), stderr: sink(), now: clock, spawn }), 0);
  assert.equal(spawn.calls.length, 2);
});

test('locked home duty keeps incoming message unread and picks it up after the current turn', async () => {
  const f = fixture();
  const dot = f.db.createDot({ name: 'Nova' }, at);
  const home = f.db.getDuty(dot.home_duty_id);
  f.db.sayToDuty(home.id, 'First message', at);
  const saySpawn = fakeDetachedSpawn();

  const firstLaunch = async (candidate, prompt, dir) => {
    assert.match(prompt, /First message/);
    assert.doesNotMatch(prompt, /Second message during turn/);
    // Arrives while the home duty lock is held by runDuty.
    sayToDuty(f.config, f.db, home.id, 'Second message during turn', { now: at, spawn: saySpawn });
    fs.writeFileSync(path.join(dir, 'answer.md'), dotResponse({ messages: ['Got first'], next_check_in_minutes: null }));
    return { returncode: 0, duration: 1 };
  };

  assert.equal(await runDuty(f.config, home, { store: f.db, clock, launch: firstLaunch, stdout: sink() }), 0);
  assert.equal(saySpawn.calls.length, 0);
  assert.equal(f.db.unreadDutyMessages(home.id).length, 1);
  assert.equal(f.db.getDuty(home.id).next_check_at, at);
  assert.equal(f.db.getDuty(home.id).awaiting_reply, 0);

  // Next tick sees the home duty is due and spawns a detached turn.
  const tickSpawn = fakeDetachedSpawn();
  assert.equal(await tick(f.config, { store: f.db, clock, spawn: tickSpawn, stdout: sink() }), 0);
  assert.equal(tickSpawn.calls.length, 1);
  assert.deepEqual(tickSpawn.calls[0].args.slice(-3), ['duty', 'run', home.id]);

  // Running that turn delivers the unread message and schedules the next heartbeat.
  const secondLaunch = fakeLaunch({ answer: dotResponse({ messages: ['Got second'] }) });
  assert.equal(await runDuty(f.config, f.db.getDuty(home.id), { store: f.db, clock, launch: secondLaunch, stdout: sink() }), 0);
  assert.match(secondLaunch.calls[0].prompt, /Second message during turn/);
  assert.equal(f.db.unreadDutyMessages(home.id).length, 0);
  assert.equal(f.db.getDuty(home.id).next_check_at, new Date(clock() + 180 * 60_000).toISOString());
  f.db.close();
});

test('tick runs due home duties in their own process before responsibilities and never queues a home turn behind them', async () => {
  const f = fixture();
  const dot = f.db.createDot({ name: 'Nova' }, at);
  const resp = f.db.createDuty({ goal: 'Long audit', title: 'Audit', dot_id: dot.id }, at);
  f.db.sayToDuty(dot.home_duty_id, 'Quick question', at);

  const order = [];
  const spawn = (command, args, options) => {
    order.push(`spawn:${args.at(-1)}`);
    return { pid: 6161, on() {}, unref() {} };
  };
  const launch = async (candidate, prompt, dir) => {
    order.push('launch:responsibility');
    // The home duty was already spawned BEFORE this responsibility began.
    assert.deepEqual(order, [`spawn:${dot.home_duty_id}`, 'launch:responsibility']);
    // Even while tick.lock is held by tick, a dot turn can run independently via runDuty.
    const homeLaunch = fakeLaunch({ answer: dotResponse({ messages: ['Immediate reply'] }) });
    assert.equal(await runDuty(f.config, f.db.getDuty(dot.home_duty_id), { store: f.db, clock, launch: homeLaunch, stdout: sink() }), 0);
    assert.equal(homeLaunch.calls.length, 1);
    fs.writeFileSync(path.join(dir, 'answer.md'), answerWith({
      summary: 'Audit complete', next_check_in_minutes: 60, status: 'active',
    }));
    return { returncode: 0, duration: 1 };
  };

  assert.equal(await tick(f.config, { store: f.db, clock, spawn, launch, stdout: sink() }), 0);
  assert.deepEqual(order, [`spawn:${dot.home_duty_id}`, 'launch:responsibility']);
  assert.equal(f.db.listRuns({ kind: 'duty', dutyId: resp.id }).length, 1);
  assert.equal(f.db.listRuns({ kind: 'duty', dutyId: dot.home_duty_id }).length, 1);
  f.db.close();
});

test('dot frame includes responsibilities, rules, unread messages, CLI instructions, idle help, and optional next_check', async () => {
  const f = fixture();
  const dot = f.db.createDot({
    name: 'Nova',
    persona: 'dev',
    rules: 'allow: publish to our own websites\nask: post on external platforms\nblock: delete data',
  }, at);
  const resp = f.db.createDuty({ goal: 'Track releases', title: 'Releases', dot_id: dot.id }, at);
  const rId = f.db.startRun({ kind: 'duty', dutyId: resp.id, name: 'Queue', logDir: '/tmp/r1', startedAt: at });
  f.db.finishRun(rId, { status: 'ok', summary: 'All 3 packages green', actions: ['Checked npm'], nextCheckAt: at , endedAt: at });
  f.db.addDutyMessage(resp.id, 'out', 'question', 'May I tag v1.4?', at);
  f.db.setDutyAwaitingReply(resp.id, true, at);
  f.db.addMemory({ scope: `dot:${dot.id}`, text: 'PREFERENCE: concise bullet points' });
  f.db.sayToDuty(dot.home_duty_id, 'How are releases looking?', at);

  const launch = fakeLaunch({
    answer: dotResponse({
      messages: ['Releases are green and waiting on your v1.4 tag approval.'],
      memory: ['PREFERENCE: send release updates as bullets'],
      next_check_in_minutes: 120,
    }),
  });
  assert.equal(await runDuty(f.config, f.db.getDuty(dot.home_duty_id), { store: f.db, clock, launch, stdout: sink() }), 0);
  const prompt = launch.calls[0].prompt;

  for (const phrase of [
    "You are Nova, the user's personal assistant",
    'allow: publish to our own websites',
    'ask: post on external platforms',
    'block: delete data',
    `crewboss duty add "<goal>" --dot ${dot.id}`,
    `crewboss duty list --dot ${dot.id}`,
    'crewboss duty show|update|pause|resume|rm <id>',
    'crewboss duty say <id>',
    'crewboss agent <persona>',
    'crewboss task',
    'crewboss memory',
    'PREFERENCE:',
    'How to write messages',
    'at most 200 characters, 1–2 sentences',
    'plain text',
    'detailed account in summary, actions, and findings',
    'APPROVED:',
    'DENIED:',
    'Relay every concrete result to the user',
    'something published or shipped, a metric that moved, money, a blocker, or a decision needed',
    'Merge several updates into one message',
    'at most one proactive (unprompted) message per dot round',
    'Releases',
    'All 3 packages green',
    'May I tag v1.4?',
    'How are releases looking?',
    'PREFERENCE: concise bullet points',
    'Executing dev soul.',
  ]) assert.ok(prompt.includes(phrase), phrase);

  // Dot rules appear above generic approval guidance.
  assert.ok(prompt.indexOf('block: delete data') < prompt.indexOf("Before an action that leaves the user's own systems"));

  // Memory saved to dot:<id> scope, and next_check_in_minutes scheduled the home duty.
  const dotNotes = f.db.listMemory({ scopes: [`dot:${dot.id}`] });
  assert.ok(dotNotes.some((n) => n.text === 'PREFERENCE: send release updates as bullets'));
  assert.equal(f.db.getDuty(dot.home_duty_id).next_check_at, new Date(clock() + 120 * 60_000).toISOString());

  // An omitted or null home interval gets a three-hour heartbeat without a warning.
  const heartbeatAt = new Date(clock() + 180 * 60_000).toISOString();
  for (const answer of [dotResponse(), dotResponse({ next_check_in_minutes: null })]) {
    const parsed = parseDuty(answer, new Date(at), { home: true });
    assert.equal(parsed.nextCheckAt, heartbeatAt);
    assert.equal(parsed.warning, null);
  }
  const clamped = parseDuty(dotResponse({ next_check_in_minutes: 2 }), new Date(at), { home: true });
  assert.equal(clamped.nextCheckAt, new Date(clock() + 15 * 60_000).toISOString());
  f.db.close();
});

test('home duty keeps its rolling digest across rounds', async () => {
  const f = fixture();
  const dot = f.db.createDot({ name: 'Helper' }, at);
  const home = f.db.getDuty(dot.home_duty_id);
  const first = fakeLaunch({ answer: dotResponse({ digest: 'Decision: keep reports brief' }) });
  assert.equal(await runDuty(f.config, home, { store: f.db, clock, launch: first, stdout: sink() }), 0);
  assert.match(first.calls[0].prompt, /"digest":"rolling conversation summary"/);
  assert.equal(f.db.getDuty(home.id).digest, 'Decision: keep reports brief');
  const second = fakeLaunch({ answer: dotResponse({ digest: null }) });
  assert.equal(await runDuty(f.config, home, { store: f.db, clock, launch: second, stdout: sink() }), 0);
  assert.match(second.calls[0].prompt, /Summary so far: Decision: keep reports brief/);
  assert.equal(f.db.getDuty(home.id).digest, 'Decision: keep reports brief');
  f.db.close();
});

test('home rounds schedule an omitted interval and show heartbeat guidance only without messages, wakes or brief', async () => {
  const f = fixture();
  const dot = f.db.createDot({ name: 'Nova' }, at);
  const home = f.db.getDuty(dot.home_duty_id);
  const launch = fakeLaunch({ answer: dotResponse({ messages: ['I am reviewing your goals.'] }) });
  assert.equal(await runDuty(f.config, home, { store: f.db, clock, launch, stdout: sink() }), 0);
  assert.equal(f.db.getDuty(home.id).next_check_at, new Date(clock() + 180 * 60_000).toISOString());
  assert.match(launch.calls[0].prompt, /# Heartbeat round/);
  assert.match(launch.calls[0].prompt, /Review your responsibilities and the user's goals/);
  assert.match(launch.calls[0].prompt, /Relay every concrete result to the user/);

  const options = { dot, now: new Date(at) };
  for (const variant of [
    { unread: [{ id: 1, text: 'Hello' }] },
    { wakeReasons: ['update from Releases'] },
    { brief: true },
  ]) {
    const prompt = buildDutyPrompt(f.config, home, { ...options, ...variant });
    assert.doesNotMatch(prompt, /# Heartbeat round/);
    assert.match(prompt, /Relay every concrete result to the user/);
  }
  f.db.close();
});

test('home prompt lists sorted workspace and mod agents with descriptions and delegation guidance', () => {
  const ws = makeWorkspace({ mods: { alpha: {} } });
  const modDir = path.join(ws.root, '.crewboss/mods/alpha');
  fs.mkdirSync(path.join(modDir, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(modDir, 'crewboss-mod.json'), JSON.stringify({ name: 'alpha', personas: 'agents' }));
  fs.writeFileSync(path.join(modDir, 'agents/artist.md'), '---\nname: artist\nsize: small\n---\n# Designs visual assets.\n');
  fs.writeFileSync(path.join(ws.root, 'agents/writer.md'), `---\nname: writer\nsize: small\n---\n## ${'Writes useful content. '.repeat(8)}\n`);
  const prompt = buildDutyPrompt(loadConfig(ws.configPath), { role: 'home', mode: 'write' },
    { dot: { id: 'dot1', name: 'Nova' }, now: new Date(at) });
  const section = prompt.split('# Agents\n\n')[1].split('\n\nWhen a task')[0];
  const lines = section.split('\n');
  assert.deepEqual(lines.map((line) => line.split(':')[0]), ['- alpha/artist', '- dev', '- writer']);
  assert.equal(lines[0], '- alpha/artist: Designs visual assets.');
  assert.equal(lines[1], '- dev: Executing dev soul.');
  assert.ok(lines[2].startsWith('- writer: Writes useful content.'));
  assert.ok(lines[2].split(': ')[1].length <= 100);
  assert.match(prompt, /crewboss agent <name> "<task with all context it needs>"/);
  assert.match(prompt, /tell the user in one short message and check the result in a later round/);
  assert.match(prompt, /Do the work yourself only when it is quick or no agent fits/);
});

test('home prompt omits Agents section when no personas are configured', () => {
  const ws = makeWorkspace();
  fs.rmSync(path.join(ws.root, 'agents/dev.md'));
  const prompt = buildDutyPrompt(loadConfig(ws.configPath), { role: 'home', mode: 'write' },
    { dot: { id: 'dot1', name: 'Nova' }, now: new Date(at) });
  assert.doesNotMatch(prompt, /# Agents\n/);
});

test('responsibility without a persona gets the Agents section', () => {
  const f = fixture();
  const dot = { id: 'dot1', name: 'Nova' };
  const duty = { role: 'responsibility', goal: 'Keep docs accurate', mode: 'write', persona: null };
  const prompt = buildDutyPrompt(f.config, duty, { dot, now: new Date(at) });
  assert.match(prompt, /# Agents\n\n- dev: Executing dev soul\./);
  assert.match(prompt, /crewboss agent <name> "<task with all context it needs>"/);
  f.db.close();
});

test('responsibility with its own or inherited persona omits Agents section', () => {
  const f = fixture();
  const duty = { role: 'responsibility', goal: 'Keep docs accurate', mode: 'write', persona: null };
  const dot = { id: 'dot1', name: 'Nova' };
  assert.doesNotMatch(buildDutyPrompt(f.config, { ...duty, persona: 'dev' }, { dot, now: new Date(at) }), /# Agents\n/);
  assert.doesNotMatch(buildDutyPrompt(f.config, duty, { dot: { ...dot, persona: 'dev' }, now: new Date(at) }), /# Agents\n/);
  f.db.close();
});

test('home prompt skips a persona that fails to load', () => {
  const ws = makeWorkspace();
  fs.writeFileSync(path.join(ws.root, 'agents/broken.md'), '---\nname: broken\nsize: invalid\n---\nBroken agent.\n');
  const prompt = buildDutyPrompt(loadConfig(ws.configPath), { role: 'home', mode: 'write' },
    { dot: { id: 'dot1', name: 'Nova' }, now: new Date(at) });
  assert.match(prompt, /# Agents\n\n- dev: Executing dev soul\./);
  assert.doesNotMatch(prompt, /- broken:/);
});

test('home prompt limits the Agents directory to 20 names', () => {
  const ws = makeWorkspace();
  for (let i = 0; i < 21; i++) {
    const name = `agent${String(i).padStart(2, '0')}`;
    fs.writeFileSync(path.join(ws.root, `agents/${name}.md`), `---\nname: ${name}\nsize: small\n---\nHandles tasks.\n`);
  }
  const prompt = buildDutyPrompt(loadConfig(ws.configPath), { role: 'home', mode: 'write' },
    { dot: { id: 'dot1', name: 'Nova' }, now: new Date(at) });
  const section = prompt.split('# Agents\n\n')[1].split('\n\nWhen a task')[0];
  assert.equal(section.split('\n').length, 20);
  assert.match(section, /- agent00: Handles tasks/);
  assert.doesNotMatch(section, /- agent20:/);
  assert.doesNotMatch(section, /- dev:/);
});

test('responsibility prompts include dot rules above approval guidance, inherit persona, and read dot memory', async () => {
  const f = fixture();
  const dot = f.db.createDot({
    name: 'Nova',
    persona: 'dev',
    rules: 'allow: update staging docs\nblock: touch billing',
  }, at);
  f.db.addMemory({ scope: `dot:${dot.id}`, text: 'APPROVED: update staging docs' });
  const resp = f.db.createDuty({ goal: 'Keep docs accurate', title: 'Docs', dot_id: dot.id }, at);
  assert.equal(resp.persona, null);

  const launch = fakeLaunch({ answer: answerWith({ summary: 'Checked docs', next_check_in_minutes: 60, status: 'active' }) });
  assert.equal(await runDuty(f.config, resp, { store: f.db, clock, launch, stdout: sink() }), 0);

  const prompt = launch.calls[0].prompt;
  assert.match(prompt, /Executing dev soul\./);
  assert.match(prompt, /allow: update staging docs/);
  assert.match(prompt, /block: touch billing/);
  assert.match(prompt, /APPROVED: update staging docs/);
  assert.ok(prompt.indexOf('block: touch billing') < prompt.indexOf("Before an action that leaves the user's own systems"));
  assert.equal(launch.calls[0].candidate.model, 'sonnet');
  f.db.close();
});

test('outgoing messages carry dot info for home duties and responsibilities and route replies by ref', async () => {
  const f = fixture({ channel: { command: ['channel'], options: { room: 'main' } } });
  const dot = f.db.createDot({ name: 'Nova' }, at);
  const resp = f.db.createDuty({ goal: 'Watch uptime', title: 'Uptime', dot_id: dot.id }, at);
  const standalone = f.db.createDuty({ goal: 'Standalone task', title: 'Solo' }, at);

  const mHome = f.db.addDutyMessage(dot.home_duty_id, 'out', 'message', 'Hello from Nova', at);
  const mResp = f.db.addDutyMessage(resp.id, 'out', 'question', 'Restart worker?', at);
  const mSolo = f.db.addDutyMessage(standalone.id, 'out', 'message', 'Solo update', at);

  const channelSpawn = pluginSpawn(({ args }) => json({ result: { ref: `ext-${args.message_id}` } }));
  await tick(f.config, {
    store: f.db, clock, channelSpawn, spawn: fakeDetachedSpawn(),
    launch: fakeLaunch({ answer: answerWith({ summary: 'ok', next_check_in_minutes: 60, status: 'active' }) }),
    stdout: sink(),
  });

  const sent = channelSpawn.calls.map((c) => JSON.parse(c.input).args);
  assert.deepEqual(sent[0], { duty: { id: dot.home_duty_id, title: 'Nova' }, dot: { id: dot.id, name: 'Nova' }, kind: 'message', text: 'Hello from Nova', message_id: mHome.id });
  assert.deepEqual(sent[1], { duty: { id: resp.id, title: 'Uptime' }, dot: { id: dot.id, name: 'Nova' }, kind: 'question', text: 'Restart worker?', message_id: mResp.id });
  assert.deepEqual(sent[2], { duty: { id: standalone.id, title: 'Solo' }, dot: null, kind: 'message', text: 'Solo update', message_id: mSolo.id });

  // Reply to responsibility ref goes to the responsibility, not the home duty.
  assert.equal(f.db.dutyIdForRef(`ext-${mResp.id}`), resp.id);
  f.db.close();
});

test('responsibility updates stay private, wake the dot, and are read only after its real round', async () => {
  const f = fixture({ channel: { command: ['channel'] } });
  const dot = f.db.createDot({ name: 'Nova' }, at);
  const a = f.db.createDuty({ goal: 'Watch traffic', title: 'Traffic', dot_id: dot.id }, at);
  const b = f.db.createDuty({ goal: 'Watch releases', title: 'Releases', dot_id: dot.id }, at);
  const solo = f.db.createDuty({ goal: 'Watch queue', title: 'Queue' }, at);
  const sent = pluginSpawn(({ args }) => json({ result: { ref: `ref-${args.message_id}` } }));
  for (const [duty, note] of [[a, 'Traffic changed enough to review.'], [b, 'Release shipped.']]) {
    const responsibilityLaunch = fakeLaunch({ answer: answerWith({ summary: note, messages: [note], status: 'active', next_check_in_minutes: 60 }) });
    await runDuty(f.config, duty, { store: f.db, clock, channelSpawn: sent,
      launch: responsibilityLaunch, stdout: sink() });
    assert.match(responsibilityLaunch.calls[0].prompt, /Your messages go to your dot, not directly to the user/);
  }
  await runDuty(f.config, solo, { store: f.db, clock, channelSpawn: sent,
    launch: fakeLaunch({ answer: answerWith({ summary: 'Queue checked', messages: ['Queue checked.'], status: 'active', next_check_in_minutes: 60 }) }), stdout: sink() });
  const updates = f.db.unreadDotUpdates(dot.id);
  assert.deepEqual(updates.map((m) => [m.kind, m.duty_title, m.text]), [
    ['update', 'Traffic', 'Traffic changed enough to review.'], ['update', 'Releases', 'Release shipped.'],
  ]);
  assert.equal(f.db.listDutyMessages(a.id)[0].delivered_at, null);
  assert.deepEqual(sent.calls.map((c) => JSON.parse(c.input).args.text), ['Queue checked.']);
  assert.deepEqual(f.db.getDuty(dot.home_duty_id).wake_reasons, ['update from Traffic', 'update from Releases']);
  const dry = sink();
  await runDuty(f.config, f.db.getDuty(dot.home_duty_id), { store: f.db, clock, dryRun: true, stdout: dry });
  assert.match(dry.text(), /Unread responsibility updates.*Traffic changed enough to review.*Release shipped/s);
  assert.equal(f.db.unreadDotUpdates(dot.id).length, 2);
  const launch = fakeLaunch({ answer: dotResponse({ messages: ['The release shipped, and I’m reviewing traffic.'] }) });
  await runDuty(f.config, f.db.getDuty(dot.home_duty_id), { store: f.db, clock, launch, channelSpawn: sent, stdout: sink() });
  assert.match(launch.calls[0].prompt, /Traffic changed enough to review.*Release shipped/s);
  assert.equal(f.db.unreadDotUpdates(dot.id).length, 0);
  assert.deepEqual(sent.calls.map((c) => JSON.parse(c.input).args.text), ['Queue checked.', 'The release shipped, and I’m reviewing traffic.']);
  assert.ok(f.db.listDutyMessages(a.id).some((m) => m.kind === 'update'));
  f.db.close();
});

test('responsibility questions and errors still reach the channel with the dot label', async () => {
  const f = fixture({ channel: { command: ['channel'] } });
  const dot = f.db.createDot({ name: 'Nova' }, at);
  const resp = f.db.createDuty({ goal: 'Watch traffic', title: 'Traffic', dot_id: dot.id }, at);
  const sent = pluginSpawn(({ args }) => json({ result: { ref: `ref-${args.message_id}` } }));
  await runDuty(f.config, resp, { store: f.db, clock, channelSpawn: sent,
    launch: fakeLaunch({ answer: answerWith({ summary: 'Need approval', question: 'May I publish?', status: 'active', next_check_in_minutes: 60 }) }), stdout: sink() });
  await runDuty(f.config, resp, { store: f.db, clock, channelSpawn: sent,
    launch: fakeLaunch({ error: new Error('Runner broke') }), stdout: sink(), stderr: sink() });
  const delivered = sent.calls.map((c) => JSON.parse(c.input).args);
  assert.deepEqual(delivered.map((m) => m.kind), ['question', 'error']);
  assert.ok(delivered.every((m) => m.dot.id === dot.id && m.dot.name === 'Nova'));
  f.db.close();
});

test('daily brief runs once per local day at or after brief_at and not before', async () => {
  const f = fixture();
  const dot = f.db.createDot({ name: 'Nova', brief_at: '09:00' }, at);
  const resp = f.db.createDuty({ goal: 'Check metrics', title: 'Metrics', dot_id: dot.id }, at);
  const rId = f.db.startRun({ kind: 'duty', dutyId: resp.id, name: 'Queue', logDir: '/tmp/m1', startedAt: at });
  f.db.finishRun(rId, { status: 'ok', summary: 'Traffic up 12%', actions: ['Checked analytics'], nextCheckAt: '2026-12-05T00:00:00.000Z' , endedAt: at });

  const beforeBrief = () => new Date(2026, 11, 3, 8, 59).getTime();
  const atBrief = () => new Date(2026, 11, 3, 9, 0).getTime();
  const laterSameDay = () => new Date(2026, 11, 3, 9, 5).getTime();
  const nextDayAtBrief = () => new Date(2026, 11, 4, 9, 0).getTime();

  // Before 09:00 local: tick does not spawn home duty.
  const spawnBefore = fakeDetachedSpawn();
  assert.equal(await tick(f.config, { store: f.db, clock: beforeBrief, spawn: spawnBefore, stdout: sink() }), 0);
  assert.equal(spawnBefore.calls.length, 0);
  assert.equal(f.db.getDot(dot.id).last_brief_on, null);

  // At 09:00 local: tick spawns home duty.
  const spawnAt = fakeDetachedSpawn();
  assert.equal(await tick(f.config, { store: f.db, clock: atBrief, spawn: spawnAt, stdout: sink() }), 0);
  assert.equal(spawnAt.calls.length, 1);
  assert.deepEqual(spawnAt.calls[0].args.slice(-3), ['duty', 'run', dot.home_duty_id]);

  // Execute the home duty turn at 09:00 local: prompt carries daily brief instruction & responsibility summary, updates last_brief_on.
  f.db.addDutyMessage(resp.id, 'out', 'update', 'Conversion completed; traffic rose.', at);
  const briefLaunch = fakeLaunch({ answer: dotResponse({ messages: ['Daily brief: Traffic up 12%.'] }) });
  assert.equal(await runDuty(f.config, f.db.getDuty(dot.home_duty_id), { store: f.db, clock: atBrief, launch: briefLaunch, stdout: sink() }), 0);
  assert.match(briefLaunch.calls[0].prompt, /# Daily brief/);
  assert.match(briefLaunch.calls[0].prompt, /ONE concise message within the 200-character rule/);
  assert.match(briefLaunch.calls[0].prompt, /Traffic up 12%/);
  assert.match(briefLaunch.calls[0].prompt, /Conversion completed; traffic rose/);
  assert.equal(f.db.unreadDotUpdates(dot.id).length, 0);
  assert.equal(f.db.getDot(dot.id).last_brief_on, '2026-12-03');

  // At 09:05 same day: tick does NOT trigger another brief.
  const spawnLater = fakeDetachedSpawn();
  assert.equal(await tick(f.config, { store: f.db, clock: laterSameDay, spawn: spawnLater, stdout: sink() }), 0);
  assert.equal(spawnLater.calls.length, 0);

  // Next day at 09:00: tick triggers the brief again.
  const spawnNextDay = fakeDetachedSpawn();
  assert.equal(await tick(f.config, { store: f.db, clock: nextDayAtBrief, spawn: spawnNextDay, stdout: sink() }), 0);
  assert.equal(spawnNextDay.calls.length, 1);
  f.db.close();
});

test('dot rm refuses while owning active responsibilities unless --with-duties is passed', async () => {
  const f = fixture();
  const dot = f.db.createDot({ name: 'Nova' }, at);
  const resp = f.db.createDuty({ goal: 'Active work', title: 'Work', dot_id: dot.id }, at);
  f.db.close();

  const err = sink();
  assert.equal(await runCli(['dot', 'rm', 'Nova'], { cwd: f.root, stdout: sink(), stderr: err }), 1);
  assert.match(err.text(), /owns 1 active responsibility/);

  // Pausing allows removing the dot while leaving the paused duty unowned (dot_id = null).
  assert.equal(await runCli(['duty', 'pause', resp.id], { cwd: f.root, stdout: sink(), stderr: sink() }), 0);
  const out = sink();
  assert.equal(await runCli(['dot', 'rm', 'Nova', '--json'], { cwd: f.root, stdout: out, stderr: sink() }), 0);
  assert.equal(JSON.parse(out.text()).removed, true);

  const db = openStore(f.root);
  assert.equal(db.getDot('Nova'), null);
  assert.equal(db.getDuty(dot.home_duty_id), null);
  assert.equal(db.getDuty(resp.id).dot_id, null);

  // With --with-duties, active responsibilities are deleted together with the dot.
  const dot2 = db.createDot({ name: 'Aria' }, at);
  const active2 = db.createDuty({ goal: 'Still active', title: 'Active2', dot_id: dot2.id }, at);
  db.close();

  assert.equal(await runCli(['dot', 'rm', 'Aria', '--with-duties', '--json'], { cwd: f.root, stdout: sink(), stderr: sink() }), 0);
  const db2 = openStore(f.root);
  assert.equal(db2.getDot('Aria'), null);
  assert.equal(db2.getDuty(active2.id), null);
  assert.equal(db2.getDuty(dot2.home_duty_id), null);
  db2.close();
});

test('dot CLI and duty --dot commands work end to end against a real store', async () => {
  const f = fixture(); f.db.close();
  const call = async (argv, expected = 0, extra = {}) => {
    const stdout = sink(); const stderr = sink();
    const code = await runCli(argv, { cwd: f.root, stdout, stderr, now: clock, ...extra });
    assert.equal(code, expected, stderr.text());
    return { out: stdout.text(), err: stderr.text() };
  };

  const created = JSON.parse((await call([
    'dot', 'add', 'Nova', '--persona', 'dev', '--size', 'small', '--mode', 'write',
    '--brief-at', '08:30', '--rules', 'allow: read logs', '--json',
  ])).out);
  assert.equal(created.name, 'Nova');
  assert.equal(created.persona, 'dev');
  assert.equal(created.size, 'small');
  assert.equal(created.brief_at, '08:30');
  assert.equal(created.rules, 'allow: read logs');
  assert.ok(created.home_duty_id);

  assert.equal(JSON.parse((await call(['dot', 'list', '--json'])).out).length, 1);

  // duty add/list/update --dot and --no-dot
  const d1 = JSON.parse((await call(['duty', 'add', 'Check logs', '--title', 'Logs', '--dot', 'Nova', '--json'])).out);
  const d2 = JSON.parse((await call(['duty', 'add', 'Other task', '--title', 'Other', '--json'])).out);
  assert.equal(d1.dot_id, created.id);
  assert.equal(d2.dot_id, null);

  const filtered = JSON.parse((await call(['duty', 'list', '--dot', 'Nova', '--json'])).out);
  assert.deepEqual(filtered.map((d) => d.id), [d1.id]);

  const reassigned = JSON.parse((await call(['duty', 'update', d2.id, '--dot', created.id, '--json'])).out);
  assert.equal(reassigned.dot_id, created.id);
  const detached = JSON.parse((await call(['duty', 'update', d2.id, '--no-dot', '--json'])).out);
  assert.equal(detached.dot_id, null);

  // dot show human activity view and JSON
  const spawn = fakeDetachedSpawn();
  await call(['dot', 'say', 'Nova', 'Status update?'], 0, { spawn });
  assert.equal(spawn.calls.length, 1);

  const shownHuman = (await call(['dot', 'show', 'Nova'])).out;
  for (const phrase of ['Nova', 'Brief: 08:30', 'allow: read logs', 'Logs', 'Status update?']) {
    assert.ok(shownHuman.includes(phrase), phrase);
  }
  const shownJson = JSON.parse((await call(['dot', 'show', created.id, '--json'])).out);
  assert.equal(shownJson.responsibilities.length, 1);
  assert.equal(shownJson.messages.length, 1);

  // dot update + --no-brief + --no-persona + --no-size + --no-rules
  const updated = JSON.parse((await call([
    'dot', 'update', 'Nova', '--name', 'Nova2', '--mode', 'read', '--no-brief', '--no-persona', '--no-size', '--no-rules', '--json',
  ])).out);
  assert.equal(updated.name, 'Nova2');
  assert.equal(updated.mode, 'read');
  assert.equal(updated.brief_at, null);
  assert.equal(updated.persona, null);
  assert.equal(updated.size, null);
  assert.equal(updated.rules, '');

  // Validation errors
  assert.match((await call(['dot', 'add', 'Bad', '--persona', 'nobody'], 1)).err, /dot persona 'nobody'/);
  assert.match((await call(['dot', 'add', 'BadTime', '--brief-at', '25:00'], 2)).err, /HH:MM/);
  assert.match((await call(['dot', 'update', 'Nova2'], 2)).err, /dot update needs at least one/);
  assert.match((await call(['dot', 'update', 'Nova2', '--brief-at', '09:00', '--no-brief'], 2)).err, /cannot be combined/);
});

test('dot CLI list and show expose the latest finished home status, pause time and message cursor', async () => {
  const f = fixture();
  const dot = f.db.createDot({ name: 'Alpha' }, at);
  const call = async (args) => {
    const stdout = sink(); const stderr = sink();
    assert.equal(await runCli(['dot', ...args, '--json'], { cwd: f.root, store: f.db, stdout, stderr }), 0, stderr.text());
    return JSON.parse(stdout.text());
  };
  const empty = (await call(['list']))[0];
  assert.deepEqual([empty.status, empty.status_at, empty.paused_at, empty.last_message_id], [null, null, null, null]);
  const first = f.db.startRun({ kind: 'duty', dutyId: dot.home_duty_id, name: 'Queue', logDir: '/tmp/home-first', startedAt: at });
  f.db.finishRun(first, { status: 'ok', summary: 'Earlier result', nextCheckAt: at , endedAt: at });
  const finishedAt = '2026-12-03T11:00:00.000Z';
  const latest = f.db.startRun({ kind: 'duty', dutyId: dot.home_duty_id, name: 'Queue', logDir: '/tmp/home-latest', startedAt: finishedAt });
  f.db.finishRun(latest, { status: 'ok', summary: `  ${'Summary '.repeat(30)}\ncomplete  `, nextCheckAt: at , endedAt: finishedAt });
  f.db.startRun({ kind: 'duty', dutyId: dot.home_duty_id, name: 'Queue', logDir: '/tmp/home-running', startedAt: '2026-12-03T12:00:00.000Z' });
  const message = f.db.addDutyMessage(dot.home_duty_id, 'out', 'message', 'Ready', finishedAt);
  const expected = { status: `${'Summary '.repeat(30)} complete`.slice(0, 200), status_at: finishedAt, paused_at: null, last_message_id: message.id };
  for (const view of [(await call(['list']))[0], await call(['show', 'Alpha'])]) {
    assert.deepEqual({ status: view.status, status_at: view.status_at, paused_at: view.paused_at, last_message_id: view.last_message_id }, expected);
    assert.equal(view.status.length, 200);
    assert.ok(!view.status.includes('\n'));
  }
  f.db.close();
});

test('home prompts list other dots with status and lookup rules only when another dot exists', async () => {
  const f = fixture();
  const alpha = f.db.createDot({ name: 'Alpha' }, at);
  const home = f.db.getDuty(alpha.home_duty_id);
  const alone = buildDutyPrompt(f.config, home, { dot: alpha, otherDots: f.db.listDots() });
  assert.ok(!alone.includes('# Other dots'));
  const beta = f.db.createDot({ name: 'Beta' }, at);
  const betaRun = f.db.startRun({ kind: 'duty', dutyId: beta.home_duty_id, name: 'Queue', logDir: '/tmp/beta-home', startedAt: at });
  f.db.finishRun(betaRun, { status: 'ok', summary: 'Checked the queue', nextCheckAt: at , endedAt: at });
  f.db.createDot({ name: 'Gamma' }, at);
  const peers = f.db.listDots();
  const prompt = buildDutyPrompt(f.config, home, { dot: alpha, otherDots: peers });
  assert.match(prompt, /# Other dots\n\n- Beta: Checked the queue\n- Gamma: no recent activity/);
  f.db.setDotPaused(beta.id, true, at);
  const withPausedPeer = buildDutyPrompt(f.config, home, { dot: alpha, otherDots: f.db.listDots() });
  assert.match(withPausedPeer, /- Beta \[paused\]: Checked the queue/);
  f.db.setDotPaused(beta.id, false, at);
  assert.ok(!prompt.includes('- Alpha:'));
  for (const phrase of ['conversations are separate', 'not in your context', "only when the user's request needs it",
    'crewboss dot show <name>', 'crewboss dot messages <name> --limit 20',
    'crewboss dot say <name> "<text>" --author "<your name>"', "Never copy another dot's conversation into yours."]) {
    assert.ok(prompt.includes(phrase), phrase);
  }
  const responsibility = f.db.createDuty({ title: 'Queue', goal: 'Check the queue', dot_id: alpha.id }, at);
  const responsibilityPrompt = buildDutyPrompt(f.config, responsibility, { dot: alpha, otherDots: peers });
  assert.ok(!responsibilityPrompt.includes('# Other dots'));
  const crowded = Array.from({ length: 14 }, (_, i) => ({ id: `other-${i}`, name: `Peer ${String(i).padStart(2, '0')}`,
    status: 'Long update '.repeat(30) }));
  const directory = buildDutyPrompt(f.config, home, { dot: alpha, otherDots: crowded }).split('# Other dots\n\n')[1].split('\n\n')[0];
  const lines = directory.split('\n');
  assert.equal(lines.length, 12);
  assert.ok(lines.every((line) => line.length <= 160));
  const launch = fakeLaunch({ answer: dotResponse() });
  assert.equal(await runDuty(f.config, home, { store: f.db, clock, launch, stdout: sink() }), 0);
  assert.match(launch.calls[0].prompt, /# Other dots/);
  assert.match(launch.calls[0].prompt, /- Beta: Checked the queue/);
  f.db.close();
});

test('dot API list and show expose home status, pause time and message cursor', () => {
  const f = fixture();
  const dot = f.db.createDot({ name: 'Alpha' }, at);
  const routes = makeRoutes({ config: f.config, store: f.db });
  const get = (url) => {
    const route = routes.find(([method, pattern]) => method === 'GET' && pattern.test(url));
    return route[2](route[1].exec(url).slice(1), new URLSearchParams(), {}, {});
  };
  assert.deepEqual([get('/api/dots')[0].status, get(`/api/dots/${dot.id}`).paused_at,
    get(`/api/dots/${dot.id}`).last_message_id], [null, null, null]);
  const run = f.db.startRun({ kind: 'duty', dutyId: dot.home_duty_id, name: 'Queue', logDir: '/tmp/home', startedAt: at });
  f.db.finishRun(run, { status: 'ok', summary: 'Queue checked', nextCheckAt: at , endedAt: at });
  const message = f.db.addDutyMessage(dot.home_duty_id, 'out', 'message', 'Ready', at);
  for (const view of [get('/api/dots')[0], get(`/api/dots/${dot.id}`)]) {
    assert.deepEqual([view.status, view.status_at, view.paused_at, view.last_message_id], ['Queue checked', at, null, message.id]);
  }
  f.db.close();
});

test('MCP dot list and show expose home status, pause time and message cursor', async () => {
  const f = fixture();
  const dot = f.db.createDot({ name: 'Alpha' }, at);
  const run = f.db.startRun({ kind: 'duty', dutyId: dot.home_duty_id, name: 'Queue', logDir: '/tmp/home', startedAt: at });
  f.db.finishRun(run, { status: 'ok', summary: 'Queue checked', nextCheckAt: at , endedAt: at });
  const message = f.db.addDutyMessage(dot.home_duty_id, 'out', 'message', 'Ready', at);
  f.db.close();
  const stdin = new PassThrough(); const stdout = sink();
  const done = startMcpServer(f.config, { stdin, stdout, stderr: sink() });
  for (const [id, name, args] of [[1, 'dot_list', {}], [2, 'dot_show', { id: 'Alpha' }]]) {
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })}\n`);
  }
  stdin.end();
  await done;
  const responses = stdout.text().trim().split('\n').map(JSON.parse);
  for (const view of [responses[0].result.structuredContent.items[0], responses[1].result.structuredContent]) {
    assert.deepEqual([view.status, view.status_at, view.paused_at, view.last_message_id], ['Queue checked', at, null, message.id]);
  }
});

test('MCP dot tools and duty dot parameter work end to end', async () => {
  const f = fixture(); f.db.close();
  const spawn = fakeDetachedSpawn();
  const stdin = new PassThrough(); const stdout = sink();
  const done = startMcpServer(f.config, { stdin, stdout, stderr: sink(), spawn });
  const send = (id, name, args = {}) => stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })}\n`);

  send(1, 'dot_add', { name: 'Nova', persona: 'dev', brief_at: '09:00', rules: 'allow: local' });
  send(2, 'dot_list', {});
  send(3, 'duty_add', { goal: 'Check deploys', title: 'Deploys', dot: 'Nova' });
  send(4, 'duty_list', { dot: 'Nova' });
  send(5, 'dot_say', { id: 'Nova', text: 'Hi Nova' });
  send(6, 'dot_show', { id: 'Nova' });
  send(7, 'dot_update', { id: 'Nova', brief_at: null, rules: 'ask: external' });
  send(8, 'dot_remove', { id: 'Nova' });
  send(9, 'dot_remove', { id: 'Nova', with_duties: true });
  stdin.end();
  await done;

  const responses = stdout.text().trim().split('\n').map(JSON.parse);
  const dot = responses[0].result.structuredContent;
  assert.equal(dot.name, 'Nova');
  assert.equal(responses[1].result.structuredContent.items.length, 1);
  const duty = responses[2].result.structuredContent;
  assert.equal(duty.dot_id, dot.id);
  assert.deepEqual(responses[3].result.structuredContent.items.map((d) => d.id), [duty.id]);
  assert.equal(responses[4].result.structuredContent.text, 'Hi Nova');
  assert.equal(spawn.calls.length, 1);
  assert.deepEqual(spawn.calls[0].args.slice(-3), ['duty', 'run', dot.home_duty_id]);
  assert.equal(responses[5].result.structuredContent.responsibilities.length, 1);
  assert.equal(responses[5].result.structuredContent.messages.length, 1);
  assert.equal(responses[6].result.structuredContent.brief_at, null);
  assert.equal(responses[6].result.structuredContent.rules, 'ask: external');
  assert.equal(responses[7].result.isError, true);
  assert.match(responses[7].result.structuredContent.error, /active responsibility/);
  assert.equal(responses[8].result.structuredContent.removed, true);
});

test('HTTP API /api/dots and /api/duties dot routes enforce auth, origin, content-type, and spawn on dot messages', async (t) => {
  const f = fixture(); f.db.close();
  const spawned = [];
  const srv = await startServer(f.config, {
    host: '127.0.0.1', port: 0, publicUrl: 'http://api.example.test:4317', token: 'secret-tok',
    spawnDuty: (_, id, dryRun) => { spawned.push({ id, dryRun }); return 7171; },
    stderr: sink(),
  });
  t.after(() => srv.close());
  const host = { Host: 'api.example.test:4317' };

  // Auth, Origin, Content-Type enforcement
  assert.equal((await httpRequest(srv, 'GET', '/api/dots', { auth: 'none', headers: host })).status, 401);
  assert.equal((await httpRequest(srv, 'POST', '/api/dots', { headers: { ...host, Origin: 'http://evil.example' }, body: { name: 'X' } })).status, 403);
  assert.equal((await httpRequest(srv, 'POST', '/api/dots', { headers: host, body: '{"name":"X"}', contentType: 'text/plain' })).status, 415);

  // Create dot
  const created = await httpRequest(srv, 'POST', '/api/dots', {
    headers: host, body: { name: 'Nova', persona: 'dev', brief_at: '08:00', rules: 'allow: local' },
  });
  assert.equal(created.status, 201);
  const dot = created.json;
  assert.equal(dot.name, 'Nova');

  // Duplicate name -> 409; invalid brief_at -> 400
  assert.equal((await httpRequest(srv, 'POST', '/api/dots', { headers: host, body: { name: 'Nova' } })).status, 409);
  assert.equal((await httpRequest(srv, 'POST', '/api/dots', { headers: host, body: { name: 'Bad', brief_at: '99:99' } })).status, 400);

  // List dots
  const list = await httpRequest(srv, 'GET', '/api/dots', { headers: host });
  assert.equal(list.status, 200);
  assert.equal(list.json.length, 1);

  // Create duty attached to dot and filter /api/duties?dot=Nova
  const dRes = await httpRequest(srv, 'POST', '/api/duties', { headers: host, body: { goal: 'Check API', dot: 'Nova' } });
  assert.equal(dRes.status, 201);
  assert.equal(dRes.json.dot_id, dot.id);
  const dList = await httpRequest(srv, 'GET', '/api/duties?dot=Nova', { headers: host });
  assert.equal(dList.status, 200);
  assert.deepEqual(dList.json.map((d) => d.id), [dRes.json.id]);

  // Send message to dot -> 201 and spawns detached duty run
  const msg = await httpRequest(srv, 'POST', `/api/dots/${dot.id}/messages`, { headers: host, body: { text: 'Hello API' } });
  assert.equal(msg.status, 201);
  assert.equal(msg.json.text, 'Hello API');
  assert.deepEqual(spawned, [{ id: dot.home_duty_id, dryRun: false }]);

  const msgs = await httpRequest(srv, 'GET', `/api/dots/${dot.id}/messages`, { headers: host });
  assert.equal(msgs.status, 200);
  assert.equal(msgs.json.length, 1);

  // GET /api/dots/:id activity view
  const shown = await httpRequest(srv, 'GET', `/api/dots/${dot.id}`, { headers: host });
  assert.equal(shown.status, 200);
  assert.equal(shown.json.responsibilities.length, 1);
  assert.equal(shown.json.messages.length, 1);

  // PATCH /api/dots/:id
  const patched = await httpRequest(srv, 'PATCH', `/api/dots/${dot.id}`, {
    headers: host, body: { brief_at: null, rules: 'block: delete' },
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.json.brief_at, null);
  assert.equal(patched.json.rules, 'block: delete');

  // DELETE /api/dots/:id refused with 409 while active responsibility exists, allowed with with_duties=true
  assert.equal((await httpRequest(srv, 'DELETE', `/api/dots/${dot.id}`, { headers: host, body: {} })).status, 409);
  const del = await httpRequest(srv, 'DELETE', `/api/dots/${dot.id}?with_duties=true`, { headers: host, body: {} });
  assert.equal(del.status, 200);
  assert.equal(del.json.removed, true);
  assert.equal((await httpRequest(srv, 'GET', `/api/dots/${dot.id}`, { headers: host })).status, 404);
});

test('migration 20 adds nullable paused_at to existing and new dots', () => {
  const db = new DatabaseSync(path.join(tmpDir(), 'dot-paused-at.db'));
  db.exec('PRAGMA foreign_keys = ON');
  assert.equal(migrate(db, MIGRATIONS.slice(0, 19)), 19);
  db.prepare("INSERT INTO dots (id, name, created_at, updated_at) VALUES ('old-dot', 'Helper', ?, ?)").run(at, at);
  assert.equal(migrate(db, MIGRATIONS.slice(0, 20)), 20);
  const dotColumns = db.prepare('PRAGMA table_info(dots)').all();
  assert.deepEqual(dotColumns.filter((column) => column.name === 'paused_at').map((column) => column.notnull), [0]);
  assert.equal(dotColumns.some((column) => column.name === 'status'), false);
  assert.equal(db.prepare("SELECT paused_at FROM dots WHERE id = 'old-dot'").get().paused_at, null);
  db.prepare("INSERT INTO dots (id, name, created_at, updated_at) VALUES ('new-dot', 'Other', ?, ?)").run(at, at);
  assert.equal(db.prepare("SELECT paused_at FROM dots WHERE id = 'new-dot'").get().paused_at, null);
  db.prepare("UPDATE dots SET paused_at = ? WHERE id = 'old-dot'").run(at);
  assert.equal(db.prepare("SELECT paused_at FROM dots WHERE id = 'old-dot'").get().paused_at, at);
  assert.equal(migrate(db, MIGRATIONS.slice(0, 20)), 20);
  db.close();
});

test('dot CLI pause and resume show pause time by name or ID without changing duty status', async () => {
  const f = fixture();
  const dot = f.db.createDot({ name: 'Helper' }, at);
  const duty = f.db.createDuty({ title: 'Review', goal: 'Review notes', dot_id: dot.id }, at);
  const run = f.db.startRun({ kind: 'duty', dutyId: dot.home_duty_id, name: 'Queue', logDir: '/tmp/home-cli-pause', startedAt: at });
  f.db.finishRun(run, { status: 'ok', summary: 'Queue checked', nextCheckAt: at , endedAt: at });
  f.db.setDutyStatus(duty.id, 'paused', at);
  const call = async (args) => {
    const stdout = sink(); const stderr = sink();
    assert.equal(await runCli(['dot', ...args], { cwd: f.root, store: f.db, stdout, stderr, now: clock }), 0, stderr.text());
    return stdout.text();
  };
  const paused = JSON.parse(await call(['pause', 'Helper', '--json']));
  assert.deepEqual([paused.status, paused.paused_at], ['Queue checked', at]);
  assert.match(await call(['list']), /Helper .*paused since 2026-12-03T10:00:00.000Z/);
  assert.match(await call(['show', dot.id]), /paused since 2026-12-03T10:00:00.000Z/);
  for (const view of [JSON.parse(await call(['list', '--json']))[0], JSON.parse(await call(['show', 'Helper', '--json']))]) {
    assert.deepEqual([view.status, view.paused_at], ['Queue checked', at]);
  }
  assert.deepEqual([f.db.getDuty(duty.id).status, f.db.getDuty(dot.home_duty_id).status], ['paused', 'active']);
  const resumed = JSON.parse(await call(['resume', dot.id, '--json']));
  assert.deepEqual([resumed.status, resumed.paused_at], ['Queue checked', null]);
  assert.doesNotMatch(await call(['show', dot.id]), /paused since/);
  assert.equal(f.db.getDuty(duty.id).status, 'paused');
  f.db.close();
});

test('paused dot retains messages and wakes while tick skips rounds, briefs and watches until resume', async () => {
  const f = fixture();
  const dot = f.db.createDot({ name: 'Helper', brief_at: '00:00' }, at);
  const active = f.db.createDuty({ title: 'Active work', goal: 'Review queue', dot_id: dot.id }, at);
  const paused = f.db.createDuty({ title: 'Held work', goal: 'Review later', dot_id: dot.id }, at);
  f.db.setDutyStatus(paused.id, 'paused', at);
  const watch = f.db.createWatch({ dot_id: dot.id, name: 'Queue', command: 'printf stable' }, at);
  f.db.setDotPaused(dot.id, true, at);
  const saySpawn = fakeDetachedSpawn();
  sayToDuty(f.config, f.db, dot.home_duty_id, 'First request', { now: at, spawn: saySpawn });
  sayToDuty(f.config, f.db, dot.home_duty_id, 'Second request', { now: at, spawn: saySpawn });
  sayToDuty(f.config, f.db, active.id, 'Duty request', { now: at, spawn: saySpawn });
  sayToDuty(f.config, f.db, paused.id, 'Held request', { now: at, spawn: saySpawn });
  assert.equal(saySpawn.calls.length, 0);
  assert.equal(deliverToDuty(f.db, { notify: `duty:${dot.home_duty_id}` }, 'agent finished').delivered, true);
  assert.equal(deliverToDuty(f.db, { notify: `duty:${dot.home_duty_id}` }, 'agent blocked').delivered, true);
  assert.equal(deliverToDuty(f.db, { notify: `duty:${active.id}` }, 'agent failed').delivered, true);
  f.db.wakeDuty(dot.home_duty_id, null, at);
  f.db.wakeDuty(active.id, null, at);
  const tickSpawn = fakeDetachedSpawn();
  const launch = fakeLaunch({ answer: answerWith({ summary: 'Reviewed queue', status: 'active', next_check_in_minutes: 60 }) });
  const tickOptions = { store: f.db, clock, spawn: tickSpawn, launch, stdout: sink(), stderr: sink() };
  assert.equal(await tick(f.config, tickOptions), 0);
  assert.equal(tickSpawn.calls.length, 0);
  assert.equal(launch.calls.length, 0);
  assert.equal(f.db.getWatch(watch.id).last_run_at, null);
  assert.equal(f.db.getDot(dot.id).last_brief_on, null);
  assert.equal(f.db.unreadDutyMessages(dot.home_duty_id).length, 2);
  assert.deepEqual(f.db.getDuty(dot.home_duty_id).wake_reasons, ['agent finished', 'agent blocked']);
  assert.deepEqual(f.db.getDuty(active.id).wake_reasons, ['Duty request', 'agent failed']);
  assert.equal(f.db.getDuty(paused.id).status, 'paused');

  f.db.setDotPaused(dot.id, false, at);
  assert.equal(await tick(f.config, tickOptions), 0);
  assert.equal(tickSpawn.calls.length, 1);
  assert.equal(launch.calls.length, 1);
  assert.match(launch.calls[0].prompt, /agent failed/);
  assert.match(launch.calls[0].prompt, /Duty request/);
  assert.ok(f.db.getWatch(watch.id).last_run_at);
  assert.equal(f.db.listRuns({ kind: 'duty', dutyId: paused.id }).length, 0);
  assert.equal(f.db.getDuty(paused.id).status, 'paused');

  const homeLaunch = fakeLaunch({ answer: dotResponse({ next_check_in_minutes: 180 }) });
  assert.equal(await runDuty(f.config, f.db.getDuty(dot.home_duty_id), { store: f.db, clock, launch: homeLaunch, stdout: sink() }), 0);
  assert.equal(homeLaunch.calls.length, 1);
  for (const text of ['First request', 'Second request', 'agent finished', 'agent blocked']) {
    assert.ok(homeLaunch.calls[0].prompt.includes(text), text);
  }
  assert.doesNotMatch(homeLaunch.calls[0].prompt, /# Daily brief/);
  assert.deepEqual(f.db.getDuty(dot.home_duty_id).wake_reasons, []);
  assert.equal(f.db.unreadDutyMessages(dot.home_duty_id).length, 0);
  assert.equal(await tick(f.config, tickOptions), 0);
  assert.equal(tickSpawn.calls.length, 2);
  assert.equal(launch.calls.length, 1);
  const briefLaunch = fakeLaunch({ answer: dotResponse() });
  assert.equal(await runDuty(f.config, f.db.getDuty(dot.home_duty_id), { store: f.db, clock, launch: briefLaunch, stdout: sink() }), 0);
  assert.match(briefLaunch.calls[0].prompt, /# Daily brief/);
  assert.doesNotMatch(briefLaunch.calls[0].prompt, /agent finished|agent blocked/);
  assert.equal(f.db.getDot(dot.id).last_brief_on, '2026-12-03');
  assert.equal(await tick(f.config, tickOptions), 0);
  assert.equal(tickSpawn.calls.length, 2);
  f.db.close();
});

test('a queued dot round skips after pause while an already running round can finish', async () => {
  const f = fixture();
  const dot = f.db.createDot({ name: 'Helper' }, at);
  const duty = f.db.createDuty({ title: 'Review', goal: 'Review queue', dot_id: dot.id }, at);
  f.db.wakeDuty(duty.id, 'queued work', at);
  f.db.setDotPaused(dot.id, true, at);
  const skippedLaunch = fakeLaunch({ answer: dotResponse() });
  assert.equal(await runDuty(f.config, duty, { store: f.db, clock, launch: skippedLaunch, stdout: sink() }), 0);
  assert.equal(skippedLaunch.calls.length, 0);
  assert.deepEqual(f.db.getDuty(duty.id).wake_reasons, ['queued work']);
  f.db.setDotPaused(dot.id, false, at);
  const runningLaunch = async (_candidate, _prompt, dir) => {
    f.db.setDotPaused(dot.id, true, at);
    fs.writeFileSync(path.join(dir, 'answer.md'), answerWith({ summary: 'Finished current work', status: 'active', next_check_in_minutes: 60 }));
    return { returncode: 0, duration: 1 };
  };
  assert.equal(await runDuty(f.config, f.db.getDuty(duty.id), { store: f.db, clock, launch: runningLaunch, stdout: sink() }), 0);
  assert.equal(f.db.listRuns({ kind: 'duty', dutyId: duty.id })[0].summary, 'Finished current work');
  assert.equal(f.db.getDot(dot.id).paused_at, at);
  f.db.close();
});

test('dot HTTP pause and resume routes keep messages and return 404 for missing dots', () => {
  const f = fixture();
  const dot = f.db.createDot({ name: 'Helper' }, at);
  const run = f.db.startRun({ kind: 'duty', dutyId: dot.home_duty_id, name: 'Queue', logDir: '/tmp/home-http', startedAt: at });
  f.db.finishRun(run, { status: 'ok', summary: 'Queue checked', nextCheckAt: at , endedAt: at });
  const spawned = [];
  const routes = makeRoutes({ config: f.config, store: f.db, spawnDuty: (_, id) => { spawned.push(id); return 1; } });
  const call = (method, url, body = {}) => {
    const route = routes.find(([m, pattern]) => m === method && pattern.test(url));
    assert.ok(route);
    return route[2](route[1].exec(url).slice(1), new URLSearchParams(), body, {});
  };
  const paused = call('POST', `/api/dots/${dot.id}/pause`);
  assert.equal(paused.status, 'Queue checked');
  assert.match(paused.paused_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.equal(call('POST', `/api/dots/${dot.id}/messages`, { text: 'Keep this' })[1].text, 'Keep this');
  assert.deepEqual(spawned, []);
  assert.deepEqual([call('GET', `/api/dots/${dot.id}`).status, call('GET', '/api/dots')[0].paused_at], ['Queue checked', paused.paused_at]);
  const resumed = call('POST', `/api/dots/${dot.id}/resume`);
  assert.deepEqual([resumed.status, resumed.paused_at], ['Queue checked', null]);
  assert.equal(call('GET', `/api/dots/${dot.id}/messages`)[0].text, 'Keep this');
  assert.throws(() => call('POST', '/api/dots/missing/pause'), (err) => err.status === 404);
  assert.throws(() => call('POST', '/api/dots/missing/resume'), (err) => err.status === 404);
  f.db.close();
});

test('MCP dot pause and resume tools preserve home status and update pause time', async () => {
  const f = fixture();
  const dot = f.db.createDot({ name: 'Helper' }, at);
  const run = f.db.startRun({ kind: 'duty', dutyId: dot.home_duty_id, name: 'Queue', logDir: '/tmp/home-mcp', startedAt: at });
  f.db.finishRun(run, { status: 'ok', summary: 'Queue checked', nextCheckAt: at , endedAt: at });
  const stdin = new PassThrough(); const stdout = sink();
  const done = startMcpServer(f.config, { stdin, stdout, stderr: sink(), store: f.db });
  for (const [id, name, args] of [[1, 'dot_pause', { id: 'Helper' }], [2, 'dot_show', { id: dot.id }],
    [3, 'dot_resume', { id: dot.id }]]) {
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })}\n`);
  }
  stdin.end(); await done;
  const responses = stdout.text().trim().split('\n').map(JSON.parse);
  const pausedAt = responses[0].result.structuredContent.paused_at;
  assert.match(pausedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.deepEqual(responses.map((r) => [r.result.structuredContent.status, r.result.structuredContent.paused_at]),
    [['Queue checked', pausedAt], ['Queue checked', pausedAt], ['Queue checked', null]]);
  assert.equal(f.db.getDot(dot.id).paused_at, null);
  f.db.close();
});
