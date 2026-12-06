import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { main } from '../src/cli.js';
import { ROUTINE, answerWith, fakeLaunch, makeRoutineWorkspace, makeWorkspace, sink, tmpDir } from './helpers.js';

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
  assert.ok(fs.existsSync(path.join(root, 'logs/crewboss/agents/dev')));
});

test('the config is found through CREWBOSS_CONFIG and ./crewboss.json', async () => {
  const { root, configPath } = makeWorkspace();
  assert.equal((await run(['agent', 'dev', 'Task', '--dry-run'], { env: { CREWBOSS_CONFIG: configPath }, cwd: tmpDir() })).code, 0);
  assert.equal((await run(['agent', 'dev', 'Task', '--dry-run'], { cwd: root })).code, 0);
});

test('agent options reach the launcher', async () => {
  const { root } = makeWorkspace();
  fs.writeFileSync(path.join(root, 'ctx.md'), 'context');
  const launch = fakeLaunch();
  const { code } = await run(['agent', 'dev', 'Task', '--size', 'large', '--mode', 'read', '--allow-paid', '--attachment', 'ctx.md'], { cwd: root, launch });
  assert.equal(code, 0);
  assert.equal(launch.calls[0].candidate.model, 'opus');
  assert.equal(launch.calls[0].opts.mode, 'read');
  assert.equal(launch.calls[0].opts.attachment, path.join(root, 'ctx.md'));
});

test('runtime errors print "crewboss: error:" and exit 1', async () => {
  const { code, err } = await run(['agent', 'dev', 'Task'], { cwd: tmpDir() });
  assert.equal(code, 1);
  assert.match(err, /^crewboss: error: config file not found/);
  const { root } = makeWorkspace();
  assert.match((await run(['agent', 'ghost', 'Task'], { cwd: root })).err, /persona file not found/);
});

test('usage errors exit 2', async () => {
  const { root } = makeWorkspace();
  for (const argv of [[], ['nope'], ['agent', 'dev'], ['agent', 'dev', 'Task', '--size', 'huge'], ['agent', 'dev', 'Task', '--mode', 'plan'], ['agent', 'dev', 'Task', '--bogus'], ['--config']]) {
    const { code, err } = await run(argv, { cwd: root });
    assert.equal(code, 2, argv.join(' '));
    assert.match(err, /^crewboss: error: .+\nRun crewboss --help for usage\.\n$/);
  }
});

test('--help prints usage', async () => {
  const { code, out } = await run(['--help']);
  assert.equal(code, 0);
  assert.match(out, /usage: crewboss/);
});

test('routines list prints the configured routines', async () => {
  const { root } = makeRoutineWorkspace();
  const { code, out } = await run(['routines', 'list'], { cwd: root });
  assert.equal(code, 0);
  assert.match(out, /^audit\s+on\s+tool=claude model=sonnet {2}hourly {2}- {2}-$/m);
});

test('routines list shows team in text and JSON', async () => {
  const { root } = makeRoutineWorkspace([{ ...ROUTINE, team: 'Nova' }]);
  const textResult = await run(['routines', 'list'], { cwd: root });
  assert.equal(textResult.code, 0);
  assert.match(textResult.out, /team=Nova/);
  const jsonResult = await run(['routines', 'list', '--json'], { cwd: root });
  assert.equal(jsonResult.code, 0);
  assert.equal(JSON.parse(jsonResult.out)[0].team, 'Nova');
});

test('routines run --dry-run prints the report and writes nothing to the file tracker', async () => {
  const { root } = makeRoutineWorkspace();
  const launch = fakeLaunch({ answer: answerWith({ status: 'ok', summary: 'Fine', findings: [] }) });
  const { code, out } = await run(['routines', 'run', 'audit', '--dry-run'], { cwd: root, launch, which: () => '/bin/claude' });
  assert.equal(code, 0);
  assert.match(out, /DRY RUN report audit: audit .* \[ok\]/);
  assert.ok(!fs.existsSync(path.join(root, 'reports')));
});

test('routines run publishes to the configured file tracker', async () => {
  const { root } = makeRoutineWorkspace([ROUTINE], { tracker: { type: 'file', dir: 'out' } });
  const launch = fakeLaunch({ answer: answerWith({ status: 'ok', summary: 'Fine', findings: [] }) });
  const { code, out } = await run(['routines', 'run', 'audit'], { cwd: root, launch, which: () => '/bin/claude' });
  assert.equal(code, 0);
  assert.match(out, /POSTED report audit/);
  assert.equal(fs.readdirSync(path.join(root, 'out', 'audit')).length, 2);
});

test('routines install and uninstall manage units without calling systemctl for real', async () => {
  const { root } = makeRoutineWorkspace();
  const unitDir = tmpDir();
  const calls = [];
  const systemctl = (args) => { calls.push(args.join(' ')); return 0; };
  const installed = await run(['routines', 'install'], { cwd: root, unitDir, systemctl, platform: 'linux' });
  assert.equal(installed.code, 0);
  assert.match(installed.out, /installed crewboss-audit \(systemd\)/);
  assert.deepEqual(fs.readdirSync(unitDir).sort(), ['crewboss-audit.service', 'crewboss-audit.timer', 'crewboss-tick.service', 'crewboss-tick.timer']);
  const removed = await run(['routines', 'uninstall'], { cwd: root, unitDir, systemctl, platform: 'linux' });
  assert.equal(removed.code, 0);
  assert.match(removed.out, /removed crewboss-audit/);
  assert.deepEqual(fs.readdirSync(unitDir), []);
  assert.ok(calls.includes('--user enable --now crewboss-audit.timer'));
  assert.ok(calls.includes('--user disable --now crewboss-audit.timer'));
});

test('routines usage errors exit 2', async () => {
  const { root } = makeRoutineWorkspace();
  for (const argv of [['routines'], ['routines', 'run'], ['routines', 'list', 'extra'], ['routines', 'run', 'ghost'], ['routines', 'install', '--dry-run']]) {
    const { code, err } = await run(argv, { cwd: root });
    assert.equal(code, 2, argv.join(' '));
    assert.match(err, /^crewboss: error: .+\nRun crewboss --help for usage\.\n$/);
  }
});

test('bin/crewboss.js runs as an executable', () => {
  const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'crewboss.js');
  const out = execFileSync(process.execPath, [bin, '--help'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  assert.match(out, /usage: crewboss/);
});

test('bin/crewboss.js exits 0 and silently when stdout is closed early (EPIPE)', async () => {
  const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'crewboss.js');
  const { root, configPath } = makeWorkspace();
  // Enough output (about 600 KB) to overflow the pipe buffer, so the writes really hit a closed pipe.
  for (let i = 0; i < 200; i++) {
    const { code } = await run(['--config', configPath, 'task', 'add', 'web', `${i} ${'x'.repeat(3000)}`], { cwd: root });
    assert.equal(code, 0);
  }
  const child = spawn(process.execPath, [bin, '--config', configPath, 'task', 'list'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const exited = new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal })));
  await new Promise((resolve) => child.stdout.once('data', resolve)); // like `| head -1`: read a bit, then close
  child.stdout.destroy();
  const { code, signal } = await exited;
  assert.equal(signal, null);
  assert.equal(code, 0);
  assert.equal(stderr, '');
});
