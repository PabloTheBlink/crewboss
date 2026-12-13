import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';

import { startChannelDelivery } from '../src/channels.js';
import { loadConfig } from '../src/config.js';
import { startServer } from '../src/server.js';
import { superviseServices } from '../src/services.js';
import { MIGRATIONS, Store, openStore, storePath } from '../src/store.js';
import { fakeHttpServer, makeWorkspace, sink } from './helpers.js';

const at = '2026-12-13T10:00:00.000Z';
const flush = () => new Promise((resolve) => setImmediate(resolve));
function timers() {
  const intervals = [];
  const timeouts = [];
  return { intervals, timeouts, setInterval(fn, ms) { const item = { fn, ms, unref() {} }; intervals.push(item); return item; },
    clearInterval(item) { intervals.splice(intervals.indexOf(item), 1); },
    setTimeout(fn, ms) { const item = { fn, ms, unref() {} }; timeouts.push(item); return item; },
    clearTimeout(item) { const index = timeouts.indexOf(item); if (index >= 0) timeouts.splice(index, 1); } };
}
function child(onWrite = () => {}) {
  const proc = new EventEmitter();
  proc.stdout = new PassThrough();
  proc.out = [];
  proc.stdin = { writable: true, write(line) {
    const value = JSON.parse(line);
    proc.out.push(value);
    onWrite(value, (reply) => proc.stdout.write(`${JSON.stringify(reply)}\n`));
  } };
  proc.kill = (signal) => { proc.signal = signal; queueMicrotask(() => proc.emit('exit', 0)); };
  proc.receive = (value) => proc.stdout.write(`${JSON.stringify(value)}\n`);
  return proc;
}
function fixture(names = ['alpha-one']) {
  const ws = makeWorkspace();
  const config = loadConfig(ws.configPath);
  config.channels = names.map((name) => ({ name, command: ['node', 'channel.mjs'], modDir: ws.root }));
  const store = openStore(ws.root);
  const timer = timers();
  let now = Date.parse(at);
  let triggers = 0;
  const ctx = { config, store, env: {}, stderr: sink(), clock: () => now,
    spawnTeam: () => 1, triggerScheduler: () => { triggers++; } };
  const manager = startChannelDelivery(ctx, { timers: timer, clock: () => now, stderr: sink() });
  return { ...ws, config, store, timer, ctx, manager, advance: (ms) => { now += ms; }, triggers: () => triggers,
    close: async () => { await manager.stop(); store.close(); } };
}

test('mod channels validate manifest, activation, names, and removed top-level key', () => {
  const ws = makeWorkspace();
  const dir = path.join(ws.root, '.crewboss/mods/alpha');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'channel.mjs'), '');
  const manifest = { name: 'alpha', channels: [{ name: 'one', command: ['node', './channel.mjs'] }] };
  const configData = JSON.parse(fs.readFileSync(ws.configPath, 'utf8'));
  const save = (m, selection = ['one']) => {
    fs.writeFileSync(path.join(dir, 'crewboss-mod.json'), JSON.stringify(m));
    fs.writeFileSync(ws.configPath, JSON.stringify({ ...configData, mods: { alpha: { channels: selection } } }));
  };
  save(manifest);
  assert.equal(loadConfig(ws.configPath).channels[0].name, 'alpha-one');
  assert.equal(loadConfig(ws.configPath).channels[0].command[1], path.join(dir, 'channel.mjs'));
  save(manifest, ['missing']);
  assert.throws(() => loadConfig(ws.configPath), /unknown channel/);
  save(manifest, ['one', 'one']);
  assert.throws(() => loadConfig(ws.configPath), /channels must be a list of unique/);
  save(manifest, null);
  assert.throws(() => loadConfig(ws.configPath), /channels must be a list/);
  save({ ...manifest, channels: null });
  assert.throws(() => loadConfig(ws.configPath), /channels must be a list/);
  for (const channels of [[manifest.channels[0], manifest.channels[0]], [{ name: 'Bad', command: ['node'] }],
    [{ name: 'one', command: [] }], [{ name: 'one', command: ['./escape.mjs'] }], [{ name: 'one', command: ['node'], extra: true }]]) {
    save({ ...manifest, channels });
    assert.throws(() => loadConfig(ws.configPath));
  }
  fs.writeFileSync(ws.configPath, JSON.stringify({ ...configData, channel: null }));
  assert.throws(() => loadConfig(ws.configPath), /unknown config keys: channel/);
  const dirA = path.join(ws.root, '.crewboss/mods/a');
  const dirAB = path.join(ws.root, '.crewboss/mods/a-b');
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirAB, { recursive: true });
  fs.writeFileSync(path.join(dirA, 'crewboss-mod.json'), JSON.stringify({ name: 'a', channels: [{ name: 'b-c', command: ['node'] }] }));
  fs.writeFileSync(path.join(dirAB, 'crewboss-mod.json'), JSON.stringify({ name: 'a-b', channels: [{ name: 'c', command: ['node'] }] }));
  fs.writeFileSync(ws.configPath, JSON.stringify({ ...configData, mods: { a: { channels: ['b-c'] }, 'a-b': { channels: ['c'] } } }));
  assert.throws(() => loadConfig(ws.configPath), /channel name clash: a-b-c/);
});

