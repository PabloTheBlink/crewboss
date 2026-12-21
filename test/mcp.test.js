import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';

import { loadConfig } from '../src/config.js';
import { startMcpServer } from '../src/mcp.js';
import { OPERATION_BY_NAME, OPERATIONS } from '../src/operations.js';
import { openStore } from '../src/store.js';
import { fakeLaunch, makeTaskWorkspace, runCli, sink } from './helpers.js';

function fixture({ env = { USER: 'tester' }, beforeStart = null } = {}) {
  const ws = makeTaskWorkspace();
  const calls = [];
  const spawn = (command, args, options) => {
    calls.push({ command, args, options });
    return { pid: 4343, unref() {} };
  };
  const stdin = new PassThrough();
  const stdout = sink();
  const stderr = sink();
  const config = loadConfig(ws.configPath);
  const seed = openStore(ws.root);
  const seeded = beforeStart?.(seed);
  seed.close();
  const done = startMcpServer(config, { stdin, stdout, stderr, spawn, env });
  const ask = async (messages) => {
    for (const message of messages) stdin.write(typeof message === 'string' ? `${message}\n` : `${JSON.stringify(message)}\n`);
    stdin.end();
    await done;
    return stdout.text().trim().split('\n').filter(Boolean).map(JSON.parse);
  };
  const call = (name, args = {}, id = 1) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
  return { ...ws, calls, stdin, stdout, stderr, config, done, ask, call, seeded };
}

test('MCP task_list done_since includes open and recently done tasks', async () => {
  const f = fixture();
  const db = openStore(f.root);
  const open = db.createTask({ project: 'p', title: 'Open' }).id;
  const recent = db.createTask({ project: 'p', title: 'Recent' }).id;
  const old = db.createTask({ project: 'p', title: 'Old' }).id;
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
  const id = db.createTask({ project: 'p', title: 'Old task' }).id;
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
  assert.deepEqual(results[0].result.structuredContent.sync, []);
  assert.equal(results[1].result.structuredContent.items[0].session, 'desk');
  assert.equal(results[2].result.structuredContent.items[0].id, reportId);
  assert.equal(results[3].result.structuredContent.id, reportId);
});

test('MCP recurring task tools cover add list show pause resume remove and detached run', async () => {
  const f = fixture();
  const db = openStore(f.root);
  const member = db.createMember({ name: 'Worker' });
  const task = db.createTask({ title: 'Queue', goal: 'Watch queue', member_id: member.id, recurrence: 'adaptive' });
  db.close();
  const results = await f.ask([
    f.call('task_add', { title: 'Backlog', goal: 'Watch backlog', member: 'Worker', adaptive: true }, 1),
    f.call('task_list', { recurring: true, member: 'Worker' }, 2),
    f.call('task_show', { id: task.id }, 3),
    f.call('task_pause', { id: task.id }, 4),
    f.call('task_resume', { id: task.id }, 5),
    f.call('task_run', { id: task.id }, 6),
    f.call('task_remove', { id: task.id }, 7),
  ]);
  assert.equal(results[0].result.structuredContent.status, 'open');
  assert.equal(results[1].result.structuredContent.items.length, 2);
  assert.deepEqual(results[2].result.structuredContent.runs, []);
  assert.equal(results[3].result.structuredContent.status, 'paused');
  assert.equal(results[4].result.structuredContent.status, 'open');
  assert.equal(results[5].result.structuredContent.pid, 4343);
  assert.deepEqual(f.calls[0].args.slice(-3), ['task', 'run', task.id]);
  assert.equal(results[6].result.structuredContent.removed, true);
});

