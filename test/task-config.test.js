import assert from 'node:assert/strict';
import { test } from 'node:test';

import { loadConfig, loadTasks } from '../src/config.js';
import { RECURRING_TASK, makeTaskWorkspace, tmpDir } from './helpers.js';

function load(entries) {
  const { configPath } = makeTaskWorkspace(entries);
  return loadConfig(configPath).tasks;
}

const sized = { ...RECURRING_TASK, size: 'medium' };
delete sized.tool;
delete sized.model;

// 1. loads a valid routine with a fixed tool and defaults mode, allowed_tools
test('loads a valid config task with a fixed tool and defaults mode, allowed_tools', () => {
  const [task] = load([RECURRING_TASK]);
  assert.equal(task.name, 'audit');
  assert.equal(task.member, 'Ops');
  assert.equal(task.mode, 'read');
  assert.deepEqual(task.allowed_tools, []);
});

// 2. loads a valid routine with a size
test('loads a valid config task with a size', () => {
  assert.equal(load([sized])[0].size, 'medium');
});

// 3. routine team accepts a name or ID and rejects empty or non-string values
test('config task member is required and team accepts a name or ID and rejects empty or non-string values', () => {
  const noMember = { ...RECURRING_TASK };
  delete noMember.member;
  assert.throws(() => load([noMember]), /member must be a valid member name/);
  for (const bad of ['', '   ', 12, null, 'bad/name']) {
    assert.throws(() => load([{ ...RECURRING_TASK, member: bad }]), /member must be a valid member name/, String(bad));
  }
  for (const team of ['Nova', 'abc12345']) assert.equal(load([{ ...RECURRING_TASK, team }])[0].team, team);
  for (const team of ['', '  ', 12, null]) {
    assert.throws(() => load([{ ...RECURRING_TASK, team }]), /team must be a nonempty string/);
  }
});

// 4. rejects an invalid size and mixing size with tool or model
test('rejects an invalid size and mixing size with tool or model', () => {
  assert.throws(() => load([{ ...sized, size: 'huge' }]), /invalid size/);
  assert.throws(() => load([{ ...sized, tool: 'claude' }]), /either size or tool \+ model/);
  assert.throws(() => load([{ ...sized, model: 'sonnet' }]), /either size or tool \+ model/);
});

// 5. rejects duplicate and unsafe names
test('rejects duplicate and unsafe names', () => {
  assert.throws(() => load([RECURRING_TASK, RECURRING_TASK]), /invalid or duplicate task name/);
  assert.throws(() => load([{ ...RECURRING_TASK, name: '../escape' }]), /invalid or duplicate task name/);
});

// 6. rejects an empty or non-string project and rejects legacy assignee key
test('rejects an empty or non-string project while allowing omission and rejects legacy assignee key', () => {
  const minimal = { ...RECURRING_TASK };
  delete minimal.project;
  assert.equal(load([minimal])[0].project, undefined);
  for (const project of ['', '  ', 12, null]) {
    assert.throws(() => load([{ ...RECURRING_TASK, project }]), /project/, String(project));
  }
  assert.throws(() => load([{ ...RECURRING_TASK, assignee: 'someone' }]), /unknown keys: assignee/);
});

// 7. rejects a prompt outside the root and other invalid fields
test('rejects a prompt outside the root and other invalid fields', () => {
  assert.throws(() => load([{ ...RECURRING_TASK, prompt: '../a.md' }]), /prompt must be an existing file inside/);
  assert.throws(() => load([{ ...RECURRING_TASK, prompt: 'agents/tasks/missing.md' }]), /prompt/);
  assert.throws(() => load([{ ...RECURRING_TASK, timeout_minutes: 0 }]), /timeout_minutes/);
  assert.throws(() => load([{ ...RECURRING_TASK, tool: 'unknown' }]), /invalid tool/);
  assert.throws(() => load([{ ...RECURRING_TASK, enabled: 'yes' }]), /enabled/);
  assert.throws(() => load([{ ...RECURRING_TASK, schedule: 'a\nb' }]), /schedule/);
  assert.throws(() => load([{ ...RECURRING_TASK, mode: 'admin' }]), /mode/);
  assert.throws(() => load([{ ...RECURRING_TASK, collect: ' ' }]), /collect/);
  assert.throws(() => load([{ ...RECURRING_TASK, effort: 'extreme' }]), /effort/);
  assert.throws(() => load([{ ...RECURRING_TASK, concurrency: 2 }]), /unknown keys: concurrency/);
  const noPromptOrGoal = { ...RECURRING_TASK };
  delete noPromptOrGoal.prompt;
  assert.throws(() => load([noPromptOrGoal]), /missing prompt or goal/);
});

// 8. collect_timeout_minutes is validated against timeout_minutes
test('collect_timeout_minutes is validated against timeout_minutes', () => {
  assert.equal(load([{ ...RECURRING_TASK, collect_timeout_minutes: 12 }])[0].collect_timeout_minutes, 12);
  for (const value of [0, 1441, '10', 15, 16]) {
    assert.throws(() => load([{ ...RECURRING_TASK, collect_timeout_minutes: value }]), /collect_timeout_minutes/, String(value));
  }
});

// 9. allowed_tools and options are accepted for routines
test('allowed_tools and options are accepted for config tasks', () => {
  const [task] = load([{ ...RECURRING_TASK, allowed_tools: ['Read'], options: { concurrency: 2 } }]);
  assert.deepEqual(task.allowed_tools, ['Read']);
  assert.deepEqual(task.options, { concurrency: 2 });
  assert.throws(() => load([{ ...RECURRING_TASK, options: [] }]), /options must be an object/);
});

test('temporary_codex_home is opt-in and must be boolean', () => {
  assert.equal(load([RECURRING_TASK])[0].temporary_codex_home, undefined);
  assert.equal(load([{ ...RECURRING_TASK, temporary_codex_home: true }])[0].temporary_codex_home, true);
  assert.throws(() => load([{ ...RECURRING_TASK, temporary_codex_home: 'yes' }]), /temporary_codex_home must be a boolean/);
});

// 10. disallowed_tools is accepted for routines and defaults to an empty list
test('disallowed_tools is accepted for config tasks and defaults to an empty list', () => {
  assert.deepEqual(load([RECURRING_TASK])[0].disallowed_tools, []);
  assert.deepEqual(load([{ ...RECURRING_TASK, disallowed_tools: ['Edit', 'Write'] }])[0].disallowed_tools, ['Edit', 'Write']);
  assert.throws(() => load([{ ...RECURRING_TASK, disallowed_tools: 'Edit' }]), /disallowed_tools must be a list of names/);
});

// 11. loadRoutines requires a list
test('loadTasks requires a list', () => {
  assert.throws(() => loadTasks({}, tmpDir()), /tasks must be a list/);
});
