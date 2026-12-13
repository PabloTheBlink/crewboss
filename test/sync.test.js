import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { main } from '../src/cli.js';
import { loadConfig } from '../src/config.js';
import { SyncError, UnsupportedError } from '../src/errors.js';
import { openStore } from '../src/store.js';
import {
  CommandSync, FileSync, flushOutbox, listSyncProjects, makeFileSync, makeSyncExtension, pullSync,
} from '../src/sync/index.js';
import { schedulerPass } from '../src/scheduler.js';
import { fakeSyncExtension, json, makeWorkspace, pluginSpawn, sink, tmpDir } from './helpers.js';

// ---- Built-in file sync extension (writes the exact same files the file tracker wrote) ----

test('FileSync mirrors upserted tasks and comments to <dir>/tasks.json', async () => {
  const dir = tmpDir();
  const ext = new FileSync(dir);
  const task = {
    id: 'a1b2c3d4', project: 'proj', title: 'Broken URL', notes: 'Evidence',
    priority: 'high', assignee: 'Alice', due: '2026-11-24', status: 'open',
    created_at: '2026-11-20T10:00:00+00:00', updated_at: '2026-11-20T10:00:00+00:00', done_at: null,
  };
  assert.deepEqual(await ext.upsertTask({ task }), { ref: 'a1b2c3d4' });
  await ext.upsertTask({ task: { ...task, status: 'done', done_at: '2026-11-21T10:00:00+00:00' }, ref: 'a1b2c3d4' });
  await ext.commentTask({ ref: 'a1b2c3d4', author: 'Alice', body: 'Fixed it', created_at: '2026-11-21T10:05:00+00:00' });

  const tasks = JSON.parse(fs.readFileSync(path.join(dir, 'tasks.json'), 'utf8'));
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].id, 'a1b2c3d4');
  assert.equal(tasks[0].project, 'proj');
  assert.equal(tasks[0].title, 'Broken URL');
  assert.equal(tasks[0].priority, 'high');
  assert.equal(tasks[0].assignee, 'Alice');
  assert.equal(tasks[0].due, '2026-11-24');
  assert.equal(tasks[0].status, 'done');
  assert.equal(tasks[0].done_at, '2026-11-21T10:00:00+00:00');
  assert.equal(tasks[0].comments.length, 1);
  assert.deepEqual(tasks[0].comments[0], {
    id: 1, task_id: 'a1b2c3d4', author: 'Alice', body: 'Fixed it', created_at: '2026-11-21T10:05:00+00:00',
  });
});

