import assert from 'node:assert/strict';
import { test } from 'node:test';

import { loadConfig, loadRoutines } from '../src/config.js';
import { ROUTINE, makeRoutineWorkspace, tmpDir } from './helpers.js';

function load(entries) {
  const { configPath } = makeRoutineWorkspace(entries);
  return loadConfig(configPath).routines;
}

const sized = { ...ROUTINE, size: 'medium' };
delete sized.tool;
delete sized.model;

test('loads a valid routine with a fixed tool and defaults mode, allowed_tools', () => {
  const [routine] = load([ROUTINE]);
  assert.equal(routine.name, 'audit');
  assert.equal(routine.mode, 'read');
  assert.deepEqual(routine.allowed_tools, []);
});

test('loads a valid routine with a size', () => {
  assert.equal(load([sized])[0].size, 'medium');
});

test('routine team accepts a name or ID and rejects empty or non-string values', () => {
  for (const team of ['Nova', 'abc12345']) assert.equal(load([{ ...ROUTINE, team }])[0].team, team);
  for (const team of ['', '  ', 12, null]) {
    assert.throws(() => load([{ ...ROUTINE, team }]), /team must be a nonempty string/);
  }
});

test('rejects an invalid size and mixing size with tool or model', () => {
  assert.throws(() => load([{ ...sized, size: 'huge' }]), /invalid size/);
  assert.throws(() => load([{ ...sized, tool: 'claude' }]), /either size or tool \+ model/);
});

test('rejects duplicate and unsafe names', () => {
  assert.throws(() => load([ROUTINE, ROUTINE]), /invalid or duplicate routine name/);
  assert.throws(() => load([{ ...ROUTINE, name: '../escape' }]), /invalid or duplicate routine name/);
});

test('rejects an empty or non-string assignee and project', () => {
  for (const assignee of [undefined, '', '  ', 12]) {
    assert.throws(() => load([{ ...ROUTINE, assignee }]), /assignee/, String(assignee));
  }
  assert.throws(() => load([{ ...ROUTINE, project: '' }]), /project/);
  assert.equal(load([{ ...ROUTINE, assignee: 'someone' }])[0].assignee, 'someone');
});

test('rejects a prompt outside the root and other invalid fields', () => {
  assert.throws(() => load([{ ...ROUTINE, prompt: '../a.md' }]), /prompt must be an existing file inside/);
  assert.throws(() => load([{ ...ROUTINE, prompt: 'agents/routines/missing.md' }]), /prompt/);
  assert.throws(() => load([{ ...ROUTINE, timeout_minutes: 0 }]), /timeout_minutes/);
  assert.throws(() => load([{ ...ROUTINE, tool: 'unknown' }]), /invalid tool/);
  assert.throws(() => load([{ ...ROUTINE, enabled: 'yes' }]), /enabled/);
  assert.throws(() => load([{ ...ROUTINE, schedule: 'a\nb' }]), /schedule/);
  assert.throws(() => load([{ ...ROUTINE, mode: 'admin' }]), /mode/);
  assert.throws(() => load([{ ...ROUTINE, collect: ' ' }]), /collect/);
  assert.throws(() => load([{ ...ROUTINE, effort: 'extreme' }]), /effort/);
  assert.throws(() => load([{ ...ROUTINE, concurrency: 2 }]), /unknown keys: concurrency/);
});

test('collect_timeout_minutes is validated against timeout_minutes', () => {
  assert.equal(load([{ ...ROUTINE, collect_timeout_minutes: 12 }])[0].collect_timeout_minutes, 12);
  for (const value of [0, 1441, '10', 15, 16]) {
    assert.throws(() => load([{ ...ROUTINE, collect_timeout_minutes: value }]), /collect_timeout_minutes/, String(value));
  }
});

test('allowed_tools and options are accepted for routines', () => {
  const [routine] = load([{ ...ROUTINE, allowed_tools: ['Read'], options: { concurrency: 2 } }]);
  assert.deepEqual(routine.allowed_tools, ['Read']);
  assert.deepEqual(routine.options, { concurrency: 2 });
  assert.throws(() => load([{ ...ROUTINE, options: [] }]), /options must be an object/);
});

test('disallowed_tools is accepted for routines and defaults to an empty list', () => {
  assert.deepEqual(load([ROUTINE])[0].disallowed_tools, []);
  assert.deepEqual(load([{ ...ROUTINE, disallowed_tools: ['Edit', 'Write'] }])[0].disallowed_tools, ['Edit', 'Write']);
  assert.throws(() => load([{ ...ROUTINE, disallowed_tools: 'Edit' }]), /disallowed_tools must be a list of names/);
});

test('loadRoutines requires a list', () => {
  assert.throws(() => loadRoutines({}, tmpDir()), /routines must be a list/);
});
