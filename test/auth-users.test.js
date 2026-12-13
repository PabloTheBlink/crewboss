import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import {
  ROLES, generateApiToken, hasRole, hashToken, isLoopbackAddress, operationRole, verifyTokenHash,
} from '../src/auth.js';
import { main } from '../src/cli.js';
import { loadConfig } from '../src/config.js';
import { startMcpServer } from '../src/mcp.js';
import { OPERATIONS, buildRegistrySchema, executeOperation } from '../src/operations.js';
import { COOKIE_NAME, startServer } from '../src/server.js';
import { LATEST_SCHEMA_VERSION, MIGRATIONS, migrate, openStore } from '../src/store.js';
import { canUseOperation, createAuthController, isGroupVisible, visibleGroups } from '../web/auth.js';
import { buildUiModel } from '../web/schema.js';
import { fakeHttpServer, makeTaskWorkspace, makeWorkspace, seedOwner, sink, tmpDir } from './helpers.js';

async function sendMcp(config, store, messages, opts = {}) {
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
  const done = startMcpServer(config, { stdin: input, stdout: output, store, ...opts });
  for (const msg of messages) input.write(`${JSON.stringify(msg)}\n`);
  input.end();
  await done;
  return responses;
}

test('role derivation resolves a valid role for every registry operation and exposes it in /api/schema', () => {
  assert.ok(OPERATIONS.length > 0);
  for (const op of OPERATIONS) {
    const role = operationRole(op);
    assert.ok(ROLES.includes(role), `${op.mcp} resolved invalid role ${role}`);
  }
  // Fails if an operation lacks both explicit role and boolean readOnlyHint.
  assert.throws(() => operationRole({ name: 'broken', mcp: 'broken_op', annotations: {} }), /no resolvable role/);
  assert.throws(() => operationRole({ name: 'bad', mcp: 'bad_op', role: 'superadmin' }), /invalid role/);

  // Explicit owner operations.
  const byMcp = new Map(OPERATIONS.map((op) => [op.mcp, op]));
  assert.equal(operationRole(byMcp.get('config_set')), 'owner');
  for (const op of OPERATIONS) {
    if (op.mcp.startsWith('mod_') || op.mcp.startsWith('user_')) {
      assert.equal(operationRole(op), 'owner', `${op.mcp} must require owner`);
    }
  }
  // Read-only operations resolve to read; mutating non-owner operations resolve to operator.
  assert.equal(operationRole(byMcp.get('whoami')), 'read');
  assert.equal(operationRole(byMcp.get('status')), 'read');
  assert.equal(operationRole(byMcp.get('task_list')), 'read');
  assert.equal(operationRole(byMcp.get('task_add')), 'operator');
  assert.equal(operationRole(byMcp.get('approval_answer')), 'operator');

  // /api/schema includes role on every exposed operation.
  const schema = buildRegistrySchema();
  assert.equal(schema.operations.length, OPERATIONS.length);
  for (const op of schema.operations) {
    assert.ok(ROLES.includes(op.role), `schema operation ${op.mcp} missing valid role`);
    assert.equal(op.role, operationRole(byMcp.get(op.mcp)));
  }
});

