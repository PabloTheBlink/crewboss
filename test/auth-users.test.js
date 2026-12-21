import assert from 'node:assert/strict';
import { test } from 'node:test';

import { generateApiToken, hashToken, isLoopbackAddress, verifyTokenHash } from '../src/auth.js';
import { executeOperation, OPERATIONS } from '../src/operations.js';
import { openStore } from '../src/store.js';
import { makeWorkspace } from './helpers.js';

test('API tokens identify users and reset without assigning permission roles', () => {
  const store = openStore(makeWorkspace().root);
  try {
    const token = generateApiToken();
    const created = store.createUser({ name: 'member', token });
    assert.equal(created.name, 'member');
    assert.equal('role' in created, false);
    assert.equal(store.findUserByToken(token).name, 'member');
    assert.equal(verifyTokenHash(token, hashToken(token)), true);
    const reset = store.resetUserToken('member');
    assert.equal(store.findUserByToken(token), null);
    assert.equal(store.findUserByToken(reset.token).name, 'member');
  } finally { store.close(); }
});

test('authenticated users and agents can execute formerly role-restricted operations directly', () => {
  const store = openStore(makeWorkspace().root);
  const config = { root: store.root, path: `${store.root}/crewboss.json` };
  const userActor = { name: 'member', authenticated: true, auth: 'token' };
  const agentActor = { name: 'agent', authenticated: true, auth: 'local' };
  try {
    const user = executeOperation('user_add', { name: 'another-user' }, { store, actor: userActor });
    assert.equal(user.name, 'another-user');
    const task = store.createTask({ title: 'Remove directly', project: 'demo' });
    const removed = executeOperation('task_remove', { id: task.id }, { config, store, actor: agentActor });
    assert.deepEqual(removed, { id: task.id, removed: true });
    assert.equal(store.getTask(task.id), null);
    assert.equal(OPERATIONS.some((operation) => operation.mcp.startsWith('approval_')), false);
  } finally { store.close(); }
});

test('legacy mode on config tasks is accepted, warned as obsolete, and ignored', async () => {
  const ws = makeWorkspace();
  const config = { root: ws.root, tiers: {}, policy: {} };
  const warnings = [];
  const onWarning = (warning) => warnings.push(warning.message);
  process.on('warning', onWarning);
  try {
    const { loadTasks } = await import('../src/config.js');
    const tasks = loadTasks([{ name: 'legacy', member: 'Worker', goal: 'Do work', mode: 'read' }], ws.root);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal('mode' in tasks[0], false);
    assert.ok(warnings.some((warning) => warning.includes('obsolete and ignored')));
  } finally {
    process.off('warning', onWarning);
  }
});

test('loopback address detection remains available for trusted identity headers', () => {
  assert.equal(isLoopbackAddress('127.1.2.3'), true);
  assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackAddress('192.0.2.10'), false);
});
