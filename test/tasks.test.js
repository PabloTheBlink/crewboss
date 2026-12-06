import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { main } from '../src/cli.js';
import { openStore } from '../src/store.js';
import { CommandTracker } from '../src/trackers/command.js';
import { LocalTracker } from '../src/trackers/local.js';
import { json, makeWorkspace, pluginSpawn, sink } from './helpers.js';

async function run(argv, opts = {}) {
  const stdout = sink();
  const stderr = sink();
  const code = await main(argv, { env: { USER: 'tester' }, stdout, stderr, ...opts });
  return { code, out: stdout.text(), err: stderr.text() };
}

function local() {
  const { root } = makeWorkspace();
  const task = (...argv) => run(['task', ...argv], { cwd: root });
  return { root, task };
}

test('task add creates a local task and task list shows it', async () => {
  const { root, task } = local();
  const added = await task('add', 'Fix the footer', '--project', 'web', '--notes', 'It overlaps', '--priority', 'high', '--assignee', 'ana');
  assert.equal(added.code, 0);
  const id = added.out.trim();
  assert.match(id, /^[0-9a-f]{8}$/);
  const listed = await task('list');
  assert.equal(listed.code, 0);
  assert.equal(listed.out, `${id}  open        high   ana  due: -  [web] Fix the footer\n`);
  const store = openStore(root);
  assert.equal(store.getTask(id).notes, 'It overlaps');
  store.close();
});

test('task list filters by project, status and assignee, and prints JSON', async () => {
  const { task } = local();
  const a = (await task('add', 'A', '--project', 'web', '--assignee', 'ana')).out.trim();
  const b = (await task('add', 'B', '--project', 'web', '--assignee', 'bob')).out.trim();
  const c = (await task('add', 'C', '--project', 'api')).out.trim();
  await task('done', b);
  const ids = async (...argv) => JSON.parse((await task('list', '--json', ...argv)).out).map((t) => t.id);
  assert.deepEqual(await ids(), [a, c]);
  assert.deepEqual(await ids('--project', 'web'), [a]);
  assert.deepEqual(await ids('--status', 'done'), [b]);
  assert.deepEqual(await ids('--status', 'all', '--project', 'web'), [a, b]);
  assert.deepEqual(await ids('--assignee', 'ana'), [a]);
  assert.equal((await task('list', '--project', 'none')).out, 'No tasks.\n');
});

test('local tracker lists distinct project IDs and names', async () => {
  const { root } = makeWorkspace();
  const store = openStore(root);
  store.createTask({ project: 'alpha', title: 'One' });
  store.createTask({ project: 'alpha', title: 'Two' });
  store.createTask({ project: 'beta', title: 'Three' });
  assert.deepEqual(await new LocalTracker(store).listProjects(), [
    { id: 'alpha', name: 'alpha' }, { id: 'beta', name: 'beta' },
  ]);
  store.close();
});

test('task projects prints project names and JSON', async () => {
  const { task } = local();
  await task('add', 'One', '--project', 'web');
  await task('add', 'Two', '--project', 'api');
  assert.equal((await task('projects')).out, 'web  web\napi  api\n');
  assert.deepEqual(JSON.parse((await task('projects', '--json')).out), [
    { id: 'web', name: 'web' }, { id: 'api', name: 'api' },
  ]);
});

test('task show prints the task with notes and comments', async () => {
  const { task } = local();
  const id = (await task('add', 'Fix it', '--project', 'web', '--notes', 'Details here')).out.trim();
  assert.equal((await task('comment', id, 'First look', '--author', 'ana')).out, `commented on ${id}\n`);
  await task('comment', id, 'Second look');
  const shown = await task('show', id);
  assert.equal(shown.code, 0);
  assert.match(shown.out, new RegExp(`^${id}  Fix it\\nproject: web  status: open  priority: medium  assignee: -`));
  assert.match(shown.out, /Details here/);
  assert.match(shown.out, /Comments:\n- \S+ ana: First look\n- \S+ tester: Second look/);
  const data = JSON.parse((await task('show', id, '--json')).out);
  assert.deepEqual(data.comments.map((c) => [c.author, c.body]), [['ana', 'First look'], ['tester', 'Second look']]);
  assert.match(data.updated_at, /T.*[+-]\d\d:\d\d$/);
  assert.equal(data.done_at, null);
});

test('task update changes fields and task done closes the task', async () => {
  const { task } = local();
  const id = (await task('add', 'Old title', '--project', 'web')).out.trim();
  const updated = await task('update', id, '--title', 'New title', '--status', 'in_progress', '--priority', 'low', '--json');
  const data = JSON.parse(updated.out);
  assert.equal(data.title, 'New title');
  assert.equal(data.status, 'in_progress');
  assert.equal(data.priority, 'low');
  assert.equal((await task('done', id)).out, `updated ${id}: done\n`);
  assert.equal((await task('list')).out, 'No tasks.\n');
});

