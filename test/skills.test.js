import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';

import { main } from '../src/cli.js';
import { loadConfig } from '../src/config.js';
import { runDoctor } from '../src/doctor.js';
import { startMcpServer } from '../src/mcp.js';
import { buildRegistrySchema } from '../src/operations.js';
import { buildPrompt, loadConfiguredPersona } from '../src/personas.js';
import { buildMemberPrompt, buildTaskPrompt, buildTeamPrompt } from '../src/prompts.js';
import { startServer } from '../src/server.js';
import { listConfiguredSkills, loadConfiguredSkill, showConfiguredSkill } from '../src/skills.js';
import { buildUiModel, detailOpForList } from '../web/schema.js';
import { fakeHttpServer, makeWorkspace, seedOwner, sink, tmpDir } from './helpers.js';

function writeSkill(baseDir, name, {
  frontName = name,
  description = `Skill ${name} description.`,
  body = `Detailed body for ${name} that must not be inlined.`,
  extraFiles = {},
} = {}) {
  const dir = path.join(baseDir, name);
  fs.mkdirSync(dir, { recursive: true });
  const lines = ['---'];
  if (frontName !== null) lines.push(`name: ${frontName}`);
  if (description !== null) lines.push(`description: ${description}`);
  lines.push('---', body, '');
  fs.writeFileSync(path.join(dir, 'SKILL.md'), lines.join('\n'), 'utf8');
  for (const [rel, content] of Object.entries(extraFiles)) {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, 'utf8');
  }
  return dir;
}

function createMod(root, name, { skills = [], personas = {} } = {}) {
  const modDir = path.join(root, '.crewboss', 'mods', name);
  fs.mkdirSync(modDir, { recursive: true });
  const manifest = { name, description: `Mod ${name}` };
  if (skills.length) {
    manifest.skills = 'skills';
    for (const s of skills) {
      if (typeof s === 'string') writeSkill(path.join(modDir, 'skills'), s);
      else writeSkill(path.join(modDir, 'skills'), s.name, s);
    }
  }
  if (Object.keys(personas).length) {
    manifest.personas = 'agents';
    fs.mkdirSync(path.join(modDir, 'agents'), { recursive: true });
    for (const [pName, content] of Object.entries(personas)) {
      fs.writeFileSync(path.join(modDir, 'agents', `${pName}.md`), content, 'utf8');
    }
  }
  fs.writeFileSync(path.join(modDir, 'crewboss-mod.json'), JSON.stringify(manifest), 'utf8');
  return modDir;
}

test('skills load valid workspace folder with supporting files and respect custom skills_dir', () => {
  const ws = makeWorkspace({ skills_dir: 'custom-skills' });
  const skillsBase = path.join(ws.root, 'custom-skills');
  writeSkill(skillsBase, 'notes', {
    description: 'Capture structured meeting notes.',
    body: '# Notes\nFollow the template in templates/note.md.',
    extraFiles: { 'templates/note.md': '# Template\n', 'scripts/check.sh': '#!/bin/sh\n' },
  });
  fs.writeFileSync(path.join(ws.root, 'agents/writer.md'), '---\nname: writer\nsize: small\nskills: [notes]\n---\nWrite clearly.\n');
  const config = loadConfig(ws.configPath);
  assert.equal(config.skillsDir, skillsBase);

  const skill = loadConfiguredSkill(config, 'notes');
  assert.equal(skill.name, 'notes');
  assert.equal(skill.description, 'Capture structured meeting notes.');
  assert.equal(skill.source, 'workspace');
  assert.equal(skill.path, path.join(skillsBase, 'notes', 'SKILL.md'));
  assert.deepEqual(skill.files, ['scripts/check.sh', 'templates/note.md']);

  const persona = loadConfiguredPersona(config, 'writer');
  assert.equal(persona.skills.length, 1);
  assert.equal(persona.skills[0].name, 'notes');
});

