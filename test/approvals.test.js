import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';

import { startChannelDelivery } from '../src/channels.js';
import { loadConfig } from '../src/config.js';
import { startMcpServer } from '../src/mcp.js';
import { executeOperation } from '../src/operations.js';
import * as claude from '../src/runners/claude.js';
import { schedulerPass } from '../src/scheduler.js';
import { startServer } from '../src/server.js';
import { openStore } from '../src/store.js';
import { STREAM_POLL_INTERVAL_MS } from '../src/stream.js';
import { fakeHttpServer, makeWorkspace, seedOwner, sink } from './helpers.js';

function createChannelMod(root, name, manifest = {}) {
  const dir = path.join(root, '.crewboss', 'mods', name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'crewboss-mod.json'), JSON.stringify({
    name,
    description: `${name} test channel`,
    channel: { command: 'node', args: ['channel.js'] },
    ...manifest,
  }), 'utf8');
  return dir;
}

function fakeTimers() {
  let id = 1;
  const intervals = [];
  return {
    intervals,
    setInterval(fn, ms) {
      const entry = { id: id++, fn, ms, cleared: false };
      intervals.push(entry);
      return { entry, unref() {} };
    },
    clearInterval(handle) { if (handle?.entry) handle.entry.cleared = true; },
    setTimeout(fn, ms) { return { fn, ms, unref() {} }; },
    clearTimeout() {},
    async runIntervals(ms) {
      for (const entry of intervals) {
        if (!entry.cleared && (ms === undefined || entry.ms === ms)) await entry.fn();
      }
    },
  };
}

function makeFakeChild() {
  const child = new EventEmitter();
  child.pid = 7001;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.written = [];
  let buf = '';
  child.stdin.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) child.written.push(JSON.parse(line));
    }
  });
  child.sendLine = (obj) => child.stdout.write(`${JSON.stringify(obj)}\n`);
  return child;
}

const flush = () => new Promise((r) => setTimeout(r, 25));

function parseSseFrames(text) {
  const frames = [];
  for (const raw of text.split('\n\n')) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith(':')) continue;
    const frame = {};
    for (const line of trimmed.split('\n')) {
      const idx = line.indexOf(':');
      if (idx === -1) continue;
      const key = line.slice(0, idx).trim();
      const val = line.slice(idx + 1).trim();
      if (key === 'data') frame.data = JSON.parse(val);
      else frame[key] = val;
    }
    frames.push(frame);
  }
  return frames;
}

