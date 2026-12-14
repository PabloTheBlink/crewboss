import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';

import { main } from '../src/cli.js';
import { loadConfig } from '../src/config.js';
import { loadConfiguredPersona } from '../src/personas.js';
import { loadConfiguredSkill } from '../src/skills.js';
import { openStore } from '../src/store.js';
import { sink, tmpDir } from './helpers.js';

function modelSpawn(responses = {}) {
  const calls = [];
  const spawn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => { child.killed = true; };
    const response = responses[path.basename(cmd)] ?? {};
    if (!response.hang) setImmediate(() => {
      if (response.error) child.emit('error', new Error('spawn failed'));
      else {
        child.stdout.end(response.output ?? '');
        child.stderr.end();
        child.emit('close', response.code ?? 0);
      }
    });
    return child;
  };
  spawn.calls = calls;
  return spawn;
}

async function run(args, { found = [], responses = {}, env = {}, ...opts } = {}) {
  const stdout = sink();
  const stderr = sink();
  const spawn = opts.spawn ?? modelSpawn(responses);
  const code = await main(['init', ...args], {
    cwd: opts.cwd ?? tmpDir(),
    env: { HOME: opts.home ?? tmpDir(), PATH: '', USER: 'tester', ...env },
    stdin: opts.stdin,
    fs,
    which: (tool) => (found.includes(tool) ? `/fake/${tool}` : null),
    spawn,
    clock: opts.clock,
    codexConfigPath: opts.codexConfigPath,
    git: opts.git,
    addMod: opts.addMod,
    installService: opts.installService,
    stdout,
    stderr,
  });
  return { code, out: stdout.text(), err: stderr.text(), spawn };
}

test('init default run creates config, assistant/dev personas, remember skill, team, lead, owner user, and prints token once', async () => {
  const cwd = tmpDir();
  const result = await run([], { cwd, found: ['claude'] });
  assert.equal(result.code, 0, result.err);

  const rawConfig = JSON.parse(fs.readFileSync(path.join(cwd, 'crewboss.json'), 'utf8'));
  assert.deepEqual(rawConfig.tiers, {
    small: [{ tool: 'claude', model: 'haiku' }],
    medium: [{ tool: 'claude', model: 'sonnet' }],
    large: [{ tool: 'claude', model: 'opus', paid: true }],
  });
  assert.deepEqual(rawConfig.server, { host: '127.0.0.1', port: 4317, public_url: null });
  assert.equal(rawConfig.skills_dir, 'skills');
  assert.equal(result.spawn.calls.length, 0);

  // Generated config, personas, and starter skill all load cleanly.
  const config = loadConfig(path.join(cwd, 'crewboss.json'));
  const assistant = loadConfiguredPersona(config, 'assistant');
  assert.equal(assistant.size, 'medium');
  assert.deepEqual(assistant.skills.map((s) => s.name), ['remember']);
  const dev = loadConfiguredPersona(config, 'dev');
  assert.equal(dev.size, 'medium');
  const remember = loadConfiguredSkill(config, 'remember');
  assert.equal(remember.name, 'remember');
  assert.match(remember.body, /RULE:/);
  assert.match(remember.body, /PREFERENCE:/);

  // Team, lead member, and owner user are created in the store.
  const db = openStore(cwd);
  try {
    const team = db.getTeam('Assistant');
    assert.ok(team);
    assert.equal(team.lead.name, 'Assistant');
    assert.equal(team.lead.role, 'assistant');
    assert.ok(team.goal.length > 0);
    const members = db.listMembers({ teamId: team.id });
    assert.equal(members.length, 1);
    const users = db.listUsers();
    assert.equal(users.length, 1);
    assert.equal(users[0].name, 'tester');
    assert.equal(users[0].role, 'owner');

    // Token is printed once along with the panel login URL (?token=) and What now list.
    const tokenMatch = result.out.match(/Token \(shown once — save it now\): (\S+)/);
    assert.ok(tokenMatch, result.out);
    const token = tokenMatch[1];
    assert.equal(db.findUserByToken(token)?.name, 'tester');
    assert.ok(result.out.includes(`http://127.0.0.1:4317/?token=${encodeURIComponent(token)}`));
    assert.match(result.out, /What now:/);
    assert.match(result.out, /Talk to Assistant/);
    assert.match(result.out, /crewboss mod add/);
  } finally {
    db.close();
  }
});

