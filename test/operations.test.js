import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';

import { main, USAGE } from '../src/cli.js';
import { loadConfig } from '../src/config.js';
import { startMcpServer } from '../src/mcp.js';
import { executeOperation, OPERATIONS, operationUsage, TOOLS } from '../src/operations.js';
import { syncConfigTasks } from '../src/recurring.js';
import { makeRoutes } from '../src/server.js';
import { openStore } from '../src/store.js';
import { makeTaskWorkspace, makeWorkspace, RECURRING_TASK, sink } from './helpers.js';

function sampleUrl(http) {
  return http.path.replace(/:([a-zA-Z0-9_]+)/g, (_, name) => (http.paramPatterns?.[name] === '[0-9]+' ? '42'
    : http.paramPatterns?.[name]?.includes('36') ? '00000000-0000-4000-8000-000000000001' : 'sample-id'));
}

function route(routes, method, url) {
  const found = routes.find(([verb, pattern]) => verb === method && pattern.test(url));
  assert.ok(found, `${method} ${url}`);
  return found[2];
}

test('team pause queues one channel notice with reason and actor', () => {
  const ws = makeWorkspace({ policy: { coordinator_team: 'Control' } });
  const store = openStore(ws.root);
  try {
    const config = loadConfig(ws.configPath);
    const control = store.createTeam({ name: 'Control' });
    const team = store.createTeam({ name: 'Platform' });
    const ctx = { config, store, nowIso: '2026-12-13T10:00:00.000Z', actor: { name: 'operator', auth: 'bearer' } };
    executeOperation('team_pause', { id: team.id, reason: 'maintenance' }, ctx);
    executeOperation('team_pause', { id: team.id, reason: 'again' }, ctx);
    const notices = store.listMessages('team', control.id, { direction: 'out' });
    assert.deepEqual(notices.map((message) => message.text),
      [`Team paused: Platform (${team.id}); reason: maintenance; requested by operator (bearer)`]);
    assert.deepEqual(store.undeliveredMessages().map((message) => message.id), [notices[0].id]);
  } finally { store.close(); }
});

test('task pause queues one channel notice with reason and actor', async () => {
  const ws = makeWorkspace({ policy: { coordinator_team: 'Control' } });
  const store = openStore(ws.root);
  try {
    const config = loadConfig(ws.configPath);
    const control = store.createTeam({ name: 'Control' });
    const team = store.createTeam({ name: 'Platform' });
    const task = store.createTask({ title: 'Daily review', member_id: team.lead.id, recurrence: 'adaptive' });
    const ctx = { config, store, nowIso: '2026-12-13T10:00:00.000Z', actor: { name: 'operator', auth: 'token' } };
    await executeOperation('task_pause', { id: task.id, reason: 'maintenance' }, ctx);
    await executeOperation('task_pause', { id: task.id, reason: 'again' }, ctx);
    const notices = store.listMessages('team', control.id, { direction: 'out' });
    assert.deepEqual(notices.map((message) => message.text),
      [`Task paused: Daily review (${task.id}); reason: maintenance; requested by operator (token)`]);
    assert.deepEqual(store.undeliveredMessages().map((message) => message.id), [notices[0].id]);
  } finally { store.close(); }
});