test('channel supervision uses the service lifecycle with pipes, environment, restart, and shutdown', async () => {
  const f = fixture();
  const jobs = [];
  const timer = timers();
  const supervisor = superviseServices(f.config, { timers: timer, clock: () => 0, stderr: sink(),
    spawn: (cmd, args, options) => { const proc = child(); jobs.push({ cmd, args, options, proc }); return proc; },
    onChannelStart: () => () => {} });
  assert.deepEqual(jobs[0].options.stdio.slice(0, 2), ['pipe', 'pipe']);
  assert.equal(typeof jobs[0].options.stdio[2], 'number');
  assert.equal(jobs[0].options.env.CREWBOSS_CHANNEL, 'alpha-one');
  assert.equal(jobs[0].options.env.CREWBOSS_CONFIG, f.config.path);
  assert.equal(jobs[0].options.env.CREWBOSS_MOD_DIR, f.config.channels[0].modDir);
  assert.equal(jobs[0].options.cwd, f.config.root);
  assert.equal(fs.existsSync(path.join(f.config.logsDir, 'channels/alpha-one.log')), true);
  jobs[0].proc.emit('exit', 1);
  assert.equal(timer.timeouts[0].ms, 10_000);
  timer.timeouts.shift().fn();
  assert.equal(jobs.length, 2);
  await supervisor.reconcile({ ...f.config, channels: [] });
  assert.equal(jobs[1].proc.signal, 'SIGTERM');
  await supervisor.reconcile(f.config);
  assert.equal(jobs.length, 3);
  await supervisor.stop();
  assert.equal(jobs[2].proc.signal, 'SIGTERM');
  await f.close();
});

test('serve starts an activated channel and its two-second loop delivers stored messages', async () => {
  const ws = makeWorkspace({ mods: { alpha: { channels: ['one'] } } });
  const dir = path.join(ws.root, '.crewboss/mods/alpha');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'channel.mjs'), '');
  fs.writeFileSync(path.join(dir, 'crewboss-mod.json'), JSON.stringify({ name: 'alpha', channels: [
    { name: 'one', command: ['node', './channel.mjs'] },
  ] }));
  const config = loadConfig(ws.configPath);
  const store = openStore(ws.root);
  const channelTimers = timers();
  const proc = child((value, reply) => {
    if (value.type === 'send') reply({ type: 'sent', id: value.id, ref: 'external' });
  });
  const server = await startServer(config, { store, createServer: fakeHttpServer,
    schedulerOptions: { pass: async () => 0, timers: timers() },
    channelOptions: { timers: channelTimers, clock: () => Date.parse(at) },
    serviceOptions: { spawn: () => proc, timers: timers() }, stderr: sink() });
  const team = store.createTeam({ name: 'Ops' }, at);
  const message = store.deliver('team', team.id, { direction: 'out', text: 'Ready', at });
  assert.equal(channelTimers.intervals[0].ms, 2_000);
  channelTimers.intervals[0].fn();
  await flush();
  assert.equal(store.ownerForRef('alpha-one', 'external').owner_id, team.id);
  assert.equal(proc.out.find((v) => v.type === 'send').message.message_id, message.id);
  await server.close();
  store.close();
});

