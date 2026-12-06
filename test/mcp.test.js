import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';

import { loadConfig } from '../src/config.js';
import { startMcpServer } from '../src/mcp.js';
import { OPERATIONS } from '../src/operations.js';
import { openStore } from '../src/store.js';
import { fakeLaunch, makeRoutineWorkspace, runCli, sink } from './helpers.js';

function fixture() {
  const ws = makeRoutineWorkspace();
  const calls = [];
  const spawn = (command, args, options) => {
    calls.push({ command, args, options });
    return { pid: 4343, unref() {} };
  };
  const stdin = new PassThrough();
  const stdout = sink();
  const stderr = sink();
  const config = loadConfig(ws.configPath);
  const done = startMcpServer(config, { stdin, stdout, stderr, spawn, env: { USER: 'tester' } });
  const ask = async (messages) => {
    for (const message of messages) stdin.write(typeof message === 'string' ? `${message}\n` : `${JSON.stringify(message)}\n`);
    stdin.end();
    await done;
    return stdout.text().trim().split('\n').filter(Boolean).map(JSON.parse);
  };
  const call = (name, args = {}, id = 1) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
  return { ...ws, calls, stdin, stdout, stderr, config, done, ask, call };
}

test('MCP task_list done_since includes open and recently done tasks', async () => {
  const f = fixture();
  const db = openStore(f.root);
  const open = db.createTask({ project: 'p', title: 'Open' });
  const recent = db.createTask({ project: 'p', title: 'Recent' });
  const old = db.createTask({ project: 'p', title: 'Old' });
  db.updateTask(recent, { status: 'done' });
  db.updateTask(old, { status: 'done' });
  db.db.prepare('UPDATE tasks SET done_at = ? WHERE id = ?').run('2026-01-03T00:00:00+00:00', recent);
  db.db.prepare('UPDATE tasks SET done_at = ? WHERE id = ?').run('2026-01-01T00:00:00+00:00', old);
  db.close();
  const [res] = await f.ask([f.call('task_list', { done_since: '2026-01-02' })]);
  assert.deepEqual(res.result.structuredContent.items.map((row) => row.id), [open, recent]);
});

test('MCP task_tidy returns stale tasks to open and records a comment', async () => {
  const f = fixture();
  const db = openStore(f.root);
  const id = db.createTask({ project: 'p', title: 'Old task' });
  db.updateTask(id, { status: 'in_progress' });
  db.db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run('2020-01-01T00:00:00Z', id);
  db.close();
  const [res] = await f.ask([f.call('task_tidy', { stale_days: 7 })]);
  assert.deepEqual(res.result.structuredContent.changed.map((task) => task.id), [id]);
  const checked = openStore(f.root);
  assert.equal(checked.getTask(id).status, 'open');
  assert.match(checked.comments(id)[0].body, /Moved back to open/);
  checked.close();
});

test('MCP exposes HTTP report, status, and presence reads', async () => {
  const f = fixture();
  const db = openStore(f.root);
  db.setPresence('desk', { state: 'busy', cwd: f.root });
  const reportId = db.recordReport({ project: 'p', source: 'audit', title: 'Review', status: 'ok', summary: 'Done', body: '', findings: [] });
  db.close();
  const results = await f.ask([
    f.call('status', {}, 1), f.call('presence_list', {}, 2),
    f.call('reports_list', {}, 3), f.call('report_show', { id: reportId }, 4),
  ]);
  assert.equal(results[0].result.structuredContent.tracker, f.config.tracker.type);
  assert.equal(results[1].result.structuredContent.items[0].session, 'desk');
  assert.equal(results[2].result.structuredContent.items[0].id, reportId);
  assert.equal(results[3].result.structuredContent.id, reportId);
});

