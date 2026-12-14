import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';

import { runAgent } from '../src/agent.js';
import { loadConfig } from '../src/config.js';
import { startMcpServer } from '../src/mcp.js';
import { buildPrompt, listConfiguredPersonas, loadConfiguredPersona } from '../src/personas.js';
import { buildTaskPrompt } from '../src/prompts.js';
import { syncConfigTasks } from '../src/recurring.js';
import { runRecurringTask } from '../src/round.js';
import { openStore } from '../src/store.js';
import { manageUnits } from '../src/units.js';
import { RECURRING_TASK, answerWith, fakeLaunch, makeWorkspace, sink, tmpDir } from './helpers.js';

function fixture(configMods = { alpha: { tasks: ['audit'] } }) {
  const ws = makeWorkspace({ mods: configMods });
  const modDir = path.join(ws.root, '.crewboss/mods/alpha');
  fs.mkdirSync(path.join(modDir, 'agents'), { recursive: true });
  fs.mkdirSync(path.join(modDir, 'skills/guide'), { recursive: true });
  fs.mkdirSync(path.join(modDir, 'web'), { recursive: true });
  fs.writeFileSync(path.join(modDir, 'web/index.html'), '<h1>Mod office</h1>');
  fs.writeFileSync(path.join(modDir, 'prompt.md'), 'Mod prompt');
  fs.writeFileSync(path.join(modDir, 'skills/guide/SKILL.md'), '---\nname: guide\ndescription: Mod skill description.\n---\nMod skill body');
  fs.writeFileSync(path.join(modDir, 'agents/dev.md'), '---\nname: dev\nsize: small\nskills: [guide]\ndir: work\n---\nMod dev');
  fs.mkdirSync(path.join(ws.root, 'work'));
  const manifest = { name: 'alpha', description: 'Example', personas: 'agents', skills: 'skills', tasks: [{ ...RECURRING_TASK, prompt: 'prompt.md' }], ui: 'web' };
  const saveManifest = (value = manifest) => fs.writeFileSync(path.join(modDir, 'crewboss-mod.json'), JSON.stringify(value));
  const saveConfig = (changes) => {
    const data = JSON.parse(fs.readFileSync(ws.configPath, 'utf8'));
    fs.writeFileSync(ws.configPath, JSON.stringify({ ...data, ...changes }));
  };
  saveManifest();
  return { ...ws, modDir, manifest, saveManifest, saveConfig };
}

test('mod services validate names, keys, commands and containment', () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.modDir, 'listen.mjs'), '');
  const service = { name: 'listen', description: 'Listen for events', command: ['node', './listen.mjs'] };
  f.saveManifest({ ...f.manifest, services: [service] });
  assert.deepEqual(loadConfig(f.configPath).mods.alpha.services[0].command, ['node', path.join(f.modDir, 'listen.mjs')]);
  for (const services of [[{ ...service, name: 'Bad' }], [service, service], [{ ...service, extra: true }],
    [{ ...service, command: [] }], [{ ...service, command: ['./../../../outside.mjs'] }]]) {
    f.saveManifest({ ...f.manifest, services });
    assert.throws(() => loadConfig(f.configPath), /service|command/);
  }
  f.saveManifest({ ...f.manifest, services: null });
  assert.throws(() => loadConfig(f.configPath), /services must be a list/);
  fs.writeFileSync(path.join(f.root, 'outside.mjs'), '');
  fs.symlinkSync(path.join(f.root, 'outside.mjs'), path.join(f.modDir, 'escape.mjs'));
  f.saveManifest({ ...f.manifest, services: [{ ...service, command: ['./escape.mjs'] }] });
  assert.throws(() => loadConfig(f.configPath), /inside/);
});