test('send, error, retry backoff, and two channel deliveries are independent', async () => {
  const f = fixture(['alpha-one', 'beta-two']);
  await flush();
  let fail = true;
  const a = child((value, reply) => {
    if (value.type === 'send') reply(fail ? { type: 'error', id: value.id, error: 'offline' }
      : { type: 'sent', id: value.id, ref: 'a-1' });
  });
  const b = child((value, reply) => { if (value.type === 'send') reply({ type: 'sent', id: value.id, ref: 'b-1' }); });
  f.manager.attach(f.config.channels[0], a);
  f.manager.attach(f.config.channels[1], b);
  const team = f.store.createTeam({ name: 'Ops' }, at);
  const message = f.store.deliver('team', team.id, { direction: 'out', text: 'Ready', at });
  await f.manager.pass();
  await flush();
  assert.equal(f.store.ownerForRef('beta-two', 'b-1').owner_id, team.id);
  assert.equal(f.store.ownerForRef('alpha-one', 'b-1'), null);
  const failed1 = f.store.db.prepare('SELECT attempts, last_error, delivered_at FROM message_deliveries WHERE message_id = ? AND channel = ?').get(message.id, 'alpha-one');
  assert.deepEqual({ ...failed1 }, { attempts: 1, last_error: 'offline', delivered_at: null });
  await f.manager.pass();
  await flush();
  assert.equal(a.out.filter((v) => v.type === 'send').length, 1);
  f.advance(2_000);
  await f.manager.pass();
  await flush();
  assert.equal(a.out.filter((v) => v.type === 'send').length, 2);
  const failed2 = f.store.db.prepare('SELECT attempts, last_error FROM message_deliveries WHERE message_id = ? AND channel = ?').get(message.id, 'alpha-one');
  assert.deepEqual({ ...failed2 }, { attempts: 2, last_error: 'offline' });
  fail = false;
  f.advance(2_000);
  await f.manager.pass();
  await flush();
  assert.equal(a.out.filter((v) => v.type === 'send').length, 2);
  f.advance(2_000);
  await f.manager.pass();
  await flush();
  assert.equal(f.store.ownerForRef('alpha-one', 'a-1').owner_id, team.id);
  const delivered = f.store.db.prepare('SELECT attempts, last_error, delivered_at FROM message_deliveries WHERE message_id = ? AND channel = ?').get(message.id, 'alpha-one');
  assert.equal(delivered.attempts, 3);
  assert.equal(delivered.last_error, null);
  assert.ok(delivered.delivered_at);
  assert.equal(b.out.filter((v) => v.type === 'send').length, 1);
  await f.close();
});

test('a down channel accumulates pending messages and a timed-out send records an error for retry', async () => {
  const f = fixture(['alpha-one', 'beta-two']);
  await flush();
  const a = child(); // Does not answer first send -> triggers timeout.
  f.manager.attach(f.config.channels[0], a);
  const detachB = f.manager.attach(f.config.channels[1], child());
  detachB(); // beta-two was previously attached, then went down before the message arrived.
  const team = f.store.createTeam({ name: 'Ops' }, at);
  const message = f.store.deliver('team', team.id, { direction: 'out', text: 'Queued', at });
  await f.manager.pass();
  assert.equal(f.timer.timeouts.length, 1);
  assert.equal(f.timer.timeouts[0].ms, 30_000);
  f.timer.timeouts.shift().fn();
  await flush();
  const errRow = f.store.db.prepare('SELECT attempts, last_error FROM message_deliveries WHERE message_id = ? AND channel = ?').get(message.id, 'alpha-one');
  assert.equal(errRow.attempts, 1);
  assert.match(errRow.last_error, /timed out/);
  // beta-two was down during the first pass; once attached it receives the accumulated pending message.
  const b = child((value, reply) => { if (value.type === 'send') reply({ type: 'sent', id: value.id, ref: 'b-late' }); });
  f.manager.attach(f.config.channels[1], b);
  await f.manager.pass();
  await flush();
  assert.equal(f.store.ownerForRef('beta-two', 'b-late').owner_id, team.id);
  await f.close();
});

