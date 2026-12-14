import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { main } from '../src/cli.js';
import { loadConfig } from '../src/config.js';
import { ConfigError } from '../src/errors.js';
import { renderPlist } from '../src/launchd.js';
import { loadPersona } from '../src/personas.js';
import { storePath } from '../src/store.js';
import { makeSyncExtension } from '../src/sync/index.js';
import { renderUnits } from '../src/units.js';
import { DEV_PERSONA, DUMMY_SKILL, RECURRING_TASK, TIERS, sink, tmpDir } from './helpers.js';

/** A workspace in base/ws (persona, skill, task prompt) and crewboss.json in base/conf. */
function split(config) {
  const base = tmpDir();
  const ws = path.join(base, 'ws');
  fs.mkdirSync(path.join(ws, 'agents/tasks'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'skills/dummy'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'skills/dummy/SKILL.md'), DUMMY_SKILL, 'utf8');
  fs.writeFileSync(path.join(ws, 'agents/dev.md'), DEV_PERSONA, 'utf8');
  fs.writeFileSync(path.join(ws, 'agents/tasks/a.md'), 'Audit', 'utf8');
  const confDir = path.join(base, 'conf');
  fs.mkdirSync(confDir);
  const configPath = path.join(confDir, 'crewboss.json');
  fs.writeFileSync(configPath, JSON.stringify({ tiers: TIERS, ...config(ws) }), 'utf8');
  return { base, ws, confDir, configPath };
}

test('without root, the root is the config folder (unchanged)', () => {
  const { confDir, configPath } = split(() => ({}));
  const config = loadConfig(configPath);
  assert.equal(config.root, confDir);
  assert.equal(config.personasDir, path.join(confDir, 'agents'));
  assert.equal(config.logsDir, path.join(confDir, 'logs/crewboss'));
});

test('a relative root resolves against the config folder', () => {
  const { ws, configPath } = split(() => ({ root: '../ws', tasks: [RECURRING_TASK], logs_dir: 'var/logs' }));
  const config = loadConfig(configPath);
  assert.equal(config.root, ws);
  assert.equal(config.path, configPath);
  assert.equal(config.personasDir, path.join(ws, 'agents'));
  assert.equal(config.logsDir, path.join(ws, 'var/logs'));
  assert.equal(config.tasks[0].prompt, 'agents/tasks/a.md');
});

test('an absolute root is used as is, and persona skills resolve against skills_dir', () => {
  const { ws, configPath } = split((dir) => ({ root: dir }));
  const config = loadConfig(configPath);
  assert.equal(config.root, ws);
  assert.equal(config.personasDir, path.join(ws, 'agents'));
  assert.equal(config.skillsDir, path.join(ws, 'skills'));
  const persona = loadPersona('dev', config.personasDir, config.root, { skillsDir: config.skillsDir });
  assert.deepEqual(persona.skills.map((s) => s.name), ['dummy']);
  assert.equal(persona.skills[0].path, path.join(ws, 'skills/dummy/SKILL.md'));
});

test('a missing root is a ConfigError naming the value and the resolved path', () => {
  const { base, configPath } = split(() => ({ root: '../nowhere' }));
  assert.throws(() => loadConfig(configPath), (err) => err instanceof ConfigError
    && err.message.includes('"../nowhere"') && err.message.includes(path.join(base, 'nowhere'))
    && /does not exist/.test(err.message));
});

test('a root that is a file, empty or not a string is a ConfigError', () => {
  const { ws, configPath } = split(() => ({ root: '../ws/agents/dev.md' }));
  assert.throws(() => loadConfig(configPath), (err) => err instanceof ConfigError
    && /is not a directory/.test(err.message) && err.message.includes(path.join(ws, 'agents/dev.md')));
  for (const root of ['', '  ', 3, null]) {
    fs.writeFileSync(configPath, JSON.stringify({ tiers: TIERS, root }));
    assert.throws(() => loadConfig(configPath), (err) => err instanceof ConfigError && /root must be a nonempty string/.test(err.message));
  }
});

test('task prompts must live inside the root, not the config folder', () => {
  const { confDir, configPath } = split(() => ({}));
  fs.writeFileSync(path.join(confDir, 'b.md'), 'Outside', 'utf8');
  fs.writeFileSync(configPath, JSON.stringify({ tiers: TIERS, root: '../ws', tasks: [{ ...RECURRING_TASK, prompt: '../conf/b.md' }] }));
  assert.throws(() => loadConfig(configPath), /prompt must be an existing file inside/);
});

test('the store, file sync, logs and the units resolve against the root', async () => {
  const { ws, confDir, configPath } = split(() => ({ root: '../ws', tasks: [RECURRING_TASK] }));
  const config = loadConfig(configPath);

  const code = await main(['--config', configPath, 'task', 'add', 'Something', '--project', 'demo'], {
    cwd: confDir, env: { USER: 'tester' }, stdout: sink(), stderr: sink(),
  });
  assert.equal(code, 0);
  assert.ok(fs.existsSync(storePath(ws)));
  assert.ok(!fs.existsSync(path.join(confDir, '.crewboss')));

  assert.equal(makeSyncExtension({ name: 'file', type: 'file', dir: 'reports' }, config.root).dir, path.join(ws, 'reports'));

  const { service } = renderUnits(config, { env: {} });
  assert.ok(service.includes(`WorkingDirectory=${ws}\n`));
  assert.ok(service.includes(path.join(ws, 'logs/crewboss/serve.log')));
  assert.ok(service.includes(configPath));
  const plist = renderPlist(config, { env: {} });
  assert.ok(plist.includes(`<key>WorkingDirectory</key><string>${ws}</string>`));
  assert.ok(plist.includes(`<string>${configPath}</string>`));
});
