import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';

import { recordFinished } from '../src/events.js';
import { openStore } from '../src/store.js';
import { schedulerPass } from '../src/scheduler.js';
import { loadConfig } from '../src/config.js';
import { makeWorkspace, sink } from './helpers.js';

test('scheduler pass launches pending child-agent runs oldest first and respects max_parallel_agents', async () => {
  const ws = makeWorkspace({ policy: { max_parallel_agents: 2 } });
  const config = loadConfig(ws.configPath);
  const store = openStore(ws.root);
  const parent = store.startRun({ kind: 'agent', name: 'lead' });
  const ids = ['first', 'second', 'third'].map((task) => store.reserveQueuedAgent({
    name: 'dev', task, options: { persona: 'dev' }, notify: `run:${parent}`,
  }));
  const calls = [];
  const spawn = (...args) => {
    calls.push(args);
    const child = new EventEmitter();
    child.pid = 4000 + calls.length;
    child.unref = () => {};
    return child;
  };
  const options = { store, agentSpawn: spawn, env: {}, clock: () => Date.parse('2026-12-07T12:00:00Z'), stdout: sink(), stderr: sink() };
  try {
    await schedulerPass(config, options);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls.map((call) => call[1][call[1].indexOf('--run-id') + 1]), [String(ids[0]), String(ids[1])]);
    assert.equal(store.countLaunchedQueuedAgents(), 2);
    await schedulerPass(config, options);
    assert.equal(calls.length, 2);
  } finally { store.close(); }
});

test('finishing a queued child-agent run wakes the caller run inbox', () => {
  const ws = makeWorkspace();
  const store = openStore(ws.root);
  const parent = store.startRun({ kind: 'agent', name: 'lead' });
  const child = store.reserveQueuedAgent({ name: 'dev', task: 'Do work', options: { persona: 'dev' }, notify: `run:${parent}` });
  try {
    store.claimAgentRun(child, 'dev', { notify: `run:${parent}` });
    store.finishRun(child, { status: 'ok', exitCode: 0 });
    recordFinished(store, child);
    const inbox = store.takeInbox('run', String(parent));
    assert.equal(inbox.length, 1);
    assert.equal(inbox[0].kind, 'wake');
    assert.match(inbox[0].text, /agent finished OK: dev/);
  } finally { store.close(); }
});
