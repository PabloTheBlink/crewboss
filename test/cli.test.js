import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { main } from '../src/cli.js';
import { RECURRING_TASK, answerWith, fakeLaunch, makeTaskWorkspace, makeWorkspace, sink, tmpDir } from './helpers.js';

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

test('--version and -v print package.json version and exit 0', async () => {
  const expected = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  for (const flag of ['--version', '-v']) {
    const { code, out, err } = await run([flag]);
    assert.equal(code, 0);
    assert.equal(out, `${expected}\n`);
    assert.equal(err, '');
  }
});

test('--help prints usage and separates cli-only commands from registry commands', async () => {
  const { code, out } = await run(['--help']);
  assert.equal(code, 0);
  assert.match(out, /usage: crewboss/);
  const cliOnlyIdx = out.indexOf('cli-only commands');
  const registryIdx = out.indexOf('registry commands');
  assert.ok(cliOnlyIdx >= 0, 'help includes cli-only commands section');
  assert.ok(registryIdx > cliOnlyIdx, 'registry commands section follows cli-only commands');
  const cliOnlySection = out.slice(cliOnlyIdx, registryIdx);
  const registrySection = out.slice(registryIdx);
  for (const cmd of ['init', 'agent', 'notify', 'inbox', 'events', 'presence', 'install | uninstall', 'serve', 'mcp']) {
    assert.ok(cliOnlySection.includes(cmd), `cli-only section lists ${cmd}`);
  }
  assert.ok(!cliOnlySection.includes('mod add'), 'mod add is no longer CLI-only');
  for (const cmd of ['config get', 'config set', 'mod list', 'mod search', 'mod add', 'mod update', 'mod remove', 'mod install', 'run log', 'status', 'doctor']) {
    assert.ok(registrySection.includes(cmd), `registry section lists ${cmd}`);
  }
});

test('task list --recurring prints synced config tasks', async () => {
  const { root } = makeTaskWorkspace();
  const { code, out } = await run(['task', 'list', '--recurring'], { cwd: root });
  assert.equal(code, 0);
  assert.match(out, /[a-f0-9]{8}\s+open\s+hourly\s+Ops\s+\[config\] audit/);
});

test('task list --recurring shows team in JSON when config task specifies team', async () => {
  const { root } = makeTaskWorkspace([{ ...RECURRING_TASK, team: 'Nova' }]);
  const jsonResult = await run(['task', 'list', '--recurring', '--json'], { cwd: root });
  assert.equal(jsonResult.code, 0);
  const [task] = JSON.parse(jsonResult.out);
  assert.equal(task.team_name, 'Nova');
  assert.equal(task.member_name, 'Ops');
});

test('task run --dry-run prints candidate and prompt without launching or writing to file sync', async () => {
  const { root } = makeTaskWorkspace([RECURRING_TASK], { sync: [{ type: 'file', dir: 'reports' }] });
  const launch = fakeLaunch({ answer: answerWith({ status: 'ok', summary: 'Fine', findings: [] }) });
  const { code, out } = await run(['task', 'run', 'audit', '--dry-run'], { cwd: root, launch, which: () => '/bin/claude' });
  assert.equal(code, 0);
  assert.equal(launch.calls.length, 0);
  const parsed = JSON.parse(out);
  assert.equal(parsed.candidate.model, 'sonnet');
  assert.match(parsed.prompt, /Audit/);
  assert.ok(!fs.existsSync(path.join(root, 'reports')));
});

test('task run publishes to the configured file sync extension', async () => {
  const { root } = makeTaskWorkspace([RECURRING_TASK], { sync: [{ type: 'file', dir: 'out' }] });
  const launch = fakeLaunch({ answer: answerWith({ status: 'ok', summary: 'Fine', findings: [] }) });
  const { code } = await run(['task', 'run', 'audit'], { cwd: root, launch, which: () => '/bin/claude' });
  assert.equal(code, 0);
  assert.equal(fs.readdirSync(path.join(root, 'out', 'audit')).length, 2);
});

test('install and uninstall reconcile a single serve unit', async () => {
  const { root } = makeTaskWorkspace();
  const unitDir = tmpDir();
  fs.writeFileSync(path.join(unitDir, 'crewboss-audit.service'), 'legacy');
  fs.writeFileSync(path.join(unitDir, 'crewboss-audit.timer'), 'legacy');
  const calls = [];
  const systemctl = (args) => { calls.push(args.join(' ')); return 0; };
  const installed = await run(['install'], { cwd: root, unitDir, systemctl, platform: 'linux' });
  assert.equal(installed.code, 0);
  assert.match(installed.out, /removed crewboss-audit \(systemd\)/);
  assert.match(installed.out, /installed crewboss-serve \(systemd\)/);
  assert.deepEqual(fs.readdirSync(unitDir).sort(), ['crewboss-serve.service']);
  const removed = await run(['uninstall'], { cwd: root, unitDir, systemctl, platform: 'linux' });
  assert.equal(removed.code, 0);
  assert.match(removed.out, /removed crewboss-serve/);
  assert.deepEqual(fs.readdirSync(unitDir), []);
  assert.ok(calls.includes('--user disable --now crewboss-audit.timer'));
  assert.ok(calls.includes('--user enable --now crewboss-serve.service'));
  assert.ok(calls.includes('--user disable --now crewboss-serve.service'));
});

test('removed routines and duty commands exit 2', async () => {
  const { root } = makeTaskWorkspace();
  for (const argv of [['routines', 'list'], ['duty', 'list'], ['install', 'extra'], ['uninstall', '--dry-run'], ['task', 'run']]) {
    const { code, err } = await run(argv, { cwd: root });
    assert.equal(code, 2, argv.join(' '));
    assert.match(err, /^crewboss: error: .+\nRun crewboss --help for usage\.\n$/);
  }
});

test('removed tick command and serve flags are rejected', async () => {
  const { root } = makeTaskWorkspace();
  for (const argv of [['tick'], ['serve', '--host', 'localhost'], ['serve', '--port', '1'],
    ['serve', '--public-url', 'https://example.test'], ['serve', '--ui', 'office']]) {
    const result = await run(argv, { cwd: root });
    assert.equal(result.code, 2, argv.join(' '));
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
  // Fill the output pipe so the child attempts another write after its reader closes.
  for (let i = 0; i < 200; i++) {
    const { code } = await run(['--config', configPath, 'task', 'add', `${i} ${'x'.repeat(3000)}`, '--project', 'web'], { cwd: root });
    assert.equal(code, 0);
  }
  const child = spawn(process.execPath, [bin, '--config', configPath, 'task', 'list'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const exited = new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal })));
  await new Promise((resolve) => child.stdout.once('data', resolve));
  child.stdout.destroy();
  const { code, signal } = await exited;
  assert.equal(signal, null);
  assert.equal(code, 0);
  assert.equal(stderr, '');
});
