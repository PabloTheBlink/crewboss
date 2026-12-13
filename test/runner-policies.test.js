import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { runAgent } from '../src/agent.js';
import { loadConfig } from '../src/config.js';
import * as agy from '../src/runners/agy.js';
import * as claude from '../src/runners/claude.js';
import * as codex from '../src/runners/codex.js';
import { buildEnv, getRunner, launch, launchWarnings } from '../src/runners/index.js';
import * as opencode from '../src/runners/opencode.js';
import { approvalPromptSection, mergeApprovalPatterns, parseToolPattern } from '../src/runners/patterns.js';
import { openStore } from '../src/store.js';
import { fakeLaunch, fakeSpawn, makeWorkspace, tmpDir } from './helpers.js';

test('parseToolPattern and mergeApprovalPatterns normalize tool, bash prefix, and MCP patterns', () => {
  assert.deepEqual(parseToolPattern('Bash'), { kind: 'bash_all', raw: 'Bash' });
  assert.deepEqual(parseToolPattern('Bash(*)'), { kind: 'bash_all', raw: 'Bash(*)' });
  assert.deepEqual(parseToolPattern('Bash(git push:*)'), {
    kind: 'bash_prefix',
    prefix: 'git push',
    glob: 'git push *',
    tokens: ['git', 'push'],
    raw: 'Bash(git push:*)',
  });
  assert.deepEqual(parseToolPattern('Bash(npm test)'), {
    kind: 'bash_prefix',
    prefix: 'npm test',
    glob: 'npm test',
    tokens: ['npm', 'test'],
    raw: 'Bash(npm test)',
  });
  assert.deepEqual(parseToolPattern('mcp__crewboss__task_add'), {
    kind: 'mcp_tool',
    tool: 'mcp__crewboss__task_add',
    raw: 'mcp__crewboss__task_add',
  });
  assert.deepEqual(parseToolPattern('Edit'), { kind: 'tool', tool: 'Edit', arg: null, raw: 'Edit' });
  assert.deepEqual(parseToolPattern('Read(/etc/*)'), { kind: 'tool', tool: 'Read', arg: '/etc/*', raw: 'Read(/etc/*)' });
  assert.deepEqual(
    mergeApprovalPatterns(['Bash(git push:*)', 'Bash(rm:*)'], ['Bash(rm:*)', 'Bash(deploy:*)']),
    ['Bash(git push:*)', 'Bash(rm:*)', 'Bash(deploy:*)'],
  );
  assert.match(approvalPromptSection(['Bash(git push:*)']), /crewboss approval request/);
  assert.match(approvalPromptSection(['Bash(git push:*)'], 'Trabaja para el equipo con el repositorio y las pruebas.'), /Aprobaciones obligatorias/);
});

test('opencode runner maps allowed_tools and disallowed_tools natively into OPENCODE_CONFIG_CONTENT permission rules', () => {
  assert.equal(opencode.CAPABILITIES.approvals, 'instruction');
  assert.deepEqual(opencode.CAPABILITIES.toolLists, ['tool', 'bash_prefix']);

  const candidate = { tool: 'opencode', model: 'p/m' };
  const opts = {
    mode: 'write',
    allowedTools: ['Read', 'Grep', 'Bash(git status:*)', 'Bash(npm test)'],
    disallowedTools: ['Bash(git push:*)', 'WebFetch', 'UnknownCustomTool'],
  };
  const env = buildEnv(candidate, opts);
  assert.ok(env.OPENCODE_CONFIG_CONTENT, 'sets OPENCODE_CONFIG_CONTENT');
  const cfg = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
  assert.equal(cfg.permission['*'], 'deny');
  assert.equal(cfg.permission.read, 'allow');
  assert.equal(cfg.permission.grep, 'allow');
  assert.equal(cfg.permission.webfetch, 'deny');
  assert.equal(cfg.permission.bash['*'], 'deny');
  assert.equal(cfg.permission.bash['git status *'], 'allow');
  assert.equal(cfg.permission.bash['npm test'], 'allow');
  assert.equal(cfg.permission.bash['git push *'], 'deny');
  // Unmappable custom tool warns only for that specific pattern.
  const warnings = opencode.toolListWarnings(opts);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /UnknownCustomTool/);

  // Disallow-only mode keeps default tools allowed and denies only specified patterns.
  const denyEnv = buildEnv(candidate, { mode: 'write', disallowedTools: ['Edit', 'Bash(rm:*)'] });
  const denyCfg = JSON.parse(denyEnv.OPENCODE_CONFIG_CONTENT);
  assert.equal(denyCfg.permission['*'], undefined);
  assert.equal(denyCfg.permission.edit, 'deny');
  assert.equal(denyCfg.permission.bash['*'], 'allow');
  assert.equal(denyCfg.permission.bash['rm *'], 'deny');
  assert.deepEqual(opencode.toolListWarnings({ mode: 'write', disallowedTools: ['Edit', 'Bash(rm:*)'] }), []);
});