test('init reads only the top-level Codex config model', async () => {
  const cwd = tmpDir();
  const config = path.join(cwd, 'codex.toml');
  fs.writeFileSync(config, 'model = "chosen-model" # selected\n[profiles.other]\nmodel = "ignored"\n');
  const result = await run([], { cwd, found: ['codex'], codexConfigPath: config });
  assert.equal(result.code, 0, result.err);
  const tiers = JSON.parse(fs.readFileSync(path.join(cwd, 'crewboss.json'))).tiers;
  assert.deepEqual(tiers.small, []);
  assert.deepEqual(tiers.medium, [{ tool: 'codex', model: 'chosen-model' }]);
  assert.deepEqual(tiers.large, [{ tool: 'codex', model: 'chosen-model' }]);
});

test('init reports Codex without a configured model and uses another CLI', async () => {
  const cwd = tmpDir();
  const config = path.join(cwd, 'codex.toml');
  fs.writeFileSync(config, '[profiles.other]\nmodel = "nested-only"\n');
  const result = await run([], { cwd, found: ['codex', 'claude'], codexConfigPath: config });
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /found codex but no model configured; add it to crewboss.json by hand/);
  assert.ok(!JSON.stringify(JSON.parse(fs.readFileSync(path.join(cwd, 'crewboss.json')))).includes('codex'));
});

test('init with only an unconfigured Codex writes nothing', async () => {
  const cwd = tmpDir();
  const result = await run([], { cwd, found: ['codex'] });
  assert.equal(result.code, 1);
  assert.match(result.err, /found codex but no model configured/);
  assert.deepEqual(fs.readdirSync(cwd), []);
});

test('init marks listed opencode models paid and orders agy before opencode', async () => {
  const cwd = tmpDir();
  const result = await run([], {
    cwd, found: ['opencode', 'agy'],
    responses: { opencode: { output: 'Models:\nprovider/first\nprovider/second\n' }, agy: { output: 'available models:\n- agy-first\n- agy-second\n' } },
  });
  assert.equal(result.code, 0, result.err);
  const { tiers } = JSON.parse(fs.readFileSync(path.join(cwd, 'crewboss.json')));
  assert.deepEqual(tiers.small, [{ tool: 'agy', model: 'agy-first' }, { tool: 'opencode', model: 'provider/first', paid: true }]);
  assert.deepEqual(tiers.medium, tiers.small);
  assert.deepEqual(result.spawn.calls.map(({ cmd, args, opts }) => [cmd, args, opts.shell, opts.stdio]), [
    ['/fake/opencode', ['models'], false, ['ignore', 'pipe', 'pipe']],
    ['/fake/agy', ['models'], false, ['ignore', 'pipe', 'pipe']],
  ]);
});

test('init prefers a free opencode model and places it first in small', async () => {
  const cwd = tmpDir();
  const result = await run([], { cwd, found: ['claude', 'opencode', 'agy'], responses: {
    opencode: { output: 'provider/paid\nprovider/free-free\n' }, agy: { output: 'agy-model\n' },
  } });
  assert.equal(result.code, 0, result.err);
  const { tiers } = JSON.parse(fs.readFileSync(path.join(cwd, 'crewboss.json')));
  assert.deepEqual(tiers.small, [
    { tool: 'opencode', model: 'provider/free-free' }, { tool: 'claude', model: 'haiku' }, { tool: 'agy', model: 'agy-model' },
  ]);
  assert.deepEqual(tiers.medium.map((candidate) => candidate.tool), ['claude', 'agy', 'opencode']);
});

test('init orders subscription CLIs before agy and paid opencode in each tier', async () => {
  const cwd = tmpDir();
  const codexConfigPath = path.join(cwd, 'codex.toml');
  fs.writeFileSync(codexConfigPath, 'model = "selected"\n');
  const result = await run([], { cwd, found: ['claude', 'codex', 'agy', 'opencode'], codexConfigPath,
    responses: { agy: { output: 'agy-model\n' }, opencode: { output: 'provider/paid\n' } } });
  assert.equal(result.code, 0, result.err);
  const { tiers } = JSON.parse(fs.readFileSync(path.join(cwd, 'crewboss.json')));
  assert.deepEqual(tiers.small.map((candidate) => candidate.tool), ['claude', 'agy', 'opencode']);
  assert.deepEqual(tiers.medium.map((candidate) => candidate.tool), ['claude', 'codex', 'agy', 'opencode']);
  assert.deepEqual(tiers.large.map((candidate) => candidate.tool), ['claude', 'codex']);
  assert.equal(tiers.medium.at(-1).paid, true);
});