test('skill loading rejects unknown name, missing description, name mismatch, and symlink path escapes', () => {
  const ws = makeWorkspace();
  const skillsBase = path.join(ws.root, 'skills');

  // Unknown name
  fs.writeFileSync(path.join(ws.root, 'agents/unknown.md'), '---\nname: unknown\nsize: small\nskills: [nope]\n---\nBody\n');
  let config = loadConfig(ws.configPath);
  assert.throws(() => loadConfiguredSkill(config, 'nope'), /unknown skill: 'nope'/);
  assert.throws(() => loadConfiguredPersona(config, 'unknown'), /unknown skill: 'nope'/);

  // Missing description
  writeSkill(skillsBase, 'nodesc', { description: null });
  fs.writeFileSync(path.join(ws.root, 'agents/nodesc.md'), '---\nname: nodesc\nsize: small\nskills: [nodesc]\n---\nBody\n');
  assert.throws(() => loadConfiguredSkill(config, 'nodesc'), /missing description/);
  assert.throws(() => loadConfiguredPersona(config, 'nodesc'), /missing description/);

  // Name mismatch
  writeSkill(skillsBase, 'mismatch', { frontName: 'other' });
  fs.writeFileSync(path.join(ws.root, 'agents/mismatch.md'), '---\nname: mismatch\nsize: small\nskills: [mismatch]\n---\nBody\n');
  assert.throws(() => loadConfiguredSkill(config, 'mismatch'), /does not match folder name 'mismatch'/);
  assert.throws(() => loadConfiguredPersona(config, 'mismatch'), /does not match folder name 'mismatch'/);

  // Folder symlink escaping skills_dir
  const outsideDir = tmpDir();
  writeSkill(outsideDir, 'escaped', { frontName: 'escaped' });
  fs.symlinkSync(path.join(outsideDir, 'escaped'), path.join(skillsBase, 'escaped'));
  assert.throws(() => loadConfiguredSkill(config, 'escaped'), /escapes its root/);

  // SKILL.md symlink escaping its skill folder
  const outsideFile = path.join(outsideDir, 'SKILL.md');
  fs.writeFileSync(outsideFile, '---\nname: sneaky\ndescription: Outside file.\n---\nSecret\n', 'utf8');
  fs.mkdirSync(path.join(skillsBase, 'sneaky'), { recursive: true });
  fs.symlinkSync(outsideFile, path.join(skillsBase, 'sneaky', 'SKILL.md'));
  assert.throws(() => loadConfiguredSkill(config, 'sneaky'), /escapes its root/);

  // Supporting file symlink escaping its skill folder
  writeSkill(skillsBase, 'badref');
  fs.symlinkSync(outsideFile, path.join(skillsBase, 'badref', 'ref.md'));
  assert.throws(() => loadConfiguredSkill(config, 'badref'), /escapes skill folder/);

  // Legacy path syntax is rejected (no compatibility path)
  fs.writeFileSync(path.join(ws.root, 'agents/legacy.md'), '---\nname: legacy\nsize: small\nskills: [skills/dummy/SKILL.md]\n---\nBody\n');
  assert.throws(() => loadConfiguredPersona(config, 'legacy'), /invalid skill name/);
});

test('skill resolution supports mod-qualified names, workspace precedence, and ambiguity errors', () => {
  const ws = makeWorkspace({ mods: { alpha: {}, beta: {} } });
  createMod(ws.root, 'alpha', {
    skills: [
      { name: 'shared', description: 'Alpha shared skill.' },
      { name: 'unique', description: 'Alpha unique skill.' },
      { name: 'dummy', description: 'Alpha shadowed dummy.' },
    ],
  });
  createMod(ws.root, 'beta', {
    skills: [{ name: 'shared', description: 'Beta shared skill.' }],
  });
  const config = loadConfig(ws.configPath);

  // Workspace wins unqualified lookups; mod-qualified stays accessible.
  assert.equal(loadConfiguredSkill(config, 'dummy').source, 'workspace');
  assert.equal(loadConfiguredSkill(config, 'alpha/dummy').source, 'mod:alpha');
  assert.equal(loadConfiguredSkill(config, 'alpha/dummy').name, 'alpha/dummy');

  // Unique unqualified mod skill resolves cleanly.
  const unique = loadConfiguredSkill(config, 'unique');
  assert.equal(unique.name, 'alpha/unique');
  assert.equal(unique.source, 'mod:alpha');

  // Ambiguous unqualified skill in two mods fails naming both qualified choices.
  assert.throws(() => loadConfiguredSkill(config, 'shared'), /ambiguous skill 'shared': alpha\/shared, beta\/shared/);
  assert.equal(loadConfiguredSkill(config, 'alpha/shared').description, 'Alpha shared skill.');
  assert.equal(loadConfiguredSkill(config, 'beta/shared').description, 'Beta shared skill.');
});

