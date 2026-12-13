import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { runAgent } from '../src/agent.js';
import { loadConfig } from '../src/config.js';
import { buildCommand, isStartupFailure, launch, launchWithFallback } from '../src/runners/index.js';
import { MIXED_TIERS, fakeLaunch, fakeSpawn, makeWorkspace, sink, tmpDir } from './helpers.js';

const run = '/run';
const root = '/root';
const cmd = (candidate, mode, extra = {}) => buildCommand(candidate, 'My Prompt', { runDir: run, workDir: root, mode, ...extra });

test('codex write mode command', () => {
  assert.deepEqual(cmd({ tool: 'codex', model: 'gpt-sol', effort: 'high' }, 'write'), [
    'codex', 'exec', '-C', root, '-s', 'workspace-write', '-m', 'gpt-sol', '-c', 'features.apps=false', '--add-dir', path.join(root, '.crewboss'),
    '-c', 'model_reasoning_effort=high', '--json', '-o', path.join(run, 'answer.md'), 'My Prompt',
  ]);
});

test('codex write mode with network adds the workspace network flag', () => {
  assert.deepEqual(cmd({ tool: 'codex', model: 'gpt-sol', network: true }, 'write'), [
    'codex', 'exec', '-C', root, '-s', 'workspace-write', '-m', 'gpt-sol', '-c', 'features.apps=false',
    '-c', 'sandbox_workspace_write.network_access=true', '--add-dir', path.join(root, '.crewboss'),
    '--json', '-o', path.join(run, 'answer.md'), 'My Prompt',
  ]);
});

test('codex write mode without network omits the workspace network flag', () => {
  for (const candidate of [
    { tool: 'codex', model: 'gpt-sol' },
    { tool: 'codex', model: 'gpt-sol', network: false },
  ]) {
    assert.ok(!cmd(candidate, 'write').includes('sandbox_workspace_write.network_access=true'));
  }
});

test('codex read mode with network omits the workspace network flag', () => {
  const command = cmd({ tool: 'codex', model: 'gpt-sol', network: true }, 'read');
  assert.ok(command.includes('read-only'));
  assert.ok(!command.includes('sandbox_workspace_write.network_access=true'));
});

test('codex read mode omits store access', () => {
  const command = cmd({ tool: 'codex', model: 'gpt-luna' }, 'read');
  assert.ok(command.includes('read-only'));
  assert.ok(!command.includes('--add-dir'));
});

test('agy write mode command', () => {
  assert.deepEqual(cmd({ tool: 'agy', model: 'flash-high' }, 'write'), [
    'agy', '--model', 'flash-high', '--output-format', 'stream-json', '--dangerously-skip-permissions', '-p=My Prompt',
  ]);
  assert.deepEqual(cmd({ tool: 'agy', model: 'm', effort: 'low' }, 'write').slice(5, 7), ['--effort', 'low']);
});

test('opencode write mode command', () => {
  assert.deepEqual(cmd({ tool: 'opencode', model: 'opencode-go/beam-free' }, 'write'), [
    'opencode', 'run', '--auto', '--standalone', '--format', 'json', '-m', 'opencode-go/beam-free', 'My Prompt',
  ]);
});

test('read mode commands for every CLI', () => {
  const codex = cmd({ tool: 'codex', model: 'gpt-luna', effort: 'medium' }, 'read');
  assert.ok(codex.includes('read-only'));
  const at = codex.indexOf('gpt-luna');
  assert.deepEqual(codex.slice(at + 1, at + 5), ['-c', 'features.apps=false', '-c', 'model_reasoning_effort=medium']);
  assert.deepEqual(codex.slice(-2), [path.join(run, 'answer.md'), 'My Prompt']);

  const agy = cmd({ tool: 'agy', model: 'pro', effort: 'high' }, 'read');
  assert.deepEqual(agy, [
    'agy', '-p', 'My Prompt', '--model', 'pro', '--sandbox', '--settings',
    '{"permissions":{"allow":["command(*)"]}}', '--output-format', 'stream-json', '--effort', 'high',
  ]);
  assert.ok(!agy.includes('--dangerously-skip-permissions'));
  assert.deepEqual(cmd({ tool: 'opencode', model: 'beam-free' }, 'read'),
    ['opencode', 'run', '--standalone', '--format', 'json', '-m', 'beam-free', '--agent', 'plan', 'My Prompt']);
  assert.deepEqual(cmd({ tool: 'opencode', model: 'beam-free' }, 'read', { attachment: '/run/collect.txt' }).slice(-3),
    ['My Prompt', '-f', '/run/collect.txt']);
});