test('token generation, hashing, constant-time compare, and token reset lifecycle', () => {
  const tokA = generateApiToken();
  const tokB = generateApiToken();
  assert.notEqual(tokA, tokB);
  assert.ok(tokA.length >= 43, '32 random bytes base64url is 43 chars');

  const hashed = hashToken(tokA);
  assert.match(hashed, /^sha256:[0-9a-f]{64}$/);
  assert.equal(verifyTokenHash(tokA, hashed), true);
  assert.equal(verifyTokenHash(tokB, hashed), false);
  assert.equal(verifyTokenHash(`${tokA}x`, hashed), false);
  assert.equal(verifyTokenHash('', hashed), false);
  assert.equal(verifyTokenHash(tokA, 'sha256:not-a-valid-hex'), false);
  assert.equal(verifyTokenHash(tokA, 'md5:0000'), false);

  const ws = makeWorkspace();
  const store = openStore(ws.root);
  const config = loadConfig(ws.configPath);
  try {
    const added = executeOperation('user_add', { name: 'alice', role: 'owner' }, { config, store });
    assert.equal(added.name, 'alice');
    assert.equal(added.role, 'owner');
    assert.ok(typeof added.token === 'string' && added.token.length >= 43);
    // Token is never stored plaintext or returned on subsequent reads.
    const rawRow = store.db.prepare('SELECT token_hash FROM users WHERE name = ?').get('alice');
    assert.notEqual(rawRow.token_hash, added.token);
    assert.equal(verifyTokenHash(added.token, rawRow.token_hash), true);
    const listed = executeOperation('user_list', {}, { config, store });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].token, undefined);
    assert.equal(listed[0].token_hash, undefined);
    assert.equal(store.findUserByToken(added.token).name, 'alice');
    assert.equal(store.findUserByToken('wrong-token'), null);

    // Resetting the token rotates it and invalidates the previous token.
    const reset = executeOperation('user_token_reset', { name: 'alice' }, { config, store });
    assert.ok(reset.token && reset.token !== added.token);
    assert.equal(store.findUserByToken(added.token), null);
    assert.equal(store.findUserByToken(reset.token).name, 'alice');

    // Last owner cannot be removed or demoted.
    assert.throws(() => executeOperation('user_update', { name: 'alice', role: 'operator' }, { config, store }), /last owner/);
    assert.throws(() => executeOperation('user_remove', { name: 'alice' }, { config, store }), /last owner/);

    // Identities CRUD and second user.
    executeOperation('user_add', { name: 'bob', role: 'operator' }, { config, store });
    const withId = executeOperation('user_identity_add', { name: 'bob', identity: 'chat:u42' }, { config, store });
    assert.deepEqual(withId.identities, ['chat:u42']);
    assert.equal(store.getUserByIdentity('chat:u42').name, 'bob');
    assert.throws(() => executeOperation('user_identity_add', { name: 'alice', identity: 'chat:u42' }, { config, store }), /already mapped/);
    const afterRemove = executeOperation('user_identity_remove', { name: 'bob', identity: 'chat:u42' }, { config, store });
    assert.deepEqual(afterRemove.identities, []);
    assert.equal(store.getUserByIdentity('chat:u42'), null);
    assert.equal(executeOperation('user_remove', { name: 'bob' }, { config, store }).removed, true);
  } finally {
    store.close();
  }
});

