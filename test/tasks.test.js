import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { main } from '../src/cli.js';
import { openStore } from '../src/store.js';
import { json, makeWorkspace, pluginSpawn, sink } from './helpers.js';

async function run(argv, opts = {}) {
  const stdout = sink();
  const stderr = sink();
  const code = await main(argv, { env: { USER: 'tester' }, stdout, stderr, ...opts });
  return { code, out: stdout.text(), err: stderr.text() };
}

function local(members = ['ana', 'bob']) {
  const { root } = makeWorkspace();
  const db = openStore(root);
  for (const name of members) db.createMember({ name });
  db.close();
  const task = (...argv) => run(['task', ...argv], { cwd: root });
  return { root, task };
}

test('task add creates a store task assigned to a member and task list shows it', async () => {
  const { root, task } = local();
  const added = await task('add', 'Fix the footer', '--project', 'web', '--notes', 'It overlaps', '--priority', 'high', '--member', 'ana');
  assert.equal(added.code, 0);
  const id = added.out.trim();
  assert.match(id, /^[0-9a-f]{8}$/);
  const listed = await task('list');
  assert.equal(listed.code, 0);
  assert.equal(listed.out, `${id}  open        high   ana  due: -  [web] Fix the footer\n`);
  const store = openStore(root);
  assert.equal(store.getTask(id).notes, 'It overlaps');
  assert.equal(store.getTask(id).member_name, 'ana');
  store.close();
});

test('task add rejects an unknown member name with a clear error', async () => {
  const { task } = local([]);
  const res = await task('add', 'Fix footer', '--project', 'web', '--member', 'ghost');
  assert.equal(res.code, 1);
  assert.match(res.err, /crewboss: error: member not found: ghost/);
});

test('task list filters by project, status and member, and prints JSON', async () => {
  const { task } = local();
  const a = (await task('add', 'A', '--project', 'web', '--member', 'ana')).out.trim();
  const b = (await task('add', 'B', '--project', 'web', '--member', 'bob')).out.trim();
  const c = (await task('add', 'C', '--project', 'api')).out.trim();
  await task('done', b);
  const ids = async (...argv) => JSON.parse((await task('list', '--json', ...argv)).out).map((t) => t.id);
  assert.deepEqual(await ids(), [a, c]);
  assert.deepEqual(await ids('--project', 'web'), [a]);
  assert.deepEqual(await ids('--status', 'done'), [b]);
  assert.deepEqual(await ids('--status', 'all', '--project', 'web'), [a, b]);
  assert.deepEqual(await ids('--member', 'ana'), [a]);
  assert.equal((await task('list', '--project', 'none')).out, 'No tasks.\n');
});

test('store lists distinct project IDs and names', () => {
  const { root } = makeWorkspace();
  const store = openStore(root);
  store.createTask({ project: 'alpha', title: 'One' });
  store.createTask({ project: 'alpha', title: 'Two' });
  store.createTask({ project: 'beta', title: 'Three' });
  assert.deepEqual(store.listProjects(), [
    { id: 'alpha', name: 'alpha' }, { id: 'beta', name: 'beta' },
  ]);
  store.close();
});

test('task projects prints project names from the store and JSON', async () => {
  const { task } = local();
  await task('add', 'One', '--project', 'web');
  await task('add', 'Two', '--project', 'api');
  assert.equal((await task('projects')).out, 'api  api\nweb  web\n');
  assert.deepEqual(JSON.parse((await task('projects', '--json')).out), [
    { id: 'api', name: 'api' }, { id: 'web', name: 'web' },
  ]);
});