test('MCP task_runs filters team rounds and includes a previously started run when it finishes', async () => {
  const f = fixture();
  const db = openStore(f.root);
  const team = db.createTeam({ name: 'Test team' });
  const task = db.createTask({ goal: 'Review queue', title: 'Queue', member_id: team.lead.id, recurrence: 'adaptive' });
  const old = db.startRun({ kind: 'task', taskId: task.id, memberId: team.lead.id, name: 'Queue', logDir: null, startedAt: '2026-12-03T09:00:00.000Z' });
  db.startRun({ kind: 'task', taskId: task.id, memberId: team.lead.id, name: 'Queue', logDir: null, startedAt: '2026-12-03T09:05:00.000Z' });
  db.db.prepare('UPDATE runs SET status = ?, ended_at = ? WHERE id = ?')
    .run('ok', '2026-12-03T10:05:00.000Z', old);
  db.close();
  const [res, invalid] = await f.ask([
    f.call('task_runs', { team: team.id, changed_since: '2026-12-03T10:00:00Z' }, 1),
    f.call('task_runs', { limit: 501 }, 2),
  ]);
  assert.deepEqual(res.result.structuredContent.items.map((run) => run.id), [old]);
  assert.deepEqual(res.result.structuredContent.items[0].team, { id: team.id, name: team.name });
  assert.ok(invalid.error || invalid.result.isError);
});

test('MCP task_wake wakes an open recurring task, accumulates reasons and rejects missing or paused tasks', async () => {
  const f = fixture();
  const db = openStore(f.root);
  const member = db.createMember({ name: 'Worker' });
  const task = db.createTask({ goal: 'Watch queue', title: 'Queue', member_id: member.id, recurrence: 'adaptive' });
  const paused = db.createTask({ goal: 'Paused one', title: 'Paused', member_id: member.id, recurrence: 'adaptive' });
  db.setTaskStatus(paused.id, 'paused');
  db.close();
  const results = await f.ask([
    f.call('task_wake', { id: task.id }, 1),
    f.call('task_wake', { id: task.id, reason: 'queue grew' }, 2),
    f.call('task_wake', { id: task.id, reason: 'deploy done' }, 3),
    f.call('task_wake', { id: 'nope0000' }, 4),
    f.call('task_wake', { id: paused.id, reason: 'x' }, 5),
    f.call('task_wake', { id: task.id, reason: 5 }, 6),
  ]);
  assert.deepEqual(results[0].result.structuredContent.wake_reasons, []);
  assert.deepEqual(results[1].result.structuredContent.wake_reasons, ['queue grew']);
  assert.deepEqual(results[2].result.structuredContent.wake_reasons, ['queue grew', 'deploy done']);
  assert.equal(results[3].result.isError, true);
  assert.match(results[3].result.structuredContent.error, /task not found: nope0000/);
  assert.equal(results[4].result.isError, true);
  assert.match(results[4].result.structuredContent.error, /only open tasks can be woken/);
  assert.ok(results[5].error || results[5].result.isError);
});

test('MCP task_add rejects a missing persona before creation', async () => {
  const f = fixture();
  const db = openStore(f.root);
  db.createMember({ name: 'Worker' });
  db.close();
  const [res] = await f.ask([f.call('task_add', { title: 'Queue', goal: 'Watch queue', member: 'Worker', adaptive: true, persona: 'nobody' })]);
  assert.equal(res.result.isError, true);
  assert.match(res.result.structuredContent.error, /task persona 'nobody': persona file not found/);
  const db2 = openStore(f.root);
  assert.deepEqual(db2.listTasks({ recurring: true, source: 'store', status: 'all' }), []);
  db2.close();
});