test('task update and configuration sync queue notices only on pause transitions', async () => {
  const ws = makeTaskWorkspace([{ ...RECURRING_TASK, team: 'Platform' }], { policy: { coordinator_team: 'Control' } });
  const store = openStore(ws.root);
  try {
    const config = loadConfig(ws.configPath);
    const control = store.createTeam({ name: 'Control' });
    syncConfigTasks(store, config, new Date('2026-12-13T10:00:00.000Z'));
    const configTask = store.getTask('audit');
    const task = store.createTask({ title: 'Weekly review', member_id: store.getTeamLead(configTask.team_id).id, recurrence: 'adaptive' });
    const ctx = { config, store, nowIso: '2026-12-13T10:01:00.000Z', actor: { name: 'operator', auth: 'bearer' } };
    await executeOperation('task_update', { id: task.id, status: 'paused' }, ctx);
    await executeOperation('task_update', { id: task.id, status: 'paused' }, ctx);
    assert.equal(store.listMessages('team', control.id, { direction: 'out' }).length, 1);
    const disabled = { ...config, tasks: config.tasks.map((item) => ({ ...item, enabled: false })) };
    syncConfigTasks(store, disabled, new Date('2026-12-13T10:03:00.000Z'));
    syncConfigTasks(store, disabled, new Date('2026-12-13T10:04:00.000Z'));
    const notices = store.listMessages('team', control.id, { direction: 'out' });
    assert.equal(notices.length, 2);
    assert.match(notices[0].text, /Task paused: Weekly review .*requested by operator/);
    assert.match(notices[1].text, /Task paused: audit .*requested by configuration \(sync\)/);
    assert.equal(store.getTask(configTask.id).paused_at, '2026-12-13T10:03:00.000Z');
  } finally { store.close(); }
});

test('every registry operation is exposed by MCP, HTTP REST routes, and CLI', () => {
  const ws = makeWorkspace();
  const store = openStore(ws.root);
  try {
    const routes = makeRoutes({ config: loadConfig(ws.configPath), store });
    assert.equal(new Set(OPERATIONS.map((op) => op.name)).size, OPERATIONS.length);
    assert.equal(new Set(OPERATIONS.map((op) => op.mcp)).size, OPERATIONS.length);
    for (const op of OPERATIONS) {
      assert.ok(TOOLS.some((tool) => tool.name === op.mcp && tool.inputSchema === op.inputSchema), op.name);
      assert.ok(op.http && !op.http.path.startsWith('/api/operations/'), `REST route for ${op.name}`);
      route(routes, op.http.method, sampleUrl(op.http));
      assert.ok(USAGE.includes(op.cli.words), `CLI usage includes ${op.cli.words} (${op.name})`);
    }
  } finally { store.close(); }
});

test('due-work scheduler triggers come from operation metadata for every HTTP route', () => {
  const expected = new Set([
    'agent.start', 'run.say', 'run.steer', 'task.add', 'task.update', 'task.wake', 'task.say', 'task.run',
    'team.say', 'team.run', 'member.say', 'member.run',
  ]);
  const routes = makeRoutes({});
  for (const op of OPERATIONS) {
    const url = sampleUrl(op.http);
    const route = routes.find(([method, pattern]) => method === op.http.method && pattern.test(url));
    assert.ok(route, op.name);
    assert.equal(op.scheduleAfterWrite === true, expected.has(op.name), op.name);
    assert.equal(route[3], expected.has(op.name), `${op.name} HTTP route`);
  }
});