test('MCP duty tools cover add list show pause resume remove and detached run', async () => {
  const f = fixture();
  const db = openStore(f.root);
  const duty = db.createDuty({ goal: 'Watch queue', title: 'Queue' });
  db.close();
  const results = await f.ask([
    f.call('duty_add', { goal: 'Watch backlog' }, 1),
    f.call('duty_list', {}, 2),
    f.call('duty_show', { id: duty.id }, 3),
    f.call('duty_pause', { id: duty.id }, 4),
    f.call('duty_resume', { id: duty.id }, 5),
    f.call('duty_run', { id: duty.id }, 6),
    f.call('duty_remove', { id: duty.id }, 7),
  ]);
  assert.equal(results[0].result.structuredContent.status, 'active');
  assert.equal(results[1].result.structuredContent.items.length, 2);
  assert.deepEqual(results[2].result.structuredContent.runs, []);
  assert.equal(results[3].result.structuredContent.status, 'paused');
  assert.equal(results[4].result.structuredContent.status, 'active');
  assert.equal(results[5].result.structuredContent.pid, 4343);
  assert.deepEqual(f.calls[0].args.slice(-3), ['duty', 'run', duty.id]);
  assert.equal(results[6].result.structuredContent.removed, true);
});

test('MCP duty_runs filters team rounds and includes a previously started run when it finishes', async () => {
  const f = fixture();
  const db = openStore(f.root);
  const team = db.createTeam({ name: 'Test team' });
  const duty = db.createDuty({ goal: 'Review queue', title: 'Queue', member_id: team.lead.id });
  const old = db.startRun({ kind: 'duty', dutyId: duty.id, name: 'Queue', logDir: null, startedAt: '2026-12-03T09:00:00.000Z' });
  db.startRun({ kind: 'duty', dutyId: duty.id, name: 'Queue', logDir: null, startedAt: '2026-12-03T09:05:00.000Z' });
  db.db.prepare('UPDATE runs SET status = ?, ended_at = ? WHERE id = ?')
    .run('ok', '2026-12-03T10:05:00.000Z', old);
  db.close();
  const [res, invalid] = await f.ask([
    f.call('duty_runs', { team: team.id, changed_since: '2026-12-03T10:00:00Z' }, 1),
    f.call('duty_runs', { limit: 501 }, 2),
  ]);
  assert.deepEqual(res.result.structuredContent.items.map((run) => run.id), [old]);
  assert.deepEqual(res.result.structuredContent.items[0].team, { id: team.id, name: team.name });
  assert.ok(invalid.error || invalid.result.isError);
});

test('MCP duty_wake wakes an active duty, accumulates reasons and rejects missing or paused duties', async () => {
  const f = fixture();
  const db = openStore(f.root);
  const duty = db.createDuty({ goal: 'Watch queue', title: 'Queue' });
  const paused = db.createDuty({ goal: 'Paused one', title: 'Paused' });
  db.setDutyStatus(paused.id, 'paused');
  db.close();
  const results = await f.ask([
    f.call('duty_wake', { id: duty.id }, 1),
    f.call('duty_wake', { id: duty.id, reason: 'queue grew' }, 2),
    f.call('duty_wake', { id: duty.id, reason: 'deploy done' }, 3),
    f.call('duty_wake', { id: 'nope' }, 4),
    f.call('duty_wake', { id: paused.id, reason: 'x' }, 5),
    f.call('duty_wake', { id: duty.id, reason: 5 }, 6),
  ]);
  assert.deepEqual(results[0].result.structuredContent.wake_reasons, []);
  assert.deepEqual(results[1].result.structuredContent.wake_reasons, ['queue grew']);
  assert.deepEqual(results[2].result.structuredContent.wake_reasons, ['queue grew', 'deploy done']);
  assert.equal(results[3].result.isError, true);
  assert.match(results[3].result.structuredContent.error, /duty not found: nope/);
  assert.equal(results[4].result.isError, true);
  assert.match(results[4].result.structuredContent.error, /only active duties can be woken/);
  assert.ok(results[5].error || results[5].result.isError);
});

test('MCP duty_add rejects a missing persona before creation', async () => {
  const f = fixture();
  const [res] = await f.ask([f.call('duty_add', { goal: 'Watch queue', persona: 'nobody' })]);
  assert.equal(res.result.isError, true);
  assert.match(res.result.structuredContent.error, /duty persona 'nobody': persona file not found/);
  const db = openStore(f.root);
  assert.deepEqual(db.listDuties(), []);
  db.close();
});