test('opencode write mode attachment follows the prompt', () => {
  const command = cmd({ tool: 'opencode', model: 'opencode-go/beam-free' }, 'write', { attachment: '/run/collect.txt' });
  assert.deepEqual(command.slice(-3), ['My Prompt', '-f', '/run/collect.txt']);
  assert.deepEqual(command.slice(-2), ['-f', '/run/collect.txt']);
});

test('opencode launch spawns with cwd set to the work directory', async () => {
  const workDir = tmpDir();
  const spawn = fakeSpawn({ stdout: 'answer text' });
  await launch({ tool: 'opencode', model: 'beam-free' }, 'Prompt', tmpDir(), workDir, { spawn, which: () => '/bin/opencode' });
  assert.equal(spawn.calls[0].opts.cwd, workDir);
});

test('codex launch sends stdout and stderr to agent.log and leaves answer.md to -o', async () => {
  const runDir = tmpDir();
  const spawn = fakeSpawn({ stdout: 'progress', stderr: 'warn' });
  await launch({ tool: 'codex', model: 'gpt-sol' }, 'Prompt', runDir, tmpDir(), { spawn, which: () => '/bin/codex' });
  const { opts, args } = spawn.calls[0];
  assert.equal(opts.stdio[0], 'ignore');
  assert.equal(opts.stdio[1], opts.stdio[2]);
  assert.ok(args.includes(path.join(runDir, 'answer.md')));
  assert.ok(!fs.existsSync(path.join(runDir, 'answer.md')));
  const log = fs.readFileSync(path.join(runDir, 'agent.log'), 'utf8');
  assert.ok(log.endsWith('progresswarn'));
  assert.ok(!log.includes('workspace-write sandbox may block `crewboss notify`'));
});

test('temporary Codex home is private, receives credentials, and is removed after launch', async () => {
  const sourceHome = tmpDir();
  fs.writeFileSync(path.join(sourceHome, 'auth.json'), '{"token":"fixture"}');
  fs.writeFileSync(path.join(sourceHome, 'config.toml'), 'model = "fixture"');
  const childSpawn = fakeSpawn({ stdout: 'ok' });
  let observedHome;
  const spawn = (...args) => {
    observedHome = args[2].env.CODEX_HOME;
    assert.equal(fs.statSync(observedHome).mode & 0o777, 0o700);
    for (const name of ['auth.json', 'config.toml']) {
      assert.equal(fs.readFileSync(path.join(observedHome, name), 'utf8'), fs.readFileSync(path.join(sourceHome, name), 'utf8'));
      assert.equal(fs.statSync(path.join(observedHome, name)).mode & 0o777, 0o600);
    }
    return childSpawn(...args);
  };
  await launch({ tool: 'codex', model: 'gpt-sol' }, 'Prompt', tmpDir(), tmpDir(), {
    env: { CODEX_HOME: sourceHome, CREWBOSS_TEMPORARY_CODEX_HOME: '1' },
    spawn, which: () => '/bin/codex',
  });
  assert.notEqual(observedHome, sourceHome);
  assert.equal(fs.existsSync(observedHome), false);
  assert.equal(fs.existsSync(path.join(sourceHome, 'auth.json')), true);
});

