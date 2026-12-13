import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { main } from '../src/cli.js';
import { loadConfig } from '../src/config.js';
import { ConfigError } from '../src/errors.js';
import {
  COOKIE_NAME, allowedAddresses, exposureWarning, generateToken, isLoopback, isWildcard, parsePublicUrl,
  makeRoutes, startServer, taskFromPrompt,
} from '../src/server.js';
import { openStore } from '../src/store.js';
import { RECURRING_TASK, fakeHttpServer, makeTaskWorkspace, sink, tmpDir } from './helpers.js';

const TOKEN = 'test-token-123';

/** In-memory HTTP handler with injected scheduler and no listening socket. */
async function serve(t, { config = {}, host = '127.0.0.1', publicUrl = null, ...options } = {}) {
  const ws = makeTaskWorkspace([RECURRING_TASK], { ...config, server: { host, port: 0, public_url: publicUrl } });
  const cfg = loadConfig(ws.configPath);
  const spawned = [];
  const srv = await startServer(cfg, {
    createServer: fakeHttpServer, token: TOKEN, stderr: sink(), schedulerOptions: { pass: async () => 0 }, spawnTask: (c, id, dryRun) => { spawned.push({ id, dryRun }); return 4242; }, ...options,
  });
  t.after(() => srv.close());
  return { ...ws, config: cfg, srv, spawned };
}

/** Send a request with full control of the headers. auth: 'bearer' (default), 'cookie' or 'none'. */
async function request(srv, method, pathname, {
  headers = {}, body, auth = 'bearer', contentType = 'application/json', connect = '127.0.0.1',
} = {}) {
  const h = { Host: `${connect.includes(':') ? `[${connect}]` : connect}:${srv.port}`, ...headers };
  if (auth === 'bearer') h.Authorization = `Bearer ${srv.token}`;
  if (auth === 'cookie') h.Cookie = `${COOKIE_NAME}=${srv.token}`;
  const payload = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
  if (payload !== undefined && contentType) h['Content-Type'] = contentType;
  return srv.server.dispatch(method, pathname, { headers: h, body: payload });
}

test('API recurring task endpoints cover create list show pause resume delete and detached run', async (t) => {
  const ws = makeTaskWorkspace([]);
  const db = openStore(ws.root);
  t.after(() => db.close());
  db.createMember({ name: 'Worker' });
  const started = [];
  const routes = makeRoutes({ config: loadConfig(ws.configPath), store: db,
    spawnTask: (_, id, dryRun) => { started.push({ id, dryRun }); return 5252; } });
  const call = (method, url, body = {}, query = new URLSearchParams()) => {
    const route = routes.find(([m, pattern]) => m === method && pattern.test(url));
    assert.ok(route, `${method} ${url}`);
    return route[2](route[1].exec(url).slice(1), query, body, {});
  };
  const [code, task] = await call('POST', '/api/tasks', { title: 'Queue', goal: 'Watch queue', member: 'Worker', adaptive: true });
  assert.equal(code, 201);
  const id = task.id;
  assert.equal((await call('GET', '/api/tasks', {}, new URLSearchParams('recurring=1&status=open')))[0].id, id);
  assert.deepEqual((await call('GET', `/api/tasks/${id}`)).runs, []);
  assert.equal((await call('POST', `/api/tasks/${id}/pause`)).status, 'paused');
  assert.equal((await call('POST', `/api/tasks/${id}/resume`)).status, 'open');
  const run = await call('POST', `/api/tasks/${id}/run`, { dry_run: true });
  assert.equal(run[0], 202);
  assert.deepEqual(started, [{ id, dryRun: true }]);
  assert.equal((await call('DELETE', `/api/tasks/${id}`)).removed, true);
  await assert.rejects(async () => call('GET', `/api/tasks/${id}`), /task not found/);
});

test('API /api/tasks/runs returns joined rounds and rejects invalid cursors, limits, dates and teams', async (t) => {
  const ws = makeTaskWorkspace([]);
  const db = openStore(ws.root);
  t.after(() => db.close());
  const team = db.createTeam({ name: 'Test team' });
  const task = db.createTask({ goal: 'Review queue', title: 'Queue', member_id: team.lead.id, recurrence: 'adaptive' });
  const old = db.startRun({ kind: 'task', taskId: task.id, memberId: team.lead.id, name: 'Queue', logDir: null, startedAt: '2026-12-03T09:00:00.000Z' });
  db.startRun({ kind: 'task', taskId: task.id, memberId: team.lead.id, name: 'Queue', logDir: null, startedAt: '2026-12-03T09:05:00.000Z' });
  db.db.prepare('UPDATE runs SET status = ?, ended_at = ? WHERE id = ?')
    .run('ok', '2026-12-03T10:05:00.000Z', old);
  const routes = makeRoutes({ config: loadConfig(ws.configPath), store: db });
  const route = routes.find(([method, pattern]) => method === 'GET' && pattern.test('/api/tasks/runs'));
  const call = (query) => route[2]([], new URLSearchParams(query), {}, {});
  const [run] = call(new URLSearchParams({ team: team.name, changed_since: '2026-12-03T10:00:00Z' }));
  assert.equal(run.id, old);
  assert.deepEqual(call(new URLSearchParams({ changed_since: '2026-12-03T11:00:00+01:00' })).map((row) => row.id), [old]);
  assert.deepEqual(run.team, { id: team.id, name: team.name });
  assert.deepEqual(run.task, { id: task.id, title: 'Queue', name: null, persona: null, source: 'store' });
  for (const query of ['after=-1', 'after=1.5', 'limit=0', 'limit=501', 'changed_since=tomorrow',
    'changed_since=2026-02-30T10:00:00Z', 'team=']) {
    assert.throws(() => call(query), (err) => err.status === 400, query);
  }
});

test('API POST /api/tasks/:id/wake accumulates reasons and answers 404, 409 and 400', (t) => {
  const ws = makeTaskWorkspace([]);
  const db = openStore(ws.root);
  t.after(() => db.close());
  const member = db.createMember({ name: 'Worker' });
  const routes = makeRoutes({ config: loadConfig(ws.configPath), store: db });
  const call = (url, body = {}) => {
    const route = routes.find(([m, pattern]) => m === 'POST' && pattern.test(url));
    assert.ok(route, url);
    return route[2](route[1].exec(url).slice(1), new URLSearchParams(), body, {});
  };
  const task = db.createTask({ goal: 'Watch queue', title: 'Queue', member_id: member.id, recurrence: 'adaptive' });
  const paused = db.createTask({ goal: 'Paused one', title: 'Paused', member_id: member.id, recurrence: 'adaptive' });
  db.setTaskStatus(paused.id, 'paused');
  assert.deepEqual(call(`/api/tasks/${task.id}/wake`).wake_reasons, []);
  assert.deepEqual(call(`/api/tasks/${task.id}/wake`, { reason: 'queue grew' }).wake_reasons, ['queue grew']);
  assert.deepEqual(call(`/api/tasks/${task.id}/wake`, { reason: 'deploy done' }).wake_reasons, ['queue grew', 'deploy done']);
  assert.throws(() => call('/api/tasks/nope0000/wake'), (err) => err.status === 404 && /task not found/.test(err.message));
  assert.throws(() => call(`/api/tasks/${paused.id}/wake`), (err) => err.status === 409 && /only open tasks/.test(err.message));
  assert.throws(() => call(`/api/tasks/${task.id}/wake`, { reason: 5 }), (err) => err.status === 400);
});