test('sent with a null external ref still completes delivery', async () => {
  const f = fixture();
  await flush();
  const proc = child((value, reply) => {
    if (value.type === 'send') reply({ type: 'sent', id: value.id, ref: null });
  });
  f.manager.attach(f.config.channels[0], proc);
  const team = f.store.createTeam({ name: 'Ops' }, at);
  const message = f.store.deliver('team', team.id, { direction: 'out', text: 'Ready', at });
  f.manager.pass();
  await flush();
  const row = f.store.db.prepare('SELECT ref, delivered_at FROM message_deliveries WHERE message_id = ? AND channel = ?')
    .get(message.id, 'alpha-one');
  assert.equal(row.ref, null);
  assert.equal(row.delivered_at, at);
  await f.close();
});

test('a stalled send does not block other messages or later run events', async () => {
  const f = fixture();
  await flush();
  const proc = child(); // Neither send receives a response.
  f.manager.attach(f.config.channels[0], proc);
  const team = f.store.createTeam({ name: 'Ops' }, at);
  f.store.deliver('team', team.id, { direction: 'out', text: 'First', at });
  f.store.deliver('team', team.id, { direction: 'out', text: 'Second', at });
  await f.manager.pass();
  assert.equal(proc.out.filter((v) => v.type === 'send').length, 2);
  const run = f.store.startRun({ kind: 'agent', name: 'dev' });
  f.store.deliver('run', run, { direction: 'out', kind: 'question', text: 'Decide?', at });
  await f.manager.pass();
  assert.equal(proc.out.filter((v) => v.type === 'event').length, 1);
  assert.equal(proc.out.filter((v) => v.type === 'send').length, 2);
  await f.close();
});

test('run events relay in eventView shape and resume from a stored cursor', async () => {
  const f = fixture();
  await flush();
  const proc = child();
  f.manager.attach(f.config.channels[0], proc);
  const run = f.store.startRun({ kind: 'agent', name: 'dev' });
  f.store.deliver('run', run, { direction: 'out', kind: 'started', text: 'Started', at });
  f.store.deliver('run', run, { direction: 'in', kind: 'reply', text: 'Reply', at });
  f.store.deliver('run', run, { direction: 'out', kind: 'question', text: 'Proceed?', at });
  await f.manager.pass();
  assert.equal(proc.out.filter((v) => v.type === 'event').length, 1);
  assert.equal(proc.out.find((v) => v.type === 'event').event.run_name, 'dev');
  const cursor = f.store.getMeta('channel_event_cursor:alpha-one');
  await f.manager.stop();
  // Event emitted while the channel is stopped must not be dropped across restart.
  f.store.deliver('run', run, { direction: 'out', kind: 'blocked', text: 'Need key', at });
  const next = startChannelDelivery(f.ctx, { timers: f.timer, clock: () => Date.parse(at) });
  const restarted = child();
  next.attach(f.config.channels[0], restarted);
  await next.pass();
  assert.deepEqual(restarted.out.map((v) => v.event.kind), ['blocked']);
  f.store.deliver('run', run, { direction: 'out', kind: 'finished', text: 'Done', at });
  await next.pass();
  assert.deepEqual(restarted.out.map((v) => v.event.kind), ['blocked', 'finished']);
  assert.ok(Number(f.store.getMeta('channel_event_cursor:alpha-one')) > Number(cursor));
  await next.stop();
  f.store.close();
});