test('init ignores empty, failed, or timed-out model lists from opencode and agy', async () => {
  const cwd = tmpDir();
  const spawn = modelSpawn({ opencode: { output: 'invalid-model', code: 1 }, agy: { hang: true } });
  const clock = { setTimeout: (fn) => setImmediate(fn), clearTimeout: (id) => clearImmediate(id) };
  const result = await run([], { cwd, found: ['claude', 'opencode', 'agy'], spawn, clock });
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /found opencode but no model configured/);
  assert.match(result.out, /found agy but no model configured/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(cwd, 'crewboss.json'))).tiers.small.length, 1);
});

test('init with no usable tool writes nothing and lists install links', async () => {
  const cwd = tmpDir();
  const result = await run([], { cwd });
  assert.equal(result.code, 1);
  assert.deepEqual(fs.readdirSync(cwd), []);
  for (const tool of ['claude', 'codex', 'opencode', 'agy']) assert.match(result.err, new RegExp(`${tool} \\(https://`));
});

test('init refuses to overwrite an existing config without --force and --force preserves existing store data', async () => {
  const cwd = tmpDir();
  fs.writeFileSync(path.join(cwd, 'crewboss.json'), 'old config');
  const refused = await run([], { cwd, found: ['claude'] });
  assert.equal(refused.code, 1);
  assert.match(refused.err, /already exists:.*crewboss\.json; use --force to overwrite/);
  assert.equal(fs.readFileSync(path.join(cwd, 'crewboss.json'), 'utf8'), 'old config');
  assert.ok(!fs.existsSync(path.join(cwd, '.gitignore')));

  // Seed existing store data (a team and a memory note) before running --force.
  const preDb = openStore(cwd);
  preDb.createTeam({ name: 'ExistingTeam', goal: 'Stay intact' });
  preDb.addMemory({ scope: 'global', text: 'RULE: keep existing data' });
  preDb.close();

  const forced = await run(['--force'], { cwd, found: ['claude'] });
  assert.equal(forced.code, 0, forced.err);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(cwd, 'crewboss.json')))), ['tiers', 'server', 'skills_dir']);
  assert.match(fs.readFileSync(path.join(cwd, 'agents/dev.md'), 'utf8'), /You are a careful developer/);
  assert.match(fs.readFileSync(path.join(cwd, 'agents/assistant.md'), 'utf8'), /general personal assistant/);

  const postDb = openStore(cwd);
  try {
    assert.ok(postDb.getTeam('ExistingTeam'));
    assert.ok(postDb.getTeam('Assistant'));
    assert.ok(postDb.listMemory({ scopes: ['global'] }).some((n) => n.text === 'RULE: keep existing data'));
  } finally {
    postDb.close();
  }
});

test('init skips creating an owner user when users already exist', async () => {
  const cwd = tmpDir();
  const db = openStore(cwd);
  db.createUser({ name: 'existing-owner', role: 'owner' });
  db.close();

  const result = await run(['--user', 'new-owner'], { cwd, found: ['claude'] });
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /Users: skipped \(1 existing user\(s\) kept\)/);
  assert.doesNotMatch(result.out, /Token \(shown once/);
  assert.doesNotMatch(result.out, /\?token=/);

  const checkDb = openStore(cwd);
  try {
    assert.deepEqual(checkDb.listUsers().map((u) => u.name), ['existing-owner']);
  } finally {
    checkDb.close();
  }
});