test('API recurring task creation rejects a missing persona with a client error', async (t) => {
  const ws = makeTaskWorkspace([]);
  const db = openStore(ws.root);
  t.after(() => db.close());
  db.createMember({ name: 'Worker' });
  const routes = makeRoutes({ config: loadConfig(ws.configPath), store: db });
  const route = routes.find(([method, pattern]) => method === 'POST' && pattern.test('/api/tasks'));
  await assert.rejects(async () => route[2]([], new URLSearchParams(), { title: 'Queue', goal: 'Watch queue', member: 'Worker', adaptive: true, persona: 'nobody' }),
    (err) => err.status === 400 && /task persona 'nobody': persona file not found/.test(err.message));
  assert.deepEqual(db.listTasks({ recurring: true, status: 'all' }), []);
});

test('API PATCH /api/tasks/:id updates recurring task fields, clears with null, and enforces 404, 400, auth, origin, and content-type', async (t) => {
  const { srv, root } = await serve(t, { publicUrl: 'http://api.example.test:4317' });
  const db = openStore(root);
  db.createMember({ name: 'Worker' });
  db.close();
  const host = { Host: 'api.example.test:4317' };
  const created = await request(srv, 'POST', '/api/tasks', {
    headers: host,
    body: { goal: 'Watch queue', title: 'Queue', member: 'Worker', adaptive: true, persona: 'dev', size: 'small', mode: 'read', project: 'p1' },
  });
  assert.equal(created.status, 201);
  const { id } = created.json;
  const updated = await request(srv, 'PATCH', `/api/tasks/${id}`, {
    headers: host,
    body: { title: 'Renamed', goal: 'Clear queue', mode: 'write', size: 'large' },
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.json.title, 'Renamed');
  assert.equal(updated.json.goal, 'Clear queue');
  assert.equal(updated.json.mode, 'write');
  assert.equal(updated.json.size, 'large');
  const cleared = await request(srv, 'PATCH', `/api/tasks/${id}`, {
    headers: host,
    body: { persona: null, size: null, project: null },
  });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.json.persona, null);
  assert.equal(cleared.json.size, null);
  assert.equal(cleared.json.project, null);
  assert.equal((await request(srv, 'PATCH', '/api/tasks/missing0', { headers: host, body: { title: 'X' } })).status, 404);
  for (const body of [{}, { persona: 'nobody' }, { title: ' ' }, { goal: null }, { mode: 'bad' }, { size: 'xl' }, { extra: 1 }]) {
    assert.equal((await request(srv, 'PATCH', `/api/tasks/${id}`, { headers: host, body })).status, 400, JSON.stringify(body));
  }
  assert.equal((await request(srv, 'PATCH', `/api/tasks/${id}`, { auth: 'none', headers: host, body: { title: 'No auth' } })).status, 401);
  assert.equal((await request(srv, 'PATCH', `/api/tasks/${id}`, { headers: { ...host, Origin: 'http://evil.example' }, body: { title: 'X' } })).status, 403);
  assert.equal((await request(srv, 'PATCH', `/api/tasks/${id}`, { headers: host, body: '{"title":"X"}', contentType: 'text/plain' })).status, 415);
});

test('API done_since includes open and recent done tasks with status filters', async (t) => {
  const { root, srv } = await serve(t);
  const db = openStore(root);
  const open = db.createTask({ project: 'p', title: 'Open' }).id;
  const old = db.createTask({ project: 'p', title: 'Old' }).id;
  const recent = db.createTask({ project: 'p', title: 'Recent' }).id;
  db.updateTask(old, { status: 'done' });
  db.updateTask(recent, { status: 'done' });
  db.db.prepare('UPDATE tasks SET done_at = ? WHERE id = ?').run('2026-01-01T00:00:00+00:00', old);
  db.db.prepare('UPDATE tasks SET done_at = ? WHERE id = ?').run('2026-01-03T00:00:00+00:00', recent);
  db.close();
  const all = await request(srv, 'GET', '/api/tasks?done_since=2026-01-02');
  assert.equal(all.status, 200);
  assert.deepEqual(all.json.map((row) => row.id), [open, recent]);
  const done = await request(srv, 'GET', '/api/tasks?status=done&done_since=2026-01-02');
  assert.deepEqual(done.json.map((row) => row.id), [recent]);
  assert.equal((await request(srv, 'GET', '/api/tasks?done_since=2026-02-30')).status, 400);
});

test('API lists projects and adds project_name to one-off and recurring tasks', async (t) => {
  let projectLookups = 0;
  const projectId = '01m7x20s0mgk68grscr1vtf6ar';
  const ext = {
    async listProjects() { projectLookups += 1; return [{ id: projectId, name: 'Planning' }]; },
    async upsertTask({ task }) { return { ref: task.id }; },
  };
  const { srv, root } = await serve(t, {
    syncExtensions: { remote: ext },
    config: { tasks: [{ ...RECURRING_TASK, project: projectId, team: 'Nova' }] },
  });
  const db = openStore(root);
  db.createTask({ project: projectId, title: 'One' });
  db.close();
  const projects = await request(srv, 'GET', '/api/projects');
  assert.deepEqual(projects.json, [{ id: projectId, name: 'Planning' }]);
  const tasks = await request(srv, 'GET', '/api/tasks');
  assert.equal(tasks.json[0].project_name, 'Planning');
  assert.equal(projectLookups, 2);
  const recurring = await request(srv, 'GET', '/api/tasks?recurring=1');
  assert.equal(recurring.json[0].project_name, 'Planning');
  assert.equal(recurring.json[0].team_name, 'Nova');
  assert.equal(projectLookups, 3);
});

test('API task listing falls back to project IDs when project names fail', async (t) => {
  const ext = {
    async listProjects() { throw new Error('offline'); },
  };
  const { srv, root } = await serve(t, { syncExtensions: { remote: ext } });
  const db = openStore(root);
  db.createTask({ project: 'external-id', title: 'One' });
  db.close();
  const tasks = await request(srv, 'GET', '/api/tasks');
  assert.equal(tasks.status, 200);
  assert.equal(tasks.json[0].project_name, 'external-id');
});

test('without a UI, the root gives a JSON hint and other non-API paths return JSON 404', async (t) => {
  const { srv } = await serve(t);
  const page = await request(srv, 'GET', '/', { auth: 'none' });
  assert.equal(page.status, 200);
  assert.deepEqual(page.json, { name: 'crewboss', api: '/api/', ui: null });
  assert.equal((await request(srv, 'GET', '/missing', { auth: 'none' })).status, 404);
});

test('responses use the exact self-only CSP and other security headers', async (t) => {
  const { srv } = await serve(t);
  const page = await request(srv, 'GET', '/', { auth: 'none' });
  assert.equal(page.headers['content-security-policy'], "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  assert.equal(page.headers['x-content-type-options'], 'nosniff');
  assert.equal(page.headers['x-frame-options'], 'DENY');
  assert.equal(page.headers['referrer-policy'], 'no-referrer');
});

function makeUi() {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'index.html'), '<h1>Custom office</h1>');
  return dir;
}

