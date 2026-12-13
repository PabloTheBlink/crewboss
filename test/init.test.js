import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';

import { main } from '../src/cli.js';
import { loadConfig } from '../src/config.js';
import { loadPersona } from '../src/personas.js';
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

async function run(args, { found = [], responses = {}, ...opts } = {}) {
  const stdout = sink();
  const stderr = sink();
  const spawn = opts.spawn ?? modelSpawn(responses);
  const code = await main(['init', ...args], {
    cwd: opts.cwd ?? tmpDir(), env: { HOME: opts.home ?? tmpDir(), PATH: '' },
    fs, which: (tool) => found.includes(tool) ? `/fake/${tool}` : null,
    spawn, clock: opts.clock, codexConfigPath: opts.codexConfigPath,
    stdout, stderr,
  });
  return { code, out: stdout.text(), err: stderr.text(), spawn };
}

test('init detects Claude only and generates its three model tiers', async () => {
  const cwd = tmpDir();
  const result = await run([], { cwd, found: ['claude'] });
  assert.equal(result.code, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(cwd, 'crewboss.json'))).tiers, {
    small: [{ tool: 'claude', model: 'haiku' }],
    medium: [{ tool: 'claude', model: 'sonnet' }],
    large: [{ tool: 'claude', model: 'opus', paid: true }],
  });
  assert.equal(result.spawn.calls.length, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(cwd, 'crewboss.json'))).server,
    { host: '127.0.0.1', port: 4317, public_url: null });
  assert.match(result.out, /crewboss agent dev "\.\.\." --dry-run/);
});

test('init reads only the top-level Codex config model', async () => {
  const cwd = tmpDir();
  const config = path.join(cwd, 'codex.toml');
  fs.writeFileSync(config, 'model = "chosen-model" # selected\n[profiles.other]\nmodel = "ignored"\n');
  const result = await run([], { cwd, found: ['codex'], codexConfigPath: config });
  assert.equal(result.code, 0);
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
  assert.equal(result.code, 0);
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
  assert.equal(result.code, 0);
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
  assert.equal(result.code, 0);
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
  assert.equal(result.code, 0);
  const { tiers } = JSON.parse(fs.readFileSync(path.join(cwd, 'crewboss.json')));
  assert.deepEqual(tiers.small.map((candidate) => candidate.tool), ['claude', 'agy', 'opencode']);
  assert.deepEqual(tiers.medium.map((candidate) => candidate.tool), ['claude', 'codex', 'agy', 'opencode']);
  assert.deepEqual(tiers.large.map((candidate) => candidate.tool), ['claude', 'codex']);
  assert.equal(tiers.medium.at(-1).paid, true);
});

test('init ignores empty model lists from opencode and agy', async () => {
  const cwd = tmpDir();
  const result = await run([], { cwd, found: ['claude', 'opencode', 'agy'], responses: { opencode: { output: 'Models:\n' }, agy: { output: '' } } });
  assert.equal(result.code, 0);
  assert.match(result.out, /found opencode but no model configured/);
  assert.match(result.out, /found agy but no model configured/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(cwd, 'crewboss.json'))).tiers.small.length, 1);
});

test('init ignores failed or timed-out models commands', async () => {
  const cwd = tmpDir();
  const spawn = modelSpawn({ opencode: { output: 'invalid-model', code: 1 }, agy: { hang: true } });
  const clock = { setTimeout: (fn) => setImmediate(fn), clearTimeout: (id) => clearImmediate(id) };
  const result = await run([], { cwd, found: ['claude', 'opencode', 'agy'], spawn, clock });
  assert.equal(result.code, 0);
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

test('init existing targets without force names every conflict and writes nothing', async () => {
  const cwd = tmpDir();
  fs.mkdirSync(path.join(cwd, 'agents'));
  fs.writeFileSync(path.join(cwd, 'crewboss.json'), 'old config');
  fs.writeFileSync(path.join(cwd, 'agents/dev.md'), 'old persona');
  const result = await run([], { cwd, found: ['claude'] });
  assert.equal(result.code, 1);
  assert.match(result.err, /crewboss\.json.*agents\/dev\.md/);
  assert.equal(fs.readFileSync(path.join(cwd, 'crewboss.json'), 'utf8'), 'old config');
  assert.equal(fs.readFileSync(path.join(cwd, 'agents/dev.md'), 'utf8'), 'old persona');
  assert.ok(!fs.existsSync(path.join(cwd, '.gitignore')));
});

test('init --force overwrites both generated files', async () => {
  const cwd = tmpDir();
  fs.mkdirSync(path.join(cwd, 'agents'));
  fs.writeFileSync(path.join(cwd, 'crewboss.json'), 'old config');
  fs.writeFileSync(path.join(cwd, 'agents/dev.md'), 'old persona');
  const result = await run(['--force'], { cwd, found: ['claude'] });
  assert.equal(result.code, 0);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(cwd, 'crewboss.json')))), ['tiers', 'server']);
  assert.match(fs.readFileSync(path.join(cwd, 'agents/dev.md'), 'utf8'), /You are a careful developer/);
});

test('init creates .gitignore and appends only missing lines', async () => {
  const cwd = tmpDir();
  assert.equal((await run([], { cwd, found: ['claude'] })).code, 0);
  assert.equal(fs.readFileSync(path.join(cwd, '.gitignore'), 'utf8'), '.crewboss/\nlogs/crewboss/\n');
  fs.writeFileSync(path.join(cwd, '.gitignore'), 'node_modules/\n.crewboss/');
  assert.equal((await run(['--force'], { cwd, found: ['claude'] })).code, 0);
  assert.equal(fs.readFileSync(path.join(cwd, '.gitignore'), 'utf8'), 'node_modules/\n.crewboss/\nlogs/crewboss/\n');
  assert.equal((await run(['--force'], { cwd, found: ['claude'] })).code, 0);
  assert.equal(fs.readFileSync(path.join(cwd, '.gitignore'), 'utf8'), 'node_modules/\n.crewboss/\nlogs/crewboss/\n');
});

test('init generated config and persona load successfully', async () => {
  const cwd = tmpDir();
  assert.equal((await run([], { cwd, found: ['claude'] })).code, 0);
  const config = loadConfig(path.join(cwd, 'crewboss.json'));
  assert.equal(loadPersona('dev', config.personasDir, config.root).size, 'medium');
});

test('init --json has written, skipped, tools and tiers', async () => {
  const cwd = tmpDir();
  fs.writeFileSync(path.join(cwd, '.gitignore'), '.crewboss/\nlogs/crewboss/\n');
  const result = await run(['--json'], { cwd, found: ['claude'] });
  assert.equal(result.code, 0);
  const data = JSON.parse(result.out);
  assert.deepEqual(Object.keys(data), ['written', 'skipped', 'tools', 'tiers']);
  assert.deepEqual(data.written, ['crewboss.json', 'agents/dev.md']);
  assert.deepEqual(data.skipped, ['.gitignore']);
  assert.deepEqual(data.tools, [{ tool: 'claude', model: 'haiku / sonnet / opus' }]);
  assert.equal(result.err, '');
});

test('init --dir creates the chosen workspace without writing in cwd', async () => {
  const cwd = tmpDir();
  const result = await run(['--dir', 'new/workspace'], { cwd, found: ['claude'] });
  assert.equal(result.code, 0);
  assert.deepEqual(fs.readdirSync(cwd), ['new']);
  assert.ok(fs.existsSync(path.join(cwd, 'new/workspace/crewboss.json')));
});