test('channel messages route by reply ref or target, reject missing routing, and record mapped user as author', async () => {
  const f = fixture();
  f.store.createUser({ name: 'alice', role: 'operator' }, at);
  f.store.addUserIdentity('alice', 'alpha-one:u1', at);
  const from = { id: 'u1', name: 'Alice Chat' };
  const team = f.store.createTeam({ name: 'Ops' }, at);
  const outgoing = f.store.deliver('team', team.id, { direction: 'out', text: 'Question', at });
  f.store.recordMessageDelivery(outgoing.id, 'alpha-one', { ref: 'external', now: at });
  const proc = child();
  f.manager.attach(f.config.channels[0], proc);
  proc.receive({ type: 'message', id: 1, from, text: 'Yes', reply_to: 'external', target: null });
  proc.receive({ type: 'message', id: 2, from, text: 'Hello', reply_to: null, target: { team: 'Ops' } });
  proc.receive({ type: 'message', id: 3, from, text: 'Lost', reply_to: null, target: null });
  await flush();
  assert.equal(proc.out.filter((v) => v.type === 'result' && v.result?.message_id).length, 2);
  assert.match(proc.out.find((v) => v.id === 3).error, /reply_to or target/);
  assert.deepEqual(f.store.listMessages('team', team.id).slice(-2).map((m) => [m.text, m.author]), [['Yes', 'alice'], ['Hello', 'alice']]);
  assert.equal(f.triggers(), 2);
  await f.close();
});

test('channel message targets reach recurring tasks and running agents through their normal handlers', async () => {
  const f = fixture();
  f.store.createUser({ name: 'alice', role: 'operator' }, at);
  f.store.addUserIdentity('alice', 'alpha-one:u1', at);
  const from = { id: 'u1', name: 'Alice Chat' };
  const member = f.store.createMember({ name: 'Worker' }, at);
  const task = f.store.createTask({ title: 'Review', goal: 'Review', member_id: member.id, recurrence: 'adaptive' }, { now: at });
  const run = f.store.startRun({ kind: 'agent', name: 'dev' });
  f.store.deliver('run', run, { direction: 'out', kind: 'question', text: 'Ready?', at });
  const proc = child();
  f.manager.attach(f.config.channels[0], proc);
  proc.receive({ type: 'message', id: 1, from, text: 'Go', reply_to: null, target: { task: task.id } });
  proc.receive({ type: 'message', id: 2, from, text: 'Yes', reply_to: null, target: { run } });
  proc.receive({ type: 'message', id: 3, from, text: 'No', reply_to: 'unknown', target: { task: task.id } });
  proc.receive({ type: 'message', id: 4, from, text: 'RULE: always verify', reply_to: null, target: { member: member.name } });
  await flush();
  assert.equal(proc.out.find((v) => v.id === 1).result.message_id, f.store.listMessages('task', task.id).at(-1).id);
  assert.equal(proc.out.find((v) => v.id === 2).result.message_id, f.store.listMessages('run', run).at(-1).id);
  assert.match(proc.out.find((v) => v.id === 3).error, /ref not found/);
  assert.equal(proc.out.find((v) => v.id === 4).result.message_id, f.store.listMessages('member', member.id).at(-1).id);
  assert.ok(f.store.listMemory({ scopes: ['persona:dev'] }).some((note) => note.text.includes('A: Yes')));
  assert.ok(f.store.listMemory({ scopes: [`member:${member.id}`] }).some((note) => note.text === 'RULE: always verify'));
  assert.equal(f.triggers(), 3);
  await f.close();
});

test('channel protocol preserves UTF-8 characters split across stdout chunks', async () => {
  const f = fixture();
  f.store.createUser({ name: 'alice', role: 'operator' }, at);
  f.store.addUserIdentity('alice', 'alpha-one:u1', at);
  const team = f.store.createTeam({ name: 'Ops' }, at);
  const proc = child();
  f.manager.attach(f.config.channels[0], proc);
  const bytes = Buffer.from(`${JSON.stringify({ type: 'message', id: 1, from: { id: 'u1', name: 'Alice' }, text: 'Sí', target: { team: team.id } })}\n`);
  const split = bytes.indexOf(0xc3) + 1;
  proc.stdout.write(bytes.subarray(0, split));
  proc.stdout.write(bytes.subarray(split));
  await flush();
  assert.equal(f.store.listMessages('team', team.id).at(-1).text, 'Sí');
  assert.equal(proc.out.find((v) => v.id === 1).result.message_id > 0, true);
  await f.close();
});