test('FileSync publishReport writes markdown and json, with a suffix when the minute repeats', async () => {
  const dir = tmpDir();
  const ext = new FileSync(dir);
  const findings = [{ severity: 'high', title: 'Broken URL', evidence: '500', proposal: 'Fix', task: 'abc12345' }];
  await ext.publishReport({
    project: 'proj', source: 'audit', title: 'audit 2026-11-23 10:00',
    status: 'issues', summary: 'One issue', body: 'Body text', findings,
  });
  await ext.publishReport({
    project: 'proj', source: 'audit', title: 'audit again',
    status: 'ok', summary: 'Fine', body: '', findings: [],
  });

  const files = fs.readdirSync(path.join(dir, 'audit')).sort();
  assert.equal(files.length, 4);
  assert.ok(files.some((f) => /^\d{8}-\d{4}-1\.md$/.test(f)), files.join());
  const first = files.find((f) => /^\d{8}-\d{4}\.md$/.test(f));
  const md = fs.readFileSync(path.join(dir, 'audit', first), 'utf8');
  assert.match(md, /^# audit 2026-11-23 10:00/);
  assert.match(md, /- Status: issues/);
  assert.match(md, /Body text/);
  assert.match(md, /\*\*high\*\* Broken URL \(task abc12345\)/);
  const data = JSON.parse(fs.readFileSync(path.join(dir, 'audit', first.replace('.md', '.json')), 'utf8'));
  assert.equal(data.status, 'issues');
  assert.deepEqual(data.findings, findings);
});

test('FileSync rejects unsafe sources and corrupt tasks.json raises SyncError', async () => {
  const dir = tmpDir();
  await assert.rejects(
    new FileSync(dir).publishReport({ project: 'p', source: '../x', title: 't', status: 'ok', summary: 's', body: '', findings: [] }),
    /invalid report source/,
  );
  fs.writeFileSync(path.join(dir, 'tasks.json'), '{oops');
  await assert.rejects(new FileSync(dir).upsertTask({ task: { id: '1', title: 'T' } }), SyncError);
  fs.writeFileSync(path.join(dir, 'tasks.json'), '{}');
  await assert.rejects(new FileSync(dir).upsertTask({ task: { id: '1', title: 'T' } }), /must contain a JSON list/);
});

test('makeFileSync resolves dir against the root and makeSyncExtension builds file and command', () => {
  const root = tmpDir();
  assert.equal(makeFileSync({ dir: 'out/reports' }, root).dir, path.join(root, 'out/reports'));
  assert.equal(makeFileSync({}, root).dir, path.join(root, 'reports'));
  assert.ok(makeSyncExtension({ name: 'f', type: 'file', dir: 'r' }, root) instanceof FileSync);
  assert.ok(makeSyncExtension({ name: 'c', type: 'command', command: ['x'], options: {}, timeout_seconds: 60 }, root) instanceof CommandSync);
});

// ---- Outbox push -> ref stored, failure -> retry by the scheduler, operation still succeeds ----

test('outbox pushes task create/update/comment to extension and stores external ref per extension', async () => {
  const { root, configPath } = makeWorkspace({
    sync: [{ name: 'ext', type: 'command', command: ['tools/sync'] }],
  });
  const config = loadConfig(configPath);
  const store = openStore(root);
  const alice = store.createMember({ name: 'Alice' });
  const inputs = [];
  let seq = 0;
  const syncSpawn = pluginSpawn((input) => {
    inputs.push(input);
    if (input.op === 'upsert_task') return json({ result: { ref: input.args.ref ?? `EXT-${++seq}` } });
    if (input.op === 'comment_task') return json({ result: null });
    return json({ error: 'unsupported' });
  });

  const code1 = await main(['task', 'add', 'Fix footer', '--project', 'web', '--member', 'Alice'], {
    cwd: root, env: { USER: 'tester' }, store, syncSpawn, stdout: sink(), stderr: sink(),
  });
  assert.equal(code1, 0);
  const [task] = store.listTasks({ recurring: false });
  assert.equal(task.member_id, alice.id);
  assert.equal(store.getTaskRef(task.id, 'ext'), 'EXT-1');
  assert.equal(store.listPendingOutbox().length, 0);

  // Update passes the stored ref back.
  const code2 = await main(['task', 'update', task.id, '--status', 'in_progress'], {
    cwd: root, env: { USER: 'tester' }, store, syncSpawn, stdout: sink(), stderr: sink(),
  });
  assert.equal(code2, 0);
  assert.equal(inputs[1].op, 'upsert_task');
  assert.equal(inputs[1].args.ref, 'EXT-1');
  assert.equal(inputs[1].args.task.status, 'in_progress');
  assert.equal(inputs[1].args.task.assignee, 'Alice');

  // Comment passes the stored ref.
  const code3 = await main(['task', 'comment', task.id, 'On it', '--author', 'Alice'], {
    cwd: root, env: { USER: 'tester' }, store, syncSpawn, stdout: sink(), stderr: sink(),
  });
  assert.equal(code3, 0);
  assert.equal(inputs[2].op, 'comment_task');
  assert.deepEqual(inputs[2].args, { ref: 'EXT-1', author: 'Alice', body: 'On it' });
  assert.equal(store.listPendingOutbox().length, 0);
  store.close();
});

test('failing extension never fails crewboss operations and is retried by scheduler pass until delivered', async () => {
  const { root, configPath } = makeWorkspace({
    sync: [{ name: 'ext', type: 'command', command: ['tools/sync'] }],
  });
  const config = loadConfig(configPath);
  const store = openStore(root);
  let online = false;
  const syncSpawn = pluginSpawn((input) => {
    if (!online) return { stderr: 'network down', code: 1 };
    if (input.op === 'upsert_task') return json({ result: { ref: input.args.ref ?? 'REMOTE-42' } });
    if (input.op === 'comment_task') return json({ result: null });
    return json({ error: 'unsupported' });
  });

  // Create and comment while extension is offline -> both operations succeed!
  const stderr = sink();
  const out = sink();
  const addCode = await main(['task', 'add', 'Ship v1', '--project', 'web'], {
    cwd: root, env: { USER: 'tester' }, store, syncSpawn, stdout: out, stderr,
  });
  assert.equal(addCode, 0);
  const id = out.text().trim();
  const commentCode = await main(['task', 'comment', id, 'Queued note', '--author', 'bob'], {
    cwd: root, env: { USER: 'tester' }, store, syncSpawn, stdout: sink(), stderr,
  });
  assert.equal(commentCode, 0);
  assert.match(stderr.text(), /sync ext upsert_task/);

  // Both outbox entries remain pending; task is intact in store.
  assert.equal(store.getTask(id).title, 'Ship v1');
  assert.equal(store.getTaskRef(id, 'ext'), null);
  const pending = store.listPendingOutbox({ extension: 'ext' });
  assert.deepEqual(pending.map((e) => e.op), ['upsert_task', 'comment_task']);
  assert.equal(pending[0].attempts, 2);

  // Extension comes back online -> the scheduler retries after backoff and delivers both in order.
  online = true;
  assert.equal(await schedulerPass(config, { store, syncSpawn, clock: () => Date.now() + 6 * 60_000, stderr: sink() }), 0);
  assert.equal(store.getTaskRef(id, 'ext'), 'REMOTE-42');
  assert.equal(store.listPendingOutbox({ extension: 'ext' }).length, 0);
  store.close();
});

// ---- Pull import: creates and updates by ref, newest updated_at wins ----

test('pullSync imports new tasks by ref, updates when remote updated_at is newer, and keeps newer local edits', async () => {
  const { root, configPath } = makeWorkspace({
    sync: [{ name: 'ext', type: 'command', command: ['tools/sync'] }],
  });
  const config = loadConfig(configPath);
  const store = openStore(root);
  const alice = store.createMember({ name: 'Alice' });
  const bob = store.createMember({ name: 'Bob' });

  let phase = 1;
  const syncSpawn = pluginSpawn((input) => {
    if (input.op !== 'changes') return json({ error: 'unsupported' });
    if (phase === 1) {
      assert.equal(input.args.since, null);
      return json({
        result: {
          cursor: 'c1',
          tasks: [{
            ref: 'R-10', title: 'External bug', notes: 'From remote', status: 'open',
            priority: 'high', project: 'web', assignee: 'Alice', due: '2026-12-10',
            updated_at: '2026-12-01T10:00:00.000Z',
          }],
        },
      });
    }
    assert.equal(input.args.since, 'c1');
    return json({
      result: {
        cursor: 'c2',
        tasks: [
          // Newer than local -> updates local task!
          {
            ref: 'R-10', title: 'External bug (updated)', notes: 'Newer notes', status: 'in_progress',
            priority: 'high', project: 'web', assignee: 'Bob', due: '2026-12-15',
            updated_at: '2026-12-01T12:00:00.000Z',
          },
          // Also a brand-new external task with an unknown assignee -> imported unassigned with warning.
          {
            ref: 'R-11', title: 'Unassigned external', notes: '', status: 'open',
            priority: 'low', project: 'api', assignee: 'Ghost',
            updated_at: '2026-12-01T12:00:00.000Z',
          },
        ],
      },
    });
  });

  // Phase 1: initial pull creates R-10 without echoing back to `ext`.
  const r1 = await pullSync(config, store, { syncSpawn, spawn: syncSpawn, stderr: sink() });
  assert.deepEqual(r1, { created: 1, updated: 0, skipped: 0 });
  assert.equal(store.getSyncCursor('ext'), 'c1');
  const imported = store.findTaskByRef('ext', 'R-10');
  assert.equal(imported.title, 'External bug');
  assert.equal(imported.member_id, alice.id);
  assert.equal(imported.due, '2026-12-10');
  assert.equal(store.listPendingOutbox({ extension: 'ext' }).length, 0);

  // Phase 2: pull with newer updated_at updates R-10 and creates R-11.
  phase = 2;
  const stderr = sink();
  const r2 = await pullSync(config, store, { spawn: syncSpawn, stderr });
  assert.deepEqual(r2, { created: 1, updated: 1, skipped: 0 });
  assert.equal(store.getSyncCursor('ext'), 'c2');
  const afterUpdate = store.getTask(imported.id);
  assert.equal(afterUpdate.title, 'External bug (updated)');
  assert.equal(afterUpdate.status, 'in_progress');
  assert.equal(afterUpdate.member_id, bob.id);
  assert.equal(afterUpdate.due, '2026-12-15');
  assert.match(stderr.text(), /unknown assignee 'Ghost'/);
  assert.equal(store.findTaskByRef('ext', 'R-11').member_id, null);

  // Local edit at a later timestamp wins over an older remote update.
  store.updateTask(imported.id, { title: 'Local newer title' }, { now: '2026-12-02T00:00:00.000Z' });
  const staleSpawn = pluginSpawn(() => json({
    result: {
      cursor: 'c3',
      tasks: [{
        ref: 'R-10', title: 'Stale remote title', status: 'done',
        project: 'web', updated_at: '2026-12-01T15:00:00.000Z',
      }],
    },
  }));
  const r3 = await pullSync(config, store, { spawn: staleSpawn, stderr: sink() });
  assert.deepEqual(r3, { created: 0, updated: 0, skipped: 1 });
  assert.equal(store.getTask(imported.id).title, 'Local newer title');
  assert.equal(store.getTask(imported.id).status, 'in_progress');
  store.close();
});

test('pullSync delivers an assignment inbox message on newly assigned or reassigned open tasks only', async () => {
  const { root, configPath } = makeWorkspace({
    sync: [{ name: 'ext', type: 'command', command: ['sync-ext'] }],
  });
  const config = loadConfig(configPath);
  const store = openStore(root);
  const alice = store.createMember({ name: 'Alice' });
  const bob = store.createMember({ name: 'Bob' });

  let phase = 1;
  const syncSpawn = pluginSpawn(() => {
    if (phase === 1) {
      return json({
        result: {
          cursor: 'c1',
          tasks: [
            {
              ref: 'S-1', title: 'Remote open task', status: 'open', project: 'web',
              assignee: 'Alice', updated_at: '2026-12-01T10:00:00.000Z',
            },
            {
              ref: 'S-2', title: 'Remote done task', status: 'done', project: 'web',
              assignee: 'Alice', updated_at: '2026-12-01T10:00:00.000Z',
            },
          ],
        },
      });
    }
    if (phase === 2) {
      return json({
        result: {
          cursor: 'c2',
          tasks: [{
            ref: 'S-1', title: 'Remote open task v2', status: 'open', project: 'web',
            assignee: 'Bob', updated_at: '2026-12-01T12:00:00.000Z',
          }],
        },
      });
    }
    return json({
      result: {
        cursor: 'c3',
        tasks: [{
          ref: 'S-1', title: 'Remote open task v3', status: 'open', project: 'web',
          assignee: 'Bob', updated_at: '2026-12-01T14:00:00.000Z',
        }],
      },
    });
  });

  // Phase 1: open task notifies Alice; already-done task does not.
  await pullSync(config, store, { spawn: syncSpawn, stderr: sink() });
  const s1 = store.findTaskByRef('ext', 'S-1');
  assert.deepEqual(store.unreadMessages('member', alice.id).map((m) => m.text), [
    `New task assigned: Remote open task (${s1.id})`,
  ]);
  assert.equal(store.unreadMessages('member', bob.id).length, 0);

  // Phase 2: reassigning S-1 to Bob notifies Bob (and does not re-notify Alice).
  phase = 2;
  await pullSync(config, store, { spawn: syncSpawn, stderr: sink() });
  assert.deepEqual(store.unreadMessages('member', bob.id).map((m) => m.text), [
    `New task assigned: Remote open task v2 (${s1.id})`,
  ]);
  assert.equal(store.unreadMessages('member', alice.id).length, 1);

  // Phase 3: updating title while keeping Bob assigned does not send a duplicate message.
  phase = 3;
  await pullSync(config, store, { spawn: syncSpawn, stderr: sink() });
  assert.equal(store.unreadMessages('member', bob.id).length, 1);
  store.close();
});

// ---- Removing sync config leaves every task intact and usable ----

test('removing sync config leaves all stored tasks intact and fully usable', async () => {
  const { root, configPath } = makeWorkspace({
    sync: [{ name: 'files', type: 'file', dir: 'mirror' }],
  });
  const store = openStore(root);
  store.createMember({ name: 'Alice' });
  store.close();

  const added = sink();
  assert.equal(await main(['task', 'add', 'Keep forever', '--project', 'web', '--member', 'Alice'], {
    cwd: root, env: { USER: 'tester' }, stdout: added, stderr: sink(),
  }), 0);
  const id = added.text().trim();
  assert.ok(fs.existsSync(path.join(root, 'mirror', 'tasks.json')));

  // Remove `sync` completely from crewboss.json.
  const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  delete cfg.sync;
  fs.writeFileSync(configPath, JSON.stringify(cfg), 'utf8');

  const listed = sink();
  assert.equal(await main(['task', 'list', '--json'], { cwd: root, env: {}, stdout: listed, stderr: sink() }), 0);
  const rows = JSON.parse(listed.text());
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, id);
  assert.equal(rows[0].title, 'Keep forever');
  assert.equal(rows[0].member_name, 'Alice');

  // Task can still be updated, commented on, and completed without any sync extension.
  assert.equal(await main(['task', 'comment', id, 'Still works'], { cwd: root, env: { USER: 'tester' }, stdout: sink(), stderr: sink() }), 0);
  assert.equal(await main(['task', 'done', id], { cwd: root, env: {}, stdout: sink(), stderr: sink() }), 0);
  const shown = sink();
  assert.equal(await main(['task', 'show', id, '--json'], { cwd: root, env: {}, stdout: shown, stderr: sink() }), 0);
  const detail = JSON.parse(shown.text());
  assert.equal(detail.status, 'done');
  assert.equal(detail.comments.length, 1);
});