test('agy runner maps allowed_tools and disallowed_tools natively via --settings JSON and --mode', () => {
  assert.equal(agy.CAPABILITIES.approvals, 'instruction');
  assert.deepEqual(agy.CAPABILITIES.toolLists, ['bash_prefix', 'write_sandbox']);

  const candidate = { tool: 'agy', model: 'pro' };
  const opts = {
    mode: 'write',
    allowedTools: ['Read', 'Bash(git status:*)', 'Bash(npm test)'],
    disallowedTools: ['Bash(git push:*)', 'WebFetch'],
  };
  const args = agy.buildCommand(candidate, 'Inspect', opts);
  assert.ok(!args.includes('--dangerously-skip-permissions'));
  assert.ok(args.includes('--mode'));
  assert.equal(args[args.indexOf('--mode') + 1], 'accept-edits');
  assert.ok(args.includes('--settings'));
  const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
  assert.ok(settings.permissions.allow.includes('command(git status *)'));
  assert.ok(settings.permissions.allow.includes('command(npm test)'));
  assert.deepEqual(settings.permissions.deny, ['command(git push *)']);
  // Non-command tool patterns (Read, WebFetch) warn specifically while command patterns do not.
  const warnings = agy.toolListWarnings(opts);
  assert.ok(warnings.some((w) => w.includes('WebFetch')));
  assert.ok(!warnings.some((w) => w.includes('git push')));

  // Disallowing both Edit and Write switches agy to --sandbox --mode plan without warning for Edit/Write.
  const roOpts = { mode: 'write', disallowedTools: ['Edit', 'Write', 'Bash(rm:*)'] };
  const roArgs = agy.buildCommand(candidate, 'Inspect', roOpts);
  assert.ok(roArgs.includes('--sandbox'));
  assert.equal(roArgs[roArgs.indexOf('--mode') + 1], 'plan');
  assert.deepEqual(agy.toolListWarnings(roOpts), []);
});

test('codex runner maps tool restrictions natively via -s read-only, shell_tool=false, and temp CODEX_HOME execpolicy rules', async () => {
  assert.equal(codex.CAPABILITIES.approvals, 'instruction');
  assert.deepEqual(codex.CAPABILITIES.toolLists, ['bash_prefix_deny', 'shell_toggle', 'write_sandbox']);

  const candidate = { tool: 'codex', model: 'gpt-5-codex' };
  const runDir = tmpDir();
  const workDir = tmpDir();
  const opts = {
    runDir,
    workDir,
    mode: 'write',
    allowedTools: ['Bash(git status:*)'],
    disallowedTools: ['Edit', 'Write', 'Bash(git push:*)', 'WebFetch'],
  };
  const args = codex.buildCommand(candidate, 'Inspect', opts);
  assert.equal(args[args.indexOf('-s') + 1], 'read-only');
  const policy = codex.buildCodexPolicy(opts);
  assert.match(policy.execpolicyRules, /prefix_rule\(pattern=\["git","status"\], decision="allow"\)/);
  assert.match(policy.execpolicyRules, /prefix_rule\(pattern=\["git","push"\], decision="forbidden"\)/);
  const warnings = codex.toolListWarnings(opts);
  assert.ok(warnings.some((w) => w.includes('WebFetch')));
  assert.ok(!warnings.some((w) => w.includes('git push')));

  // Verify launch() actually creates isolated temp CODEX_HOME/rules/crewboss.rules and cleans it up after exit.
  let seenCodexHome = null;
  let seenRules = null;
  const spawn = (cmd, spawnArgs, spawnOpts) => {
    seenCodexHome = spawnOpts.env.CODEX_HOME;
    seenRules = fs.readFileSync(path.join(seenCodexHome, 'rules', 'crewboss.rules'), 'utf8');
    fs.writeFileSync(path.join(runDir, 'answer.md'), 'ok', 'utf8');
    return fakeSpawn({ code: 0 })(cmd, spawnArgs, spawnOpts);
  };
  await launch(candidate, 'Inspect', runDir, workDir, {
    mode: 'write',
    disallowedTools: ['Edit', 'Write', 'Bash(git push:*)'],
    spawn,
    which: () => '/usr/bin/codex',
  });
  assert.ok(seenCodexHome, 'created temporary CODEX_HOME');
  assert.match(seenRules, /prefix_rule\(pattern=\["git","push"\], decision="forbidden"\)/);
  assert.ok(!fs.existsSync(seenCodexHome), 'temporary CODEX_HOME cleaned up after exit');

  // Disallowing bare Bash disables shell_tool via -c features.shell_tool=false.
  const noShellArgs = codex.buildCommand(candidate, 'Inspect', { runDir, workDir, mode: 'write', disallowedTools: ['Bash'] });
  assert.ok(noShellArgs.includes('features.shell_tool=false'));
  assert.deepEqual(codex.toolListWarnings({ mode: 'write', disallowedTools: ['Bash'] }), []);
});