test('mod services activate only by selection and reject unknown names', () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.modDir, 'listen.mjs'), '');
  f.saveManifest({ ...f.manifest, services: [{ name: 'listen', command: ['node', './listen.mjs'] }] });
  const inactive = loadConfig(f.configPath);
  assert.deepEqual(inactive.services, []);
  const unitDir = tmpDir();
  manageUnits(inactive, { unitDir, systemctl: () => 0, env: { PATH: '/bin', HOME: '/tmp' }, nodeCommand: ['node'], binPath: '/bin/crewboss' });
  assert.equal(fs.existsSync(path.join(unitDir, 'crewboss-service-alpha-listen.service')), false);
  f.saveConfig({ mods: { alpha: { services: ['listen'] } } });
  const config = loadConfig(f.configPath);
  assert.equal(config.services[0].name, 'alpha-listen');
  assert.equal(config.services[0].modDir, f.modDir);
  f.saveConfig({ mods: { alpha: { services: ['missing'] } } });
  assert.throws(() => loadConfig(f.configPath), /unknown service "missing"/);
  f.saveConfig({ mods: { alpha: { services: null } } });
  assert.throws(() => loadConfig(f.configPath), /services must be a list/);
});

test('mod manifest rejects missing and invalid names, mismatch, and unknown keys', () => {
  const f = fixture();
  for (const value of [undefined, '../bad', 'Bad']) {
    const manifest = { ...f.manifest, name: value };
    f.saveManifest(manifest);
    assert.throws(() => loadConfig(f.configPath), /invalid manifest name/);
  }
  f.saveManifest({ ...f.manifest, name: 'other' });
  assert.throws(() => loadConfig(f.configPath), /must match installed name/);
  f.saveManifest({ ...f.manifest, unexpected: true });
  assert.throws(() => loadConfig(f.configPath), /unknown manifest keys: unexpected/);
});

test('mod manifest rejects prompts escaping the mod and UI without index.html', () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.root, 'outside.md'), 'outside');
  f.saveManifest({ ...f.manifest, tasks: [{ ...f.manifest.tasks[0], prompt: '../../../outside.md' }] });
  assert.throws(() => loadConfig(f.configPath), /prompt must be an existing file inside/);
  fs.writeFileSync(path.join(f.modDir, 'web/index.html'), '');
  fs.rmSync(path.join(f.modDir, 'web/index.html'));
  f.saveManifest();
  assert.throws(() => loadConfig(f.configPath), /ui has no index.html/);
});

test('mods config validates names, settings, source, commit, and task selection', () => {
  const f = fixture();
  for (const mods of [[], { Bad: {} }, { alpha: null }, { alpha: { typo: 1 } },
    { alpha: { source: '' } }, { alpha: { commit: 4 } }, { alpha: { tasks: 'audit' } },
    { alpha: { tasks: ['audit', 'audit'] } }]) {
    f.saveConfig({ mods });
    assert.throws(() => loadConfig(f.configPath), /mods|mod /);
  }
  f.saveConfig({ mods: { alpha: { source: 'git://example', commit: 'abc', tasks: ['audit'] } } });
  assert.equal(loadConfig(f.configPath).mods.alpha.commit, 'abc');
});

test('missing mod folder or manifest reports install command; skipMods bypasses installed files', () => {
  const f = fixture();
  fs.rmSync(f.modDir, { recursive: true });
  assert.throws(() => loadConfig(f.configPath), /mod alpha is not installed at .*; run `crewboss mod install`/);
  const skipped = loadConfig(f.configPath, { skipMods: true });
  assert.deepEqual(skipped.mods, {});
  assert.deepEqual(skipped.tasks, []);
  fs.mkdirSync(f.modDir, { recursive: true });
  assert.throws(() => loadConfig(f.configPath), /mod alpha is not installed at/);
});

test('workspace persona wins unqualified lookup and qualified mod persona stays available', () => {
  const f = fixture();
  const config = loadConfig(f.configPath);
  assert.equal(loadConfiguredPersona(config, 'dev').mod, null);
  const modPersona = loadConfiguredPersona(config, 'alpha/dev');
  assert.equal(modPersona.name, 'alpha/dev');
  assert.equal(modPersona.mod, 'alpha');
  assert.equal(modPersona.dir, 'work');
  const prompt = buildPrompt(modPersona, 'Task', config.root);
  assert.match(prompt, /# Skills/);
  assert.match(prompt, /alpha\/guide: Mod skill description\./);
  assert.ok(prompt.includes(path.join(f.modDir, 'skills/guide/SKILL.md')));
  assert.ok(!prompt.includes('Mod skill body'));
  assert.ok(path.resolve(config.root, modPersona.dir).startsWith(config.root));
});

test('unqualified mod persona is selected when unique and ambiguous names list qualified choices', () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.modDir, 'agents/helper.md'), '---\nname: helper\nsize: small\n---\nAlpha');
  let config = loadConfig(f.configPath);
  assert.equal(loadConfiguredPersona(config, 'helper').name, 'alpha/helper');
  const beta = path.join(f.root, '.crewboss/mods/beta');
  fs.mkdirSync(path.join(beta, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(beta, 'agents/helper.md'), '---\nname: helper\nsize: small\n---\nBeta');
  fs.writeFileSync(path.join(beta, 'crewboss-mod.json'), JSON.stringify({ name: 'beta', personas: 'agents' }));
  f.saveConfig({ mods: { alpha: {}, beta: {} } });
  config = loadConfig(f.configPath);
  assert.throws(() => loadConfiguredPersona(config, 'helper'), /alpha\/helper, beta\/helper/);
  assert.equal(loadConfiguredPersona(config, 'beta/helper').body, 'Beta');
});