test('task show prints the task with notes and comments', async () => {
  const { task } = local();
  const id = (await task('add', 'Fix it', '--project', 'web', '--notes', 'Details here')).out.trim();
  assert.equal((await task('comment', id, 'First look', '--author', 'ana')).out, `commented on ${id}\n`);
  await task('comment', id, 'Second look');
  const shown = await task('show', id);
  assert.equal(shown.code, 0);
  assert.match(shown.out, new RegExp(`^${id}  Fix it\\nproject: web  status: open  priority: medium  member: -`));
  assert.match(shown.out, /Details here/);
  assert.match(shown.out, /Comments:\n- \S+ ana: First look\n- \S+ tester: Second look/);
  const data = JSON.parse((await task('show', id, '--json')).out);
  assert.deepEqual(data.comments.map((c) => [c.author, c.body]), [['ana', 'First look'], ['tester', 'Second look']]);
  assert.match(data.updated_at, /T.*[+-]\d\d:\d\d$|Z$/);
  assert.equal(data.done_at, null);
});

test('task update changes fields, supports --member / --no-member, and task done closes the task', async () => {
  const { task } = local();
  const id = (await task('add', 'Old title', '--project', 'web', '--member', 'ana')).out.trim();
  const updated = await task('update', id, '--title', 'New title', '--status', 'in_progress', '--priority', 'low', '--member', 'bob', '--json');
  const data = JSON.parse(updated.out);
  assert.equal(data.title, 'New title');
  assert.equal(data.status, 'in_progress');
  assert.equal(data.priority, 'low');
  assert.equal(data.member_name, 'bob');
  const cleared = JSON.parse((await task('update', id, '--no-member', '--json')).out);
  assert.equal(cleared.member_id, null);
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

test('with file sync configured, task commands store in SQLite and mirror to <dir>/tasks.json', async () => {
  const { root } = makeWorkspace({ sync: [{ type: 'file', dir: 'reports' }] });
  const added = await run(['task', 'add', 'File task', '--project', 'web'], { cwd: root });
  assert.equal(added.code, 0);
  const id = added.out.trim();
  const { code, out } = await run(['task', 'list', '--json'], { cwd: root });
  assert.equal(code, 0);
  assert.equal(JSON.parse(out)[0].id, id);
  const mirrored = JSON.parse(fs.readFileSync(path.join(root, 'reports', 'tasks.json'), 'utf8'));
  assert.equal(mirrored.length, 1);
  assert.equal(mirrored[0].id, id);
  assert.equal(mirrored[0].title, 'File task');
});

test('with a command sync extension, add, update, done and comment push via outbox and pass stored refs', async () => {
  const { root } = makeWorkspace({ sync: [{ name: 'ext', type: 'command', command: ['tools/sync'] }] });
  const db = openStore(root);
  db.createMember({ name: 'bob' });
  db.close();
  const inputs = [];
  const syncSpawn = pluginSpawn((input) => {
    inputs.push(input);
    if (input.op === 'upsert_task') return json({ result: { ref: input.args.ref ?? 'T-1' } });
    if (input.op === 'comment_task') return json({ result: null });
    return json({ error: 'unsupported' });
  });
  const opts = { cwd: root, syncSpawn };
  const id = (await run(['task', 'add', 'New', '--project', 'web', '--priority', 'low', '--due', '2026-11-24'], opts)).out.trim();
  assert.equal((await run(['task', 'update', id, '--member', 'bob', '--due', 'none'], opts)).out, `updated ${id}: open\n`);
  assert.equal((await run(['task', 'done', id], opts)).out, `updated ${id}: done\n`);
  assert.equal((await run(['task', 'comment', id, 'Looks good'], opts)).out, `commented on ${id}\n`);
  assert.deepEqual(inputs.map((i) => i.op), ['upsert_task', 'upsert_task', 'upsert_task', 'comment_task']);
  assert.equal(inputs[0].args.task.due, '2026-11-24');
  assert.equal(inputs[1].args.ref, 'T-1');
  assert.equal(inputs[1].args.task.assignee, 'bob');
  assert.equal(inputs[1].args.task.due, null);
  assert.equal(inputs[2].args.task.status, 'done');
  assert.deepEqual(inputs[3].args, { ref: 'T-1', author: 'tester', body: 'Looks good' });
});
