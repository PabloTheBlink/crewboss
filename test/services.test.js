import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { superviseServices } from '../src/services.js';
import { loadConfig } from '../src/config.js';
import { makeTaskWorkspace, sink } from './helpers.js';

function fixture() {
  const ws = makeTaskWorkspace([]);
  const config = loadConfig(ws.configPath);
  const jobs = [];
  const timers = [];
  let now = 0;
  const spawn = (cmd, args, options) => {
    const child = new EventEmitter();
    child.kill = (signal) => { child.signal = signal; queueMicrotask(() => child.emit('exit', 0)); };
    jobs.push({ cmd, args, options, child });
    return child;
  };
  const timerApi = { setTimeout(fn, ms) { const timer = { fn, ms }; timers.push(timer); return timer; },
    clearTimeout(timer) { const index = timers.indexOf(timer); if (index >= 0) timers.splice(index, 1); } };
  const service = { name: 'alpha-listen', modDir: ws.root, command: ['node', 'listener.mjs'] };
  return { config: { ...config, services: [service] }, jobs, timers, spawn, timerApi,
    clock: () => now, advance: (ms) => { now += ms; } };
}
test('service supervisor starts with resolved command, workspace, env, and log file', async () => {
  const f = fixture();
  const supervisor = superviseServices(f.config, { spawn: f.spawn, timers: f.timerApi, clock: f.clock,
    nodeCommand: ['/usr/bin/node'], env: { PATH: '/bin' }, stderr: sink() });
  assert.equal(f.jobs.length, 1);
  assert.deepEqual([f.jobs[0].cmd, ...f.jobs[0].args], ['/usr/bin/node', 'listener.mjs']);
  assert.equal(f.jobs[0].options.cwd, f.config.root);
  assert.equal(f.jobs[0].options.env.CREWBOSS_CONFIG, f.config.path);
  assert.equal(f.jobs[0].options.env.CREWBOSS_MOD_DIR, f.config.root);
  await supervisor.stop();
  assert.equal(f.jobs[0].child.signal, 'SIGTERM');
});
test('service supervisor backs off crashed children and resets after ten minutes uptime', async () => {
  const f = fixture();
  const supervisor = superviseServices(f.config, { spawn: f.spawn, timers: f.timerApi, clock: f.clock,
    nodeCommand: ['/usr/bin/node'], stderr: sink() });
  f.jobs[0].child.emit('exit', 1);
  assert.equal(f.timers[0].ms, 10_000);
  f.timers.shift().fn();
  f.jobs[1].child.emit('exit', 1);
  assert.equal(f.timers[0].ms, 20_000);
  f.timers.shift().fn();
  f.advance(600_000);
  f.jobs[2].child.emit('exit', 1);
  assert.equal(f.timers[0].ms, 10_000);
  await supervisor.stop();
});
test('service supervisor reconciles changed services and stops children on shutdown', async () => {
  const f = fixture();
  const supervisor = superviseServices(f.config, { spawn: f.spawn, timers: f.timerApi, clock: f.clock,
    nodeCommand: ['/usr/bin/node'], stderr: sink() });
  const service = { name: 'beta-watch', modDir: f.config.root, command: ['node', 'watch.mjs'] };
  await supervisor.reconcile({ ...f.config, services: [service] });
  assert.equal(f.jobs[0].child.signal, 'SIGTERM');
  assert.equal(f.jobs.length, 2);
  await supervisor.stop();
  assert.equal(f.jobs[1].child.signal, 'SIGTERM');
});

test('service supervisor waits for a replaced child to exit before starting its replacement', async () => {
  const f = fixture();
  const supervisor = superviseServices(f.config, { spawn: f.spawn, timers: f.timerApi, clock: f.clock,
    nodeCommand: ['/usr/bin/node'], stderr: sink() });
  const changed = { ...f.config.services[0], command: ['node', 'next.mjs'] };
  const done = supervisor.reconcile({ ...f.config, services: [changed] });
  assert.equal(f.jobs.length, 1);
  assert.equal(f.jobs[0].child.signal, 'SIGTERM');
  await done;
  assert.equal(f.jobs.length, 2);
  assert.deepEqual([f.jobs[1].cmd, ...f.jobs[1].args], ['/usr/bin/node', 'next.mjs']);
  await supervisor.stop();
});

test('service shutdown waits for a child already stopping after config reload', async () => {
  const f = fixture();
  const spawn = () => {
    const child = new EventEmitter();
    child.kill = (signal) => { child.signal = signal; };
    f.jobs.push({ child });
    return child;
  };
  const supervisor = superviseServices(f.config, { spawn, timers: f.timerApi, clock: f.clock,
    nodeCommand: ['/usr/bin/node'], stderr: sink() });
  const reload = supervisor.reconcile({ ...f.config, services: [] });
  let closed = false;
  const shutdown = supervisor.stop().then(() => { closed = true; });
  await Promise.resolve();
  assert.equal(closed, false);
  assert.equal(f.jobs[0].child.signal, 'SIGTERM');
  f.jobs[0].child.emit('exit', 0);
  await Promise.all([reload, shutdown]);
  assert.equal(closed, true);
});

test('service shutdown escalates to SIGKILL after ten seconds', async () => {
  const f = fixture();
  const spawn = () => {
    const child = new EventEmitter();
    child.signals = [];
    child.kill = (signal) => { child.signals.push(signal); if (signal === 'SIGKILL') queueMicrotask(() => child.emit('exit')); };
    f.jobs.push({ child });
    return child;
  };
  const supervisor = superviseServices(f.config, { spawn, timers: f.timerApi, clock: f.clock,
    nodeCommand: ['/usr/bin/node'], stderr: sink() });
  const stopping = supervisor.stop();
  assert.deepEqual(f.jobs[0].child.signals, ['SIGTERM']);
  assert.equal(f.timers[0].ms, 10_000);
  f.timers[0].fn();
  await stopping;
  assert.deepEqual(f.jobs[0].child.signals, ['SIGTERM', 'SIGKILL']);
});