test('serve rejects a configured missing UI directory with a ConfigError', async () => {
  const { root, configPath } = makeTaskWorkspace([], { ui: 'missing-ui' });
  const config = loadConfig(configPath);
  await assert.rejects(startServer({ ...config, server: { host: '127.0.0.1', port: 0, public_url: null } }, { createServer: fakeHttpServer, schedulerOptions: { pass: async () => 0 } }), (err) => err instanceof ConfigError
    && err.message.includes('missing-ui')
    && err.message.includes(path.join(root, 'missing-ui'))
    && err.message.includes('does not exist'));
});

test('serve rejects a configured UI file or directory without index.html', async () => {
  const { root, configPath } = makeTaskWorkspace();
  const original = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  fs.writeFileSync(path.join(root, 'file-ui'), 'x');
  fs.mkdirSync(path.join(root, 'empty-ui'));
  for (const [ui, reason] of [['file-ui', 'not a directory'], ['empty-ui', 'no index.html']]) {
    fs.writeFileSync(configPath, JSON.stringify({ ...original, ui }));
    await assert.rejects(startServer(loadConfig(configPath), { createServer: fakeHttpServer, schedulerOptions: { pass: async () => 0 } }), (err) => err instanceof ConfigError
      && err.message.includes(ui) && err.message.includes(path.join(root, ui)) && err.message.includes(reason));
  }
});

test('configured UI serves index, nested files and fixed content types with GET and HEAD', async (t) => {
  const ui = makeUi();
  fs.mkdirSync(path.join(ui, 'assets'));
  fs.writeFileSync(path.join(ui, 'assets', 'app.mjs'), 'export const ok = true;');
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8', '.map': 'application/json; charset=utf-8' };
  for (const ext of Object.keys(types)) fs.writeFileSync(path.join(ui, `asset${ext}`), ext);
  const { srv } = await serve(t, { config: { ui } });
  const page = await request(srv, 'GET', '/', { auth: 'none' });
  assert.equal(page.status, 200);
  assert.equal(page.text, '<h1>Custom office</h1>');
  assert.equal((await request(srv, 'GET', '/assets/app.mjs', { auth: 'none' })).text, 'export const ok = true;');
  assert.equal((await request(srv, 'HEAD', '/assets/app.mjs', { auth: 'none' })).text, '');
  for (const [ext, type] of Object.entries(types)) {
    assert.equal((await request(srv, 'GET', `/asset${ext}`, { auth: 'none' })).headers['content-type'], type, ext);
  }
});

test('configured UI rejects unknown extensions, traversal, dotfiles, directories and escaping symlinks', async (t) => {
  const ui = makeUi();
  fs.writeFileSync(path.join(ui, 'secret.bin'), 'secret');
  fs.writeFileSync(path.join(ui, '.hidden.txt'), 'secret');
  fs.mkdirSync(path.join(ui, 'folder'));
  fs.writeFileSync(path.join(ui, 'folder', '.hidden.txt'), 'secret');
  const outside = tmpDir();
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(ui, 'linked.txt'));
  fs.symlinkSync(outside, path.join(ui, 'linked-dir'));
  const { srv } = await serve(t, { config: { ui } });
  for (const pathname of ['/secret.bin', '/../secret.txt', '/%2e%2e/secret.txt', '/%2e%2e/api/status', '/folder/%2e%2e/%2e%2e/secret.txt', '/.hidden.txt', '/folder/.hidden.txt', '/folder', '/linked.txt', '/linked-dir/secret.txt']) {
    assert.equal((await request(srv, 'GET', pathname, { auth: 'none' })).status, 404, pathname);
  }
  assert.equal((await request(srv, 'POST', '/', { auth: 'none', body: {} })).status, 405);
});

test('token URL redirects and sets the cookie with a configured UI', async (t) => {
  const { srv } = await serve(t, { config: { ui: makeUi() } });
  const signed = await request(srv, 'GET', `/?token=${TOKEN}`, { auth: 'none' });
  assert.equal(signed.status, 303);
  assert.equal(signed.headers.location, '/');
  assert.match(signed.headers['set-cookie'][0], /HttpOnly; SameSite=Strict/);
  assert.equal((await request(srv, 'GET', '/', { auth: 'cookie' })).text, '<h1>Custom office</h1>');
});

test('the API refuses a missing or wrong token and accepts it by cookie or Bearer header when exposed', async (t) => {
  const { srv } = await serve(t, { publicUrl: 'http://api.example.test:4317' });
  const host = { Host: 'api.example.test:4317' };
  assert.equal((await request(srv, 'GET', '/api/status', { auth: 'none', headers: host })).status, 401);
  assert.equal((await request(srv, 'GET', '/api/status', { auth: 'none', headers: { ...host, Cookie: `${COOKIE_NAME}=wrong` } })).status, 401);
  assert.equal((await request(srv, 'GET', '/api/status', { auth: 'none', headers: { ...host, Authorization: 'Bearer wrong' } })).status, 401);
  assert.equal((await request(srv, 'GET', '/api/status', { auth: 'none', headers: { ...host, Authorization: `Basic ${TOKEN}` } })).status, 401);
  const missing = await request(srv, 'POST', '/api/memory', { auth: 'none', body: { text: 'x' }, headers: host });
  assert.equal(missing.status, 401);
  assert.deepEqual(missing.json, { error: 'missing or invalid token' });
  const byCookie = await request(srv, 'GET', '/api/status', { auth: 'cookie', headers: host });
  assert.equal(byCookie.status, 200);
  assert.deepEqual(byCookie.json.sync, []);
  assert.equal(byCookie.json.tasks, 0);
  assert.equal(byCookie.json.recurringTasks, 1);
  assert.equal(byCookie.json.fullTextSearch, true);
  assert.equal(typeof byCookie.json.serve.uptime_ms, 'number');
  assert.deepEqual(byCookie.json.services, []);
  assert.deepEqual(byCookie.json.deliveries, []);
  assert.deepEqual(byCookie.json.running_rounds, []);
  assert.deepEqual(byCookie.json.error_backoff, []);
  assert.deepEqual(byCookie.json.sync_outbox, { pending: 0, last_error: null, by_extension: [] });
  assert.equal((await request(srv, 'GET', '/api/status', { headers: host })).status, 200);
});

test('loopback without a configured token allows API requests', async (t) => {
  const { srv } = await serve(t, { token: null, env: {} });
  assert.equal(srv.token, null);
  assert.equal((await request(srv, 'GET', '/api/status', { auth: 'none' })).status, 200);
});

test('loopback without a token still rejects foreign Origin, wrong Host, and non-JSON writes', async (t) => {
  const { srv } = await serve(t, { token: null, env: {} });
  const foreign = await request(srv, 'POST', '/api/memory', {
    auth: 'none', body: { text: 'x' }, headers: { Origin: 'http://evil.example' },
  });
  assert.equal(foreign.status, 403);
  const wrongHost = await request(srv, 'GET', '/api/status', { auth: 'none', headers: { Host: `evil.example:${srv.port}` } });
  assert.equal(wrongHost.status, 403);
  const nonJson = await request(srv, 'POST', '/api/memory', { auth: 'none', body: { text: 'x' }, contentType: 'text/plain' });
  assert.equal(nonJson.status, 415);
});