test('HTTP auth order, loopback-only trusted proxy header, unknown identity, per-user cookie bootstrap, no anonymous access, and 0-user bootstrap', async (t) => {
  // Loopback IP helper check.
  for (const addr of ['127.0.0.1', '127.0.0.2', '::1', '::ffff:127.0.0.1']) {
    assert.equal(isLoopbackAddress(addr), true, addr);
  }
  for (const addr of ['10.0.0.5', '192.168.1.20', '::ffff:10.0.0.5', '2001:db8::1', '']) {
    assert.equal(isLoopbackAddress(addr), false, addr);
  }

  // 1. Zero-user bootstrap: CLI serve prints instructions and HTTP refuses API with bootstrap_required.
  const emptyWs = makeTaskWorkspace([], {
    server: { host: '127.0.0.1', port: 0, public_url: null, trusted_identity_header: 'X-Remote-User' },
  });
  const bootOut = sink();
  const bootErr = sink();
  const bootCode = await main(['serve'], {
    cwd: emptyWs.root,
    env: {},
    stdout: bootOut,
    stderr: bootErr,
    serve: { createServer: fakeHttpServer, schedulerOptions: { pass: async () => 0 } },
    untilStopped: () => Promise.resolve(),
  });
  assert.equal(bootCode, 0);
  assert.match(bootErr.text(), /no users configured/);
  assert.match(bootErr.text(), /crewboss user add <name> --role owner/);

  const emptySrv = await startServer(loadConfig(emptyWs.configPath), {
    createServer: fakeHttpServer, stderr: sink(), schedulerOptions: { pass: async () => 0 },
  });
  t.after(() => emptySrv.close());
  // /health and static / remain reachable even before bootstrap.
  assert.equal((await emptySrv.server.dispatch('GET', '/health')).status, 200);
  assert.equal((await emptySrv.server.dispatch('GET', '/')).status, 200);
  const bootApi = await emptySrv.server.dispatch('GET', '/api/whoami');
  assert.equal(bootApi.status, 401);
  assert.equal(bootApi.json.bootstrap_required, true);
  assert.match(bootApi.json.error, /crewboss user add <name> --role owner/);

  // 2. Seed users and configure trusted proxy header.
  const ws = makeTaskWorkspace([], {
    server: { host: '127.0.0.1', port: 0, public_url: null, trusted_identity_header: 'X-Remote-User' },
  });
  const modDir = path.join(ws.root, '.crewboss', 'mods', 'panel');
  fs.mkdirSync(path.join(modDir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(modDir, 'dist', 'index.html'), '<h1>Mod</h1>');
  fs.writeFileSync(path.join(modDir, 'crewboss-mod.json'), JSON.stringify({ name: 'panel', description: 'ui', ui: 'dist' }));
  const rawCfg = JSON.parse(fs.readFileSync(ws.configPath, 'utf8'));
  fs.writeFileSync(ws.configPath, JSON.stringify({ ...rawCfg, mods: { panel: { ui: true } } }));

  const db = openStore(ws.root);
  const alice = seedOwner(db, 'alice');
  const bob = db.createUser({ name: 'bob', role: 'operator' });
  const carol = db.createUser({ name: 'carol', role: 'read' });
  db.addUserIdentity('carol', 'proxy:carol@example.test');
  db.close();

  const srv = await startServer(loadConfig(ws.configPath), {
    createServer: fakeHttpServer, stderr: sink(), schedulerOptions: { pass: async () => 0 },
  });
  t.after(() => srv.close());

  // No anonymous access on loopback (except /health and static login assets under /).
  assert.equal((await srv.server.dispatch('GET', '/health')).status, 200);
  assert.equal((await srv.server.dispatch('GET', '/')).status, 200);
  assert.equal((await srv.server.dispatch('GET', '/api/status')).status, 401);
  assert.equal((await srv.server.dispatch('GET', '/api/schema')).status, 401);
  assert.equal((await srv.server.dispatch('GET', '/mods/panel/')).status, 401);
  assert.equal((await srv.server.dispatch('GET', '/mods/panel/', { headers: { Authorization: `Bearer ${carol.token}` } })).status, 200);

  // Auth order: Bearer beats cookie and trusted proxy header; cookie beats trusted proxy header.
  const bearerWins = await srv.server.dispatch('GET', '/api/whoami', {
    headers: {
      Authorization: `Bearer ${alice.token}`,
      Cookie: `${COOKIE_NAME}=${bob.token}`,
      'X-Remote-User': 'carol@example.test',
    },
    remoteAddress: '127.0.0.1',
  });
  assert.equal(bearerWins.status, 200);
  assert.equal(bearerWins.json.name, 'alice');
  assert.equal(bearerWins.json.auth, 'bearer');

  const cookieWins = await srv.server.dispatch('GET', '/api/whoami', {
    headers: {
      Cookie: `${COOKIE_NAME}=${bob.token}`,
      'X-Remote-User': 'carol@example.test',
    },
    remoteAddress: '127.0.0.1',
  });
  assert.equal(cookieWins.status, 200);
  assert.equal(cookieWins.json.name, 'bob');
  assert.equal(cookieWins.json.auth, 'cookie');

  // Trusted proxy header honoured on loopback (IPv4, IPv6 ::1, IPv4-mapped loopback).
  for (const addr of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
    const proxyOk = await srv.server.dispatch('GET', '/api/whoami', {
      headers: { 'X-Remote-User': 'carol@example.test' },
      remoteAddress: addr,
    });
    assert.equal(proxyOk.status, 200, addr);
    assert.equal(proxyOk.json.name, 'carol');
    assert.equal(proxyOk.json.role, 'read');
    assert.equal(proxyOk.json.auth, 'proxy');
  }

  // Trusted proxy header IGNORED when TCP peer is non-loopback -> 401.
  const proxyRemote = await srv.server.dispatch('GET', '/api/whoami', {
    headers: { 'X-Remote-User': 'carol@example.test' },
    remoteAddress: '10.0.0.5',
  });
  assert.equal(proxyRemote.status, 401);

  // Unknown proxy identity on loopback -> 401 naming the exact identity to add.
  const proxyUnknown = await srv.server.dispatch('GET', '/api/whoami', {
    headers: { 'X-Remote-User': 'dave@example.test' },
    remoteAddress: '127.0.0.1',
  });
  assert.equal(proxyUnknown.status, 401);
  assert.match(proxyUnknown.json.error, /proxy:dave@example\.test/);
  assert.match(proxyUnknown.json.error, /user identity-add/);

  // Per-user cookie bootstrap via GET /?token= and POST /api/auth/login + logout.
  const bobBoot = await srv.server.dispatch('GET', `/?token=${encodeURIComponent(bob.token)}`);
  assert.equal(bobBoot.status, 303);
  assert.equal(bobBoot.headers.location, '/');
  const bobCookie = bobBoot.headers['set-cookie'][0].split(';', 1)[0];
  const bobWho = await srv.server.dispatch('GET', '/api/whoami', { headers: { Cookie: bobCookie } });
  assert.equal(bobWho.status, 200);
  assert.equal(bobWho.json.name, 'bob');

  const carolLogin = await srv.server.dispatch('POST', '/api/auth/login', {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: carol.token }),
  });
  assert.equal(carolLogin.status, 200);
  assert.equal(carolLogin.json.name, 'carol');
  const carolCookie = carolLogin.headers['set-cookie'][0].split(';', 1)[0];
  assert.equal((await srv.server.dispatch('GET', '/api/whoami', { headers: { Cookie: carolCookie } })).json.name, 'carol');

  const loggedOut = await srv.server.dispatch('POST', '/api/auth/logout', {
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(loggedOut.status, 200);
  assert.match(loggedOut.headers['set-cookie'][0], /Max-Age=0/);
});

test('per-role allow and deny enforcement over HTTP and MCP, recording acting user as author', async (t) => {
  const ws = makeTaskWorkspace([], { server: { host: '127.0.0.1', port: 0, public_url: null } });
  const config = loadConfig(ws.configPath);
  const store = openStore(ws.root);
  const owner = seedOwner(store, 'owner1');
  const operator = store.createUser({ name: 'ops1', role: 'operator' });
  const reader = store.createUser({ name: 'viewer1', role: 'read' });

  const srv = await startServer(config, {
    createServer: fakeHttpServer, store, stderr: sink(), schedulerOptions: { pass: async () => 0 },
  });
  t.after(async () => {
    await srv.close();
    store.close();
  });

  const auth = (token) => ({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' });

  // HTTP: read user can read, denied operator writes and owner admin ops.
  assert.equal((await srv.server.dispatch('GET', '/api/tasks', { headers: auth(reader.token) })).status, 200);
  assert.equal((await srv.server.dispatch('GET', '/api/whoami', { headers: auth(reader.token) })).json.role, 'read');
  assert.equal((await srv.server.dispatch('POST', '/api/tasks', {
    headers: auth(reader.token), body: JSON.stringify({ project: 'p', title: 'Nope' }),
  })).status, 403);
  assert.equal((await srv.server.dispatch('GET', '/api/users', { headers: auth(reader.token) })).status, 403);

  // HTTP: operator can create/comment tasks (stamping author = ops1), denied owner ops (users, config_set, mod_*).
  const created = await srv.server.dispatch('POST', '/api/tasks', {
    headers: auth(operator.token), body: JSON.stringify({ project: 'p', title: 'Allowed' }),
  });
  assert.equal(created.status, 201);
  const commented = await srv.server.dispatch('POST', `/api/tasks/${created.json.id}/comments`, {
    headers: auth(operator.token), body: JSON.stringify({ body: 'Operator note' }),
  });
  assert.equal(commented.status, 201);
  assert.equal(commented.json.author, 'ops1');
  const mem = await srv.server.dispatch('POST', '/api/memory', {
    headers: auth(operator.token), body: JSON.stringify({ text: 'Ops memory' }),
  });
  assert.equal(mem.status, 201);
  assert.equal(mem.json.author, 'ops1');
  assert.equal((await srv.server.dispatch('GET', '/api/users', { headers: auth(operator.token) })).status, 403);
  assert.equal((await srv.server.dispatch('PUT', '/api/config', {
    headers: auth(operator.token), body: JSON.stringify({ config: { policy: { approval_timeout_minutes: 15 } } }),
  })).status, 403);

  // HTTP: owner can perform owner operations.
  const userList = await srv.server.dispatch('GET', '/api/users', { headers: auth(owner.token) });
  assert.equal(userList.status, 200);
  assert.equal(userList.json.length, 3);

  // MCP: tools/list filters by role, and tools/call enforces role + records acting user.
  const readerMcp = await sendMcp(config, store, [
    { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'whoami', arguments: {} } },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'task_add', arguments: { project: 'p', title: 'Denied' } } },
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'user_list', arguments: {} } },
  ], { token: reader.token });
  const readerToolNames = readerMcp[0].result.tools.map((tool) => tool.name);
  assert.ok(readerToolNames.includes('task_list'));
  assert.ok(!readerToolNames.includes('task_add'));
  assert.ok(!readerToolNames.includes('user_list'));
  assert.equal(readerMcp[1].result.structuredContent.name, 'viewer1');
  assert.equal(readerMcp[2].result.isError, true);
  assert.match(readerMcp[2].result.structuredContent.error, /requires role 'operator'/);
  assert.equal(readerMcp[3].result.isError, true);
  assert.match(readerMcp[3].result.structuredContent.error, /requires role 'owner'/);

  const opsMcp = await sendMcp(config, store, [
    { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'memory_add', arguments: { text: 'MCP ops note' } } },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'config_set', arguments: { policy: { approval_timeout_minutes: 10 } } } },
  ], { user: 'ops1' });
  const opsToolNames = opsMcp[0].result.tools.map((tool) => tool.name);
  assert.ok(opsToolNames.includes('memory_add'));
  assert.ok(!opsToolNames.includes('config_set'));
  assert.ok(!opsToolNames.includes('user_add'));
  assert.equal(opsMcp[1].result.isError, undefined);
  assert.equal(opsMcp[1].result.structuredContent.author, 'ops1');
  assert.equal(opsMcp[2].result.isError, true);
  assert.match(opsMcp[2].result.structuredContent.error, /requires role 'owner'/);

  const ownerMcp = await sendMcp(config, store, [
    { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'user_list', arguments: {} } },
  ], { token: owner.token });
  assert.ok(ownerMcp[0].result.tools.some((tool) => tool.name === 'user_list'));
  assert.equal(ownerMcp[1].result.isError, undefined);
  assert.equal(ownerMcp[1].result.structuredContent.items.length, 3);
});

