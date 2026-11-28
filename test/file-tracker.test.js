import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { TrackerError } from '../src/errors.js';
import { FileTracker, makeFileTracker } from '../src/trackers/file.js';
import { tmpDir } from './helpers.js';

test('createTask stores open tasks and openTasks filters by project and status', async () => {
  const dir = tmpDir();
  const tracker = new FileTracker(dir);
  const id = await tracker.createTask('proj', 'Broken URL', 'Evidence', 'high', 'someone');
  await tracker.createTask('other', 'Other project', 'x', 'medium', 'someone');
  const closedId = await tracker.createTask('proj', 'Old issue', 'x', 'medium', 'someone');
  const tasks = JSON.parse(fs.readFileSync(path.join(dir, 'tasks.json'), 'utf8'));
  tasks.find((t) => t.id === closedId).status = 'done';
  fs.writeFileSync(path.join(dir, 'tasks.json'), JSON.stringify(tasks));

  assert.match(id, /^[0-9a-f]{8}$/);
  assert.deepEqual(await tracker.openTasks('proj'), [{ id, title: 'Broken URL', assignee: 'someone' }]);
  const stored = tasks.find((t) => t.id === id);
  assert.equal(stored.priority, 'high');
  assert.equal(stored.notes, 'Evidence');
  assert.match(stored.created_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
  assert.equal(stored.updated_at, stored.created_at);
  assert.equal(stored.done_at, null);
});

test('openTasks returns an empty list before any task exists', async () => {
  assert.deepEqual(await new FileTracker(tmpDir()).openTasks('proj'), []);
});

test('listProjects returns distinct project IDs and uses each ID as its name', async () => {
  const tracker = new FileTracker(tmpDir());
  await tracker.createTask('alpha', 'One', '', 'medium', '');
  await tracker.createTask('alpha', 'Two', '', 'medium', '');
  await tracker.createTask('beta', 'Three', '', 'medium', '');
  assert.deepEqual(await tracker.listProjects(), [{ id: 'alpha', name: 'alpha' }, { id: 'beta', name: 'beta' }]);
});

test('createTask rejects priorities other than high and medium', async () => {
  await assert.rejects(new FileTracker(tmpDir()).createTask('p', 't', 'n', 'low', 'a'), TrackerError);
});

test('file tracker persists due on creation and rejects invalid dates', async () => {
  const dir = tmpDir();
  const tracker = new FileTracker(dir);
  const id = await tracker.createTask('p', 'Scheduled', '', 'high', 'a', '2026-11-24');
  const tasks = JSON.parse(fs.readFileSync(path.join(dir, 'tasks.json'), 'utf8'));
  assert.equal(tasks.find((task) => task.id === id).due, '2026-11-24');
  await assert.rejects(tracker.createTask('p', 'Bad', '', 'high', 'a', '2026-02-30'), /invalid due date/);
});

test('createTask gives each task a distinct id', async () => {
  const tracker = new FileTracker(tmpDir());
  const ids = new Set();
  for (let i = 0; i < 20; i += 1) ids.add(await tracker.createTask('p', `t${i}`, 'n', 'medium', 'a'));
  assert.equal(ids.size, 20);
});

test('publishReport writes markdown and json, with a suffix when the minute repeats', async () => {
  const dir = tmpDir();
  const tracker = new FileTracker(dir);
  const findings = [{ severity: 'high', title: 'Broken URL', evidence: '500', proposal: 'Fix', task: 'abc12345' }];
  await tracker.publishReport('proj', 'audit', 'audit 2026-11-23 10:00', 'issues', 'One issue', 'Body text', findings);
  await tracker.publishReport('proj', 'audit', 'audit again', 'ok', 'Fine', '', []);

  const files = fs.readdirSync(path.join(dir, 'audit')).sort();
  assert.equal(files.length, 4);
  assert.ok(files.some((f) => /^\d{8}-\d{4}-1\.md$/.test(f)), files.join());
  const first = files.find((f) => /^\d{8}-\d{4}\.md$/.test(f));
  const md = fs.readFileSync(path.join(dir, 'audit', first), 'utf8');
  assert.match(md, /^# audit 2026-11-23 10:00/);
  assert.match(md, /- Status: issues/);
  assert.match(md, /Body text/);
  assert.match(md, /\*\*high\*\* Broken URL \(task abc12345\)/);
  const json = JSON.parse(fs.readFileSync(path.join(dir, 'audit', first.replace('.md', '.json')), 'utf8'));
  assert.equal(json.status, 'issues');
  assert.deepEqual(json.findings, findings);
});

test('publishReport rejects unsafe sources', async () => {
  await assert.rejects(new FileTracker(tmpDir()).publishReport('p', '../x', 't', 'ok', 's', '', []), /invalid report source/);
});

test('a corrupt tasks.json raises TrackerError', async () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'tasks.json'), '{oops');
  await assert.rejects(new FileTracker(dir).openTasks('p'), TrackerError);
  fs.writeFileSync(path.join(dir, 'tasks.json'), '{}');
  await assert.rejects(new FileTracker(dir).openTasks('p'), /must contain a JSON list/);
});

test('makeFileTracker resolves dir against the root', () => {
  const root = tmpDir();
  assert.equal(makeFileTracker({ dir: 'out/reports' }, root).dir, path.join(root, 'out/reports'));
  assert.equal(makeFileTracker({}, root).dir, path.join(root, 'reports'));
});
