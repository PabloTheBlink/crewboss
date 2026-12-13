import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { runAgent } from '../src/agent.js';
import { loadConfig } from '../src/config.js';
import { fakeLaunch, makeWorkspace, onlyRunDir, runCli, sink, TIERS } from './helpers.js';
import { openStore } from '../src/store.js';

function setup(config = {}) {
  const ws = makeWorkspace(config);
  return { ...ws, config: loadConfig(ws.configPath), stdout: sink(), stderr: sink() };
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

test('dry run writes prompt.txt and choice.json without launching', async () => {
  const { config, stdout, stderr } = setup({ preamble: 'Rules.' });
  const launch = fakeLaunch();
  const code = await runAgent(config, 'dev', 'Dry task', { dryRun: true, launch, stdout, stderr });
  assert.equal(code, 0);
  assert.equal(launch.calls.length, 0);
  assert.match(stdout.text(), /Choice: claude:sonnet \(tier: medium\)/);
  assert.doesNotMatch(stdout.text(), /^Skipped:/m);
  assert.match(stdout.text(), /Prompt: /);
  const runDir = onlyRunDir(path.join(config.logsDir, 'agents', 'dev'));
  assert.match(fs.readFileSync(path.join(runDir, 'prompt.txt'), 'utf8'), /^Rules\.\n\nExecuting dev soul\./);
  const choice = readJson(path.join(runDir, 'choice.json'));
  assert.equal(choice.dry_run, true);
  assert.equal(choice.tier, 'medium');
  assert.equal(choice.forced, false);
  assert.deepEqual(choice.skipped, []);
});

test('dry-run output explains quota and paid skips before the choice', async () => {
  const tiers = {
    small: [{ tool: 'claude', model: 'haiku' }],
    medium: [
      { tool: 'codex', model: 'gpt-luna' },
      { tool: 'claude', model: 'sonnet' },
      { tool: 'claude', model: 'opus', paid: true },
    ],
    large: [{ tool: 'claude', model: 'opus', paid: true }],
  };
  const { config, stdout, stderr } = setup({ tiers });
  const quota = async (candidate) => candidate.tool === 'codex' ? 'codex 5h window at 97%' : null;
  assert.equal(await runAgent(config, 'dev', 'Task', { dryRun: true, quota, stdout, stderr }), 0);
  assert.match(stdout.text(), /^Skipped: codex:gpt-luna \(quota limit exceeded: codex 5h window at 97%\)\nSkipped: claude:opus \(paid; use --allow-paid\)\nChoice: claude:sonnet \(tier: medium\)/);
  const runDir = onlyRunDir(path.join(config.logsDir, 'agents', 'dev'));
  assert.deepEqual(readJson(path.join(runDir, 'choice.json')).skipped.map(({ candidate, reason }) => ({
    tool: candidate.tool, model: candidate.model, reason,
  })), [
    { tool: 'codex', model: 'gpt-luna', reason: 'quota limit exceeded: codex 5h window at 97%' },
    { tool: 'claude', model: 'opus', reason: 'paid model not allowed without --allow-paid' },
  ]);
});

test('logs go under <logs_dir>/agents/<persona>/<stamp>', async () => {
  const { root, config, stdout, stderr } = setup({ logs_dir: 'custom/logs' });
  await runAgent(config, 'dev', 'Task', { dryRun: true, stdout, stderr });
  const runDir = onlyRunDir(path.join(root, 'custom/logs/agents/dev'));
  assert.match(path.basename(runDir), /^\d{8}-\d{4}$/);
  await runAgent(config, 'dev', 'Task', { dryRun: true, stdout, stderr });
  assert.ok(fs.readdirSync(path.join(root, 'custom/logs/agents/dev')).some((d) => /^\d{8}-\d{4}-1$/.test(d)));
});

test('launches the first usable candidate in write mode in the persona dir', async () => {
  const { root, config, stdout, stderr } = setup();
  const launch = fakeLaunch({ returncode: 0 });
  const code = await runAgent(config, 'dev', 'Real task', { launch, stdout, stderr });
  assert.equal(code, 0);
  const [call] = launch.calls;
  assert.deepEqual(call.candidate, { tool: 'claude', model: 'sonnet', paid: false });
  assert.equal(call.workDir, root);
  assert.equal(call.opts.mode, 'write');
  assert.deepEqual(call.opts.allowedTools, []);
  assert.match(call.prompt, /# Task\n\nReal task/);
  const choice = readJson(path.join(call.runDir, 'choice.json'));
  assert.equal(choice.exit_code, 0);
  assert.equal(choice.chosen.model, 'sonnet');
  assert.match(choice.start_time, /T/);
  assert.match(choice.end_time, /T/);
  assert.match(stdout.text(), /Chosen candidate: claude:sonnet/);
  assert.match(stdout.text(), /Answer: .*answer\.md/);
});

test('returns the agent exit code', async () => {
  const { config, stdout, stderr } = setup();
  assert.equal(await runAgent(config, 'dev', 'Task', { launch: fakeLaunch({ returncode: 7, duration: 120 }), stdout, stderr }), 7);
});

test('agent CLI inside an agent queues the child request with its options without launching', async () => {
  const ws = makeWorkspace();
  const store = openStore(ws.root);
  const parentRun = store.startRun({ kind: 'agent', name: 'lead' });
  const stdout = sink();
  const launch = fakeLaunch();
  try {
    assert.equal(await runCli(['--config', ws.configPath, 'agent', 'dev', 'Queued work', '--size', 'small', '--mode', 'read'], {
      env: { CREWBOSS_RUN_ID: String(parentRun), CREWBOSS_CONFIG: ws.configPath }, store, launch, stdout, stderr: sink(),
    }), 0);
    assert.match(stdout.text(), /^queued agent run \d+\n$/);
    assert.equal(launch.calls.length, 0);
    const queued = store.listQueuedAgents()[0];
    assert.equal(queued.name, 'dev');
    assert.equal(queued.task, 'Queued work');
    assert.deepEqual(queued.options, { persona: 'dev', size: 'small', mode: 'read' });
    assert.equal(queued.notify, `run:${parentRun}`);
    assert.equal(store.getRun(queued.run_id).pid, null);
  } finally { store.close(); }
});

test('--size, --dir and --model override the persona defaults', async () => {
  const { root, config, stdout, stderr } = setup();
  fs.mkdirSync(path.join(root, 'sub'));
  const launch = fakeLaunch();
  await runAgent(config, 'dev', 'Task', { size: 'small', dir: 'sub', launch, stdout, stderr });
  assert.equal(launch.calls[0].candidate.model, 'haiku');
  assert.equal(launch.calls[0].workDir, path.join(root, 'sub'));

  await runAgent(config, 'dev', 'Task', { model: 'claude:opus@high', launch, stdout, stderr });
  assert.deepEqual(launch.calls[1].candidate, { tool: 'claude', model: 'opus', effort: 'high', paid: false });
  assert.equal(readJson(path.join(launch.calls[1].runDir, 'choice.json')).forced, true);

  await assert.rejects(runAgent(config, 'dev', 'Task', { dir: 'missing', launch, stdout, stderr }), /working directory not found/);
});

test('persona allowed_tools are passed to the launcher', async () => {
  const { root, config, stdout, stderr } = setup();
  fs.writeFileSync(path.join(root, 'agents/tooled.md'), '---\nname: tooled\nsize: small\nallowed_tools: [Read, Edit]\n---\nBody\n');
  const launch = fakeLaunch();
  await runAgent(config, 'tooled', 'Task', { launch, stdout, stderr });
  assert.deepEqual(launch.calls[0].opts.allowedTools, ['Read', 'Edit']);
  assert.deepEqual(launch.calls[0].opts.disallowedTools, []);
});

test('persona mode and disallowed_tools reach the launcher; --mode overrides the persona', async () => {
  const { root, config, stdout, stderr } = setup();
  fs.writeFileSync(path.join(root, 'agents/auditor.md'),
    '---\nname: auditor\nsize: small\nmode: read\nallowed_tools: [Read, Grep]\ndisallowed_tools: [Bash]\n---\nBody\n');
  const launch = fakeLaunch();
  await runAgent(config, 'auditor', 'Task', { launch, stdout, stderr });
  assert.equal(launch.calls[0].opts.mode, 'read');
  assert.deepEqual(launch.calls[0].opts.allowedTools, ['Read', 'Grep']);
  assert.deepEqual(launch.calls[0].opts.disallowedTools, ['Bash']);
  assert.equal(readJson(path.join(launch.calls[0].runDir, 'choice.json')).mode, 'read');

  await runAgent(config, 'auditor', 'Task', { mode: 'write', launch, stdout, stderr });
  assert.equal(launch.calls[1].opts.mode, 'write');
  await runAgent(config, 'dev', 'Task', { mode: 'read', launch, stdout, stderr });
  assert.equal(launch.calls[2].opts.mode, 'read');
  await assert.rejects(runAgent(config, 'dev', 'Task', { mode: 'yolo', launch, stdout, stderr }), /invalid mode/);
});

test('dry run prints the command it would launch', async () => {
  const { root, config, stdout, stderr } = setup();
  fs.writeFileSync(path.join(root, 'agents/runner.md'),
    '---\nname: runner\nsize: medium\ndisallowed_tools: [Edit, Write]\n---\nBody\n');
  assert.equal(await runAgent(config, 'runner', 'Task', { dryRun: true, stdout, stderr }), 0);
  assert.match(stdout.text(), /Choice: claude:sonnet \(tier: medium\)\nMode: write\n/);
  assert.ok(stdout.text().includes("Command: claude -p '<prompt>' --model sonnet --output-format stream-json --verbose --permission-mode acceptEdits "
    + "--allowedTools 'Bash(crewboss notify:*),Bash(crewboss inbox:*)' --disallowedTools Edit,Write\n"));
});

test('an attachment is forwarded and named in the prompt for claude', async () => {
  const { root, config, stdout, stderr } = setup();
  const attachment = path.join(root, 'context.md');
  fs.writeFileSync(attachment, 'weekly context');
  const launch = fakeLaunch();
  assert.equal(await runAgent(config, 'dev', 'Write post', { attachment, launch, stdout, stderr }), 0);
  assert.equal(launch.calls[0].opts.attachment, attachment);
  assert.ok(launch.calls[0].prompt.includes(`Read the attached context file: ${attachment}`));
  await assert.rejects(runAgent(config, 'dev', 'x', { attachment: path.join(root, 'nope.md'), launch, stdout, stderr }), /attachment not found/);
});

test('exits 1 with reasons when every candidate is paid', async () => {
  const { config, stdout, stderr } = setup();
  const launch = fakeLaunch();
  const code = await runAgent(config, 'dev', 'Task', { size: 'large', launch, stdout, stderr });
  assert.equal(code, 1);
  assert.equal(launch.calls.length, 0);
  assert.match(stderr.text(), /No usable agent candidate in tier 'large'/);
  assert.match(stderr.text(), /claude:opus: paid model not allowed without --allow-paid/);
  assert.equal(await runAgent(config, 'dev', 'Task', { size: 'large', allowPaid: true, launch, stdout, stderr }), 0);
});

test('a launch error is logged and recorded with exit code 1', async () => {
  const { config, stdout, stderr } = setup();
  const launch = fakeLaunch({ error: new Error("Required binary 'claude' not found in PATH: /x") });
  assert.equal(await runAgent(config, 'dev', 'Task', { launch, stdout, stderr }), 1);
  const runDir = onlyRunDir(path.join(config.logsDir, 'agents', 'dev'));
  assert.match(fs.readFileSync(path.join(runDir, 'agent.log'), 'utf8'), /Launch exception: Required binary 'claude'/);
  const choice = readJson(path.join(runDir, 'choice.json'));
  assert.equal(choice.exit_code, 1);
  assert.equal(choice.chosen, null);
  assert.match(stderr.text(), /No usable agent candidate left in tier 'medium'/);
});

test('a forced model that throws late is reported without retry', async () => {
  const { config, stdout, stderr } = setup();
  const launch = fakeLaunch({ error: new Error('process timed out after 60s') });
  assert.equal(await runAgent(config, 'dev', 'Task', { model: 'claude:opus', launch, stdout, stderr }), 1);
  assert.equal(launch.calls.length, 1);
  assert.match(stderr.text(), /agent launch failed: process timed out/);
  const runDir = onlyRunDir(path.join(config.logsDir, 'agents', 'dev'));
  assert.equal(readJson(path.join(runDir, 'choice.json')).chosen.model, 'opus');
});

test('uses the tiers from the config, not a fixed list', async () => {
  const { config, stdout, stderr } = setup({ tiers: { ...TIERS, medium: [{ tool: 'claude', model: 'custom-model' }] } });
  const launch = fakeLaunch();
  await runAgent(config, 'dev', 'Task', { launch, stdout, stderr });
  assert.equal(launch.calls[0].candidate.model, 'custom-model');
});
