import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';

import { collectData } from '../src/collect.js';

/** Fake spawn for collectors: piped stdout/stderr; closes with `code` unless `hang`. */
function collectorSpawn({ stdout = '', stderr = '', code = 0, hang = false } = {}) {
  const calls = [];
  const spawn = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.pid = 5151;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    calls.push({ cmd, args, opts, child });
    setImmediate(() => {
      if (stdout) child.stdout.write(stdout);
      if (stderr) child.stderr.write(stderr);
      if (!hang) {
        child.stdout.end();
        child.stderr.end();
        setImmediate(() => child.emit('close', code, null));
      }
    });
    return child;
  };
  spawn.calls = calls;
  return spawn;
}

test('runs the command through sh in its own process group with stdin closed', async () => {
  const spawn = collectorSpawn({ stdout: 'data\n' });
  const out = await collectData('npm outdated --json', 600, { cwd: '/work', spawn });
  assert.equal(out, 'data\n');
  const [{ cmd, args, opts }] = spawn.calls;
  assert.equal(cmd, '/bin/sh');
  assert.deepEqual(args, ['-c', 'npm outdated --json']);
  assert.equal(opts.cwd, '/work');
  assert.equal(opts.detached, true);
  assert.equal(opts.stdio[0], 'ignore');
});

test('a non-zero exit appends the stderr tail', async () => {
  const out = await collectData('x', 600, { spawn: collectorSpawn({ stdout: 'partial', stderr: 'boom', code: 2 }) });
  assert.equal(out, 'partial\nCollector exit 2: boom\n');
});

test('a timeout kills the whole process group and keeps the partial output', async () => {
  const spawn = collectorSpawn({ stdout: 'partial', hang: true });
  const killed = [];
  const kill = (pid, signal) => {
    killed.push([pid, signal]);
    spawn.calls[0].child.emit('close', null, signal);
  };
  const out = await collectData('sleep 999', 0.05, { spawn, kill });
  assert.deepEqual(killed, [[-5151, 'SIGKILL']]);
  assert.equal(out, 'partial\nCollector timed out. Evidence is incomplete.\n');
});
