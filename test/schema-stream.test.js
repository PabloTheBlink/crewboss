import assert from 'node:assert/strict';
import http from 'node:http';
import { Duplex } from 'node:stream';
import { test } from 'node:test';

import { loadConfig } from '../src/config.js';
import { buildRegistrySchema, OPERATIONS } from '../src/operations.js';
import { startServer } from '../src/server.js';
import { openStore } from '../src/store.js';
import { startEventStream, STREAM_HEARTBEAT_MS, STREAM_POLL_INTERVAL_MS } from '../src/stream.js';
import { fakeHttpServer, makeWorkspace, seedOwner, sink } from './helpers.js';

function fakeTimers() {
  let nextId = 1;
  const intervals = new Map();
  return {
    intervals,
    setInterval(fn, ms) {
      const id = nextId++;
      intervals.set(id, { fn, ms });
      return { id, unref() {} };
    },
    clearInterval(handle) {
      if (handle?.id) intervals.delete(handle.id);
    },
    setTimeout(fn, ms) {
      return { fn, ms, unref() {} };
    },
    clearTimeout() {},
    fireInterval(ms) {
      for (const entry of [...intervals.values()]) {
        if (entry.ms === ms) entry.fn();
      }
    },
  };
}

function parseSseFrames(text) {
  const frames = [];
  for (const block of text.split('\n\n')) {
    if (!block.trim()) continue;
    const frame = { id: null, event: null, data: null, comment: null };
    for (const line of block.split('\n')) {
      if (line.startsWith(':')) frame.comment = line.slice(1).trim();
      else if (line.startsWith('id:')) frame.id = line.slice(3).trim();
      else if (line.startsWith('event:')) frame.event = line.slice(6).trim();
      else if (line.startsWith('data:')) frame.data = JSON.parse(line.slice(5).trim());
    }
    frames.push(frame);
  }
  return frames;
}

async function startFixture(t, { publicUrl = null, host = '127.0.0.1' } = {}) {
  const ws = makeWorkspace({ server: { host, port: 0, public_url: publicUrl } });
  const config = loadConfig(ws.configPath);
  const store = openStore(ws.root);
  const { token } = seedOwner(store);
  const timers = fakeTimers();
  const srv = await startServer(config, {
    createServer: fakeHttpServer,
    store,
    stderr: sink(),
    schedulerOptions: { pass: async () => 0, timers },
    channelOptions: { timers },
    serviceOptions: { timers },
    streamOptions: { timers },
  });
  srv.token = token;
  t.after(async () => {
    await srv.close();
    store.close();
  });
  return { ...ws, config, store, srv, timers, token };
}