test('MCP duty_update edits fields, clears with null, and validates inputs and persona', async () => {
  const f = fixture();
  const db = openStore(f.root);
  const duty = db.createDuty({
    goal: 'Watch queue', title: 'Queue', persona: 'dev', size: 'small', mode: 'read', project: 'p1', assignee: 'alice',
  });
  db.close();
  const results = await f.ask([
    f.call('duty_update', { id: duty.id, title: 'New queue', goal: 'Clear queue', mode: 'write', size: 'large' }, 1),
    f.call('duty_update', { id: duty.id, persona: null, size: null, project: null, assignee: null }, 2),
    f.call('duty_update', { id: duty.id }, 3),
    f.call('duty_update', { id: duty.id, persona: 'nobody' }, 4),
    f.call('duty_update', { id: 'missing', title: 'X' }, 5),
    f.call('duty_update', { id: duty.id, title: null }, 6),
    f.call('duty_update', { id: duty.id, assignee: '  ' }, 7),
  ]);
  assert.equal(results[0].result.structuredContent.title, 'New queue');
  assert.equal(results[0].result.structuredContent.goal, 'Clear queue');
  assert.equal(results[0].result.structuredContent.mode, 'write');
  assert.equal(results[0].result.structuredContent.size, 'large');
  assert.equal(results[1].result.structuredContent.persona, null);
  assert.equal(results[1].result.structuredContent.size, null);
  assert.equal(results[1].result.structuredContent.project, null);
  assert.equal(results[1].result.structuredContent.assignee, null);
  assert.equal(results[2].error.code, -32602);
  assert.equal(results[3].result.isError, true);
  assert.match(results[3].result.structuredContent.error, /duty persona 'nobody': persona file not found/);
  assert.equal(results[4].result.isError, true);
  assert.match(results[4].result.structuredContent.error, /duty not found: missing/);
  assert.equal(results[5].error.code, -32602);
  assert.equal(results[6].error.code, -32602);
});

test('MCP initialize negotiates a supported protocol version', async () => {
  const f = fixture();
  const [res] = await f.ask([{ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }]);
  assert.equal(res.result.protocolVersion, '2025-06-18');
  assert.deepEqual(res.result.capabilities, { tools: {} });
  assert.equal(res.result.serverInfo.name, 'crewboss');
});

test('MCP initialize defaults unsupported protocol versions to the latest', async () => {
  const f = fixture();
  const [res] = await f.ask([{ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 'old' } }]);
  assert.equal(res.result.protocolVersion, '2025-11-25');
});

test('MCP tools/list exposes complete strict input schemas', async () => {
  const f = fixture();
  const [res] = await f.ask([{ jsonrpc: '2.0', id: 1, method: 'tools/list' }]);
  assert.equal(res.result.tools.length, OPERATIONS.length);
  assert.ok(res.result.tools.some((tool) => tool.name === 'team_pause'));
  assert.ok(res.result.tools.some((tool) => tool.name === 'team_resume'));
  for (const tool of res.result.tools) {
    assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
    assert.ok(Array.isArray(tool.inputSchema.required), tool.name);
    for (const rule of Object.values(tool.inputSchema.properties)) assert.ok(rule.description, tool.name);
  }
});

test('MCP agent_start reserves the exact ID passed to the detached agent', async () => {
  const f = fixture();
  const [res] = await f.ask([f.call('agent_start', { persona: 'dev', task: 'Do work' })]);
  const id = res.result.structuredContent.run_id;
  assert.deepEqual(JSON.parse(res.result.content[0].text), res.result.structuredContent);
  assert.equal(f.calls[0].args.at(-1), String(id));
  assert.ok(f.calls[0].args.includes('--run-id'));
  assert.equal(f.calls[0].options.detached, true);
  const db = openStore(f.root);
  assert.equal(db.getRun(id).name, 'dev');
  assert.equal(db.getRun(id).pid, null);
  db.close();
});

test('agent --run-id claims its reserved ID end to end through the CLI with a fake runner', async () => {
  const f = fixture();
  const [res] = await f.ask([f.call('agent_start', { persona: 'dev', task: 'Do work' })]);
  const id = res.result.structuredContent.run_id;
  const code = await runCli(['--config', f.configPath, 'agent', 'dev', 'Do work', '--run-id', String(id)],
    { launch: fakeLaunch(), stdout: sink(), stderr: sink() });
  assert.equal(code, 0);
  const db = openStore(f.root);
  assert.equal(db.getRun(id).status, 'ok');
  assert.equal(db.listRuns({ kind: 'agent' }).length, 1);
  db.close();
});