test('panel login controller and role-hiding logic filter navigation and operations per role', async () => {
  // Pure role visibility against the live registry UI model.
  const model = buildUiModel(buildRegistrySchema());
  const readGroups = visibleGroups(model, 'read').map((g) => g.id);
  const opsGroups = visibleGroups(model, 'operator').map((g) => g.id);
  const ownerGroups = visibleGroups(model, 'owner').map((g) => g.id);

  assert.ok(!readGroups.includes('user'), 'read role cannot see Users group');
  assert.ok(!readGroups.includes('mod'), 'read role cannot see Mods group');
  assert.ok(!opsGroups.includes('user'), 'operator role cannot see Users group');
  assert.ok(!opsGroups.includes('mod'), 'operator role cannot see Mods group');
  assert.ok(ownerGroups.includes('user'), 'owner role sees Users group');
  assert.ok(ownerGroups.includes('mod'), 'owner role sees Mods group');
  assert.ok(readGroups.includes('task'), 'read role still sees readable groups like Tasks');
  assert.ok(readGroups.includes('approval'), 'read role sees Approvals list');

  const taskGroup = model.groups.find((g) => g.id === 'task');
  const taskAddOp = taskGroup.operations.find((op) => op.mcp === 'task_add');
  assert.equal(isGroupVisible(taskGroup, 'read'), true);
  assert.equal(canUseOperation(taskGroup.primaryList, 'read'), true);
  assert.equal(canUseOperation(taskAddOp, 'read'), false);
  assert.equal(canUseOperation(taskAddOp, 'operator'), true);
  assert.equal(canUseOperation(model.groups.find((g) => g.id === 'config').operations.find((o) => o.mcp === 'config_set'), 'operator'), false);
  assert.equal(canUseOperation(model.groups.find((g) => g.id === 'config').operations.find((o) => o.mcp === 'config_set'), 'owner'), true);

  assert.equal(hasRole('owner', 'operator'), true);
  assert.equal(hasRole('operator', 'owner'), false);
  assert.equal(hasRole('unknown', 'read'), false);

  // Pure login controller transitions: bootstrap -> unauthenticated -> authenticated -> logout.
  let mode = 'bootstrap';
  let clearedBearer = false;
  const fakeApi = {
    async whoami() {
      if (mode === 'bootstrap') {
        const err = new Error('no users configured');
        err.status = 401;
        err.payload = { bootstrap_required: true };
        throw err;
      }
      if (mode === 'unauthenticated') {
        const err = new Error('authentication required');
        err.status = 401;
        err.payload = {};
        throw err;
      }
      return { name: 'alice', role: 'owner', auth: 'cookie' };
    },
    async login(token) {
      if (token !== 'good-tok') {
        const err = new Error('invalid token');
        err.status = 401;
        err.payload = {};
        throw err;
      }
      mode = 'authenticated';
      return { name: 'alice', role: 'owner', auth: 'cookie' };
    },
    async logout() {
      mode = 'unauthenticated';
      return { ok: true };
    },
    setBearerToken(v) { if (v === null) clearedBearer = true; },
  };

  const ctrl = createAuthController({ api: fakeApi });
  assert.equal((await ctrl.checkSession()).status, 'bootstrap');

  mode = 'unauthenticated';
  assert.equal((await ctrl.checkSession()).status, 'unauthenticated');

  const emptyAttempt = await ctrl.login('   ');
  assert.equal(emptyAttempt.ok, false);
  assert.match(emptyAttempt.state.error, /paste an API token/i);

  const badAttempt = await ctrl.login('wrong-tok');
  assert.equal(badAttempt.ok, false);
  assert.equal(badAttempt.state.status, 'unauthenticated');

  const goodAttempt = await ctrl.login('  good-tok  ');
  assert.equal(goodAttempt.ok, true);
  assert.equal(goodAttempt.state.status, 'authenticated');
  assert.equal(goodAttempt.state.user.name, 'alice');

  const afterLogout = await ctrl.logout();
  assert.equal(afterLogout.status, 'unauthenticated');
  assert.equal(afterLogout.user, null);
  assert.equal(clearedBearer, true);
});