test('MCP task_update edits recurring task fields, clears with null, and validates inputs and persona', async () => {
  const f = fixture();
  const db = openStore(f.root);
  const member = db.createMember({ name: 'Worker' });
  const task = db.createTask({
    goal: 'Watch queue', title: 'Queue', member_id: member.id, recurrence: 'adaptive',
    persona: 'dev', size: 'small', mode: 'read', project: 'p1',
  });
  db.close();
  const results = await f.ask([
    f.call('task_update', { id: task.id, title: 'New queue', goal: 'Clear queue', mode: 'write', size: 'large' }, 1),
    f.call('task_update', { id: task.id, persona: null, size: null, project: null }, 2),
    f.call('task_update', { id: task.id }, 3),
    f.call('task_update', { id: task.id, persona: 'nobody' }, 4),
    f.call('task_update', { id: 'missing0', title: 'X' }, 5),
    f.call('task_update', { id: task.id, title: null }, 6),
    f.call('task_update', { id: task.id, member: '  ' }, 7),
  ]);
  assert.equal(results[0].result.structuredContent.title, 'New queue');
  assert.equal(results[0].result.structuredContent.goal, 'Clear queue');
  assert.equal(results[0].result.structuredContent.mode, 'write');
  assert.equal(results[0].result.structuredContent.size, 'large');
  assert.equal(results[1].result.structuredContent.persona, null);
  assert.equal(results[1].result.structuredContent.size, null);
  assert.equal(results[1].result.structuredContent.project, null);
  assert.equal(results[2].error.code, -32602);
  assert.equal(results[3].result.isError, true);
  assert.match(results[3].result.structuredContent.error, /task persona 'nobody': persona file not found/);
  assert.equal(results[4].result.isError, true);
  assert.match(results[4].result.structuredContent.error, /task not found: missing0/);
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

test('MCP tools/list exposes four boolean annotations for every tool', async () => {
  const R = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  const R_OPEN = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
  const ADD = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
  const ADD_UNIQUE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  const TOGGLE_SYNC = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true };
  const OVERWRITE = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };
  const OVERWRITE_SYNC = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true };
  const SEND = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };
  const SEND_SYNC = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
  const LAUNCH = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
  const EXPECTED = [
    ['run.show', 'run_show', R],
    ['run.log', 'run_log', R],
    ['runs.list', 'runs_list', R],
    ['events.list', 'events', R],
    ['usage.summary', 'usage_summary', R],
    ['task.list', 'task_list', R],
    ['task.runs', 'task_runs', R],
    ['task.show', 'task_show', R],
    ['task.messages', 'task_messages', R],
    ['memory.list', 'memory_list', R],
    ['memory.get', 'memory_get', R],
    ['memory.search', 'memory_search', R],
    ['skill.list', 'skill_list', R],
    ['skill.show', 'skill_show', R],
    ['personas.list', 'personas_list', R],
    ['status.show', 'status', R],
    ['doctor.check', 'doctor', R],
    ['config.get', 'config_get', R],
    ['mod.list', 'mod_list', R],
    ['presence.list', 'presence_list', R],
    ['reports.list', 'reports_list', R],
    ['report.show', 'report_show', R],
    ['team.list', 'team_list', R],
    ['team.show', 'team_show', R],
    ['team.overview', 'team_overview', R],
    ['team.messages', 'team_messages', R],
    ['member.list', 'member_list', R],
    ['member.show', 'member_show', R],
    ['member.messages', 'member_messages', R],
    ['watch.list', 'watch_list', R],
    ['watch.show', 'watch_show', R],
    ['member.proposals', 'member_proposals', R],
    ['user.list', 'user_list', R],
    ['whoami', 'whoami', R],
    ['approval.list', 'approval_list', R],
    ['approval.show', 'approval_show', R],
    ['projects.list', 'projects_list', R_OPEN],
    ['mod.search', 'mod_search', R_OPEN],
    ['memory.add', 'memory_add', ADD],
    ['watch.add', 'watch_add', ADD],
    ['user.add', 'user_add', ADD],
    ['user.identity_add', 'user_identity_add', ADD],
    ['approval.request', 'approval_request', ADD],
    ['team.add', 'team_add', ADD_UNIQUE],
    ['member.add', 'member_add', ADD_UNIQUE],
    ['team.export', 'team_export', ADD_UNIQUE],
    ['team.pause', 'team_pause', ADD_UNIQUE],
    ['team.resume', 'team_resume', ADD_UNIQUE],
    ['member.pause', 'member_pause', ADD_UNIQUE],
    ['member.resume', 'member_resume', ADD_UNIQUE],
    ['watch.pause', 'watch_pause', ADD_UNIQUE],
    ['watch.resume', 'watch_resume', ADD_UNIQUE],
    ['config.set', 'config_set', ADD_UNIQUE],
    ['task.pause', 'task_pause', TOGGLE_SYNC],
    ['task.resume', 'task_resume', TOGGLE_SYNC],
    ['team.update', 'team_update', OVERWRITE],
    ['member.update', 'member_update', OVERWRITE],
    ['watch.update', 'watch_update', OVERWRITE],
    ['memory.remove', 'memory_remove', OVERWRITE],
    ['task.remove', 'task_remove', OVERWRITE],
    ['team.remove', 'team_remove', OVERWRITE],
    ['member.remove', 'member_remove', OVERWRITE],
    ['watch.remove', 'watch_remove', OVERWRITE],
    ['proposal.approve', 'proposal_approve', OVERWRITE],
    ['proposal.reject', 'proposal_reject', OVERWRITE],
    ['mod.remove', 'mod_remove', OVERWRITE],
    ['user.update', 'user_update', OVERWRITE],
    ['user.remove', 'user_remove', OVERWRITE],
    ['user.identity_remove', 'user_identity_remove', OVERWRITE],
    ['approval.answer', 'approval_answer', OVERWRITE],
    ['task.update', 'task_update', OVERWRITE_SYNC],
    ['task.done', 'task_done', OVERWRITE_SYNC],
    ['task.tidy', 'task_tidy', OVERWRITE_SYNC],
    ['mod.install', 'mod_install', OVERWRITE_SYNC],
    ['run.say', 'say', SEND],
    ['run.stop', 'run_stop', SEND],
    ['task.say', 'task_say', SEND],
    ['member.say', 'member_say', SEND],
    ['task.wake', 'task_wake', SEND],
    ['team.import', 'team_import', SEND],
    ['user.token_reset', 'user_token_reset', SEND],
    ['task.add', 'task_add', SEND_SYNC],
    ['task.comment', 'task_comment', SEND_SYNC],
    ['agent.start', 'agent_start', LAUNCH],
    ['run.steer', 'run_steer', LAUNCH],
    ['task.run', 'task_run', LAUNCH],
    ['team.run', 'team_run', LAUNCH],
    ['member.run', 'member_run', LAUNCH],
    ['team.say', 'team_say', LAUNCH],
    ['watch.run', 'watch_run', LAUNCH],
    ['mod.add', 'mod_add', LAUNCH],
    ['mod.update', 'mod_update', LAUNCH],
  ];
  const f = fixture();
  const [res] = await f.ask([{ jsonrpc: '2.0', id: 1, method: 'tools/list' }]);
  const tools = res.result.tools;
  assert.equal(tools.length, OPERATIONS.length);
  assert.equal(EXPECTED.length, OPERATIONS.length);
  assert.equal(new Set(EXPECTED.map(([name]) => name)).size, EXPECTED.length);
  assert.deepEqual(new Set(EXPECTED.map(([name]) => name)), new Set(OPERATIONS.map(({ name }) => name)));
  for (const [name, mcpName] of EXPECTED) assert.equal(OPERATION_BY_NAME.get(name)?.mcp, mcpName, name);
  for (const tool of tools) {
    assert.ok(tool.annotations, tool.name);
    assert.deepEqual(Object.keys(tool.annotations).sort(),
      ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'].sort(), tool.name);
    for (const value of Object.values(tool.annotations)) assert.equal(typeof value, 'boolean', tool.name);
    if (tool.annotations.readOnlyHint) assert.equal(tool.annotations.destructiveHint, false, tool.name);
  }
  const annotationsByName = new Map(tools.map((tool) => [tool.name, tool.annotations]));
  for (const [, mcpName, annotations] of EXPECTED) assert.deepEqual(annotationsByName.get(mcpName), annotations, mcpName);
});