test('temporary Codex auth.json rewritten by the child is copied back to source home', async () => {
  const sourceHome = tmpDir();
  const sourceAuth = path.join(sourceHome, 'auth.json');
  const sourceConfig = path.join(sourceHome, 'config.toml');
  fs.writeFileSync(sourceAuth, '{"token":"old"}');
  fs.writeFileSync(sourceConfig, 'model = "old"');
  const childSpawn = fakeSpawn({ code: 7 });
  let temporaryHome;
  const spawn = (...args) => {
    temporaryHome = args[2].env.CODEX_HOME;
    fs.writeFileSync(path.join(temporaryHome, 'auth.json'), '{"token":"refreshed"}');
    fs.writeFileSync(path.join(temporaryHome, 'config.toml'), 'model = "new"');
    return childSpawn(...args);
  };
  const result = await launch({ tool: 'codex', model: 'gpt-sol' }, 'Prompt', tmpDir(), tmpDir(), {
    env: { CODEX_HOME: sourceHome, CREWBOSS_TEMPORARY_CODEX_HOME: '1' },
    spawn, which: () => '/bin/codex',
  });
  assert.equal(result.returncode, 7);
  assert.equal(fs.readFileSync(sourceAuth, 'utf8'), '{"token":"refreshed"}');
  assert.equal(fs.statSync(sourceAuth).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(sourceConfig, 'utf8'), 'model = "old"');
  assert.equal(fs.existsSync(temporaryHome), false);
});

test('unchanged temporary Codex auth.json leaves source mtime untouched', async () => {
  const sourceHome = tmpDir();
  const sourceAuth = path.join(sourceHome, 'auth.json');
  fs.writeFileSync(sourceAuth, '{"token":"old"}');
  const oldTime = new Date('2020-01-01T00:00:00.000Z');
  fs.utimesSync(sourceAuth, oldTime, oldTime);
  const mtimeMs = fs.statSync(sourceAuth).mtimeMs;
  const childSpawn = fakeSpawn();
  let temporaryHome;
  const spawn = (...args) => {
    temporaryHome = args[2].env.CODEX_HOME;
    return childSpawn(...args);
  };
  await launch({ tool: 'codex', model: 'gpt-sol' }, 'Prompt', tmpDir(), tmpDir(), {
    env: { CODEX_HOME: sourceHome, CREWBOSS_TEMPORARY_CODEX_HOME: '1' },
    spawn, which: () => '/bin/codex',
  });
  assert.equal(fs.statSync(sourceAuth).mtimeMs, mtimeMs);
  assert.equal(fs.existsSync(temporaryHome), false);
});

test('concurrent source Codex auth.json change is not overwritten', async () => {
  const sourceHome = tmpDir();
  const sourceAuth = path.join(sourceHome, 'auth.json');
  const runDir = tmpDir();
  fs.writeFileSync(sourceAuth, '{"token":"old"}');
  const childSpawn = fakeSpawn();
  let temporaryHome;
  const spawn = (...args) => {
    temporaryHome = args[2].env.CODEX_HOME;
    fs.writeFileSync(path.join(temporaryHome, 'auth.json'), '{"token":"refreshed"}');
    fs.writeFileSync(sourceAuth, '{"token":"another process"}');
    return childSpawn(...args);
  };
  await launch({ tool: 'codex', model: 'gpt-sol' }, 'Prompt', runDir, tmpDir(), {
    env: { CODEX_HOME: sourceHome, CREWBOSS_TEMPORARY_CODEX_HOME: '1' },
    spawn, which: () => '/bin/codex',
  });
  assert.equal(fs.readFileSync(sourceAuth, 'utf8'), '{"token":"another process"}');
  assert.match(fs.readFileSync(path.join(runDir, 'agent.log'), 'utf8'), /warning: source Codex auth.json changed during run/);
  assert.equal(fs.existsSync(temporaryHome), false);
});

test('temporary Codex home is removed when launch fails', async () => {
  const sourceHome = tmpDir();
  fs.writeFileSync(path.join(sourceHome, 'auth.json'), '{"token":"old"}');
  let temporaryHome;
  const spawn = (_command, _args, opts) => {
    temporaryHome = opts.env.CODEX_HOME;
    throw new Error('fake spawn failure');
  };
  await assert.rejects(launch({ tool: 'codex', model: 'gpt-sol' }, 'Prompt', tmpDir(), tmpDir(), {
    env: { CODEX_HOME: sourceHome, CREWBOSS_TEMPORARY_CODEX_HOME: '1' },
    spawn, which: () => '/bin/codex',
  }), /fake spawn failure/);
  assert.equal(fs.existsSync(temporaryHome), false);
});

