import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';

import { PluginError, TrackerError } from '../src/errors.js';
import { runPlugin } from '../src/plugin.js';
import { makeQuotaChecker } from '../src/quota.js';
import { CommandTracker } from '../src/trackers/command.js';
import { FileTracker } from '../src/trackers/file.js';
import { makeTracker } from '../src/trackers/index.js';
import { json, pluginSpawn, tmpDir } from './helpers.js';

test('runPlugin sends JSON on stdin and parses JSON from stdout', async () => {
  const spawn = pluginSpawn((input) => json({ echo: input }));
  const result = await runPlugin(['python3', 'tools/t.py'], { op: 'x' }, { cwd: '/root', spawn });
  assert.deepEqual(result, { echo: { op: 'x' } });
  const [call] = spawn.calls;
  assert.equal(call.cmd, 'python3');
  assert.deepEqual(call.args, ['tools/t.py']);
  assert.equal(call.opts.cwd, '/root');
  assert.equal(call.opts.detached, true);
  assert.equal(call.opts.shell, undefined);
});

test('runPlugin fails on a non-zero exit with the stderr tail', async () => {
  const spawn = pluginSpawn(() => ({ stderr: 'Traceback: boom', code: 3 }));
  await assert.rejects(runPlugin(['p'], {}, { spawn }), (err) => err instanceof PluginError
    && /plugin 'p' exited 3; stderr: Traceback: boom/.test(err.message));
});

test('runPlugin fails on invalid JSON with the stderr tail', async () => {
  const spawn = pluginSpawn(() => ({ stdout: 'not json', stderr: 'warning' }));
  await assert.rejects(runPlugin(['p'], {}, { spawn }), /returned invalid JSON: .*; stderr: warning/);
});

test('runPlugin kills the process group on timeout', async () => {
  const spawn = pluginSpawn(() => ({}), { hang: true });
  const killed = [];
  const kill = (pid, signal) => {
    killed.push([pid, signal]);
    spawn.calls[0].child.emit('close', null, signal);
  };
  await assert.rejects(runPlugin(['p'], {}, { spawn, kill, timeoutSeconds: 0.02 }), /timed out after 0.02s/);
  assert.deepEqual(killed, [[-7070, 'SIGKILL']]);
});

test('runPlugin reports a plugin that cannot start', async () => {
  const spawn = () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    setImmediate(() => child.emit('error', new Error('spawn nope ENOENT')));
    return child;
  };
  await assert.rejects(runPlugin(['nope'], {}, { spawn }), /failed to start: spawn nope ENOENT/);
});

function commandTracker(respond) {
  const spawn = pluginSpawn(respond);
  const tracker = new CommandTracker({ command: ['tools/tracker'], options: { url: 'u' }, timeout_seconds: 5 }, '/root', { spawn });
  return { tracker, spawn };
}

test('the command tracker sends each operation with its options and args', async () => {
  const { tracker, spawn } = commandTracker(({ op }) => {
    if (op === 'open_tasks') return json({ result: [{ id: 7, title: 'Known', assignee: 'a' }] });
    if (op === 'create_task') return json({ result: 'T-9' });
    return json({ result: null });
  });
  assert.deepEqual(await tracker.openTasks('P'), [{ id: '7', title: 'Known', assignee: 'a' }]);
  assert.equal(await tracker.createTask('P', 'Title', 'Notes', 'high', 'a'), 'T-9');
  await tracker.publishReport('P', 'audit', 'T', 'ok', 'S', 'B', []);
  const inputs = spawn.calls.map((c) => JSON.parse(c.input));
  assert.deepEqual(inputs[0], { op: 'open_tasks', options: { url: 'u' }, args: { project: 'P' } });
  assert.deepEqual(inputs[1].args, { project: 'P', title: 'Title', notes: 'Notes', priority: 'high', assignee: 'a' });
  assert.deepEqual(inputs[2].args, { project: 'P', source: 'audit', title: 'T', status: 'ok', summary: 'S', body: 'B', findings: [] });
  assert.equal(spawn.calls[0].opts.cwd, '/root');
});