test('MCP tools/list and CLI USAGE are generated from the registry', async () => {
  const ws = makeWorkspace();
  const stdin = new PassThrough();
  const stdout = sink();
  const done = startMcpServer(loadConfig(ws.configPath), { stdin, stdout, stderr: sink() });
  stdin.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`);
  await done;
  const [{ result }] = stdout.text().trim().split('\n').map(JSON.parse);
  assert.deepEqual(result.tools.map((tool) => tool.name), OPERATIONS.map((op) => op.mcp));
  assert.ok(USAGE.includes(operationUsage()));
  assert.ok(OPERATIONS.some((op) => op.mcp === 'task_tidy'));
});

test('HTTP agent start reserves the run ID passed to the detached process', async () => {
  const ws = makeWorkspace();
  const store = openStore(ws.root);
  const calls = [];
  const routes = makeRoutes({
    config: loadConfig(ws.configPath),
    store,
    spawn: (command, args, options) => { calls.push({ command, args, options }); return { pid: 4321, unref() {} }; },
  });
  try {
    const [status, result] = await route(routes, 'POST', '/api/runs')([], new URLSearchParams(), { persona: 'dev', task: 'Do work' });
    assert.equal(status, 202);
    assert.equal(result.status, 'running');
    assert.equal(calls[0].args.at(-1), String(result.run_id));
    assert.ok(calls[0].args.includes('--run-id'));
    assert.equal(store.getRun(result.run_id).status, 'running');
  } finally { store.close(); }
});

test('HTTP agent start inside an agent queues a reserved run without spawning', async () => {
  const ws = makeWorkspace();
  const store = openStore(ws.root);
  const parentId = store.startRun({ kind: 'agent', name: 'lead' });
  const routes = makeRoutes({
    config: loadConfig(ws.configPath), store,
    env: { CREWBOSS_RUN_ID: String(parentId) },
    spawn: () => assert.fail('nested HTTP agent start must not spawn'),
  });
  try {
    const [status, result] = await route(routes, 'POST', '/api/runs')([], new URLSearchParams(), { persona: 'dev', task: 'Do work', size: 'small' });
    assert.equal(status, 202);
    assert.equal(result.status, 'queued');
    const queued = store.listQueuedAgents()[0];
    assert.equal(queued.run_id, result.run_id);
    assert.equal(queued.notify, `run:${parentId}`);
    assert.deepEqual(queued.options, { persona: 'dev', size: 'small' });
  } finally { store.close(); }
});

test('HTTP task tidy and task done endpoints use shared task handlers', async () => {
  const ws = makeWorkspace({ tidy: { stale_after_days: 7 } });
  const config = loadConfig(ws.configPath);
  const store = openStore(ws.root);
  const staleId = store.createTask({ project: 'p', title: 'Stale' }).id;
  store.updateTask(staleId, { status: 'in_progress' });
  store.db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run('2020-01-01T00:00:00Z', staleId);
  const openId = store.createTask({ project: 'p', title: 'Finish me' }).id;
  const routes = makeRoutes({ config, store });
  try {
    const dry = await route(routes, 'POST', '/api/tasks/tidy')([], new URLSearchParams(), { dry_run: true });
    assert.deepEqual(dry.changed.map((task) => task.id), [staleId]);
    assert.equal(dry.dry_run, true);
    assert.equal(store.getTask(staleId).status, 'in_progress');
    const done = await route(routes, 'POST', `/api/tasks/${openId}/done`)([openId], new URLSearchParams(), {}, {});
    assert.equal(done.status, 'done');
    assert.equal(done.project_name, 'p');
  } finally { store.close(); }
});

test('HTTP watch pause, resume, run and memory search routes close REST gaps', async () => {
  const ws = makeWorkspace();
  const store = openStore(ws.root);
  const team = store.createTeam({ name: 'Helper' });
  const watch = store.createWatch({ team_id: team.id, name: 'Echo', command: 'printf hi', every_minutes: 15 });
  const note = store.addMemory({ scope: 'global', text: 'Needle in haystack', author: 'tester' });
  const routes = makeRoutes({ config: loadConfig(ws.configPath), store });
  try {
    assert.equal(route(routes, 'POST', `/api/watches/${watch.id}/pause`)([watch.id]).status, 'paused');
    assert.equal(route(routes, 'POST', `/api/watches/${watch.id}/resume`)([watch.id]).status, 'active');
    const ran = await route(routes, 'POST', `/api/watches/${watch.id}/run`)([watch.id]);
    assert.equal(ran.output, 'hi');
    const found = await route(routes, 'GET', '/api/memory/search')([], new URLSearchParams('q=haystack'));
    assert.deepEqual(found.map((row) => row.id), [note.id]);
  } finally { store.close(); }
});

test('HTTP typed error mapping returns 400, 404, and 409 consistently', async () => {
  const ws = makeWorkspace();
  const store = openStore(ws.root);
  const runId = store.startRun({ kind: 'agent', name: 'dev' });
  store.finishRun(runId, { status: 'ok', exitCode: 0 });
  const routes = makeRoutes({ config: loadConfig(ws.configPath), store });
  try {
    assert.throws(() => route(routes, 'GET', '/api/runs/999')(['999']), (err) => err.status === 404);
    await assert.rejects(() => route(routes, 'POST', `/api/runs/${runId}/stop`)([String(runId)], new URLSearchParams(), {}),
      (err) => err.status === 409);
    assert.throws(() => route(routes, 'POST', '/api/runs')([], new URLSearchParams(), { persona: 'dev' }),
      (err) => err.status === 400);
  } finally { store.close(); }
});

test('CLI run start, run show, runs list, and watch update work in text and JSON', async () => {
  const ws = makeWorkspace();
  const store = openStore(ws.root);
  const team = store.createTeam({ name: 'Helper' });
  const watch = store.createWatch({ team_id: team.id, name: 'Queue', command: 'true', every_minutes: 15 });
  const spawned = [];
  const spawn = (_, args) => { spawned.push(args); return { pid: 4321, unref() {} }; };
  const runCli = async (argv) => {
    const stdout = sink();
    const stderr = sink();
    const code = await main(['--config', ws.configPath, ...argv], { env: {}, store, spawn, stdout, stderr });
    assert.equal(code, 0, stderr.text());
    return stdout.text();
  };
  try {
    const started = JSON.parse(await runCli(['run', 'start', 'dev', 'Do work', '--json']));
    assert.equal(spawned[0].at(-1), String(started.run_id));
    assert.equal(store.getRun(started.run_id).status, 'running');
    const shownJson = JSON.parse(await runCli(['run', 'show', String(started.run_id), '--json']));
    assert.equal(shownJson.id, started.run_id);
    assert.match(await runCli(['run', 'show', String(started.run_id)]), new RegExp(`#${started.run_id} agent dev`));
    const listedJson = JSON.parse(await runCli(['runs', 'list', '--kind', 'agent', '--json']));
    assert.deepEqual(listedJson.map((r) => r.id), [started.run_id]);
    assert.match(await runCli(['runs', 'list', '--kind', 'agent']), new RegExp(`#${started.run_id} agent dev`));
    const updated = JSON.parse(await runCli(['watch', 'update', watch.id, '--name', 'Updated', '--every', '30', '--json']));
    assert.equal(updated.name, 'Updated');
    assert.equal(updated.every_minutes, 30);
  } finally { store.close(); }
});