test('Codex auth copy-back failure preserves child exit code and removes temporary home', async () => {
  const sourceHome = tmpDir();
  const runDir = tmpDir();
  fs.writeFileSync(path.join(sourceHome, 'auth.json'), '{"token":"old"}');
  const childSpawn = fakeSpawn({ code: 9 });
  let temporaryHome;
  const spawn = (...args) => {
    temporaryHome = args[2].env.CODEX_HOME;
    fs.rmSync(path.join(temporaryHome, 'auth.json'));
    fs.mkdirSync(path.join(temporaryHome, 'auth.json'));
    return childSpawn(...args);
  };
  const result = await launch({ tool: 'codex', model: 'gpt-sol' }, 'Prompt', runDir, tmpDir(), {
    env: { CODEX_HOME: sourceHome, CREWBOSS_TEMPORARY_CODEX_HOME: '1' },
    spawn, which: () => '/bin/codex',
  });
  assert.equal(result.returncode, 9);
  assert.equal(fs.readFileSync(path.join(sourceHome, 'auth.json'), 'utf8'), '{"token":"old"}');
  assert.match(fs.readFileSync(path.join(runDir, 'agent.log'), 'utf8'), /warning: could not copy Codex auth.json back/);
  assert.equal(fs.existsSync(temporaryHome), false);
});

test('agy and opencode launches close stdin and capture stdout as the answer', async () => {
  for (const tool of ['agy', 'opencode']) {
    const runDir = tmpDir();
    const spawn = fakeSpawn({ stdout: 'answer text' });
    await launch({ tool, model: 'm' }, 'Prompt', runDir, tmpDir(), { spawn, which: () => `/bin/${tool}` });
    assert.equal(spawn.calls[0].opts.stdio[0], 'ignore');
    assert.equal(fs.readFileSync(path.join(runDir, 'answer.md'), 'utf8'), 'answer text');
  }
});

test('agy read-mode launch passes session permission rules to the CLI', async () => {
  const runDir = tmpDir();
  const spawn = fakeSpawn({ stdout: 'answer text' });
  await launch({ tool: 'agy', model: 'pro' }, 'Prompt', runDir, tmpDir(), {
    mode: 'read', spawn, which: () => '/bin/agy',
  });
  const { args } = spawn.calls[0];
  assert.ok(!args.includes('--mode'));
  assert.ok(args.includes('--sandbox'));
  assert.ok(!args.includes('--dangerously-skip-permissions'));
  const rules = JSON.parse(args[args.indexOf('--settings') + 1]).permissions.allow;
  assert.deepEqual(rules, ['command(*)']);
});

test('startup failure is recognized by error strings in tool error output', () => {
  for (const err of ['429', 'model_not_found', 'Free usage limit', 'quota']) {
    const [failed, reason] = isStartupFailure(1, 5, `ERROR: ${err} from provider`);
    assert.equal(failed, true);
    assert.ok(reason.includes(err));
  }
  assert.equal(isStartupFailure(1, 5, 'Error: QUOTA reached')[0], true);
});

test('a long run with error strings is not a startup failure', () => {
  assert.deepEqual(isStartupFailure(0, 65, 'Log with 429 and quota limits mentioned'), [false, '']);
  assert.equal(isStartupFailure(1, 70, 'Log with 429 and quota')[0], false);
});

test('empty answer and agy output line are startup failures after 60 seconds', () => {
  assert.deepEqual(isStartupFailure(0, 90, 'normal log', ' \n\t'), [true, 'empty answer']);
  assert.deepEqual(isStartupFailure(0, 90, 'jetski: no output produced', '  '), [true, "log contains 'no output produced'"]);
  assert.deepEqual(isStartupFailure(1, 5, 'Prompt: no output produced\nSome other error'), [true, 'non-zero exit 1 within 60 s (5.0s)']);
});