test('prompt # Skills section lists name, description, absolute SKILL.md path, and read instruction with no body inlined', () => {
  const ws = makeWorkspace();
  const bodyMarker = 'UNIQUE_BODY_SECRET_NEVER_INLINE_12345';
  writeSkill(path.join(ws.root, 'skills'), 'plan', {
    description: 'Break complex work into small verifiable steps.',
    body: `# Planning\n${bodyMarker}`,
  });
  fs.writeFileSync(
    path.join(ws.root, 'agents/planner.md'),
    '---\nname: planner\nsize: medium\nskills:\n  - plan\n  - dummy\n---\nYou plan work carefully.\n',
    'utf8',
  );
  const config = loadConfig(ws.configPath);
  const persona = loadConfiguredPersona(config, 'planner');
  const planPath = path.join(ws.root, 'skills', 'plan', 'SKILL.md');
  const dummyPath = path.join(ws.root, 'skills', 'dummy', 'SKILL.md');

  const checkPrompt = (prompt, label) => {
    assert.match(prompt, /# Skills/, label);
    assert.match(prompt, /read its `SKILL\.md` file \(and any file it references/i, label);
    assert.ok(prompt.includes(`- plan: Break complex work into small verifiable steps. (${planPath})`), label);
    assert.ok(prompt.includes(`- dummy: Use for sample verification tasks in test fixtures. (${dummyPath})`), label);
    assert.ok(!prompt.includes(bodyMarker), `${label}: must not inline skill body`);
    assert.ok(!prompt.includes('Instructions here.'), `${label}: must not inline dummy skill body`);
  };

  checkPrompt(buildPrompt(persona, 'Plan the release', config.root, 'Workspace rules.'), 'buildPrompt');
  checkPrompt(buildTeamPrompt(config, { id: 't1', name: 'Core', goal: 'Ship' }, { persona }), 'buildTeamPrompt');
  checkPrompt(buildMemberPrompt(config, { id: 'm1', name: 'Sam' }, { persona }), 'buildMemberPrompt');
  checkPrompt(buildTaskPrompt(config, { id: 'k1', title: 'Audit', mode: 'read', goal: 'Check', source: 'store' }, { persona }).prompt, 'buildTaskPrompt');
});

test('skill_list and skill_show work through CLI, MCP, HTTP, and schema/UI model', async (t) => {
  const ws = makeWorkspace({
    server: { host: '127.0.0.1', port: 0, public_url: null },
    mods: { alpha: {} },
  });
  createMod(ws.root, 'alpha', {
    skills: [{ name: 'triage', description: 'Triage incoming reports.', body: 'Triage steps.', extraFiles: { 'checklist.md': '- item\n' } }],
    personas: { triager: '---\nname: triager\nsize: small\nskills: [alpha/triage, dummy]\n---\nTriager role.\n' },
  });
  const config = loadConfig(ws.configPath);
  const { token } = seedOwner(ws.root);

  // Direct helpers
  const listed = listConfiguredSkills(config);
  assert.deepEqual(listed.map((s) => s.name), ['alpha/triage', 'dummy']);
  assert.deepEqual(listed.find((s) => s.name === 'dummy').personas, ['alpha/triager', 'dev']);
  assert.deepEqual(listed.find((s) => s.name === 'alpha/triage').personas, ['alpha/triager']);
  const shown = showConfiguredSkill(config, 'alpha/triage');
  assert.equal(shown.body, 'Triage steps.');
  assert.deepEqual(shown.files, ['checklist.md']);

  // CLI
  const cliListOut = sink();
  assert.equal(await main(['--config', ws.configPath, 'skill', 'list', '--json'], { env: {}, stdout: cliListOut, stderr: sink() }), 0);
  assert.deepEqual(JSON.parse(cliListOut.text()).map((s) => s.name), ['alpha/triage', 'dummy']);
  const cliShowOut = sink();
  assert.equal(await main(['--config', ws.configPath, 'skill', 'show', 'alpha/triage'], { env: {}, stdout: cliShowOut, stderr: sink() }), 0);
  assert.match(cliShowOut.text(), /Name: alpha\/triage/);
  assert.match(cliShowOut.text(), /Triage steps\./);

  // MCP
  const stdin = new PassThrough();
  const mcpOut = sink();
  const done = startMcpServer(config, { stdin, stdout: mcpOut, stderr: sink() });
  stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'skill_list', arguments: {} } })}\n`);
  stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'skill_show', arguments: { name: 'dummy' } } })}\n`);
  stdin.end();
  await done;
  const [mcpList, mcpShow] = mcpOut.text().trim().split('\n').map(JSON.parse);
  assert.deepEqual(mcpList.result.structuredContent.items.map((s) => s.name), ['alpha/triage', 'dummy']);
  assert.equal(mcpShow.result.structuredContent.name, 'dummy');
  assert.match(mcpShow.result.structuredContent.body, /Instructions here/);

  // HTTP + /api/schema + web/schema.js model
  const srv = await startServer(config, {
    createServer: fakeHttpServer,
    stderr: sink(),
    schedulerOptions: { pass: async () => 0 },
  });
  t.after(() => srv.close());
  const auth = { Authorization: `Bearer ${token}` };

  const httpList = await srv.server.dispatch('GET', '/api/skills', { headers: auth });
  assert.equal(httpList.status, 200);
  assert.deepEqual(httpList.json.map((s) => s.name), ['alpha/triage', 'dummy']);

  const httpShowEncoded = await srv.server.dispatch('GET', '/api/skills/alpha%2Ftriage', { headers: auth });
  assert.equal(httpShowEncoded.status, 200);
  assert.equal(httpShowEncoded.json.name, 'alpha/triage');
  assert.deepEqual(httpShowEncoded.json.files, ['checklist.md']);

  const httpShowSlash = await srv.server.dispatch('GET', '/api/skills/alpha/triage', { headers: auth });
  assert.equal(httpShowSlash.status, 200);
  assert.equal(httpShowSlash.json.name, 'alpha/triage');

  const httpMissing = await srv.server.dispatch('GET', '/api/skills/missing', { headers: auth });
  assert.equal(httpMissing.status, 404);

  const schemaRes = await srv.server.dispatch('GET', '/api/schema', { headers: auth });
  assert.equal(schemaRes.status, 200);
  assert.ok(schemaRes.json.groups.includes('skill'));
  assert.ok(schemaRes.json.operations.some((op) => op.mcp === 'skill_list' && op.view === 'list' && op.role === 'read'));
  assert.ok(schemaRes.json.operations.some((op) => op.mcp === 'skill_show' && op.view === 'detail' && op.role === 'read'));

  const uiModel = buildUiModel(buildRegistrySchema());
  const skillGroup = uiModel.groupsById.get('skill');
  assert.ok(skillGroup);
  assert.equal(skillGroup.label, 'Skills');
  assert.equal(skillGroup.primaryList.mcp, 'skill_list');
  assert.equal(skillGroup.primaryDetail.mcp, 'skill_show');
  assert.equal(detailOpForList(skillGroup, skillGroup.primaryList).mcp, 'skill_show');
});

test('doctor skills check validates all persona skill references and reports broken or unknown skills', async () => {
  const ws = makeWorkspace();
  const okReport = await runDoctor({
    configPath: ws.configPath,
    which: () => '/bin/claude',
    platform: 'linux',
    unitDir: tmpDir(),
  });
  const okCheck = okReport.checks.find((c) => c.check === 'skills');
  assert.equal(okCheck.ok, true);
  assert.match(okCheck.detail, /1 skill reference\(s\) valid/);

  // Add a persona pointing to a missing skill and another pointing to a skill missing description.
  writeSkill(path.join(ws.root, 'skills'), 'broken', { description: null });
  fs.writeFileSync(path.join(ws.root, 'agents/bad.md'), '---\nname: bad\nsize: small\nskills: [missing, broken]\n---\nBody\n');
  const badReport = await runDoctor({
    configPath: ws.configPath,
    which: () => '/bin/claude',
    platform: 'linux',
    unitDir: tmpDir(),
  });
  const badCheck = badReport.checks.find((c) => c.check === 'skills');
  assert.equal(badCheck.ok, false);
  assert.match(badCheck.detail, /unknown skill: 'missing'/);
  assert.match(badCheck.detail, /missing description/);
  assert.ok(badCheck.fix);
});