test('channel from mapping requires from, rejects unknown senders with identity hint, sets author, and enforces roles on calls', async () => {
  const ws = makeWorkspace();
  const config = loadConfig(ws.configPath);
  config.channels = [{ name: 'chat', command: ['node', 'channel.js'], modDir: ws.root }];
  const store = openStore(ws.root);
  const team = store.createTeam({ name: 'Core' });
  seedOwner(store, 'owner1');
  store.addUserIdentity('owner1', 'chat:u-owner');
  store.createUser({ name: 'ops1', role: 'operator' });
  store.addUserIdentity('ops1', 'chat:u-ops');
  store.createUser({ name: 'reader1', role: 'read' });
  store.addUserIdentity('reader1', 'chat:u-read');

  const nowMs = Date.parse('2026-12-13T12:00:00.000Z');
  const timers = fakeTimers();
  const manager = startChannelDelivery({ config, store, stderr: sink() }, { timers, clock: () => nowMs, stderr: sink() });
  const child = makeFakeChild();
  manager.attach(config.channels[0], child);

  try {
    // 1. Missing `from` on message -> refused (no optional path).
    child.sendLine({ type: 'message', id: 1, target: { team: team.id }, text: 'No sender' });
    // 2. Unknown sender on message -> refused naming identity to add.
    child.sendLine({ type: 'message', id: 2, from: { id: 'stranger9', name: 'Stranger' }, target: { team: team.id }, text: 'Hi' });
    // 3. Read-role user cannot post a write message.
    child.sendLine({ type: 'message', id: 3, from: { id: 'u-read', name: 'Reader' }, target: { team: team.id }, text: 'Write attempt' });
    // 4. Known operator sender -> accepted and recorded with mapped user name as author.
    child.sendLine({ type: 'message', id: 4, from: { id: 'u-ops', name: 'DisplayName' }, target: { team: team.id }, text: 'Hello team' });

    // 5. Calls: missing from, unknown sender, read allowed read-op, read denied write-op, operator denied owner-op, owner allowed owner-op.
    child.sendLine({ type: 'call', id: 11, operation: 'status', input: {} });
    child.sendLine({ type: 'call', id: 12, from: { id: 'ghost', name: 'Ghost' }, operation: 'status', input: {} });
    child.sendLine({ type: 'call', id: 13, from: { id: 'u-read', name: 'Reader' }, operation: 'task_list', input: {} });
    child.sendLine({ type: 'call', id: 14, from: { id: 'u-read', name: 'Reader' }, operation: 'task_add', input: { project: 'p', title: 'Denied' } });
    child.sendLine({ type: 'call', id: 15, from: { id: 'u-ops', name: 'Ops' }, operation: 'user_list', input: {} });
    child.sendLine({ type: 'call', id: 16, from: { id: 'u-owner', name: 'Owner' }, operation: 'user_list', input: {} });

    await flush();

    const byId = new Map(child.written.filter((m) => m.type === 'result').map((m) => [m.id, m]));
    assert.match(byId.get(1).error, /missing or invalid from/);

    assert.match(byId.get(2).error, /chat:stranger9/);
    assert.match(byId.get(2).error, /user identity-add/);

    assert.match(byId.get(3).error, /requires role 'operator'/);

    assert.equal(byId.get(4).error, undefined);
    const messages = store.listMessages('team', team.id);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].author, 'ops1');
    assert.equal(messages[0].text, 'Hello team');

    assert.match(byId.get(11).error, /missing or invalid from/);
    assert.match(byId.get(12).error, /chat:ghost/);
    assert.deepEqual(byId.get(13).result, []);
    assert.match(byId.get(14).error, /requires role 'operator'/);
    assert.match(byId.get(15).error, /requires role 'owner'/);
    assert.equal(byId.get(16).result.length, 3);
  } finally {
    await manager.stop();
    store.close();
  }
});