test('agent --run-id rejects an already claimed or mismatched reservation', async () => {
  const f = fixture();
  f.stdin.end();
  await f.done;
  const db = openStore(f.root);
  const id = db.startRun({ kind: 'agent', name: 'dev', reserved: true });
  assert.throws(() => db.claimAgentRun(id, 'other'), /not an unclaimed agent run/);
  assert.equal(db.claimAgentRun(id, 'dev'), id);
  assert.throws(() => db.claimAgentRun(id, 'dev'), /not an unclaimed agent run/);
  db.close();
});

test('MCP run_show and runs_list expose preflight status with events and say', async () => {
  const f = fixture();
  const db = openStore(f.root);
  const id = db.startRun({ kind: 'agent', name: 'dev', reserved: true, preflightRequired: true });
  db.deliver('run', id, { direction: 'out', kind: 'question', text: 'Which branch?' });
  db.deliver('run', id, { direction: 'out', kind: 'note', text: 'plan: extend runView()' });
  db.close();
  const rows = await f.ask([
    f.call('run_show', { run_id: id }, 1), f.call('runs_list', { kind: 'agent', status: 'running' }, 2),
    f.call('events', { run_id: id }, 3), f.call('say', { run_id: id, message: 'main' }, 4),
  ]);
  assert.equal(rows[0].result.structuredContent.id, id);
  assert.deepEqual(rows[0].result.structuredContent.preflight, { required: true, planned: true });
  assert.equal(rows[1].result.structuredContent.items[0].id, id);
  assert.deepEqual(rows[1].result.structuredContent.items[0].preflight, { required: true, planned: true });
  assert.equal(rows[2].result.structuredContent.items[0].message, 'Which branch?');
  assert.equal(rows[3].result.structuredContent.message, 'main');
  assert.equal(rows[3].result.structuredContent.remembered, true);
  assert.ok(rows[3].result.structuredContent.memory_id);
  const notes = openStore(f.root);
  assert.deepEqual(notes.listMemory({ scopes: ['persona:dev'] }).map((note) => note.text), ['Q: Which branch? A: main']);
  notes.close();
});

test('MCP events include launcher notify and owning team', async () => {
  const f = fixture();
  const db = openStore(f.root);
  const team = db.createTeam({ name: 'Alpha' });
  const notify = `team:${team.id}`;
  const teamRun = db.startRun({ kind: 'agent', name: 'dev', notify });
  const sessionRun = db.startRun({ kind: 'agent', name: 'dev', notify: 'uds:/tmp/test-session.sock' });
  db.deliver('run', teamRun, { direction: 'out', kind: 'note', text: 'Team update' });
  db.deliver('run', sessionRun, { direction: 'out', kind: 'note', text: 'Session update' });
  db.close();
  const [response] = await f.ask([f.call('events')]);
  assert.deepEqual(response.result.structuredContent.items.map(({ notify: address, team: owner }) => [address, owner]), [
    [notify, { id: team.id, name: team.name }], ['uds:/tmp/test-session.sock', null],
  ]);
});

test('MCP say remember:false opts out of answer memory', async () => {
  const f = fixture();
  const db = openStore(f.root);
  const id = db.startRun({ kind: 'routine', name: 'audit' });
  db.close();
  const [res] = await f.ask([f.call('say', { run_id: id, message: 'skip this', remember: false })]);
  assert.equal(res.result.structuredContent.remembered, false);
  const store = openStore(f.root);
  assert.equal(store.listMemory().length, 0);
  store.close();
});

test('MCP run_show caps answers at the API byte limit', async () => {
  const f = fixture();
  const dir = path.join(f.config.logsDir, 'agents', 'dev', 'run');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'answer.md'), 'x'.repeat(200_010));
  const db = openStore(f.root);
  const id = db.startRun({ kind: 'agent', name: 'dev', logDir: dir });
  db.close();
  const [res] = await f.ask([f.call('run_show', { run_id: id })]);
  assert.equal(res.result.structuredContent.answer.length, 200_000);
  assert.equal(res.result.structuredContent.answer_truncated, true);
});