test('channel calls use the registry for reads and flagged writes; malformed lines get errors', async () => {
  const f = fixture();
  f.store.createUser({ name: 'alice', role: 'operator' }, at);
  f.store.addUserIdentity('alice', 'alpha-one:u1', at);
  const from = { id: 'u1', name: 'Alice' };
  const proc = child();
  f.manager.attach(f.config.channels[0], proc);
  proc.receive({ type: 'call', id: 1, from, operation: 'team_list', input: {} });
  proc.receive({ type: 'call', id: 2, from, operation: 'team_add', input: { name: 'Ops' } });
  proc.receive({ type: 'call', id: 3, from, operation: 'no_such_operation', input: {} });
  proc.receive({ type: 'call', id: 5, from, operation: 'team_say', input: { id: 'Ops', text: 'Start now' } });
  proc.stdout.write('{"type":"call","id":4,broken\n');
  proc.stdout.write('not even json\n');
  proc.stdout.write(`{"type":"call","id":6,"pad":"${'x'.repeat(1_050_000)}`);
  proc.stdout.write('still-too-long"}\n');
  proc.receive({ type: 'call', id: 7, from, operation: 'team_list', input: {} });
  await flush();
  assert.deepEqual(proc.out.find((v) => v.id === 1).result, []);
  assert.equal(proc.out.find((v) => v.id === 2).result.name, 'Ops');
  assert.match(proc.out.find((v) => v.id === 3).error, /unknown operation/);
  assert.match(proc.out.find((v) => v.id === 4).error, /malformed JSON/);
  assert.equal(proc.out.find((v) => v.id === 5).result.text, 'Start now');
  assert.match(proc.out.find((v) => v.id === 6).error, /too long/);
  assert.equal(proc.out.find((v) => v.id === 7).result.length, 1);
  assert.equal(f.triggers(), 1);
  assert.match(fs.readFileSync(path.join(f.config.logsDir, 'channels/alpha-one.log'), 'utf8'), /malformed JSON/);
  await f.close();
});

test('attaching a new channel skips historical messages and run events, then delivers new ones', async () => {
  const f = fixture();
  await flush();
  const team = f.store.createTeam({ name: 'Ops' }, at);
  const oldMsg1 = f.store.deliver('team', team.id, { direction: 'out', text: 'Historical 1', at });
  const oldMsg2 = f.store.deliver('team', team.id, { direction: 'out', kind: 'question', text: 'Historical 2?', at });
  const run = f.store.startRun({ kind: 'agent', name: 'dev' });
  const oldEvent = f.store.deliver('run', run, { direction: 'out', kind: 'finished', text: 'Old run done', at });
  const expectedStart = Math.max(oldMsg1.id, oldMsg2.id, oldEvent.id);

  const proc = child((value, reply) => {
    if (value.type === 'send') reply({ type: 'sent', id: value.id, ref: `ref-${value.message.message_id}` });
  });
  f.manager.attach(f.config.channels[0], proc);
  assert.equal(f.store.getMeta('channel_message_start:alpha-one'), String(expectedStart));
  assert.equal(f.store.getMeta('channel_event_cursor:alpha-one'), String(oldEvent.id));

  await f.manager.pass();
  await flush();
  assert.deepEqual(proc.out, []);

  const newMsg = f.store.deliver('team', team.id, { direction: 'out', text: 'Fresh message', at });
  const newEvent = f.store.deliver('run', run, { direction: 'out', kind: 'question', text: 'Fresh question?', at });
  await f.manager.pass();
  await flush();
  assert.deepEqual(proc.out.filter((v) => v.type === 'send').map((v) => v.message.message_id), [newMsg.id]);
  assert.deepEqual(proc.out.filter((v) => v.type === 'event').map((v) => v.event.id), [newEvent.id]);
  assert.equal(f.store.ownerForRef('alpha-one', `ref-${newMsg.id}`).owner_id, team.id);
  await f.close();
});