// ---- Projects list merges store projects and sync extension names ----

test('listSyncProjects returns store projects and merges display names from extensions', async () => {
  const { root, configPath } = makeWorkspace();
  const config = loadConfig(configPath);
  const store = openStore(root);
  store.createTask({ project: 'P-1', title: 'One' });
  store.createTask({ project: 'local-only', title: 'Two' });
  const ext = fakeSyncExtension({
    projects: [{ id: 'P-1', name: 'Planning' }, { id: 'P-2', name: 'External Only' }],
  });
  const failing = fakeSyncExtension({ fail: 'down' });
  const projects = await listSyncProjects(config, store, { extensions: { ext, failing } });
  assert.deepEqual(projects, [
    { id: 'P-1', name: 'Planning' },
    { id: 'local-only', name: 'local-only' },
    { id: 'P-2', name: 'External Only' },
  ]);
  store.close();
});

test('flushOutbox sends a finding task as the extension ref and drops a local id with no ref', async () => {
  const { root, configPath } = makeWorkspace();
  const config = loadConfig(configPath);
  const store = openStore(root);
  const task = store.createTask({ project: 'web', title: 'T' });
  store.setTaskRef(task.id, 'ext', 'R-9', '2026-12-09T10:00:00.000Z');
  store.recordReport({
    project: 'web', source: 'audit', title: 'Report', status: 'issues', summary: 's', body: 'b',
    findings: [
      { severity: 'high', title: 'Synced', evidence: 'e', proposal: 'p', task: task.id },
      { severity: 'low', title: 'Unsynced', evidence: 'e', proposal: 'p', task: 'ffffffff' },
    ],
  }, { syncExtensions: ['ext'] });
  const ext = fakeSyncExtension();
  const res = await flushOutbox(config, store, { extensions: { ext }, stderr: sink() });
  assert.equal(res.failed, 0);
  const [report] = ext.reports();
  assert.deepEqual(report.findings.map((f) => f.task), ['R-9', undefined]);
  store.close();
});

test('flushOutbox marks unsupported optional ops as delivered without retrying', async () => {
  const { root, configPath } = makeWorkspace();
  const config = loadConfig(configPath);
  const store = openStore(root);
  const task = store.createTask({ project: 'web', title: 'T' }, { syncExtensions: ['ext'] });
  store.addComment(task.id, { author: 'a', body: 'hi' }, { syncExtensions: ['ext'] });
  const ext = {
    async upsertTask() { return { ref: 'R-1' }; },
    async commentTask() { throw new UnsupportedError('no comments'); },
  };
  const res = await flushOutbox(config, store, { extensions: { ext }, stderr: sink() });
  assert.equal(res.delivered, 2);
  assert.equal(res.failed, 0);
  assert.equal(store.listPendingOutbox().length, 0);
  store.close();
});