test('MCP watch_update changes the stored watch', async () => {
  const f = fixture();
  const db = openStore(f.root);
  const team = db.createTeam({ name: 'Team' });
  const watch = db.createWatch({ team_id: team.id, name: 'Signal', command: 'true', every_minutes: 5 });
  db.close();
  const [res] = await f.ask([f.call('watch_update', { id: watch.id, name: 'Updated signal' })]);
  assert.equal(res.result.structuredContent.name, 'Updated signal');
  const checked = openStore(f.root);
  assert.equal(checked.getWatch(watch.id).name, 'Updated signal');
  checked.close();
});

test('MCP proposal_reject marks the stored proposal rejected', async () => {
  const f = fixture();
  const db = openStore(f.root);
  const member = db.createMember({ name: 'Worker' });
  const proposal = db.createRoleProposal({ member_id: member.id, text: 'Work in small steps.' });
  db.close();
  const [res] = await f.ask([f.call('proposal_reject', { id: proposal.id })]);
  assert.equal(res.result.structuredContent.status, 'rejected');
  const checked = openStore(f.root);
  assert.equal(checked.getRoleProposal(proposal.id).status, 'rejected');
  checked.close();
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

test('MCP agent_start inside an agent queues a reserved run without spawning', async () => {
  const f = fixture({ env: { USER: 'tester', CREWBOSS_RUN_ID: '1' }, beforeStart: (db) => db.startRun({ kind: 'agent', name: 'lead' }) });
  const [res] = await f.ask([f.call('agent_start', { persona: 'dev', task: 'Do work', size: 'small' })]);
  const run = res.result.structuredContent;
  assert.equal(run.status, 'queued');
  assert.equal(f.calls.length, 0);
  const db = openStore(f.root);
  const queued = db.listQueuedAgents()[0];
  assert.equal(queued.run_id, run.run_id);
  assert.equal(queued.notify, 'run:1');
  assert.deepEqual(queued.options, { persona: 'dev', size: 'small' });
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
  const id = db.startRun({ kind: 'task', name: 'audit' });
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
  const id = db.createTask({ project: 'P', title: 'One', notes: '', priority: 'medium' }).id;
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

test('MCP projects_list and recurring task_list expose tracker projects and synced config tasks', async () => {
  const f = fixture();
  const db = openStore(f.root);
  db.createTask({ project: 'project-20', title: 'One' });
  db.createTask({ project: 'project-20', title: 'Two' });
  db.close();
  const [projects, tasks] = await f.ask([f.call('projects_list', {}, 1), f.call('task_list', { recurring: true }, 2)]);
  assert.deepEqual(projects.result.structuredContent.items, [{ id: 'project-20', name: 'project-20' }]);
  assert.equal(tasks.result.structuredContent.items[0].project, 'project-20');
  assert.equal(tasks.result.structuredContent.items[0].name, 'audit');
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

test('MCP recurring task_list, task_run, and personas_list return configured entries', async () => {
  const f = fixture();
  const rows = await f.ask([
    f.call('task_list', { recurring: true }, 1), f.call('task_run', { id: 'audit', dry_run: true }, 2),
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

test('MCP reloads changed config and retires removed config tasks while retaining its workspace store', async () => {
  const f = fixture();
  const data = JSON.parse(fs.readFileSync(f.configPath, 'utf8'));
  data.tasks = [];
  fs.writeFileSync(f.configPath, JSON.stringify(data) + ' ', 'utf8');
  const [res] = await f.ask([f.call('task_list', { recurring: true })]);
  assert.deepEqual(res.result.structuredContent, { items: [] });
});
