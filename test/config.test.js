import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { findConfig, loadConfig, loadQuota, loadSync, loadTiers } from '../src/config.js';
import { ConfigError } from '../src/errors.js';
import { TIERS, makeWorkspace, tmpDir } from './helpers.js';

test('findConfig prefers --config over CREWBOSS_CONFIG and ./crewboss.json', () => {
  const { root, configPath } = makeWorkspace();
  const other = path.join(root, 'other.json');
  fs.writeFileSync(other, '{}');
  assert.equal(findConfig({ cliPath: 'other.json', env: { CREWBOSS_CONFIG: configPath }, cwd: root }), other);
});

test('findConfig falls back to CREWBOSS_CONFIG, then ./crewboss.json', () => {
  const { root, configPath } = makeWorkspace();
  const elsewhere = tmpDir();
  assert.equal(findConfig({ env: { CREWBOSS_CONFIG: configPath }, cwd: elsewhere }), configPath);
  assert.equal(findConfig({ env: {}, cwd: root }), configPath);
});

test('findConfig reports a missing config file', () => {
  const dir = tmpDir();
  assert.throws(() => findConfig({ env: {}, cwd: dir }), (err) => err instanceof ConfigError && /config file not found/.test(err.message));
});

test('loadConfig resolves relative paths against the config folder and applies defaults', () => {
  const { root, configPath } = makeWorkspace({ logs_dir: 'var/logs' });
  const config = loadConfig(configPath);
  assert.equal(config.root, root);
  assert.equal(config.personasDir, path.join(root, 'agents'));
  assert.equal(config.logsDir, path.join(root, 'var/logs'));
  assert.equal(config.preamble, '');
  assert.equal(config.unitPrefix, 'crewboss-');
  assert.deepEqual(config.sync, []);
  assert.equal(config.quota, null);
  assert.deepEqual(config.tasks, []);
});

test('loadConfig rejects unknown keys, invalid JSON and a missing tiers block', () => {
  const { configPath } = makeWorkspace({ surprise: 1 });
  assert.throws(() => loadConfig(configPath), /unknown config keys: surprise/);
  fs.writeFileSync(configPath, '{oops');
  assert.throws(() => loadConfig(configPath), /not valid JSON/);
  fs.writeFileSync(configPath, '{}');
  assert.throws(() => loadConfig(configPath), /config needs tiers/);
  fs.writeFileSync(configPath, JSON.stringify({ tiers: TIERS, unit_prefix: 'a b' }));
  assert.throws(() => loadConfig(configPath), /unit_prefix/);
});

test('loadConfig accepts a missing UI directory for non-serve commands', () => {
  const { root, configPath } = makeWorkspace();
  const original = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  fs.writeFileSync(configPath, JSON.stringify({ ...original, ui: 'missing-ui' }));
  assert.equal(loadConfig(configPath).uiPath, path.join(root, 'missing-ui'));
});

test('loadConfig rejects empty and non-string UI paths', () => {
  const { configPath } = makeWorkspace();
  const original = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  for (const ui of ['', '  ', null, 7]) {
    fs.writeFileSync(configPath, JSON.stringify({ ...original, ui }));
    assert.throws(() => loadConfig(configPath), (err) => err instanceof ConfigError && /ui must be a nonempty directory path/.test(err.message));
  }
});

test('ui config resolves relative to root and accepts an absolute directory', () => {
  const { root, configPath } = makeWorkspace();
  const workspace = path.join(root, 'workspace');
  const ui = path.join(workspace, 'office');
  fs.mkdirSync(ui, { recursive: true });
  fs.writeFileSync(path.join(ui, 'index.html'), 'office');
  const original = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  fs.writeFileSync(configPath, JSON.stringify({ ...original, root: 'workspace', ui: 'office' }));
  assert.equal(loadConfig(configPath).uiPath, ui);
  fs.writeFileSync(configPath, JSON.stringify({ ...original, root: 'workspace', ui }));
  assert.equal(loadConfig(configPath).uiPath, ui);
});

test('loadTiers accepts valid tiers and defaults paid to false', () => {
  const tiers = loadTiers(TIERS);
  assert.deepEqual(Object.keys(tiers), ['small', 'medium', 'large']);
  assert.equal(tiers.small[0].paid, false);
  assert.equal(tiers.large[0].paid, true);
  assert.equal(tiers.medium[1].effort, 'high');
});

test('loadTiers accepts an optional boolean network field', () => {
  const tiers = loadTiers({ ...TIERS, small: [
    { tool: 'codex', model: 'gpt-sol', network: true },
    { tool: 'codex', model: 'gpt-sol', network: false },
    { tool: 'codex', model: 'gpt-sol' },
  ] });
  assert.deepEqual(tiers.small.map((candidate) => candidate.network), [true, false, undefined]);
});