test('init --channel runs mod_add confirmed, activates its channels, and prints identity-add plus README env vars', async () => {
  const cwd = tmpDir();
  const sha = 'c'.repeat(40);
  const gitCalls = [];
  const git = async (args) => {
    gitCalls.push(args);
    if (args[0] === 'clone') {
      const dest = args.at(-1);
      fs.mkdirSync(dest, { recursive: true });
      fs.writeFileSync(path.join(dest, 'bot.mjs'), '// channel script\n', 'utf8');
      fs.writeFileSync(path.join(dest, 'crewboss-mod.json'), JSON.stringify({
        name: 'bridge',
        description: 'Sample chat bridge',
        channels: [{ name: 'main', description: 'Main chat', command: ['node', './bot.mjs'] }],
      }), 'utf8');
      fs.writeFileSync(path.join(dest, 'README.md'), [
        '# Bridge Channel',
        'Set `BRIDGE_BOT_TOKEN` and `BRIDGE_WEBHOOK_SECRET` before running.',
        'Optional: `export BRIDGE_MODE=poll`.',
      ].join('\n'), 'utf8');
      return '';
    }
    if (args[0] === 'rev-parse') return sha;
    if (args[0] === 'checkout') return '';
    throw new Error(`unexpected git ${args.join(' ')}`);
  };

  const result = await run(['--user', 'alice', '--channel', 'https://example.com/bridge.git'], {
    cwd, found: ['claude'], git,
  });
  assert.equal(result.code, 0, result.err);
  assert.equal(gitCalls[0][0], 'clone');
  assert.equal(gitCalls[0][2], 'https://example.com/bridge.git');

  const raw = JSON.parse(fs.readFileSync(path.join(cwd, 'crewboss.json'), 'utf8'));
  assert.deepEqual(raw.mods.bridge, {
    source: 'https://example.com/bridge.git',
    commit: sha,
    channels: ['main'],
  });
  const cfg = loadConfig(path.join(cwd, 'crewboss.json'));
  assert.equal(cfg.channels.length, 1);
  assert.equal(cfg.channels[0].name, 'bridge-main');

  assert.match(result.out, /crewboss user identity-add alice bridge-main:<id>/);
  assert.match(result.out, /BRIDGE_BOT_TOKEN/);
  assert.match(result.out, /BRIDGE_WEBHOOK_SECRET/);
  assert.match(result.out, /BRIDGE_MODE/);
});

test('init --channel also supports an injected addMod function', async () => {
  const cwd = tmpDir();
  const addModCalls = [];
  const addMod = async (config, input) => {
    addModCalls.push({ configPath: config.path, input });
    return {
      status: 'installed',
      name: 'relay',
      source: input.source,
      commit: 'd'.repeat(40),
      channels: [{ name: 'chat', command: ['node', 'chat.mjs'] }],
    };
  };
  const result = await run(['--user', 'bob', '--channel', 'github:org/relay', '--json'], {
    cwd, found: ['claude'], addMod,
  });
  assert.equal(result.code, 0, result.err);
  assert.equal(addModCalls.length, 1);
  assert.deepEqual(addModCalls[0].input, { source: 'github:org/relay', confirm: true });
  const data = JSON.parse(result.out);
  assert.deepEqual(data.channel.channels, ['relay-chat']);
  assert.deepEqual(data.channel.identity_commands, ['crewboss user identity-add bob relay-chat:<id>']);
});

test('init --install invokes the service installer at the end', async () => {
  const cwd = tmpDir();
  const installCalls = [];
  const installService = (config, opts) => {
    installCalls.push({ configPath: config.path, opts });
    return { scheduler: 'systemd', installed: ['serve'], removed: [] };
  };
  const result = await run(['--install'], { cwd, found: ['claude'], installService });
  assert.equal(result.code, 0, result.err);
  assert.equal(installCalls.length, 1);
  assert.equal(installCalls[0].configPath, path.join(cwd, 'crewboss.json'));
  assert.match(result.out, /installed crewboss-serve \(systemd\)/);
  assert.match(result.out, /Open the panel:/);
});

test('init --json prints a machine-readable summary with team, user, panel_url, channel, and service', async () => {
  const cwd = tmpDir();
  fs.writeFileSync(path.join(cwd, '.gitignore'), '.crewboss/\nlogs/crewboss/\n');
  const result = await run(['--team', 'Personal', '--goal', 'Stay organized', '--user', 'sam', '--json'], {
    cwd, found: ['claude'],
  });
  assert.equal(result.code, 0, result.err);
  assert.equal(result.err, '');
  const data = JSON.parse(result.out);
  assert.equal(data.root, cwd);
  assert.deepEqual(data.written, ['crewboss.json', 'agents/assistant.md', 'agents/dev.md', 'skills/remember/SKILL.md']);
  assert.deepEqual(data.skipped, ['.gitignore']);
  assert.deepEqual(data.tools, [{ tool: 'claude', model: 'haiku / sonnet / opus' }]);
  assert.equal(data.team.name, 'Personal');
  assert.equal(data.team.lead, 'Personal');
  assert.equal(data.team.role, 'assistant');
  assert.equal(data.team.goal, 'Stay organized');
  assert.equal(data.team.created, true);
  assert.equal(data.user.name, 'sam');
  assert.equal(data.user.role, 'owner');
  assert.equal(data.user.created, true);
  assert.ok(typeof data.user.token === 'string' && data.user.token.length >= 32);
  assert.equal(data.panel_url, 'http://127.0.0.1:4317');
  assert.equal(data.user.login_url, `http://127.0.0.1:4317/?token=${encodeURIComponent(data.user.token)}`);
  assert.equal(data.channel, null);
  assert.equal(data.service, null);
});