test('mod persona skills stay inside the mod while its working dir uses workspace root', () => {
  const f = fixture();
  const config = loadConfig(f.configPath);
  const persona = loadConfiguredPersona(config, 'alpha/dev');
  assert.equal(path.resolve(config.root, persona.dir), path.join(f.root, 'work'));
  fs.writeFileSync(path.join(f.modDir, 'agents/dev.md'), '---\nname: dev\nsize: small\nskills: [../outside]\n---\nBad');
  assert.throws(() => loadConfiguredPersona(config, 'alpha/dev'), /invalid skill name/);
  const outsideSkill = path.join(f.root, 'outside-skill');
  fs.mkdirSync(outsideSkill, { recursive: true });
  fs.writeFileSync(path.join(outsideSkill, 'SKILL.md'), '---\nname: escape\ndescription: Bad\n---\nBody');
  fs.symlinkSync(outsideSkill, path.join(f.modDir, 'skills/escape'));
  fs.writeFileSync(path.join(f.modDir, 'agents/dev.md'), '---\nname: dev\nsize: small\nskills: [alpha/escape]\n---\nBad');
  assert.throws(() => loadConfiguredPersona(config, 'alpha/dev'), /escapes its root/);
});

test('qualified mod agent runs in workspace dir with mod skill listed in its prompt', async () => {
  const f = fixture();
  const config = loadConfig(f.configPath);
  const launch = fakeLaunch();
  const code = await runAgent(config, 'alpha/dev', 'Do work', { launch, dryRun: false, stdout: sink(), stderr: sink() });
  assert.equal(code, 0);
  assert.equal(launch.calls[0].workDir, path.join(f.root, 'work'));
  assert.match(launch.calls[0].prompt, /alpha\/guide: Mod skill description\./);
  assert.ok(!launch.calls[0].prompt.includes('Mod skill body'));
});

test('mod tasks activate by selection, use qualified names, sync with source mod:<name>, and read mod prompts', () => {
  const f = fixture();
  let config = loadConfig(f.configPath);
  assert.equal(config.tasks[0].name, 'alpha-audit');
  assert.equal(config.tasks[0].mod, 'alpha');
  const store = openStore(f.root);
  syncConfigTasks(store, config);
  const synced = store.getTask('alpha-audit');
  assert.equal(synced.source, 'mod:alpha');
  assert.match(buildTaskPrompt(config, synced).prompt, /Mod prompt/);
  store.close();
  f.saveConfig({ mods: { alpha: {} } });
  config = loadConfig(f.configPath);
  assert.deepEqual(config.tasks, []);
});

test('mod task team is validated and retained when selected', () => {
  const f = fixture();
  f.saveManifest({ ...f.manifest, tasks: [{ ...f.manifest.tasks[0], team: 'Nova' }] });
  assert.equal(loadConfig(f.configPath).tasks[0].team, 'Nova');
  f.saveManifest({ ...f.manifest, tasks: [{ ...f.manifest.tasks[0], team: '' }] });
  assert.throws(() => loadConfig(f.configPath), /team must be a nonempty string/);
});

test('mod task selection rejects unknown names and workspace naming clashes', () => {
  const f = fixture();
  f.saveConfig({ mods: { alpha: { tasks: ['unknown'] } } });
  assert.throws(() => loadConfig(f.configPath), /unknown task "unknown"/);
  f.saveConfig({ mods: { alpha: { tasks: ['audit'] } }, tasks: [{ ...RECURRING_TASK, name: 'alpha-audit', prompt: 'agents/dev.md' }] });
  assert.throws(() => loadConfig(f.configPath), /task name clash: alpha-audit/);
});