test('migrations 37 and 38 upgrade a v36 database cleanly and preserve existing rows', () => {
  const file = path.join(tmpDir(), 'upgrade38.db');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON');
  try {
    assert.equal(migrate(db, MIGRATIONS.slice(0, 36)), 36);
    const now = '2026-12-13T10:00:00.000Z';
    db.prepare('INSERT INTO members (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('mem00001', 'Builder', now, now);
    db.prepare('INSERT INTO tasks (id, project, title, status, priority, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('tsk00001', 'app', 'Keep me', 'open', 'medium', now, now);

    assert.equal(migrate(db, MIGRATIONS), LATEST_SCHEMA_VERSION);
    assert.equal(LATEST_SCHEMA_VERSION, 38);

    // Existing rows preserved with default empty-list approval column.
    const member = db.prepare('SELECT id, name, approval FROM members WHERE id = ?').get('mem00001');
    assert.deepEqual({ ...member }, { id: 'mem00001', name: 'Builder', approval: '[]' });
    const task = db.prepare('SELECT id, title, approval FROM tasks WHERE id = ?').get('tsk00001');
    assert.deepEqual({ ...task }, { id: 'tsk00001', title: 'Keep me', approval: '[]' });

    // New tables exist and work with foreign-key cascade and updated_seq trigger.
    db.prepare('INSERT INTO users (name, role, token_hash, created_at) VALUES (?, ?, ?, ?)')
      .run('alice', 'owner', hashToken('tok-1'), now);
    db.prepare('INSERT INTO user_identities (identity, user_name, created_at) VALUES (?, ?, ?)')
      .run('proxy:alice', 'alice', now);
    db.prepare('DELETE FROM users WHERE name = ?').run('alice');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM user_identities').get().n, 0);

    const inserted = db.prepare('INSERT INTO approvals (action, status, created_at, expires_at) VALUES (?, ?, ?, ?)')
      .run('Bash(git push:*)', 'pending', now, '2026-12-13T10:30:00.000Z');
    const aprId = Number(inserted.lastInsertRowid);
    const before = db.prepare('SELECT updated_seq FROM approvals WHERE id = ?').get(aprId).updated_seq;
    assert.ok(before > 0);
    db.prepare("UPDATE approvals SET status = 'approved' WHERE id = ?").run(aprId);
    const after = db.prepare('SELECT updated_seq FROM approvals WHERE id = ?').get(aprId).updated_seq;
    assert.ok(after > before);
  } finally {
    db.close();
  }
});