test('CLI status, presence list, report list, and report show work in text and JSON', async () => {
  const ws = makeWorkspace();
  const store = openStore(ws.root);
  store.setPresence('desk', { state: 'busy', cwd: ws.root });
  const taskId = store.createTask({ project: 'p', title: 'Fixed' }).id;
  store.updateTask(taskId, { status: 'done' });
  const reportId = store.recordReport({
    project: 'p', source: 'audit', title: 'Audit Report', status: 'issues', summary: 'Found one', body: '',
    findings: [{ severity: 'high', title: 'Fixed', evidence: 'e', proposal: 'p', task: taskId }],
  });
  const runCli = async (argv) => {
    const stdout = sink();
    const stderr = sink();
    const code = await main(['--config', ws.configPath, ...argv], { env: {}, store, stdout, stderr });
    assert.equal(code, 0, stderr.text());
    return stdout.text();
  };
  try {
    assert.deepEqual(JSON.parse(await runCli(['status', '--json'])).sync, []);
    assert.match(await runCli(['status']), /sync: none/);
    assert.equal(JSON.parse(await runCli(['presence', 'list', '--json']))[0].session, 'desk');
    assert.match(await runCli(['presence', 'list']), /desk \[busy\]/);
    assert.equal(JSON.parse(await runCli(['report', 'list', '--source', 'audit', '--json']))[0].id, reportId);
    assert.match(await runCli(['report', 'list']), /Audit Report \(1\/1 done\)/);
    assert.equal(JSON.parse(await runCli(['report', 'show', String(reportId), '--json'])).tasks_done, 1);
    assert.match(await runCli(['report', 'show', String(reportId)]), /Tasks: 1\/1 done/);
  } finally { store.close(); }
});