test('successful answer ignores no output produced in an echoed prompt', () => {
  assert.deepEqual(isStartupFailure(0, 5, "Prompt: the log contains 'no output produced'\nValid output", 'Valid answer'), [false, '']);
});

test('a short run with model_not_found is a startup failure', () => {
  const [failed, reason] = isStartupFailure(1, 5, 'Error: model_not_found in provider registry');
  assert.equal(failed, true);
  assert.match(reason, /model_not_found/);
});

test('a successful answer is not discarded when the echoed prompt mentions 429', () => {
  assert.deepEqual(isStartupFailure(0, 5, "Prompt: the log contains '429'\nAnswer complete", 'Valid answer'), [false, '']);
});

test('a failed run recognizes an explicit 429 error line', () => {
  const [failed, reason] = isStartupFailure(1, 5, 'ERROR: 429 Too Many Requests');
  assert.equal(failed, true);
  assert.equal(reason, "log contains '429'");
});

test('a failed run recognizes Error 429 within the startup window', () => {
  assert.deepEqual(isStartupFailure(1, 5, 'Error 429'), [true, "log contains '429'"]);
});

test('an empty answer is a startup failure after a successful exit', () => {
  assert.deepEqual(isStartupFailure(0, 5, 'normal output', ' \n '), [true, 'empty answer']);
});

test('an echoed quota mention does not replace the non-zero exit reason', () => {
  const [failed, reason] = isStartupFailure(1, 5, 'Prompt: quota status from other teams');
  assert.equal(failed, true);
  assert.match(reason, /^non-zero exit 1/);
  assert.doesNotMatch(reason, /quota/);
});

test('a short run with exit 1 is a startup failure', () => {
  const [failed, reason] = isStartupFailure(1, 5, 'Clean log with no recognized error words');
  assert.equal(failed, true);
  assert.match(reason, /non-zero exit 1/);
});

test('startup failure never inspects answer.md', async () => {
  const runDir = tmpDir();
  fs.writeFileSync(path.join(runDir, 'agent.log'), 'All normal during startup\n');
  const launcher = async (candidate, prompt, dir) => {
    fs.writeFileSync(path.join(dir, 'answer.md'), 'Report with 429 status and quota discussion and model_not_found\n');
    return { returncode: 0, duration: 5 };
  };
  const result = await launchWithFallback([{ tool: 'codex', model: 'gpt-luna' }], 'prompt', runDir, tmpDir(), {
    launcher, stdout: sink(), stderr: sink(),
  });
  assert.ok(result.chosen);
  assert.equal(result.skipped.length, 0);
});

test('only the log written by the current candidate counts', async () => {
  const runDir = tmpDir();
  const tried = [];
  const launcher = async (candidate, prompt, dir) => {
    tried.push(candidate.tool);
    fs.appendFileSync(path.join(dir, 'agent.log'), candidate.tool === 'agy' ? 'Error 429\n' : 'fine\n');
    fs.writeFileSync(path.join(dir, 'answer.md'), 'answer');
    return { returncode: candidate.tool === 'agy' ? 1 : 0, duration: 5 };
  };
  const result = await launchWithFallback([{ tool: 'agy', model: 'a' }, { tool: 'codex', model: 'b' }], 'p', runDir, tmpDir(), {
    launcher, stdout: sink(), stderr: sink(),
  });
  assert.deepEqual(tried, ['agy', 'codex']);
  assert.equal(result.chosen.tool, 'codex');
});

test('empty answer retries the next candidate even after a long run', async () => {
  const runDir = tmpDir();
  const tried = [];
  const stderr = sink();
  const launcher = async (candidate, prompt, dir) => {
    tried.push(candidate.tool);
    fs.writeFileSync(path.join(dir, 'answer.md'), candidate.tool === 'agy' ? ' \n ' : 'Final answer');
    return { returncode: 0, duration: 90 };
  };
  const result = await launchWithFallback([{ tool: 'agy', model: 'a' }, { tool: 'codex', model: 'b' }], 'p', runDir, tmpDir(), {
    launcher, stdout: sink(), stderr,
  });
  assert.deepEqual(tried, ['agy', 'codex']);
  assert.equal(result.chosen.tool, 'codex');
  assert.equal(fs.readFileSync(path.join(runDir, 'answer.md'), 'utf8'), 'Final answer');
  assert.match(stderr.text(), /Failed at startup: agy:a \(empty answer\) -> trying codex:b/);
});

