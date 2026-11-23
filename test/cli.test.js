import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { main } from '../src/cli.js';
import { fakeLaunch, makeWorkspace, sink, tmpDir } from './helpers.js';

async function run(argv, opts = {}) {
  const stdout = sink();
  const stderr = sink();
  const code = await main(argv, { env: {}, stdout, stderr, ...opts });
  return { code, out: stdout.text(), err: stderr.text() };
}

test('agent --dry-run works through --config', async () => {
  const { root, configPath } = makeWorkspace();
  const { code, out } = await run(['--config', configPath, 'agent', 'dev', 'Task', '--dry-run'], { cwd: tmpDir() });
  assert.equal(code, 0);
  assert.match(out, /Choice: claude:sonnet/);
  assert.ok(fs.existsSync(path.join(root, 'logs/foreman/agents/dev')));
});

test('the config is found through FOREMAN_CONFIG and ./foreman.json', async () => {
  const { root, configPath } = makeWorkspace();
  assert.equal((await run(['agent', 'dev', 'Task', '--dry-run'], { env: { FOREMAN_CONFIG: configPath }, cwd: tmpDir() })).code, 0);
  assert.equal((await run(['agent', 'dev', 'Task', '--dry-run'], { cwd: root })).code, 0);
});

test('agent options reach the launcher', async () => {
  const { root } = makeWorkspace();
  fs.writeFileSync(path.join(root, 'ctx.md'), 'context');
  const launch = fakeLaunch();
  const { code } = await run(['agent', 'dev', 'Task', '--size', 'large', '--allow-paid', '--attachment', 'ctx.md'], { cwd: root, launch });
  assert.equal(code, 0);
  assert.equal(launch.calls[0].candidate.model, 'opus');
  assert.equal(launch.calls[0].opts.attachment, path.join(root, 'ctx.md'));
});

test('runtime errors print "foreman: error:" and exit 1', async () => {
  const { code, err } = await run(['agent', 'dev', 'Task'], { cwd: tmpDir() });
  assert.equal(code, 1);
  assert.match(err, /^foreman: error: config file not found/);
  const { root } = makeWorkspace();
  assert.match((await run(['agent', 'ghost', 'Task'], { cwd: root })).err, /persona file not found/);
});

test('usage errors exit 2', async () => {
  const { root } = makeWorkspace();
  for (const argv of [[], ['nope'], ['agent', 'dev'], ['agent', 'dev', 'Task', '--size', 'huge'], ['agent', 'dev', 'Task', '--bogus'], ['--config']]) {
    const { code, err } = await run(argv, { cwd: root });
    assert.equal(code, 2, argv.join(' '));
    assert.match(err, /usage: foreman/);
  }
});

test('--help prints usage', async () => {
  const { code, out } = await run(['--help']);
  assert.equal(code, 0);
  assert.match(out, /usage: foreman/);
});

test('bin/foreman.js runs as an executable', () => {
  const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'foreman.js');
  const out = execFileSync(process.execPath, [bin, '--help'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  assert.match(out, /usage: foreman/);
});
