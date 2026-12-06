import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';

import { PluginError, SyncError, UnsupportedError } from '../src/errors.js';
import { runPlugin } from '../src/plugin.js';
import { makeQuotaChecker } from '../src/quota.js';
import { CommandSync, FileSync, makeSyncExtension } from '../src/sync/index.js';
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

function commandSync(respond) {
  const spawn = pluginSpawn(respond);
  const ext = new CommandSync({ name: 'ext', command: ['tools/sync'], options: { url: 'u' }, timeout_seconds: 5 }, '/root', { spawn });
  return { ext, spawn };
}

test('CommandSync sends push and pull operations with options and args', async () => {
  const { ext, spawn } = commandSync(({ op }) => {
    if (op === 'upsert_task') return json({ result: { ref: 'T-9' } });
    if (op === 'comment_task') return json({ result: null });
    if (op === 'publish_report') return json({ result: { url: 'https://ext.example/r/1' } });
    if (op === 'changes') return json({ result: { tasks: [{ ref: 7, title: 'Known', project: 'P' }], cursor: 'c1' } });
    return json({ result: null });
  });
  const task = { id: 'a1b2c3d4', project: 'P', title: 'Title', notes: 'Notes', status: 'open', priority: 'high', assignee: 'Alice', due: null };
  assert.deepEqual(await ext.upsertTask({ task }), { ref: 'T-9' });
  await ext.commentTask({ ref: 'T-9', author: 'Alice', body: 'Hi' });
  assert.deepEqual(await ext.publishReport({ project: 'P', source: 'audit', title: 'T', status: 'ok', summary: 'S', body: 'B', findings: [] }),
    { url: 'https://ext.example/r/1' });
  assert.deepEqual(await ext.changes({ since: null }), {
    tasks: [{ ref: '7', title: 'Known', notes: '', status: 'open', priority: 'medium', project: 'P' }],
    cursor: 'c1',
  });
  const inputs = spawn.calls.map((c) => JSON.parse(c.input));
  assert.deepEqual(inputs[0], { op: 'upsert_task', options: { url: 'u' }, args: { task } });
  assert.deepEqual(inputs[1], { op: 'comment_task', options: { url: 'u' }, args: { ref: 'T-9', author: 'Alice', body: 'Hi' } });
  assert.deepEqual(inputs[2].args, { project: 'P', source: 'audit', title: 'T', status: 'ok', summary: 'S', body: 'B', findings: [] });
  assert.deepEqual(inputs[3], { op: 'changes', options: { url: 'u' }, args: { since: null } });
  assert.equal(spawn.calls[0].opts.cwd, '/root');
});

test('CommandSync turns plugin errors into SyncError with stderr and unsupported into UnsupportedError', async () => {
  const failing = commandSync(() => ({ stderr: 'auth failed', code: 1 }));
  await assert.rejects(failing.ext.upsertTask({ task: { id: '1', title: 't' } }), (err) => err instanceof SyncError
    && /sync upsert_task failed: plugin 'tools\/sync' exited 1; stderr: auth failed/.test(err.message));
  const invalid = commandSync(() => ({ stdout: '<html>' }));
  await assert.rejects(invalid.ext.upsertTask({ task: { id: '1', title: 't' } }), SyncError);
  const unsupported = commandSync(() => json({ error: 'unsupported' }));
  await assert.rejects(unsupported.ext.changes({ since: null }), UnsupportedError);
});

test('CommandSync reports {"error"} responses and malformed results', async () => {
  await assert.rejects(commandSync(() => json({ error: 'no such project' })).ext.upsertTask({ task: { id: '1', title: 't' } }),
    /sync upsert_task failed: no such project/);
  await assert.rejects(commandSync(() => json({ ok: true })).ext.upsertTask({ task: { id: '1', title: 't' } }), /has no result/);
  await assert.rejects(commandSync(() => json({ result: { ref: '' } })).ext.upsertTask({ task: { id: '1', title: 't' } }), /\{ref\}/);
  await assert.rejects(commandSync(() => json({ result: 'nope' })).ext.changes({ since: null }), /\{tasks:/);
  await assert.rejects(commandSync(() => json({ result: { tasks: [{ ref: '1', title: 'T', due: '2026-02-30' }], cursor: null } })).ext.changes({ since: null }),
    /invalid due date/);
});

test('CommandSync lists named projects from the plugin', async () => {
  const { ext, spawn } = commandSync(() => json({ result: [{ id: 'P-1', name: 'Planning' }] }));
  assert.deepEqual(await ext.listProjects(), [{ id: 'P-1', name: 'Planning' }]);
  assert.deepEqual(JSON.parse(spawn.calls[0].input), { op: 'list_projects', options: { url: 'u' }, args: {} });
});

test('makeSyncExtension builds file and command extensions', () => {
  const root = tmpDir();
  assert.ok(makeSyncExtension({ name: 'f', type: 'file', dir: 'r' }, root) instanceof FileSync);
  assert.ok(makeSyncExtension({ name: 'c', type: 'command', command: ['x'], options: {}, timeout_seconds: 60 }, root) instanceof CommandSync);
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
