import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { findConfig, loadConfig, loadQuota, loadTiers, loadTracker } from '../src/config.js';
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
  assert.deepEqual(config.tracker, { type: 'local' });
  assert.equal(config.quota, null);
  assert.deepEqual(config.routines, []);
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

test('loadTracker accepts the local tracker without options', () => {
  assert.deepEqual(loadTracker({ type: 'local' }), { type: 'local' });
  assert.throws(() => loadTracker({ type: 'local', dir: 'x' }), /tracker local: unknown keys: dir/);
});

test('loadTracker validates file and command trackers', () => {
  assert.deepEqual(loadTracker({ type: 'file' }), { type: 'file', dir: 'reports' });
  assert.deepEqual(loadTracker({ type: 'command', command: ['python3', 'tools/t.py'] }),
    { type: 'command', command: ['python3', 'tools/t.py'], options: {}, timeout_seconds: 60 });
  assert.throws(() => loadTracker({ type: 'python' }), /'file' or 'command'/);
  assert.throws(() => loadTracker({ type: 'command', command: [] }), /nonempty list/);
  assert.throws(() => loadTracker({ type: 'command', command: ['x'], timeout_seconds: 0 }), /positive integer/);
  assert.throws(() => loadTracker({ type: 'file', url: 'x' }), /unknown keys/);
});

test('loadQuota accepts null or a command plugin', () => {
  assert.equal(loadQuota(null), null);
  assert.deepEqual(loadQuota({ command: ['tools/quota'] }), { command: ['tools/quota'], timeout_seconds: 30 });
  assert.throws(() => loadQuota({ path: 'x.py' }), /unknown keys/);
  assert.throws(() => loadQuota('x'), ConfigError);
});