test('loadTiers rejects a non-boolean network field', () => {
  for (const network of ['true', 1, null]) {
    assert.throws(() => loadTiers({ ...TIERS, small: [{ tool: 'codex', model: 'gpt-sol', network }] }),
      /tier 'small': network must be a boolean/);
  }
});

test('loadTiers rejects a non-object root and missing tiers', () => {
  assert.throws(() => loadTiers([]), ConfigError);
  assert.throws(() => loadTiers({ small: [] }), /exactly/);
});

test('loadTiers rejects invalid candidate fields', () => {
  const bad = (candidate) => () => loadTiers({ ...TIERS, small: [candidate] });
  assert.throws(bad({ tool: 'bad', model: 'm' }), /invalid tool/);
  assert.throws(bad({ tool: 'claude', model: 'm', paid: 'no' }), /paid must be a boolean/);
  assert.throws(bad({ tool: 'claude', model: 'm', effort: 'extreme' }), /invalid effort/);
  assert.throws(bad({ tool: 'claude', model: 'a\nb' }), /invalid model/);
  assert.throws(bad({ tool: 'claude', model: 'm', extra: 1 }), /unknown keys/);
});

test('loadSync defaults to empty list and validates file and command extensions', () => {
  assert.deepEqual(loadSync(undefined), []);
  assert.deepEqual(loadSync([]), []);
  assert.deepEqual(loadSync([{ type: 'file' }]), [{ name: 'file', type: 'file', dir: 'reports' }]);
  assert.deepEqual(loadSync([
    { name: 'mirror', type: 'file', dir: 'out' },
    { name: 'remote', type: 'command', command: ['python3', 'tools/sync.py'] },
  ]), [
    { name: 'mirror', type: 'file', dir: 'out' },
    { name: 'remote', type: 'command', command: ['python3', 'tools/sync.py'], options: {}, timeout_seconds: 60 },
  ]);
  assert.throws(() => loadSync({ type: 'file' }), /sync must be a list/);
  assert.throws(() => loadSync(['bad']), /each sync entry must be an object/);
  assert.throws(() => loadSync([{ type: 'local' }]), /sync type must be 'file' or 'command'/);
  assert.throws(() => loadSync([{ type: 'file' }, { type: 'file' }]), /duplicate sync extension name: file/);
  assert.throws(() => loadSync([{ name: 'Bad Name', type: 'file' }]), /invalid name/);
  assert.throws(() => loadSync([{ type: 'command', command: [] }]), /nonempty list/);
  assert.throws(() => loadSync([{ type: 'command', command: ['x'], timeout_seconds: 0 }]), /positive integer/);
  assert.throws(() => loadSync([{ type: 'command', command: ['x'], options: [] }]), /options must be an object/);
  assert.throws(() => loadSync([{ type: 'file', url: 'x' }]), /unknown keys/);
  assert.throws(() => loadSync([{ type: 'file', dir: '  ' }]), /dir must be a nonempty string/);
});

test('loadConfig rejects legacy tracker key', () => {
  const { configPath } = makeWorkspace({ tracker: { type: 'local' } });
  assert.throws(() => loadConfig(configPath), /unknown config keys: tracker/);
});

test('loadQuota accepts null or a command plugin', () => {
  assert.equal(loadQuota(null), null);
  assert.deepEqual(loadQuota({ command: ['tools/quota'] }), { command: ['tools/quota'], timeout_seconds: 30 });
  assert.throws(() => loadQuota({ path: 'x.py' }), /unknown keys/);
  assert.throws(() => loadQuota('x'), ConfigError);
});

test('server config applies defaults and validates every field and unknown keys', () => {
  const { configPath } = makeWorkspace();
  const original = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.deepEqual(loadConfig(configPath).server, { host: '127.0.0.1', port: 4317, public_url: null });
  fs.writeFileSync(configPath, JSON.stringify({ ...original, server: { host: 'localhost', port: 0, public_url: 'https://example.test' } }));
  assert.deepEqual(loadConfig(configPath).server, { host: 'localhost', port: 0, public_url: 'https://example.test' });
  for (const value of [null, [], { port: '4317' }, { port: 65536 }, { host: '' },
    { public_url: ['https://example.test'] }, { public_url: 'ftp://example.test' }, { public_url: 'https://example.test/path' },
    { host: '0.0.0.0' }, { extra: true }]) {
    fs.writeFileSync(configPath, JSON.stringify({ ...original, server: value }));
    assert.throws(() => loadConfig(configPath), ConfigError, JSON.stringify(value));
  }
});