test('mod task collector receives workspace cwd and CREWBOSS_MOD_DIR', async () => {
  const f = fixture();
  f.saveManifest({ ...f.manifest, tasks: [{ ...f.manifest.tasks[0], collect: 'echo example' }] });
  const config = loadConfig(f.configPath);
  const store = openStore(f.root);
  syncConfigTasks(store, config);
  const task = store.getTask('alpha-audit');
  const calls = [];
  const collect = async (command, timeout, options) => { calls.push({ command, timeout, options }); return 'data'; };
  const launch = fakeLaunch({ answer: answerWith({ status: 'ok', summary: 'Done', findings: [] }) });
  await runRecurringTask(config, task, { store, collect, launch, which: () => '/bin/claude', stdout: sink(), stderr: sink() });
  store.close();
  assert.equal(calls[0].options.cwd, f.root);
  assert.equal(calls[0].options.env.CREWBOSS_MOD_DIR, f.modDir);
});

test('active mod task uses serve with no per-task systemd unit', () => {
  const f = fixture();
  const config = loadConfig(f.configPath);
  const unitDir = tmpDir();
  const result = manageUnits(config, { unitDir, systemctl: () => 0, env: { PATH: '/bin', HOME: '/tmp' }, nodeCommand: ['node'], binPath: '/bin/crewboss' });
  assert.deepEqual(result.installed, ['serve']);
  assert.equal(fs.existsSync(path.join(unitDir, 'crewboss-alpha-audit.service')), false);
});

test('mod UI activation validates boolean flag, requires manifest ui folder, and exposes resolved mod UIs', () => {
  const f = fixture();
  // Default: ui is not activated even when the manifest declares it.
  let config = loadConfig(f.configPath);
  assert.deepEqual(config.uis, []);

  // Activate via mods.alpha.ui: true.
  f.saveConfig({ mods: { alpha: { tasks: ['audit'], ui: true } } });
  config = loadConfig(f.configPath);
  assert.deepEqual(config.uis, [{
    mod: 'alpha',
    name: 'alpha',
    description: 'Example',
    dir: path.join(f.modDir, 'web'),
    path: '/mods/alpha/',
  }]);

  // Explicit false disables it cleanly.
  f.saveConfig({ mods: { alpha: { tasks: ['audit'], ui: false } } });
  assert.deepEqual(loadConfig(f.configPath).uis, []);

  // Non-boolean value is rejected.
  f.saveConfig({ mods: { alpha: { ui: 'web' } } });
  assert.throws(() => loadConfig(f.configPath), /mod alpha: ui must be a boolean/);

  // Enabling ui on a mod whose manifest has no ui folder is rejected.
  f.saveConfig({ mods: { alpha: { ui: true } } });
  f.saveManifest({ ...f.manifest, ui: undefined });
  assert.throws(() => loadConfig(f.configPath), /manifest has no ui folder/);

  // Removed top-level ui: "mod:alpha" is rejected as unknown key.
  f.saveManifest(f.manifest);
  f.saveConfig({ ui: 'mod:alpha' });
  assert.throws(() => loadConfig(f.configPath), /unknown config keys: ui/);
});

test('persona and recurring task listings expose mod origin via MCP', async () => {
  const f = fixture();
  const config = loadConfig(f.configPath);
  const personas = listConfiguredPersonas(config);
  assert.deepEqual(personas.map((p) => [p.name, p.mod]), [['dev', null], ['alpha/dev', 'alpha']]);
  const stdin = new PassThrough();
  const stdout = sink();
  const done = startMcpServer(config, { stdin, stdout, stderr: sink() });
  stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'personas_list', arguments: {} } })}\n`);
  stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'task_list', arguments: { recurring: true } } })}\n`);
  stdin.end();
  await done;
  const [personaResult, taskResult] = stdout.text().trim().split('\n').map(JSON.parse);
  assert.deepEqual(personaResult.result.structuredContent.items.map((p) => [p.name, p.mod]), [['alpha/dev', 'alpha'], ['dev', null]]);
  assert.equal(taskResult.result.structuredContent.items[0].source, 'mod:alpha');
});