test('claude runner declares native toolLists and approvals capabilities and passes tool flags', () => {
  assert.equal(claude.CAPABILITIES.approvals, 'native');
  assert.deepEqual(claude.CAPABILITIES.toolLists, ['tool', 'bash_prefix', 'mcp_tool']);
  const candidate = { tool: 'claude', model: 'sonnet' };
  const args = claude.buildCommand(candidate, 'Inspect', {
    mode: 'write',
    allowedTools: ['Read', 'Bash(git status:*)'],
    disallowedTools: ['Bash(rm:*)'],
  });
  assert.match(args[args.indexOf('--allowedTools') + 1], /Read,Bash\(git status:\*\)/);
  assert.equal(args[args.indexOf('--disallowedTools') + 1], 'Bash(rm:*)');
  assert.deepEqual(launchWarnings(candidate, { mode: 'write', allowedTools: ['Read'], disallowedTools: ['Bash(rm:*)'] }), []);
});

test('runAgent injects instruction-based approval prompt and logs capability note for non-native runners, while passing native patterns to claude', async () => {
  // 1. Instruction-based runner (codex): receives prompt instruction and logs instruction-based note in agent.log.
  const ws = makeWorkspace({
    policy: { approval: ['Bash(git push:*)'] },
    tiers: {
      small: [{ tool: 'codex', model: 'gpt-5-codex', paid: false }],
      medium: [{ tool: 'codex', model: 'gpt-5-codex', paid: false }],
      large: [{ tool: 'codex', model: 'gpt-5-codex', paid: false }],
    },
  });
  fs.writeFileSync(path.join(ws.root, 'agents', 'dev.md'), [
    '---',
    'name: dev',
    'description: Developer',
    'size: small',
    'approval:',
    '  - Bash(rm:*)',
    '---',
    'You are a developer.',
  ].join('\n'));
  const config = loadConfig(ws.configPath);
  const store = openStore(ws.root);
  const launcher = fakeLaunch({ answer: 'Checked' });
  try {
    const code = await runAgent(config, 'dev', 'Check repository', {
      store,
      launch: launcher,
      stdout: { write() {} },
      stderr: { write() {} },
    });
    assert.equal(code, 0);
    assert.equal(getRunner('codex').CAPABILITIES.approvals, 'instruction');
    const [run] = store.listRuns({ kind: 'agent' });
    const prompt = fs.readFileSync(path.join(run.log_dir, 'prompt.txt'), 'utf8');
    assert.match(prompt, /Required Approvals/);
    assert.match(prompt, /Bash\(git push:\*\)/);
    assert.match(prompt, /Bash\(rm:\*\)/);
    assert.match(prompt, /crewboss approval request/);
    const notes = launchWarnings({ tool: 'codex', model: 'gpt-5-codex' }, { approval: ['Bash(git push:*)', 'Bash(rm:*)'] });
    assert.ok(notes.some((n) => /codex relies on prompt instructions for approval patterns/.test(n)));
  } finally {
    store.close();
  }

  // 2. Native runner (claude): receives approval patterns in launch opts without duplicating instruction preamble.
  const wsClaude = makeWorkspace({
    policy: { approval: ['Bash(git push:*)'] },
    tiers: {
      small: [{ tool: 'claude', model: 'sonnet', paid: false }],
      medium: [{ tool: 'claude', model: 'sonnet', paid: false }],
      large: [{ tool: 'claude', model: 'sonnet', paid: false }],
    },
  });
  fs.writeFileSync(path.join(wsClaude.root, 'agents', 'dev.md'), [
    '---',
    'name: dev',
    'description: Developer',
    'size: small',
    'approval:',
    '  - Bash(rm:*)',
    '---',
    'You are a developer.',
  ].join('\n'));
  const cfgClaude = loadConfig(wsClaude.configPath);
  const storeClaude = openStore(wsClaude.root);
  const claudeLauncher = fakeLaunch({ answer: 'Done' });
  try {
    const code = await runAgent(cfgClaude, 'dev', 'Check repository', {
      store: storeClaude,
      launch: claudeLauncher,
      stdout: { write() {} },
      stderr: { write() {} },
    });
    assert.equal(code, 0);
    assert.deepEqual(claudeLauncher.calls[0].opts.approval, ['Bash(git push:*)', 'Bash(rm:*)']);
    const [run] = storeClaude.listRuns({ kind: 'agent' });
    const prompt = fs.readFileSync(path.join(run.log_dir, 'prompt.txt'), 'utf8');
    assert.ok(!prompt.includes('Required Approvals'), 'claude enforces approvals natively instead of via prompt instructions');
  } finally {
    storeClaude.close();
  }
});