test('opening the printed URL sets an HttpOnly SameSite=Strict cookie and drops the token from the address', async (t) => {
  const { srv } = await serve(t);
  assert.equal(srv.url, `http://127.0.0.1:${srv.port}`);
  const signIn = await request(srv, 'GET', `/?token=${TOKEN}`, { auth: 'none' });
  assert.equal(signIn.status, 303);
  assert.equal(signIn.headers.location, '/');
  const [cookie] = signIn.headers['set-cookie'];
  assert.match(cookie, new RegExp(`^${COOKIE_NAME}=${TOKEN}; `));
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  assert.match(cookie, /Path=\//);
  assert.match(cookie, /Max-Age=2592000/, 'the cookie survives closing the browser for 30 days');
  const wrong = await request(srv, 'GET', '/?token=wrong', { auth: 'none' });
  assert.equal(wrong.status, 200);
  assert.equal(wrong.headers['set-cookie'], undefined);
});

test('a Host header other than the configured host and port is refused', async (t) => {
  const { srv } = await serve(t);
  for (const host of ['evil.example', `evil.example:${srv.port}`, `[::1]:${srv.port}`, '127.0.0.1:1', '127.0.0.1', 'localhost']) {
    const res = await request(srv, 'GET', '/api/status', { headers: { Host: host } });
    assert.equal(res.status, 403, host);
    assert.deepEqual(res.json, { error: 'invalid Host header' });
  }
  assert.equal((await request(srv, 'GET', '/', { auth: 'none', headers: { Host: 'evil.example' } })).status, 403);
  assert.equal((await request(srv, 'GET', '/api/status', { headers: { Host: `127.0.0.1:${srv.port}` } })).status, 200);
});

test('a request from another origin is refused', async (t) => {
  const { srv } = await serve(t);
  const foreign = await request(srv, 'POST', '/api/memory', { body: { text: 'x' }, headers: { Origin: 'http://evil.example' } });
  assert.equal(foreign.status, 403);
  assert.deepEqual(foreign.json, { error: 'cross-origin requests are not allowed' });
  const same = await request(srv, 'POST', '/api/memory', { body: { text: 'x' }, headers: { Origin: srv.origin } });
  assert.equal(same.status, 201);
});

test('writes need Content-Type application/json and a JSON object body', async (t) => {
  const { srv } = await serve(t);
  for (const contentType of [null, 'text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data']) {
    const res = await request(srv, 'POST', '/api/memory', { body: '{"text":"x"}', contentType });
    assert.equal(res.status, 415, String(contentType));
    assert.deepEqual(res.json, { error: 'writes must send Content-Type: application/json' });
  }
  assert.equal((await request(srv, 'POST', '/api/memory', { body: '{"text":', contentType: 'application/json' })).status, 400);
  assert.equal((await request(srv, 'POST', '/api/memory', { body: '[1]' })).status, 400);
  assert.equal((await request(srv, 'POST', '/api/memory', { body: { text: 'x'.repeat(1_100_000) } })).status, 413);
  assert.equal((await request(srv, 'POST', '/api/memory', { body: { text: 'ok' }, contentType: 'application/json; charset=utf-8' })).status, 201);
  assert.equal((await request(srv, 'DELETE', '/api/memory/1')).status, 415, 'DELETE is a write too');
});

test('tasks can be created, listed, read, edited and commented through the API', async (t) => {
  const { srv, root } = await serve(t);
  const db = openStore(root);
  db.createMember({ name: 'ana' });
  db.close();
  const created = await request(srv, 'POST', '/api/tasks', { body: { project: 'web', title: 'Fix footer', priority: 'high', notes: 'n' } });
  assert.equal(created.status, 201);
  const { id } = created.json;
  const list = await request(srv, 'GET', '/api/tasks?status=all&project=web');
  assert.deepEqual(list.json.map((task) => [task.id, task.title, task.priority, task.status]), [[id, 'Fix footer', 'high', 'open']]);
  const edited = await request(srv, 'PATCH', `/api/tasks/${id}`, { body: { status: 'in_progress', member: 'ana' } });
  assert.equal(edited.status, 200);
  assert.equal(edited.json.status, 'in_progress');
  assert.equal(edited.json.member_name, 'ana');
  const comment = await request(srv, 'POST', `/api/tasks/${id}/comments`, { body: { body: 'On it' } });
  assert.equal(comment.status, 201);
  assert.equal(comment.json.author, 'web');
  const shown = await request(srv, 'GET', `/api/tasks/${id}`);
  assert.deepEqual(shown.json.comments.map((c) => [c.author, c.body]), [['web', 'On it']]);
  await request(srv, 'PATCH', `/api/tasks/${id}`, { body: { status: 'done' } });
  assert.deepEqual((await request(srv, 'GET', '/api/tasks')).json, []);
});

test('task validation errors are 400 and missing tasks 404', async (t) => {
  const { srv } = await serve(t);
  assert.equal((await request(srv, 'POST', '/api/tasks', { body: { project: 'web' } })).status, 400);
  assert.equal((await request(srv, 'POST', '/api/tasks', { body: { project: 'web', title: 'x', priority: 'urgent' } })).status, 400);
  assert.equal((await request(srv, 'GET', '/api/tasks?status=later')).status, 400);
  const { id } = (await request(srv, 'POST', '/api/tasks', { body: { project: 'web', title: 'x' } })).json;
  assert.equal((await request(srv, 'PATCH', `/api/tasks/${id}`, { body: {} })).status, 400);
  assert.equal((await request(srv, 'PATCH', `/api/tasks/${id}`, { body: { status: 'all' } })).status, 400);
  assert.equal((await request(srv, 'PATCH', `/api/tasks/${id}`, { body: { title: ' ' } })).status, 400);
  assert.equal((await request(srv, 'PATCH', `/api/tasks/${id}`, { body: { notes: 3 } })).status, 400);
  assert.equal((await request(srv, 'POST', `/api/tasks/${id}/comments`, { body: { body: '' } })).status, 400);
  assert.equal((await request(srv, 'GET', '/api/tasks/missing')).status, 404);
  assert.equal((await request(srv, 'PATCH', '/api/tasks/missing', { body: { title: 'y' } })).status, 404);
  assert.equal((await request(srv, 'POST', '/api/tasks/missing/comments', { body: { body: 'y' } })).status, 404);
});

test('task API accepts, returns and clears due dates', async (t) => {
  const { srv } = await serve(t);
  const created = await request(srv, 'POST', '/api/tasks', { body: { project: 'web', title: 'A', due: '2026-11-24' } });
  assert.equal(created.status, 201);
  const { id } = created.json;
  assert.equal((await request(srv, 'GET', '/api/tasks')).json[0].due, '2026-11-24');
  const updated = await request(srv, 'PATCH', `/api/tasks/${id}`, { body: { due: '2026-11-25' } });
  assert.equal(updated.status, 200);
  assert.equal(updated.json.due, '2026-11-25');
  assert.equal((await request(srv, 'GET', `/api/tasks/${id}`)).json.due, '2026-11-25');
  assert.equal((await request(srv, 'PATCH', `/api/tasks/${id}`, { body: { due: null } })).json.due, null);
  assert.equal((await request(srv, 'POST', '/api/tasks', { body: { project: 'web', title: 'Bad', due: '2026-02-30' } })).status, 400);
  assert.equal((await request(srv, 'PATCH', `/api/tasks/${id}`, { body: { due: 12 } })).status, 400);
});

test('with file sync configured, task endpoints store in SQLite and mirror to tasks.json', async (t) => {
  const { srv, root } = await serve(t, { config: { sync: [{ type: 'file', dir: 'reports' }] } });
  const added = await request(srv, 'POST', '/api/tasks', { body: { project: 'p', title: 'File task' } });
  assert.equal(added.status, 201);
  const res = await request(srv, 'GET', '/api/tasks');
  assert.equal(res.status, 200);
  assert.equal(res.json[0].id, added.json.id);
  const mirrored = JSON.parse(fs.readFileSync(path.join(root, 'reports', 'tasks.json'), 'utf8'));
  assert.equal(mirrored[0].id, added.json.id);
});

test('recurring tasks show their runs and run now starts a separate process unless the lock is held', async (t) => {
  const { srv, root, config, spawned } = await serve(t);
  const [listed] = (await request(srv, 'GET', '/api/tasks?recurring=1')).json;
  assert.equal(listed.name, 'audit');
  assert.equal(listed.running, false);
  const store = openStore(root);
  const runId = store.startRun({ kind: 'task', taskId: listed.id, name: 'audit' });
  store.finishRun(runId, { status: 'issues', summary: 'Two problems' });
  store.close();
  const detail = (await request(srv, 'GET', `/api/tasks/${listed.id}`)).json;
  assert.equal(detail.runs[0].status, 'issues');
  assert.equal(detail.runs[0].summary, 'Two problems');

  const started = await request(srv, 'POST', `/api/tasks/${listed.id}/run`, { body: {} });
  assert.equal(started.status, 202);
  assert.deepEqual(started.json, { started: true, task: listed.id, pid: 4242 });
  assert.deepEqual(spawned, [{ id: listed.id, dryRun: false }]);

  const lockFile = path.join(config.logsDir, 'tasks', `${listed.id}.lock`);
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  fs.writeFileSync(lockFile, `${process.pid}\n`);
  assert.equal((await request(srv, 'GET', '/api/tasks?recurring=1')).json[0].running, true);
  const busy = await request(srv, 'POST', `/api/tasks/${listed.id}/run`, { body: {} });
  assert.equal(busy.status, 409);
  assert.deepEqual(spawned, [{ id: listed.id, dryRun: false }]);
  assert.equal((await request(srv, 'POST', '/api/tasks/rt-ghost000/run', { body: {} })).status, 404);
});

test('changes to crewboss.json show up without restarting, and a broken file keeps the last good config', async (t) => {
  const stderr = sink();
  const { srv, configPath } = await serve(t, { stderr });
  assert.deepEqual((await request(srv, 'GET', '/api/tasks?recurring=1')).json.map((r) => r.name), ['audit']);
  const data = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  data.tasks.push({ ...RECURRING_TASK, name: 'second', enabled: false });
  fs.writeFileSync(configPath, JSON.stringify(data));
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(configPath, later, later);
  assert.deepEqual((await request(srv, 'GET', '/api/tasks?recurring=1')).json.map((r) => r.name).sort(), ['audit', 'second']);
  assert.equal((await request(srv, 'GET', '/api/status')).json.recurringTasks, 2);

  fs.writeFileSync(configPath, '{ broken');
  const evenLater = new Date(Date.now() + 10000);
  fs.utimesSync(configPath, evenLater, evenLater);
  assert.deepEqual((await request(srv, 'GET', '/api/tasks?recurring=1')).json.map((r) => r.name).sort(), ['audit', 'second']);
  assert.match(stderr.text(), /keeping the previous configuration/);
});

test('serve hot reload keeps the last good config when the configured UI disappears', async (t) => {
  const stderr = sink();
  const ui = makeUi();
  const { srv, configPath } = await serve(t, { config: { ui }, stderr });
  assert.equal((await request(srv, 'GET', '/', { auth: 'none' })).status, 200);
  fs.rmSync(ui, { recursive: true });
  const data = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  data.tasks.push({ ...RECURRING_TASK, name: 'second', enabled: false });
  fs.writeFileSync(configPath, JSON.stringify(data));
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(configPath, later, later);
  assert.deepEqual((await request(srv, 'GET', '/api/tasks?recurring=1')).json.map((r) => r.name), ['audit']);
  assert.match(stderr.text(), /keeping the previous configuration: ui .* does not exist/);
});

test('a reloaded crewboss.json that moves the root keeps the last good config', async (t) => {
  const stderr = sink();
  const { srv, root, configPath } = await serve(t, { stderr });
  const elsewhere = path.join(root, 'elsewhere');
  fs.mkdirSync(path.join(elsewhere, 'agents/tasks'), { recursive: true });
  fs.writeFileSync(path.join(elsewhere, 'agents/tasks/a.md'), 'Audit', 'utf8');
  const data = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  data.root = 'elsewhere';
  data.tasks.push({ ...RECURRING_TASK, name: 'second', enabled: false });
  fs.writeFileSync(configPath, JSON.stringify(data));
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(configPath, later, later);
  assert.deepEqual((await request(srv, 'GET', '/api/tasks?recurring=1')).json.map((r) => r.name), ['audit']);
  assert.match(stderr.text(), /root changed .*restart crewboss serve/);
});

test('agent runs expose preflight status with repository, task, answer, prompt and log', async (t) => {
  const { srv, root, config } = await serve(t);
  const store = openStore(root);
  const logDir = path.join(config.logsDir, 'agents', 'dev', '20260101-0000');
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(path.join(logDir, 'prompt.txt'), 'Rules\n\n# Task\n\nFix the login page\n');
  fs.writeFileSync(path.join(logDir, 'answer.md'), 'Done: fixed it.\n');
  fs.writeFileSync(path.join(logDir, 'agent.log'), `${'x'.repeat(30000)}END`);
  const runId = store.startRun({ kind: 'agent', name: 'dev', logDir, workDir: path.join(root, 'repos', 'shop'), preflightRequired: true });
  store.deliver('run', runId, { direction: 'out', kind: 'note', text: 'PLAN: extend login() in auth.js' });
  const outside = store.startRun({ kind: 'agent', name: 'dev', logDir: root });
  store.close();
  const [other, run] = (await request(srv, 'GET', '/api/runs?kind=agent')).json;
  assert.equal(other.id, outside);
  assert.equal(other.repo, null);
  assert.equal(run.repo, 'shop');
  assert.equal(run.task, 'Fix the login page');
  assert.equal(run.status, 'running');
  assert.deepEqual(run.preflight, { required: true, planned: true });
  const detail = (await request(srv, 'GET', `/api/runs/${runId}`)).json;
  assert.equal(detail.answer, 'Done: fixed it.\n');
  assert.deepEqual(detail.preflight, { required: true, planned: true });
  assert.equal(detail.answer_path, path.join(fs.realpathSync(logDir), 'answer.md'));
  assert.match(detail.prompt, /^Rules/);
  assert.equal(detail.log_tail.length, 20000);
  assert.match(detail.log_tail, /END$/);
  // A log_dir outside the logs directory is never read.
  const refused = (await request(srv, 'GET', `/api/runs/${outside}`)).json;
  assert.equal(refused.answer, null);
  assert.equal(refused.prompt, null);
});

test('API say returns remembered metadata and remember:false opts out', async (t) => {
  const { srv, root } = await serve(t);
  const store = openStore(root);
  const id = store.startRun({ kind: 'agent', name: 'dev' });
  store.deliver('run', id, { direction: 'out', kind: 'question', text: 'Which branch?' });
  store.close();
  const said = await request(srv, 'POST', `/api/runs/${id}/messages`, { body: { message: 'main' } });
  assert.equal(said.status, 201);
  assert.equal(said.json.remembered, true);
  assert.ok(said.json.memory_id);
  const db = openStore(root);
  assert.deepEqual(db.listMemory({ scopes: ['persona:dev'] }).map((note) => note.text), ['Q: Which branch? A: main']);
  const second = db.startRun({ kind: 'task', name: 'audit' });
  db.close();
  const skipped = await request(srv, 'POST', `/api/runs/${second}/messages`, { body: { message: 'ephemeral', remember: false } });
  assert.equal(skipped.json.remembered, false);
  const after = openStore(root);
  assert.equal(after.listMemory().length, 1);
  after.close();
});

test('run files are read only as regular files inside the real logs directory', async (t) => {
  const { srv, root, config } = await serve(t);
  const secretDir = path.join(root, 'secret');
  fs.mkdirSync(secretDir);
  fs.writeFileSync(path.join(secretDir, 'answer.md'), 'secret');
  fs.writeFileSync(path.join(secretDir, 'prompt.txt'), 'secret');
  const agents = path.join(config.logsDir, 'agents', 'dev');
  fs.mkdirSync(agents, { recursive: true });
  // A run directory that is a symlink to a folder outside the logs directory.
  const linkedDir = path.join(agents, 'linked');
  fs.symlinkSync(secretDir, linkedDir);
  // A real run directory whose files are symlinks.
  const trickyDir = path.join(agents, 'tricky');
  fs.mkdirSync(trickyDir);
  fs.symlinkSync(path.join(secretDir, 'answer.md'), path.join(trickyDir, 'answer.md'));
  fs.symlinkSync(path.join(secretDir, 'answer.md'), path.join(trickyDir, 'agent.log'));
  const store = openStore(root);
  const linked = store.startRun({ kind: 'agent', name: 'dev', logDir: linkedDir });
  const tricky = store.startRun({ kind: 'agent', name: 'dev', logDir: trickyDir });
  store.close();
  const viaLink = (await request(srv, 'GET', `/api/runs/${linked}`)).json;
  assert.equal(viaLink.answer, null);
  assert.equal(viaLink.prompt, null);
  assert.equal(viaLink.task, '');
  const viaFiles = (await request(srv, 'GET', `/api/runs/${tricky}`)).json;
  assert.equal(viaFiles.answer, null);
  assert.equal(viaFiles.answer_path, null);
  assert.equal(viaFiles.log_tail, null);
  assert.equal((await request(srv, 'GET', '/api/runs/999')).status, 404);
});

test('taskFromPrompt takes the text after the last # Task heading, without the attachment', () => {
  assert.equal(taskFromPrompt('a\n# Task\n\nDo it\n\n# Attachment\n\nRead x\n'), 'Do it');
  assert.equal(taskFromPrompt('no heading'), '');
});

test('recurring tasks show their next run', async (t) => {
  const { srv } = await serve(t);
  const [task] = (await request(srv, 'GET', '/api/tasks?recurring=1')).json;
  assert.ok(new Date(task.next_run) > new Date());
});

test('runs and reports with their findings come from the history', async (t) => {
  const { srv, root } = await serve(t);
  const store = openStore(root);
  const agentRun = store.startRun({ kind: 'agent', name: 'dev' });
  store.finishRun(agentRun, { status: 'ok', tool: 'claude', model: 'sonnet', exitCode: 0 });
  const taskRun = store.startRun({ kind: 'task', name: 'audit' });
  const reportId = store.recordReport({
    runId: taskRun, project: 'p', source: 'audit', title: 'audit report', status: 'issues', summary: 's', body: 'b',
    findings: [{ severity: 'high', title: 'Broken', evidence: 'e', proposal: 'p', task: 'abc' }],
  });
  store.close();
  assert.deepEqual((await request(srv, 'GET', '/api/runs')).json.map((r) => r.kind), ['task', 'agent']);
  assert.deepEqual((await request(srv, 'GET', '/api/runs?kind=agent')).json.map((r) => r.tool), ['claude']);
  assert.equal((await request(srv, 'GET', '/api/runs?limit=1')).json.length, 1);
  assert.equal((await request(srv, 'GET', '/api/runs?kind=other')).status, 400);
  assert.equal((await request(srv, 'GET', '/api/runs?limit=0')).status, 400);
  assert.deepEqual((await request(srv, 'GET', '/api/reports?source=audit')).json.map((r) => r.id), [reportId]);
  const report = (await request(srv, 'GET', `/api/reports/${reportId}`)).json;
  assert.deepEqual(report.findings.map((f) => [f.title, f.task_id]), [['Broken', 'abc']]);
  assert.equal((await request(srv, 'GET', '/api/reports/999')).status, 404);
});

test('reports show the current status of the tasks of their findings', async (t) => {
  const { srv, root } = await serve(t);
  const openId = (await request(srv, 'POST', '/api/tasks', { body: { project: 'p', title: 'Still open' } })).json.id;
  const doneId = (await request(srv, 'POST', '/api/tasks', { body: { project: 'p', title: 'Fixed' } })).json.id;
  await request(srv, 'PATCH', `/api/tasks/${doneId}`, { body: { status: 'done' } });
  const store = openStore(root);
  const reportId = store.recordReport({
    project: 'p', source: 'audit', title: 'audit report', status: 'issues', summary: 's', body: '',
    findings: [
      { severity: 'high', title: 'Fixed', evidence: 'e', proposal: 'p', task: doneId },
      { severity: 'medium', title: 'Still open', evidence: 'e', proposal: 'p', task: openId },
      { severity: 'low', title: 'Gone', evidence: 'e', proposal: 'p', task: 'missing' },
      { severity: 'low', title: 'Nit', evidence: 'e', proposal: 'p' },
    ],
  });
  store.close();
  const report = (await request(srv, 'GET', `/api/reports/${reportId}`)).json;
  assert.deepEqual(report.findings.map((f) => f.task_status), ['done', 'open', null, null]);
  assert.equal(report.tasks_total, 3);
  assert.equal(report.tasks_done, 1);
  const [summary] = (await request(srv, 'GET', '/api/reports')).json;
  assert.equal(summary.tasks_done, 1);
  assert.equal(summary.tasks_total, 3);
  assert.equal(summary.findings, undefined, 'the list stays light');
});

test('reports with unknown task IDs show null task_status even with file sync configured', async (t) => {
  const { srv, root } = await serve(t, { config: { sync: [{ type: 'file', dir: 'reports' }] } });
  const store = openStore(root);
  const reportId = store.recordReport({
    project: 'p', source: 'audit', title: 't', status: 'issues', summary: 's', body: '',
    findings: [{ severity: 'high', title: 'x', evidence: 'e', proposal: 'p', task: 'abc' }],
  });
  store.close();
  const report = (await request(srv, 'GET', `/api/reports/${reportId}`)).json;
  assert.equal(report.findings[0].task_status, null);
  assert.equal(report.tasks_done, 0);
});

test('memory can be listed, searched, added and deleted through the API', async (t) => {
  const { srv } = await serve(t);
  const added = await request(srv, 'POST', '/api/memory', { body: { scope: 'task:a1b2c3d4', text: 'The API is rate limited' } });
  assert.equal(added.status, 201);
  assert.equal(added.json.author, 'web');
  await request(srv, 'POST', '/api/memory', { body: { text: 'Deploy on Tuesdays' } });
  assert.equal((await request(srv, 'GET', '/api/memory')).json.length, 2);
  assert.deepEqual((await request(srv, 'GET', '/api/memory?scope=global')).json.map((n) => n.text), ['Deploy on Tuesdays']);
  assert.deepEqual((await request(srv, 'GET', '/api/memory?q=rate%20limited')).json.map((n) => n.id), [added.json.id]);
  assert.equal((await request(srv, 'GET', '/api/memory?scope=team:x')).status, 400);
  assert.equal((await request(srv, 'POST', '/api/memory', { body: { scope: 'team:x', text: 'x' } })).status, 400);
  assert.equal((await request(srv, 'POST', '/api/memory', { body: { text: ' ' } })).status, 400);
  assert.equal((await request(srv, 'DELETE', `/api/memory/${added.json.id}`, { body: {} })).status, 200);
  assert.equal((await request(srv, 'DELETE', `/api/memory/${added.json.id}`, { body: {} })).status, 404);
});

test('unknown API paths are 404 and wrong methods 405', async (t) => {
  const { srv } = await serve(t);
  assert.equal((await request(srv, 'GET', '/api/nope')).status, 404);
  assert.equal((await request(srv, 'PUT', '/api/memory', { body: {} })).status, 405);
  assert.equal((await request(srv, 'GET', '/api/tasks/rt-audit001/run')).status, 405);
});

test('loopback accepts CREWBOSS_TOKEN when configured and does not generate a required token', async (t) => {
  const fromEnv = await serve(t, { token: null, env: { CREWBOSS_TOKEN: 'from-env' } });
  assert.equal(fromEnv.srv.token, 'from-env');
  const generated = await serve(t, { token: null, env: {} });
  assert.equal(generated.srv.token, null);
  assert.notEqual(generateToken(), generateToken());
  assert.equal(generated.srv.url, `http://127.0.0.1:${generated.srv.port}`);
});

test('listening beyond loopback prints a warning', () => {
  for (const host of ['127.0.0.1', '127.0.0.2', 'localhost', '::1']) {
    assert.equal(isLoopback(host), true, host);
    assert.equal(exposureWarning(host), null, host);
  }
  for (const host of ['0.0.0.0', '::', '192.168.1.10', 'example.local']) {
    assert.equal(isLoopback(host), false, host);
    assert.match(exposureWarning(host), new RegExp(`listens on ${host.replace(/\./g, '\\.')} and is reachable from the network`));
  }
});

test('crewboss serve prints a plain loopback URL and stops cleanly', async () => {
  const { root } = makeTaskWorkspace([], { server: { port: 0 } });
  const stdout = sink();
  const stderr = sink();
  const code = await main(['serve'], {
    cwd: root, env: { CREWBOSS_TOKEN: 'cli-token' }, stdout, stderr, serve: { createServer: fakeHttpServer, schedulerOptions: { pass: async () => 0 } }, untilStopped: () => Promise.resolve(),
  });
  assert.equal(code, 0);
  assert.match(stdout.text(), /^crewboss serve: open http:\/\/127\.0\.0\.1:\d+\n/);
  assert.match(stdout.text(), /No UI configured; serving JSON API only/);
  assert.equal(stderr.text(), '');
});

test('serve --no-token on an exposed URL prints a plain URL and warns even when CREWBOSS_TOKEN is set', async () => {
  const { root } = makeTaskWorkspace([], { server: { public_url: 'http://api.example.test:4317' } });
  const stdout = sink();
  const stderr = sink();
  const code = await main(['serve', '--no-token'], {
    cwd: root, env: { CREWBOSS_TOKEN: 'ignored' }, stdout, stderr, serve: { createServer: fakeHttpServer, schedulerOptions: { pass: async () => 0 } }, untilStopped: () => Promise.resolve(),
  });
  assert.equal(code, 0);
  assert.match(stdout.text(), /^crewboss serve: open http:\/\/api\.example\.test:4317\n/);
  assert.match(stderr.text(), /without token authentication; anyone who can reach the URL can control agents, teams, and tasks/);
  assert.match(stderr.text(), /disables the configured CREWBOSS_TOKEN/);
});

test('CREWBOSS_NO_TOKEN=1 disables token auth for an exposed URL and warns at startup', async () => {
  const { root } = makeTaskWorkspace([], { server: { public_url: 'http://api.example.test:4317' } });
  const stdout = sink();
  const stderr = sink();
  const code = await main(['serve'], {
    cwd: root, env: { CREWBOSS_NO_TOKEN: '1' }, stdout, stderr, serve: { createServer: fakeHttpServer, schedulerOptions: { pass: async () => 0 } }, untilStopped: () => Promise.resolve(),
  });
  assert.equal(code, 0);
  assert.match(stdout.text(), /^crewboss serve: open http:\/\/api\.example\.test:4317\n/);
  assert.match(stderr.text(), /without token authentication; anyone who can reach the URL can control agents, teams, and tasks/);
});

test('no-token modes allow exposed API requests without accepting a configured token', async (t) => {
  for (const options of [
    { noToken: true, env: { CREWBOSS_TOKEN: 'ignored' } },
    { env: { CREWBOSS_NO_TOKEN: '1', CREWBOSS_TOKEN: 'ignored' } },
  ]) {
    const { srv } = await serve(t, { publicUrl: 'http://api.example.test:4317', token: null, ...options });
    assert.equal(srv.token, null);
    assert.equal(srv.url, 'http://api.example.test:4317');
    assert.equal((await request(srv, 'GET', '/api/status', { auth: 'none', headers: { Host: 'api.example.test:4317' } })).status, 200);
  }
});

test('serve reads its UI path from config', async () => {
  const ui = makeUi();
  const { root } = makeTaskWorkspace([], { ui, server: { port: 0 } });
  const stdout = sink();
  const code = await main(['serve'], { cwd: root, env: {}, stdout, stderr: sink(), serve: { createServer: fakeHttpServer, schedulerOptions: { pass: async () => 0 } }, untilStopped: () => Promise.resolve() });
  assert.equal(code, 0);
  assert.ok(stdout.text().includes(`Serving UI from ${ui}.`));
});
test('serve rejects removed CLI flags', async () => {
  const { root } = makeTaskWorkspace();
  for (const flag of ['--host', '--port', '--public-url', '--ui']) {
    const stderr = sink();
    assert.equal(await main(['serve', flag, 'value'], { cwd: root, env: {}, stdout: sink(), stderr }), 2);
    assert.match(stderr.text(), /Run crewboss --help for usage/);
  }
});

test('on loopback, 127.0.0.1 and localhost are both valid Hosts and Origins', async (t) => {
  const { srv } = await serve(t);
  assert.equal((await request(srv, 'GET', '/api/status', { headers: { Host: `localhost:${srv.port}` } })).status, 200);
  assert.equal((await request(srv, 'GET', '/api/status', { headers: { Host: `LOCALHOST:${srv.port}` } })).status, 200);
  for (const origin of [`http://localhost:${srv.port}`, `http://127.0.0.1:${srv.port}`]) {
    assert.equal((await request(srv, 'POST', '/api/memory', { body: { text: 'x' }, headers: { Origin: origin } })).status, 201, origin);
  }
  for (const origin of [`http://localhost:${srv.port + 1}`, `https://localhost:${srv.port}`, 'http://evil.example']) {
    assert.equal((await request(srv, 'POST', '/api/memory', { body: { text: 'x' }, headers: { Origin: origin } })).status, 403, origin);
  }
  assert.equal((await request(srv, 'GET', '/api/status', { headers: { Host: `evil.example:${srv.port}` } })).status, 403);
});

test('listening on ::1 accepts [::1] and localhost as Host', async (t) => {
  let ctx;
  try {
    ctx = await serve(t, { host: '::1' });
  } catch (err) {
    t.skip(`IPv6 loopback not available: ${err.code ?? err.message}`);
    return;
  }
  const { srv } = ctx;
  assert.equal(srv.url, `http://[::1]:${srv.port}`);
  assert.equal((await request(srv, 'GET', '/api/status', { connect: '::1' })).status, 200);
  assert.equal((await request(srv, 'GET', '/api/status', { connect: '::1', headers: { Host: `localhost:${srv.port}` } })).status, 200);
  assert.equal((await request(srv, 'POST', '/api/memory', { connect: '::1', body: { text: 'x' }, headers: { Origin: `http://[::1]:${srv.port}` } })).status, 201);
  assert.equal((await request(srv, 'GET', '/api/status', { connect: '::1', headers: { Host: `127.0.0.1:${srv.port}` } })).status, 403);
  assert.equal((await request(srv, 'GET', '/api/status', { connect: '::1', headers: { Host: `evil.example:${srv.port}` } })).status, 403);
});

test('with a public URL, only its Host and Origin are valid and it is the printed URL', async (t) => {
  const { srv } = await serve(t, { publicUrl: 'http://192.168.1.10:4317' });
  assert.equal(srv.url, `http://192.168.1.10:4317/?token=${TOKEN}`);
  assert.equal(srv.origin, 'http://192.168.1.10:4317');
  const host = { Host: '192.168.1.10:4317' };
  assert.equal((await request(srv, 'GET', '/api/status', { headers: host })).status, 200);
  assert.equal((await request(srv, 'POST', '/api/memory', { body: { text: 'x' }, headers: { ...host, Origin: 'http://192.168.1.10:4317' } })).status, 201);
  assert.equal((await request(srv, 'POST', '/api/memory', { body: { text: 'x' }, headers: { ...host, Origin: `http://127.0.0.1:${srv.port}` } })).status, 403);
  for (const other of [`127.0.0.1:${srv.port}`, `localhost:${srv.port}`, '192.168.1.10', 'evil.example:4317']) {
    assert.equal((await request(srv, 'GET', '/api/status', { headers: { Host: other } })).status, 403, other);
  }
});

test('an https public URL makes the session cookie Secure', async (t) => {
  const { srv } = await serve(t, { publicUrl: 'https://crewboss.example.com' });
  assert.equal(srv.url, `https://crewboss.example.com/?token=${TOKEN}`);
  const signIn = await request(srv, 'GET', `/?token=${TOKEN}`, { auth: 'none', headers: { Host: 'crewboss.example.com' } });
  assert.equal(signIn.status, 303);
  assert.match(signIn.headers['set-cookie'][0], /HttpOnly; SameSite=Strict; Path=\/; Max-Age=2592000; Secure$/);
  const plain = await serve(t);
  const local = await request(plain.srv, 'GET', `/?token=${TOKEN}`, { auth: 'none' });
  assert.ok(!local.headers['set-cookie'][0].includes('Secure'));
});

test('a wildcard host needs a public URL and then accepts only that address', async () => {
  const { configPath } = makeTaskWorkspace();
  const config = loadConfig(configPath);
  for (const host of ['0.0.0.0', '::']) {
    assert.equal(isWildcard(host), true);
    await assert.rejects(startServer({ ...config, server: { host, port: 0, public_url: null } }, { createServer: fakeHttpServer, schedulerOptions: { pass: async () => 0 }, token: TOKEN }), /listening on .* needs a public URL/);
    assert.throws(() => allowedAddresses({ host, port: 4317 }), /needs a public URL/);
    assert.deepEqual(allowedAddresses({ host, port: 4317, publicUrl: 'http://192.168.1.10:4317' }),
      { hosts: ['192.168.1.10:4317'], origins: ['http://192.168.1.10:4317'], origin: 'http://192.168.1.10:4317' });
  }
  assert.equal(isWildcard('127.0.0.1'), false);
  assert.deepEqual(allowedAddresses({ host: '192.168.1.10', port: 4317 }).hosts, ['192.168.1.10:4317']);
  assert.deepEqual(allowedAddresses({ host: 'localhost', port: 4317 }).hosts, ['localhost:4317', '127.0.0.1:4317', '[::1]:4317']);
});

test('public URLs must be plain http or https origins', () => {
  assert.equal(parsePublicUrl('https://crewboss.example.com').origin, 'https://crewboss.example.com');
  assert.equal(parsePublicUrl('http://192.168.1.10:4317/').host, '192.168.1.10:4317');
  for (const bad of ['nonsense', 'ftp://host', 'http://host/path', 'http://host/?q=1', 'http://host/#x', 'http://user:pass@host']) {
    assert.throws(() => parsePublicUrl(bad), Error, bad);
  }
});

test('crewboss serve reads public URL from config', async () => {
  const { root } = makeTaskWorkspace([], { server: { public_url: 'https://crewboss.example.com' } });
  const stdout = sink();
  const code = await main(['serve'], { cwd: root, env: { CREWBOSS_TOKEN: 'cli-token' }, stdout,
    stderr: sink(), serve: { createServer: fakeHttpServer, schedulerOptions: { pass: async () => 0 } }, untilStopped: () => Promise.resolve() });
  assert.equal(code, 0);
  assert.match(stdout.text(), /^crewboss serve: open https:\/\/crewboss\.example\.com\/\?token=cli-token\n/);
});

test('crewboss serve rejects a bad port or host', async () => {
  const { root } = makeTaskWorkspace();
  for (const argv of [['serve', '--port', 'abc'], ['serve', '--port', '70000'], ['serve', '--host', ' '], ['serve', 'extra']]) {
    const stderr = sink();
    const code = await main(argv, { cwd: root, env: {}, stdout: sink(), stderr });
    assert.equal(code, 2, argv.join(' '));
    assert.match(stderr.text(), /Run crewboss --help for usage/);
  }
});

test('successful due-work API writes request an immediate scheduler pass', async (t) => {
  let passes = 0;
  const { srv, root } = await serve(t, { schedulerOptions: { pass: async () => { passes += 1; } } });
  assert.equal(passes, 1, 'startup pass');
  const task = await request(srv, 'POST', '/api/tasks', { body: { title: 'Review queue', project: 'p' } });
  assert.equal(task.status, 201);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(passes, 2, 'task add');
  assert.equal((await request(srv, 'PATCH', `/api/tasks/${task.json.id}`, { body: { title: 'Review new queue' } })).status, 200);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(passes, 3, 'task update');
  const db = openStore(root);
  const team = db.createTeam({ name: 'Dispatch' });
  db.close();
  assert.equal((await request(srv, 'POST', `/api/teams/${team.id}/messages`, { body: { text: 'Start now' } })).status, 201);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(passes, 4, 'team message');
  assert.equal((await request(srv, 'POST', '/api/tasks/audit/messages', { body: { text: 'Check queue' } })).status, 201);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(passes, 5, 'task message');
  assert.equal((await request(srv, 'POST', `/api/members/${team.lead.id}/messages`, { body: { text: 'Review alerts' } })).status, 201);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(passes, 6, 'member message');
  assert.equal((await request(srv, 'POST', '/api/tasks/audit/wake', { body: {} })).status, 200);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(passes, 7, 'task wake');
});