test('agy no output produced retries when answer is empty', async () => {
  const runDir = tmpDir();
  const tried = [];
  const stderr = sink();
  const launcher = async (candidate, prompt, dir) => {
    tried.push(candidate.tool);
    fs.appendFileSync(path.join(dir, 'agent.log'), candidate.tool === 'agy' ? 'jetski: no output produced\n' : 'fine\n');
    fs.writeFileSync(path.join(dir, 'answer.md'), candidate.tool === 'agy' ? '' : 'answer');
    return { returncode: 0, duration: 90 };
  };
  const result = await launchWithFallback([{ tool: 'agy', model: 'a' }, { tool: 'codex', model: 'b' }], 'p', runDir, tmpDir(), {
    launcher, stdout: sink(), stderr,
  });
  assert.deepEqual(tried, ['agy', 'codex']);
  assert.equal(result.chosen.tool, 'codex');
  assert.match(stderr.text(), /Failed at startup: agy:a \(log contains 'no output produced'\) -> trying codex:b/);
});

test('agy output line does not discard a successful nonempty answer', async () => {
  const runDir = tmpDir();
  const tried = [];
  const launcher = async (candidate, prompt, dir) => {
    tried.push(candidate.tool);
    fs.appendFileSync(path.join(dir, 'agent.log'), "Prompt: log contains 'no output produced'\njetski: no output produced\n");
    fs.writeFileSync(path.join(dir, 'answer.md'), 'Final answer');
    return { returncode: 0, duration: 90 };
  };
  const result = await launchWithFallback([{ tool: 'agy', model: 'a' }, { tool: 'codex', model: 'b' }], 'p', runDir, tmpDir(), {
    launcher, stdout: sink(), stderr: sink(),
  });
  assert.deepEqual(tried, ['agy']);
  assert.equal(result.chosen.tool, 'agy');
});

test('without checkStartup a failing candidate is not retried', async () => {
  let calls = 0;
  const launcher = async () => { calls += 1; return { returncode: 1, duration: 1 }; };
  const result = await launchWithFallback([{ tool: 'codex', model: 'a' }, { tool: 'agy', model: 'b' }], 'p', tmpDir(), tmpDir(), {
    launcher, checkStartup: false, stdout: sink(), stderr: sink(),
  });
  assert.equal(calls, 1);
  assert.equal(result.proc.returncode, 1);
});

function mixedWorkspace() {
  const { configPath } = makeWorkspace({ tiers: MIXED_TIERS });
  return { config: loadConfig(configPath), stdout: sink(), stderr: sink() };
}

function choiceOf(config) {
  const base = path.join(config.logsDir, 'agents', 'dev');
  const [dir] = fs.readdirSync(base);
  return JSON.parse(fs.readFileSync(path.join(base, dir, 'choice.json'), 'utf8'));
}

test('startup failure falls back within the same tier, never to another', async () => {
  const { config, stdout, stderr } = mixedWorkspace();
  const attempts = [];
  const launcher = async (candidate, prompt, runDir) => {
    attempts.push(candidate.tool);
    if (candidate.tool === 'agy') {
      fs.writeFileSync(path.join(runDir, 'agent.log'), 'Failed early\n');
      fs.writeFileSync(path.join(runDir, 'answer.md'), 'partial output');
      return { returncode: 1, duration: 5 };
    }
    fs.writeFileSync(path.join(runDir, 'agent.log'), 'Success\n');
    fs.writeFileSync(path.join(runDir, 'answer.md'), 'Report markdown');
    return { returncode: 0, duration: 10 };
  };
  assert.equal(await runAgent(config, 'dev', 'Run test task', { size: 'medium', launch: launcher, quota: null, stdout, stderr }), 0);
  assert.deepEqual(attempts, ['agy', 'codex']);
  const choice = choiceOf(config);
  assert.equal(choice.chosen.tool, 'codex');
  assert.equal(choice.skipped.length, 1);
  assert.match(choice.skipped[0].reason, /startup failure/);
  assert.match(stderr.text(), /Failed at startup: agy:flash-high \(non-zero exit 1 within 60 s \(5\.0s\)\) -> trying codex:gpt-luna@medium/);
});