test('task due dates: add, update, clear, show and list before a day', async () => {
  const { task } = local();
  const a = (await task('add', 'A', '--project', 'web', '--due', '2026-11-24')).out.trim();
  const b = (await task('add', 'B', '--project', 'web', '--due', '2026-11-25')).out.trim();
  await task('add', 'Unscheduled', '--project', 'web');
  assert.match((await task('list')).out, new RegExp(`${a}.*due: 2026-11-24`));
  assert.match((await task('show', a)).out, /due: 2026-11-24/);
  assert.equal(JSON.parse((await task('show', a, '--json')).out).due, '2026-11-24');
  assert.deepEqual(JSON.parse((await task('list', '--json', '--due-before', '2026-11-24')).out).map((t) => t.id), [a]);
  assert.equal(JSON.parse((await task('update', b, '--due', '2026-11-23', '--json')).out).due, '2026-11-23');
  assert.deepEqual(JSON.parse((await task('list', '--json', '--due-before', '2026-11-24')).out).map((t) => t.id), [a, b]);
  assert.equal(JSON.parse((await task('update', a, '--due', 'none', '--json')).out).due, null);
  assert.deepEqual(JSON.parse((await task('list', '--json', '--due-before', '2026-11-24')).out).map((t) => t.id), [b]);
});

test('task due date options reject invalid formats and calendar dates', async () => {
  const { task } = local();
  const id = (await task('add', 'A', '--project', 'web')).out.trim();
  for (const argv of [
    ['add', 'Bad', '--project', 'web', '--due', 'tomorrow'],
    ['add', 'Bad', '--project', 'web', '--due', '2026-02-30'],
    ['add', 'Bad', '--project', 'web', '--due', 'none'],
    ['update', id, '--due', '2026-1-01'],
    ['list', '--due-before', '2026-13-01'],
  ]) {
    const result = await task(...argv);
    assert.equal(result.code, 2, argv.join(' '));
    assert.match(result.err, /YYYY-MM-DD/);
  }
});

test('a missing task is an error with exit 1', async () => {
  const { task } = local();
  for (const argv of [['show', 'nope'], ['done', 'nope'], ['comment', 'nope', 'x'], ['update', 'nope', '--title', 'x']]) {
    const { code, err } = await task(...argv);
    assert.equal(code, 1, argv.join(' '));
    assert.match(err, /crewboss: error: task not found: nope/);
  }
});

test('task usage errors exit 2', async () => {
  const { task } = local();
  for (const argv of [[], ['nope'], ['list', '--status', 'later'], ['add', 'OnlyTitle'], ['add', 'T', '--project', 'web', '--priority', 'urgent'],
    ['update', 'id1'], ['update', 'id1', '--status', 'all'], ['show'], ['comment', 'id1'], ['add', '  ', '--project', 'web']]) {
    const { code, err } = await task(...argv);
    assert.equal(code, 2, argv.join(' '));
    assert.match(err, /^crewboss: error: .+\nRun crewboss --help for usage\.\n$/);
  }
});

test('the file tracker supports task commands without a local store', async () => {
  const { root } = makeWorkspace({ tracker: { type: 'file', dir: 'reports' } });
  const added = await run(['task', 'add', 'File task', '--project', 'web'], { cwd: root });
  assert.equal(added.code, 0);
  const { code, out } = await run(['task', 'list', '--json'], { cwd: root });
  assert.equal(code, 0);
  assert.equal(JSON.parse(out)[0].id, added.out.trim());
  assert.ok(!fs.existsSync(path.join(root, '.crewboss')));
});

test('command tracker passes through timestamps and excludes done tasks missing done_at', async () => {
  const rows = [
    { id: 'open', title: 'Open', status: 'open', updated_at: '2026-01-01T00:00:00+00:00' },
    { id: 'done', title: 'Done', status: 'done', updated_at: '2026-01-03T00:00:00+00:00', done_at: '2026-01-03T00:00:00+00:00' },
    { id: 'missing', title: 'Missing', status: 'done' },
  ];
  const { tracker, inputs } = commandTracker(({ op }) => json({ result: op === 'update_task' ? rows[1] : rows }));
  const listed = await tracker.listTasks({ status: 'all' });
  assert.equal(listed[0].updated_at, rows[0].updated_at);
  assert.equal(listed[1].done_at, rows[1].done_at);
  assert.equal(listed[2].done_at, undefined);
  assert.equal((await tracker.updateTask('done', { status: 'done' })).done_at, rows[1].done_at);
  assert.equal(inputs()[1].op, 'update_task');
  const { root } = makeWorkspace();
  const result = await run(['task', 'list', '--json', '--done-since', '2026-01-02'], { cwd: root, tracker });
  assert.deepEqual(JSON.parse(result.out).map((task) => task.id), ['open', 'done']);
  assert.deepEqual(inputs().at(-1).args, { status: 'all' });
});