test('init --interactive reads TTY answers for team, goal, user, channel, and install, and refuses non-TTY', async () => {
  const nonTtyDir = tmpDir();
  const nonTty = await run(['--interactive'], { cwd: nonTtyDir, found: ['claude'], stdin: Object.assign(new PassThrough(), { isTTY: false }) });
  assert.equal(nonTty.code, 1);
  assert.match(nonTty.err, /--interactive requires a TTY/);

  const cwd = tmpDir();
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.end('My Assistant\nManage my schedule\nclaire\n\ny\n');
  let installed = false;
  const installService = () => {
    installed = true;
    return { scheduler: 'systemd', installed: ['serve'], removed: [] };
  };

  const result = await run(['--interactive', '--json'], { cwd, found: ['claude'], stdin, installService });
  assert.equal(result.code, 0, result.err);
  assert.match(result.err, /Team name \[Assistant\]:/);
  assert.match(result.err, /Owner user name \[tester\]:/);
  assert.match(result.err, /Install background service\? \[y\/N\]:/);
  assert.equal(installed, true);

  const data = JSON.parse(result.out);
  assert.equal(data.team.name, 'My Assistant');
  assert.equal(data.team.goal, 'Manage my schedule');
  assert.equal(data.user.name, 'claire');
  assert.equal(data.channel, null);
  assert.equal(data.service.scheduler, 'systemd');
});

test('init creates .gitignore, appends only missing lines, and supports --dir', async () => {
  const cwd = tmpDir();
  const result = await run(['--dir', 'new/workspace'], { cwd, found: ['claude'] });
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(fs.readdirSync(cwd), ['new']);
  const ws = path.join(cwd, 'new/workspace');
  assert.equal(fs.readFileSync(path.join(ws, '.gitignore'), 'utf8'), '.crewboss/\nlogs/crewboss/\n');
  fs.writeFileSync(path.join(ws, '.gitignore'), 'node_modules/\n.crewboss/');
  assert.equal((await run(['--dir', 'new/workspace', '--force'], { cwd, found: ['claude'] })).code, 0);
  assert.equal(fs.readFileSync(path.join(ws, '.gitignore'), 'utf8'), 'node_modules/\n.crewboss/\nlogs/crewboss/\n');
});

test('init creates logs_dir so every non-service doctor check passes immediately', async () => {
  const cwd = tmpDir();
  const unitDir = tmpDir();
  const result = await run([], { cwd, found: ['claude'] });
  assert.equal(result.code, 0, result.err);
  assert.ok(fs.statSync(path.join(cwd, 'logs/crewboss')).isDirectory());
  assert.match(result.out, /1\. Run `crewboss serve` \(or `crewboss install`\)/);

  const stdout = sink();
  const stderr = sink();
  const doctorCode = await main(['doctor', '--json'], {
    cwd,
    env: { PATH: '', USER: 'tester' },
    stdout,
    stderr,
    which: async (tool) => (tool === 'claude' ? '/fake/claude' : null),
    platform: 'linux',
    unitDir,
  });
  assert.equal(doctorCode, 1, 'service and serve checks fail until install/serve runs');
  const report = JSON.parse(stdout.text());
  const byName = Object.fromEntries(report.checks.map((c) => [c.check, c]));
  for (const name of ['config', 'runners', 'mods', 'skills', 'store_integrity', 'schema_version', 'logs_dir']) {
    assert.equal(byName[name]?.ok, true, `expected ${name} ok: ${JSON.stringify(byName[name])}`);
  }
  assert.equal(byName.service.ok, false);
  assert.equal(byName.serve.ok, false);
});