test('MCP task tools cover list, show, add, update, done, and comment', async () => {
  const f = fixture();
  const db = openStore(f.root);
  const id = db.createTask({ project: 'P', title: 'One', notes: '', priority: 'medium', assignee: '' });
  db.close();
  const rows = await f.ask([
    f.call('task_list', { project: 'P' }, 1), f.call('task_show', { id }, 2),
    f.call('task_add', { project: 'P', title: 'Two' }, 3), f.call('task_update', { id, title: 'Renamed' }, 4),
    f.call('task_comment', { id, text: 'Good' }, 5), f.call('task_done', { id }, 6),
  ]);
  for (const row of rows) assert.equal(row.result.isError, undefined, JSON.stringify(row));
  assert.equal(rows[0].result.structuredContent.items[0].id, id);
  assert.equal(rows[1].result.structuredContent.id, id);
  assert.ok(rows[2].result.structuredContent.id);
  assert.equal(rows[3].result.structuredContent.title, 'Renamed');
  assert.equal(rows[4].result.structuredContent.body, 'Good');
  assert.equal(rows[5].result.structuredContent.status, 'done');
});

test('MCP projects_list and routines_list expose tracker projects and display names', async () => {
  const f = fixture();
  const db = openStore(f.root);
  db.createTask({ project: 'project-20', title: 'One' });
  db.createTask({ project: 'project-20', title: 'Two' });
  db.close();
  const [projects, routines] = await f.ask([f.call('projects_list', {}, 1), f.call('routines_list', {}, 2)]);
  assert.deepEqual(projects.result.structuredContent.items, [{ id: 'project-20', name: 'project-20' }]);
  assert.equal(routines.result.structuredContent.items[0].project_name, 'project-20');
});

test('MCP memory tools cover add, list, search, and remove', async () => {
  const f = fixture();
  const db = openStore(f.root);
  const id = db.addMemory({ scope: 'global', text: 'Remember this', author: 'tester' }).id;
  db.close();
  const rows = await f.ask([
    f.call('memory_list', {}, 1), f.call('memory_search', { query: 'Remember' }, 2),
    f.call('memory_add', { text: 'Other note' }, 3), f.call('memory_remove', { id }, 4),
  ]);
  assert.equal(rows[0].result.structuredContent.items[0].id, id);
  assert.equal(rows[1].result.structuredContent.items[0].id, id);
  assert.ok(rows[2].result.structuredContent.id);
  assert.equal(rows[3].result.structuredContent.removed, true);
});

test('MCP routines_list, routine_run, and personas_list return configured entries', async () => {
  const f = fixture();
  const rows = await f.ask([
    f.call('routines_list', {}, 1), f.call('routine_run', { name: 'audit', dry_run: true }, 2),
    f.call('personas_list', {}, 3),
  ]);
  assert.equal(rows[0].result.structuredContent.items[0].name, 'audit');
  assert.equal(rows[1].result.structuredContent.pid, 4343);
  assert.ok(f.calls[0].args.includes('--dry-run'));
  assert.equal(rows[2].result.structuredContent.items[0].name, 'dev');
});

test('MCP invalid arguments return -32602 and tool failures use isError', async () => {
  const f = fixture();
  const rows = await f.ask([
    f.call('task_add', { project: 'P' }, 1), f.call('task_list', { status: 'bad' }, 2),
    f.call('agent_start', { persona: 'missing', task: 'Hi' }, 3),
    f.call('task_show', { id: 'missing' }, 4),
    f.call('task_list', null, 5),
  ]);
  assert.equal(rows[0].error.code, -32602);
  assert.equal(rows[1].error.code, -32602);
  assert.equal(rows[2].result.isError, true);
  assert.equal(rows[3].result.isError, true);
  assert.equal(rows[4].error.code, -32602);
});

test('MCP unknown method, parse error, and notifications obey JSON-RPC response rules', async () => {
  const f = fixture();
  const rows = await f.ask([
    { jsonrpc: '2.0', id: 1, method: 'unknown' }, '{bad',
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'ping' },
  ]);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].error.code, -32601);
  assert.equal(rows[1].error.code, -32700);
  assert.deepEqual(rows[2].result, {});
  assert.ok(f.stdout.text().split('\n').filter(Boolean).every((line) => JSON.parse(line).jsonrpc === '2.0'));
});

test('MCP reloads changed config while retaining its workspace store', async () => {
  const f = fixture();
  const data = JSON.parse(fs.readFileSync(f.configPath, 'utf8'));
  data.routines = [];
  fs.writeFileSync(f.configPath, JSON.stringify(data) + ' ', 'utf8');
  const [res] = await f.ask([f.call('routines_list')]);
  assert.deepEqual(res.result.structuredContent, { items: [] });
});