function commandTracker(respond) {
  const spawn = pluginSpawn(respond);
  const tracker = new CommandTracker({ command: ['tools/tracker'], options: { url: 'u' }, timeout_seconds: 5 }, '/root', { spawn });
  const inputs = () => spawn.calls.map((c) => JSON.parse(c.input));
  return { tracker, inputs };
}

const REMOTE = { id: 42, project: 'web', title: 'Remote task', status: 'open', priority: 'high', assignee: 'ana', notes: 'n' };

test('with a command tracker, task list sends list_tasks with the given filters', async () => {
  const { root } = makeWorkspace();
  const { tracker, inputs } = commandTracker(() => json({ result: [REMOTE] }));
  const { code, out } = await run(['task', 'list', '--project', 'web', '--status', 'all'], { cwd: root, tracker });
  assert.equal(code, 0);
  assert.equal(out, '42  open        high   ana  due: -  [web] Remote task\n');
  assert.deepEqual(inputs(), [{ op: 'list_tasks', options: { url: 'u' }, args: { project: 'web', status: 'all' } }]);
});

test('command tracker passes task due dates through create, list and update', async () => {
  const { root } = makeWorkspace();
  const { tracker, inputs } = commandTracker(({ op, args }) => {
    if (op === 'create_task') return json({ result: 'T-1' });
    if (op === 'list_tasks') return json({ result: [{ ...REMOTE, due: '2026-11-24' }] });
    if (op === 'update_task') return json({ result: { ...REMOTE, ...args.changes } });
    return json({ error: 'unexpected' });
  });
  const opts = { cwd: root, tracker };
  await run(['task', 'add', 'New', '--project', 'web', '--due', '2026-11-24'], opts);
  const listed = await run(['task', 'list', '--json', '--due-before', '2026-11-24'], opts);
  assert.equal(JSON.parse(listed.out)[0].due, '2026-11-24');
  assert.equal(JSON.parse((await run(['task', 'update', '42', '--due', 'none', '--json'], opts)).out).due, null);
  assert.deepEqual(inputs().map(({ op, args }) => [op, args]), [
    ['create_task', { project: 'web', title: 'New', notes: '', priority: 'medium', assignee: '', due: '2026-11-24' }],
    ['list_tasks', {}],
    ['update_task', { id: '42', changes: { due: null } }],
  ]);
});

test('with a command tracker, show, add, update, done and comment use the contract operations', async () => {
  const { root } = makeWorkspace();
  const { tracker, inputs } = commandTracker(({ op, args }) => {
    if (op === 'list_tasks') return json({ result: [{ ...REMOTE, comments: [{ author: 'bob', body: 'hi' }] }] });
    if (op === 'create_task') return json({ result: 'T-1' });
    if (op === 'update_task') return json({ result: { ...REMOTE, ...args.changes } });
    if (op === 'comment_task') return json({ result: null });
    return json({ error: 'unexpected' });
  });
  const opts = { cwd: root, tracker };
  assert.match((await run(['task', 'show', '42'], opts)).out, /bob: hi/);
  assert.equal((await run(['task', 'add', 'New', '--project', 'web', '--priority', 'low'], opts)).out, 'T-1\n');
  assert.equal((await run(['task', 'update', '42', '--assignee', 'bob'], opts)).out, 'updated 42: open\n');
  assert.equal((await run(['task', 'done', '42'], opts)).out, 'updated 42: done\n');
  assert.equal((await run(['task', 'comment', '42', 'Looks good'], opts)).out, 'commented on 42\n');
  assert.deepEqual(inputs().map(({ op, args }) => [op, args]), [
    ['list_tasks', { ids: ['42'], status: 'all' }],
    ['create_task', { project: 'web', title: 'New', notes: '', priority: 'low', assignee: '' }],
    ['update_task', { id: '42', changes: { assignee: 'bob' } }],
    ['update_task', { id: '42', changes: { status: 'done' } }],
    ['comment_task', { id: '42', author: 'tester', body: 'Looks good' }],
  ]);
});

test('an unsupported operation warns and exits 2', async () => {
  const { root } = makeWorkspace();
  const { tracker } = commandTracker(() => json({ error: 'unsupported' }));
  const { code, err } = await run(['task', 'comment', '42', 'x'], { cwd: root, tracker });
  assert.equal(code, 2);
  assert.equal(err, 'crewboss: warning: the tracker plugin does not support comment_task\n');
});

test('a malformed list_tasks result is an error with exit 1', async () => {
  const { root } = makeWorkspace();
  const { tracker } = commandTracker(() => json({ result: [{ name: 'no id' }] }));
  const { code, err } = await run(['task', 'list'], { cwd: root, tracker });
  assert.equal(code, 1);
  assert.match(err, /list_tasks failed: result must be a list of tasks/);
});