test('a second channel added later does not replay history either', async () => {
  const f = fixture(['alpha-one', 'beta-two']);
  await flush();
  const team = f.store.createTeam({ name: 'Ops' }, at);
  const run = f.store.startRun({ kind: 'agent', name: 'dev' });
  f.store.deliver('team', team.id, { direction: 'out', text: 'Pre-existing', at });
  f.store.deliver('run', run, { direction: 'out', kind: 'note', text: 'Pre-existing event', at });

  const a = child((value, reply) => {
    if (value.type === 'send') reply({ type: 'sent', id: value.id, ref: `a-${value.message.message_id}` });
  });
  f.manager.attach(f.config.channels[0], a);
  const midMsg = f.store.deliver('team', team.id, { direction: 'out', text: 'During alpha only', at });
  const midEvent = f.store.deliver('run', run, { direction: 'out', kind: 'note', text: 'During alpha event', at });
  await f.manager.pass();
  await flush();
  assert.deepEqual(a.out.filter((v) => v.type === 'send').map((v) => v.message.message_id), [midMsg.id]);
  assert.deepEqual(a.out.filter((v) => v.type === 'event').map((v) => v.event.id), [midEvent.id]);

  // Attach a second channel later; it must not replay pre-existing or alpha-era messages/events.
  const b = child((value, reply) => {
    if (value.type === 'send') reply({ type: 'sent', id: value.id, ref: `b-${value.message.message_id}` });
  });
  f.manager.attach(f.config.channels[1], b);
  await f.manager.pass();
  await flush();
  assert.deepEqual(b.out, []);

  // Subsequent messages and events are delivered to both channels.
  const latestMsg = f.store.deliver('team', team.id, { direction: 'out', text: 'After beta attached', at });
  const latestEvent = f.store.deliver('run', run, { direction: 'out', kind: 'finished', text: 'Done after beta', at });
  await f.manager.pass();
  await flush();
  assert.deepEqual(a.out.filter((v) => v.type === 'send').map((v) => v.message.message_id), [midMsg.id, latestMsg.id]);
  assert.deepEqual(a.out.filter((v) => v.type === 'event').map((v) => v.event.id), [midEvent.id, latestEvent.id]);
  assert.deepEqual(b.out.filter((v) => v.type === 'send').map((v) => v.message.message_id), [latestMsg.id]);
  assert.deepEqual(b.out.filter((v) => v.type === 'event').map((v) => v.event.id), [latestEvent.id]);
  await f.close();
});

test('migration 32 creates message_deliveries and drops old columns without seeding deliveries or cursors', () => {
  const ws = makeWorkspace();
  const old = new Store(storePath(ws.root), { migrations: MIGRATIONS.slice(0, 31) });
  const team = old.createTeam({ name: 'Ops' }, at);
  const delivered = old.deliver('team', team.id, { direction: 'out', text: 'Prior', at });
  const pending = old.deliver('team', team.id, { direction: 'out', text: 'Pending', at });
  old.db.prepare('UPDATE messages SET ref = ?, delivered_at = ? WHERE id = ?').run('previous-ref', at, delivered.id);
  const run = old.startRun({ kind: 'agent', name: 'dev' });
  const oldEvent = old.deliver('run', run, { direction: 'out', kind: 'finished', text: 'Old run', at });
  old.close();
  const db = openStore(ws.root);
  assert.deepEqual(db.listMessages('team', team.id).map((m) => [m.id, m.text, m.direction, m.kind]), [
    [delivered.id, 'Prior', 'out', 'message'],
    [pending.id, 'Pending', 'out', 'message'],
  ]);
  assert.deepEqual(db.listRunEvents({ runId: run }).map((e) => [e.id, e.kind, e.message]), [
    [oldEvent.id, 'finished', 'Old run'],
  ]);
  assert.equal(db.db.prepare('PRAGMA table_info(messages)').all().some((column) => column.name === 'ref' || column.name === 'delivered_at'), false);
  assert.equal(db.db.prepare('SELECT COUNT(*) AS n FROM message_deliveries').get().n, 0);
  assert.deepEqual(db.db.prepare("SELECT key FROM meta WHERE key LIKE 'channel_%'").all(), []);
  db.close();
});