test('the command tracker turns plugin errors into TrackerError with stderr', async () => {
  const failing = commandTracker(() => ({ stderr: 'auth failed', code: 1 }));
  await assert.rejects(failing.tracker.openTasks('P'), (err) => err instanceof TrackerError
    && /tracker open_tasks failed: plugin 'tools\/tracker' exited 1; stderr: auth failed/.test(err.message));
  const invalid = commandTracker(() => ({ stdout: '<html>' }));
  await assert.rejects(invalid.tracker.createTask('P', 't', 'n', 'high', 'a'), TrackerError);
});

test('the command tracker reports {"error"} responses and bad results', async () => {
  await assert.rejects(commandTracker(() => json({ error: 'no such project' })).tracker.openTasks('P'),
    /tracker open_tasks failed: no such project/);
  await assert.rejects(commandTracker(() => json({ ok: true })).tracker.openTasks('P'), /has no result/);
  await assert.rejects(commandTracker(() => json({ result: 'nope' })).tracker.openTasks('P'), /list of/);
  await assert.rejects(commandTracker(() => json({ result: '' })).tracker.createTask('P', 't', 'n', 'high', 'a'), /task id/);
});

test('command tracker lists named projects from the plugin', async () => {
  const { tracker, spawn } = commandTracker(() => json({ result: [{ id: 'P-1', name: 'Planning' }] }));
  assert.deepEqual(await tracker.listProjects(), [{ id: 'P-1', name: 'Planning' }]);
  assert.deepEqual(JSON.parse(spawn.calls[0].input), { op: 'list_projects', options: { url: 'u' }, args: {} });
});

test('command tracker falls back to distinct task projects when list_projects is unsupported', async () => {
  const { tracker, spawn } = commandTracker(({ op }) => op === 'list_projects'
    ? json({ error: 'unsupported' })
    : json({ result: [{ id: '1', title: 'One', project: 'P' }, { id: '2', title: 'Two', project: 'P' }, { id: '3', title: 'Three', project: 'Q' }] }));
  assert.deepEqual(await tracker.listProjects(), [{ id: 'P', name: 'P' }, { id: 'Q', name: 'Q' }]);
  assert.deepEqual(spawn.calls.map((call) => JSON.parse(call.input).op), ['list_projects', 'list_tasks']);
});

test('command tracker falls back to task projects when list_projects fails', async () => {
  const { tracker } = commandTracker(({ op }) => op === 'list_projects'
    ? { stderr: 'temporary failure', code: 1 }
    : json({ result: [{ id: '1', title: 'One', project: 'P' }] }));
  assert.deepEqual(await tracker.listProjects(), [{ id: 'P', name: 'P' }]);
});

test('makeTracker builds file and command trackers', () => {
  const root = tmpDir();
  assert.ok(makeTracker({ type: 'file', dir: 'r' }, root) instanceof FileTracker);
  assert.ok(makeTracker({ type: 'command', command: ['x'], options: {}, timeout_seconds: 60 }, root) instanceof CommandTracker);
});

test('the quota plugin receives the candidate and returns a skip reason', async () => {
  const spawn = pluginSpawn(({ candidate }) => json({ skip: candidate.tool === 'agy' ? 'weekly 95%' : null }));
  const check = makeQuotaChecker({ command: ['tools/quota'], timeout_seconds: 30 }, '/root', { spawn });
  assert.equal(await check({ tool: 'agy', model: 'm' }), 'weekly 95%');
  assert.equal(await check({ tool: 'codex', model: 'm' }), null);
  assert.deepEqual(JSON.parse(spawn.calls[0].input), { candidate: { tool: 'agy', model: 'm' } });
});

test('a quota plugin with a bad answer fails and no plugin means no checker', async () => {
  const check = makeQuotaChecker({ command: ['q'], timeout_seconds: 30 }, '/root', { spawn: pluginSpawn(() => json({ skip: 3 })) });
  await assert.rejects(check({ tool: 'agy', model: 'm' }), /must return/);
  assert.equal(makeQuotaChecker(null, '/root'), null);
});
