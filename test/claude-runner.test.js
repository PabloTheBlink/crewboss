import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { TimeoutError } from '../src/errors.js';
import { buildCommand, launch } from '../src/runners/index.js';
import { fakeSpawn, tmpDir } from './helpers.js';

const candidate = { tool: 'claude', model: 'sonnet', paid: false };

test('Claude launches with full access and ignores legacy permission fields', () => {
  assert.deepEqual(buildCommand(candidate, 'Audit', {
    mode: 'read', allowedTools: ['Read'], disallowedTools: ['Bash'], approval: ['Bash(rm:*)'],
  }), [
    'claude', '-p', 'Audit', '--model', 'sonnet', '--output-format', 'stream-json', '--verbose',
    '--permission-mode', 'bypassPermissions',
  ]);
});

test('buildCommand rejects unknown tools', () => {
  assert.throws(() => buildCommand({ tool: 'nope', model: 'm' }, 'x'), /unknown tool/);
});

test('launch closes stdin, writes answer.md and copies it to agent.log', async () => {
  const runDir = tmpDir();
  const workDir = tmpDir();
  const spawn = fakeSpawn({ stdout: 'The answer', stderr: 'progress\n' });
  const result = await launch({ ...candidate, effort: 'high' }, 'Prompt', runDir, workDir, {
    mode: 'write', spawn, which: () => '/usr/local/bin/claude',
  });
  assert.equal(result.returncode, 0);
  assert.equal(typeof result.duration, 'number');
  const [call] = spawn.calls;
  assert.equal(call.cmd, '/usr/local/bin/claude');
  assert.deepEqual(call.args.slice(0, 2), ['-p', 'Prompt']);
  assert.equal(call.opts.cwd, workDir);
  assert.equal(call.opts.stdio[0], 'ignore');
  assert.equal(call.opts.detached, true);
  assert.equal(fs.readFileSync(path.join(runDir, 'answer.md'), 'utf8'), 'The answer');
  const log = fs.readFileSync(path.join(runDir, 'agent.log'), 'utf8');
  assert.match(log, /warning: effort 'high' is not supported by claude and was ignored/);
  assert.match(log, /progress/);
  assert.match(log, /The answer/);
});

test('launch returns the CLI exit code', async () => {
  const result = await launch(candidate, 'Prompt', tmpDir(), tmpDir(), {
    spawn: fakeSpawn({ code: 3 }), which: () => '/bin/claude',
  });
  assert.equal(result.returncode, 3);
});

test('launch reports a missing binary with PATH', async () => {
  const saved = process.env.PATH;
  process.env.PATH = '/custom/bin';
  try {
    await assert.rejects(
      launch(candidate, 'Prompt', tmpDir(), tmpDir(), { which: () => null }),
      /Required binary 'claude' not found in PATH: \/custom\/bin/,
    );
  } finally {
    process.env.PATH = saved;
  }
});

test('launch timeout kills the whole process group', async () => {
  const spawn = fakeSpawn({ hang: true });
  const killed = [];
  const kill = (pid, signal) => {
    killed.push([pid, signal]);
    spawn.children[0].emit('close', null, signal);
  };
  await assert.rejects(
    launch(candidate, 'Prompt', tmpDir(), tmpDir(), { spawn, which: () => '/bin/claude', kill, timeoutSeconds: 0.01 }),
    TimeoutError,
  );
  assert.equal(spawn.calls[0].opts.detached, true);
  assert.deepEqual(killed, [[-4242, 'SIGKILL']]);
});