test('approval lifecycle: request, long-poll answer, pending timeout, expiry denial, double-answer 409, and SSE event', async (t) => {
  const ws = makeWorkspace({
    server: { host: '127.0.0.1', port: 0, public_url: null },
    policy: { approval: ['Bash(git push:*)'], approval_timeout_minutes: 30 },
  });
  const config = loadConfig(ws.configPath);
  const store = openStore(ws.root);
  const { token } = seedOwner(store, 'boss');
  store.createUser({ name: 'ops', role: 'operator' });

  let nowMs = Date.parse('2026-12-13T12:00:00.000Z');
  const timers = fakeTimers();
  const srv = await startServer(config, {
    createServer: fakeHttpServer,
    store,
    stderr: sink(),
    clock: () => nowMs,
    schedulerOptions: { pass: async () => 0, timers },
    channelOptions: { timers },
    serviceOptions: { timers },
    streamOptions: { timers, clock: () => nowMs },
  });
  t.after(async () => {
    await srv.close();
    store.close();
  });

  const sse = await srv.server.openStream('GET', '/api/stream', {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(sse.status, 200);

  // 1. Long-poll approval_request blocks until approval_answer resolves it.
  let pollTicks = 0;
  let pendingId = null;
  const approvedPromise = executeOperation('approval_request', {
    action: 'Bash(git push origin main)',
    detail: 'Push release commit',
    timeout_seconds: 10,
  }, {
    config,
    store,
    clock: () => nowMs,
    approvalPollIntervalMs: 5,
    sleep: async () => {
      pollTicks += 1;
      if (pollTicks === 1) {
        const [pending] = store.listApprovals({ status: 'pending' }, new Date(nowMs).toISOString());
        pendingId = pending.id;
        executeOperation('approval_answer', {
          id: pending.id,
          approve: true,
          note: 'looks good',
        }, { config, store, actor: { name: 'ops', role: 'operator' }, nowIso: new Date(nowMs + 1000).toISOString() });
      }
    },
  });
  const approved = await approvedPromise;
  assert.equal(approved.id, pendingId);
  assert.equal(approved.status, 'approved');
  assert.equal(approved.decided_by, 'ops');
  assert.equal(approved.note, 'looks good');

  // Double-answering an already decided approval fails with 409.
  assert.throws(
    () => executeOperation('approval_answer', { id: approved.id, approve: false }, { config, store }),
    (err) => err.status === 409 && /already approved/.test(err.message),
  );

  // SSE stream emits approval events.
  await timers.runIntervals(STREAM_POLL_INTERVAL_MS);
  const sseApprovals = parseSseFrames(sse.text()).filter((f) => f.event === 'approval');
  assert.ok(sseApprovals.some((f) => f.data.id === approved.id && f.data.status === 'approved'));
  sse.close();

  // 2. Wait timeout returns status 'pending' while approval remains open.
  const timedOut = await executeOperation('approval_request', {
    action: 'Bash(rm -rf dist)',
    timeout_seconds: 1,
  }, {
    config,
    store,
    clock: () => nowMs,
    approvalPollIntervalMs: 5,
    sleep: async () => { nowMs += 1500; },
  });
  assert.equal(timedOut.status, 'pending');
  assert.equal(executeOperation('approval_list', { status: 'pending' }, { config, store, nowIso: new Date(nowMs).toISOString() }).length, 1);

  // 3. Expiry after configured 30 min timeout -> denied by system on schedulerPass / expireApprovals.
  nowMs = Date.parse('2026-12-13T12:35:00.000Z');
  await schedulerPass(config, { store, clock: () => nowMs, spawn: () => ({ pid: 1, unref() {} }) });
  const expired = executeOperation('approval_show', { id: timedOut.id }, { config, store, nowIso: new Date(nowMs).toISOString() });
  assert.equal(expired.status, 'denied');
  assert.equal(expired.decided_by, 'system');
  assert.match(expired.note, /expired/);
});

test('channel approval flow emits approval_requested event with Yes/No choices and accepts reply_to and call answers', async () => {
  const ws = makeWorkspace();
  const config = loadConfig(ws.configPath);
  config.channels = [{ name: 'chat', command: ['node', 'channel.js'], modDir: ws.root }];
  const store = openStore(ws.root);
  seedOwner(store, 'owner1');
  store.createUser({ name: 'ops1', role: 'operator' });
  store.addUserIdentity('ops1', 'chat:u-ops');
  store.createUser({ name: 'reader1', role: 'read' });
  store.addUserIdentity('reader1', 'chat:u-read');

  const nowMs = Date.parse('2026-12-13T12:00:00.000Z');
  const nowIso = new Date(nowMs).toISOString();
  const timers = fakeTimers();
  const manager = startChannelDelivery({ config, store, stderr: sink(), clock: () => nowMs }, { timers, clock: () => nowMs, stderr: sink() });
  const child = makeFakeChild();
  manager.attach(config.channels[0], child);

  try {
    // Create two pending approvals.
    const a1 = store.createApproval({
      action: 'Bash(git push:*)',
      detail: 'Push to origin',
      expiresAt: '2026-12-13T13:00:00.000Z',
    }, nowIso);
    const a2 = store.createApproval({
      action: 'Bash(rm -rf tmp)',
      detail: 'Clean directory',
      expiresAt: '2026-12-13T13:00:00.000Z',
    }, nowIso);

    // Run channel delivery pass -> channel receives approval_requested events with choices.
    await manager.pass();
    await flush();
    const events = child.written.filter((m) => m.type === 'event' && m.event?.kind === 'approval_requested');
    assert.equal(events.length, 2);
    assert.equal(events[0].event.ref, `approval:${a1.id}`);
    assert.deepEqual(events[0].event.choices, ['Yes', 'No']);
    assert.equal(events[0].event.approval_id, a1.id);

    // Read user replying to approval is refused (403).
    child.sendLine({
      type: 'message',
      id: 21,
      from: { id: 'u-read', name: 'Reader' },
      reply_to: `approval:${a1.id}`,
      text: 'Yes',
    });
    // Operator replying "Yes ship it" approves a1.
    child.sendLine({
      type: 'message',
      id: 22,
      from: { id: 'u-ops', name: 'Ops' },
      reply_to: `approval:${a1.id}`,
      text: 'Yes ship it',
    });
    // Operator answering a2 via channel call `approval_answer` denies it.
    child.sendLine({
      type: 'call',
      id: 23,
      from: { id: 'u-ops', name: 'Ops' },
      operation: 'approval_answer',
      input: { id: a2.id, approve: false, note: 'not now' },
    });

    await flush();

    const byId = new Map(child.written.filter((m) => m.type === 'result').map((m) => [m.id, m]));
    assert.match(byId.get(21).error, /requires role 'operator'/);

    assert.equal(byId.get(22).error, undefined);
    assert.equal(byId.get(22).result.status, 'approved');
    assert.equal(store.getApproval(a1.id, nowIso).status, 'approved');
    assert.equal(store.getApproval(a1.id, nowIso).decided_by, 'ops1');
    assert.equal(store.getApproval(a1.id, nowIso).note, 'ship it');

    assert.equal(byId.get(23).error, undefined);
    assert.equal(store.getApproval(a2.id, nowIso).status, 'denied');
    assert.equal(store.getApproval(a2.id, nowIso).decided_by, 'ops1');
    assert.equal(store.getApproval(a2.id, nowIso).note, 'not now');
  } finally {
    await manager.stop();
    store.close();
  }
});

test('claude --permission-prompt-tool wiring builds flags/mcp-config/settings and MCP permission_prompt bridges to approvals', async () => {
  const ws = makeWorkspace({ policy: { approval: ['Bash(git push:*)'] } });
  const config = loadConfig(ws.configPath);
  const store = openStore(ws.root);

  // 1. Verify claude buildCommand emits --mcp-config, --permission-prompt-tool, and --settings.
  const args = claude.buildCommand({ tool: 'claude', model: 'sonnet' }, 'Deploy', {
    mode: 'write',
    configPath: ws.configPath,
    allowedTools: ['Read', 'Edit'],
    approval: ['Bash(git push:*)', 'Bash(rm:*)'],
  });
  assert.ok(args.includes('--permission-prompt-tool'));
  assert.equal(args[args.indexOf('--permission-prompt-tool') + 1], 'mcp__crewboss__permission_prompt');
  assert.ok(args.includes('--mcp-config'));
  const mcpCfg = JSON.parse(args[args.indexOf('--mcp-config') + 1]);
  assert.ok(mcpCfg.mcpServers.crewboss.args.includes('--permission-prompt'));
  assert.ok(mcpCfg.mcpServers.crewboss.args.includes('--config'));
  assert.ok(args.includes('--settings'));
  const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
  assert.deepEqual(settings.permissions.ask, ['Bash(git push:*)', 'Bash(rm:*)']);
  assert.equal(claude.CAPABILITIES.approvals, 'native');

  // 2. End-to-end MCP server with --permission-prompt handles permission_prompt tool -> approval_request -> allow/deny.
  try {
    const input = new PassThrough();
    const output = new PassThrough();
    const responses = [];
    let buf = '';
    output.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) responses.push(JSON.parse(line));
      }
    });

    let answerTurn = 0;
    const done = startMcpServer(config, {
      stdin: input,
      stdout: output,
      store,
      permissionPrompt: true,
      approvalPollIntervalMs: 5,
      approvalPollTimeoutMs: 5000,
      sleep: async () => {
        const pending = store.listApprovals({ status: 'pending' });
        for (const req of pending) {
          answerTurn += 1;
          store.answerApproval(req.id, {
            approve: answerTurn === 1,
            decidedBy: 'alice',
            note: answerTurn === 1 ? 'go ahead' : 'too risky',
          });
        }
      },
    });

    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`);
    input.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'permission_prompt', arguments: { tool_name: 'Bash', input: { command: 'git push origin main' } } },
    })}\n`);
    input.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'permission_prompt', arguments: { tool_name: 'Bash', input: { command: 'rm -rf /tmp/x' } } },
    })}\n`);
    input.end();
    await done;

    const tools = responses[0].result.tools.map((tool) => tool.name);
    assert.ok(tools.includes('permission_prompt'));

    const allowPayload = JSON.parse(responses[1].result.content[0].text);
    assert.equal(allowPayload.behavior, 'allow');
    assert.deepEqual(allowPayload.updatedInput, { command: 'git push origin main' });

    const denyPayload = JSON.parse(responses[2].result.content[0].text);
    assert.equal(denyPayload.behavior, 'deny');
    assert.match(denyPayload.message, /too risky/);
  } finally {
    store.close();
  }
});