test('all candidates unusable exits 1 with reasons', async () => {
  const { config, stdout, stderr } = mixedWorkspace();
  const launcher = async (candidate, prompt, runDir) => {
    fs.writeFileSync(path.join(runDir, 'agent.log'), 'Error 429\n');
    return { returncode: 1, duration: 2 };
  };
  assert.equal(await runAgent(config, 'dev', 'Run test task', { size: 'medium', launch: launcher, quota: null, stdout, stderr }), 1);
  assert.match(stderr.text(), /No usable agent candidate left in tier 'medium'/);
  assert.match(stderr.text(), /startup failure/);
});

test('the agent skips candidates over quota and records them in choice.json', async () => {
  const { config, stdout, stderr } = mixedWorkspace();
  const tried = [];
  const launcher = async (candidate, prompt, runDir) => {
    tried.push(candidate.tool);
    fs.writeFileSync(path.join(runDir, 'agent.log'), 'ok\n');
    fs.writeFileSync(path.join(runDir, 'answer.md'), 'answer');
    return { returncode: 0, duration: 5 };
  };
  const quota = async (candidate) => (candidate.tool === 'agy' ? 'weekly 95%' : null);
  assert.equal(await runAgent(config, 'dev', 'Task', { size: 'medium', launch: launcher, quota, stdout, stderr }), 0);
  assert.deepEqual(tried, ['codex']);
  assert.equal(choiceOf(config).skipped[0].reason, 'quota limit exceeded: weekly 95%');
  assert.match(stderr.text(), /^Skipped: agy:flash-high \(quota limit exceeded: weekly 95%\)$/m);
});

test('a forced model warns about quota and is never retried', async () => {
  const { config, stdout, stderr } = mixedWorkspace();
  let calls = 0;
  const launcher = async (candidate, prompt, runDir) => {
    calls += 1;
    fs.writeFileSync(path.join(runDir, 'agent.log'), 'Error 429\n');
    return { returncode: 1, duration: 2 };
  };
  const code = await runAgent(config, 'dev', 'Task', { model: 'codex:gpt-sol@high', launch: launcher, quota: async () => '5h 92%', stdout, stderr });
  assert.equal(code, 1);
  assert.equal(calls, 1);
  assert.match(stderr.text(), /warning: quota limit exceeded: 5h 92% for codex:gpt-sol@high/);
});

test('a forced model with an empty answer is not retried', async () => {
  const { config, stdout, stderr } = mixedWorkspace();
  const launcher = fakeLaunch({ answer: ' \n ', duration: 90 });
  const code = await runAgent(config, 'dev', 'Task', {
    model: 'codex:gpt-sol@high', launch: launcher, quota: null, stdout, stderr,
  });
  assert.equal(code, 1);
  assert.equal(launcher.calls.length, 1);
  assert.doesNotMatch(stderr.text(), /Failed at startup/);
  assert.match(stderr.text(), /agent produced no usable answer: empty answer/);
});

test('the attachment is named in the prompt and passed to the launcher for every CLI', async () => {
  const { config, stdout, stderr } = mixedWorkspace();
  const attachment = path.join(config.root, 'historico.md');
  fs.writeFileSync(attachment, 'weekly context');
  const seen = [];
  const launcher = async (candidate, prompt, runDir, workDir, opts) => {
    seen.push({ prompt, attachment: opts.attachment });
    return { returncode: 0, duration: 5 };
  };
  await runAgent(config, 'dev', 'Write post', { size: 'small', attachment, launch: launcher, quota: null, stdout, stderr });
  assert.equal(seen[0].attachment, attachment);
  assert.ok(seen[0].prompt.includes(`Read the attached context file: ${attachment}`));
});