test('GET /api/schema derives every operation, group, view, schema, annotations, and HTTP route from OPERATIONS', async (t) => {
  const { srv, token } = await startFixture(t, { publicUrl: 'http://panel.test:4317' });
  const host = { Host: 'panel.test:4317' };
  const unauth = await srv.server.dispatch('GET', '/api/schema', { headers: host });
  assert.equal(unauth.status, 401);
  const wrongMethod = await srv.server.dispatch('POST', '/api/schema', {
    headers: { ...host, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(wrongMethod.status, 405);

  const res = await srv.server.dispatch('GET', '/api/schema', {
    headers: { ...host, Authorization: `Bearer ${token}` },
  });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, buildRegistrySchema());
  assert.equal(res.json.operations.length, OPERATIONS.length);
  const expectedGroups = [...new Set(OPERATIONS.map((op) => op.group))];
  assert.deepEqual(res.json.groups, expectedGroups);
  for (const group of ['team', 'member', 'task', 'watch', 'memory', 'proposal', 'run', 'usage', 'mod', 'config', 'system']) {
    assert.ok(res.json.groups.includes(group), `group ${group}`);
  }
  for (const mcpName of ['run_stop', 'run_steer', 'usage_summary']) {
    assert.ok(res.json.operations.some((op) => op.mcp === mcpName), `operation ${mcpName}`);
  }
  for (let i = 0; i < OPERATIONS.length; i += 1) {
    const op = OPERATIONS[i];
    const entry = res.json.operations[i];
    assert.equal(entry.name, op.name);
    assert.equal(entry.mcp, op.mcp);
    assert.equal(entry.cli, op.cli?.words ?? null);
    assert.equal(entry.group, op.group);
    assert.ok(typeof entry.group === 'string' && entry.group.length > 0, op.name);
    assert.ok([null, 'list', 'detail'].includes(entry.view), `${op.name} view`);
    assert.equal(entry.view, op.view ?? null);
    assert.equal(entry.description, op.description);
    assert.deepEqual(entry.inputSchema, op.inputSchema);
    assert.deepEqual(entry.annotations, op.annotations);
    assert.equal(entry.scheduleAfterWrite, op.scheduleAfterWrite === true);
    assert.deepEqual(entry.http, { method: op.http.method, path: op.http.path });
  }
});

test('GET /api/stream enforces auth, Host, Origin, method, and Last-Event-ID validation', async (t) => {
  const { srv, token } = await startFixture(t, { publicUrl: 'http://panel.test:4317' });
  const host = { Host: 'panel.test:4317' };
  const auth = { ...host, Authorization: `Bearer ${token}` };

  assert.equal((await srv.server.openStream('GET', '/api/stream', { headers: host })).status, 401);
  assert.equal((await srv.server.openStream('GET', '/api/stream', { headers: { Host: 'evil.test:4317', Authorization: `Bearer ${token}` } })).status, 403);
  assert.equal((await srv.server.openStream('GET', '/api/stream', { headers: { ...auth, Origin: 'http://evil.test' } })).status, 403);
  assert.equal((await srv.server.openStream('POST', '/api/stream', { headers: auth })).status, 405);
  const badCursor = await srv.server.openStream('GET', '/api/stream', { headers: { ...auth, 'Last-Event-ID': 'not-a-cursor' } });
  assert.equal(badCursor.status, 400);
  assert.equal(srv.stream.clientCount, 0);
});

test('GET /api/stream emits message, run start/finish, and delivery events observed from the store, plus heartbeat and cleanup', async (t) => {
  const { root, store, srv, timers, token } = await startFixture(t);
  const stream = await srv.server.openStream('GET', '/api/stream', { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(stream.status, 200);
  assert.match(stream.headers['content-type'], /text\/event-stream/);
  assert.equal(srv.stream.clientCount, 1);

  // Write from an independent SQLite connection (simulating a detached child process).
  const external = openStore(root);
  t.after(() => external.close());
  const team = external.createTeam({ name: 'Platform' });
  const msg = external.deliver('team', team.id, { direction: 'out', kind: 'message', text: 'Deploy green' });
  const runId = external.startRun({ kind: 'team', teamId: team.id, name: 'Platform' });

  timers.fireInterval(STREAM_POLL_INTERVAL_MS);
  let frames = parseSseFrames(stream.text()).filter((f) => f.event);
  assert.equal(frames.length, 2);
  assert.equal(frames[0].event, 'message');
  assert.equal(frames[0].data.id, msg.id);
  assert.equal(frames[0].data.text, 'Deploy green');
  assert.ok(frames[0].id);
  assert.equal(frames[1].event, 'run');
  assert.equal(frames[1].data.id, runId);
  assert.equal(frames[1].data.phase, 'started');
  assert.equal(frames[1].data.status, 'running');
  assert.deepEqual(frames[1].data.owner, { kind: 'team', id: team.id, name: 'Platform' });
  assert.notEqual(frames[1].id, frames[0].id);

  // Finish the run and record channel delivery failure then success.
  external.finishRun(runId, { status: 'ok', exitCode: 0, summary: 'All clear' });
  external.recordMessageDelivery(msg.id, 'chat', { error: 'timeout', now: '2026-12-13T10:00:00.000Z' });
  timers.fireInterval(STREAM_POLL_INTERVAL_MS);

  frames = parseSseFrames(stream.text()).filter((f) => f.event);
  assert.equal(frames.length, 4);
  assert.equal(frames[2].event, 'run');
  assert.equal(frames[2].data.id, runId);
  assert.equal(frames[2].data.phase, 'finished');
  assert.equal(frames[2].data.status, 'ok');
  assert.equal(frames[3].event, 'delivery');
  assert.equal(frames[3].data.message_id, msg.id);
  assert.equal(frames[3].data.channel, 'chat');
  assert.equal(frames[3].data.status, 'failed');
  assert.equal(frames[3].data.last_error, 'timeout');

  // Same-timestamp delivery retry still emits because updated_seq advances monotonically.
  store.recordMessageDelivery(msg.id, 'chat', { ref: 'ext-1', now: '2026-12-13T10:00:00.000Z' });
  timers.fireInterval(STREAM_POLL_INTERVAL_MS);
  frames = parseSseFrames(stream.text()).filter((f) => f.event);
  assert.equal(frames.length, 5);
  assert.equal(frames[4].event, 'delivery');
  assert.equal(frames[4].data.status, 'delivered');
  assert.equal(frames[4].data.ref, 'ext-1');

  // Heartbeat comment every 25s.
  timers.fireInterval(STREAM_HEARTBEAT_MS);
  const comments = parseSseFrames(stream.text()).filter((f) => f.comment).map((f) => f.comment);
  assert.ok(comments.includes('heartbeat'));

  // Disconnect cleans up client immediately.
  stream.close();
  assert.equal(srv.stream.clientCount, 0);
});

test('GET /api/stream resumes without loss or duplicates using Last-Event-ID', async (t) => {
  const { store, srv, timers, token } = await startFixture(t);
  const auth = { Authorization: `Bearer ${token}` };
  const team = store.createTeam({ name: 'Ops' });

  const first = await srv.server.openStream('GET', '/api/stream', { headers: auth });
  const m1 = store.deliver('team', team.id, { direction: 'out', text: 'First' });
  const r1 = store.startRun({ kind: 'team', teamId: team.id, name: 'Ops' });
  timers.fireInterval(STREAM_POLL_INTERVAL_MS);

  const seenBefore = parseSseFrames(first.text()).filter((f) => f.event);
  assert.equal(seenBefore.length, 2);
  const lastId = seenBefore[1].id;
  first.close();
  assert.equal(srv.stream.clientCount, 0);

  // Events occur while disconnected.
  const m2 = store.deliver('team', team.id, { direction: 'out', text: 'While away' });
  store.finishRun(r1, { status: 'ok', exitCode: 0, summary: 'Done' });
  store.recordMessageDelivery(m2.id, 'chat', { ref: 'ref-2' });

  // Reconnect with Last-Event-ID: immediately receives missed events and none of the prior ones.
  const resumed = await srv.server.openStream('GET', '/api/stream', { headers: { ...auth, 'Last-Event-ID': lastId } });
  assert.equal(resumed.status, 200);
  const replayed = parseSseFrames(resumed.text()).filter((f) => f.event);
  assert.deepEqual(replayed.map((f) => f.event), ['message', 'run', 'delivery']);
  assert.equal(replayed[0].data.id, m2.id);
  assert.equal(replayed[1].data.id, r1);
  assert.equal(replayed[1].data.phase, 'finished');
  assert.equal(replayed[2].data.ref, 'ref-2');
  assert.ok(!replayed.some((f) => f.event === 'message' && f.data.id === m1.id));
  resumed.close();
});

test('GET /api/stream flushes headers and writes initial retry and comment bytes immediately before any event exists', async (t) => {
  const { store, srv, token } = await startFixture(t);

  // 1. Via fakeHttpServer: headers are flushed and initial bytes are written synchronously on connect.
  const opened = await srv.server.openStream('GET', '/api/stream', { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(opened.status, 200);
  assert.equal(opened.headersFlushed, true);
  assert.match(opened.headers['content-type'], /text\/event-stream/);
  assert.match(opened.text(), /^retry: \d+\n: connected\n\n/);
  opened.close();

  // 2. Via real node:http ServerResponse over an in-memory Duplex socket (no real port):
  // verifies wire HTTP headers + initial SSE chunk arrive immediately with zero timers fired.
  const timers = fakeTimers();
  const rawStream = startEventStream(store, { timers, stderr: sink() });
  t.after(() => rawStream.stop());

  let wire = '';
  let resolveFirstChunk;
  const firstChunk = new Promise((resolve) => { resolveFirstChunk = resolve; });
  const socket = new Duplex({
    read() {},
    write(chunk, _enc, cb) {
      wire += chunk.toString('utf8');
      if (wire.includes(': connected\n\n')) resolveFirstChunk();
      cb();
    },
  });
  socket.remoteAddress = '127.0.0.1';
  socket.setNoDelay = () => socket;

  const httpServer = http.createServer((req, res) => {
    rawStream.attach(req, res, { 'X-Frame-Options': 'SAMEORIGIN' });
  });
  httpServer.emit('connection', socket);
  socket.push('GET /api/stream HTTP/1.1\r\nHost: 127.0.0.1:4317\r\n\r\n');

  await firstChunk;
  assert.match(wire, /^HTTP\/1\.1 200 OK\r\n/);
  assert.match(wire, /Content-Type: text\/event-stream; charset=utf-8\r\n/i);
  assert.match(wire, /retry: \d+\n: connected\n\n/);
  assert.equal(rawStream.clientCount, 1);
  socket.destroy();
});
