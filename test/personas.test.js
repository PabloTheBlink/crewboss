import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { buildPrompt, loadPersona, parseFrontMatter } from '../src/personas.js';
import { DEV_PERSONA, makeWorkspace } from './helpers.js';

const load = (root, name) => loadPersona(name, path.join(root, 'agents'), root);
const writePersona = (root, name, text) => fs.writeFileSync(path.join(root, 'agents', `${name}.md`), text);

test('loadPersona parses a valid persona', () => {
  const { root } = makeWorkspace();
  const persona = load(root, 'dev');
  assert.equal(persona.name, 'dev');
  assert.equal(persona.size, 'medium');
  assert.deepEqual(persona.skills.map((s) => s.name), ['dummy']);
  assert.equal(persona.skills[0].path, path.join(root, 'skills/dummy/SKILL.md'));
  assert.equal(persona.dir, '.');
  assert.deepEqual(persona.allowedTools, []);
  assert.deepEqual(persona.disallowedTools, []);
  assert.equal(persona.mode, 'write');
  assert.equal(persona.body, 'Executing dev soul.');
});

test('loadPersona rejects a persona without front matter', () => {
  const { root } = makeWorkspace();
  writePersona(root, 'ceo', '# CEO\nNo front matter here.');
  assert.throws(() => load(root, 'ceo'), /persona 'ceo' has no front matter; cannot be used as an executing agent/);
});

test('loadPersona rejects a missing persona and unsafe names', () => {
  const { root } = makeWorkspace();
  assert.throws(() => load(root, 'nonexistent'), /persona file not found/);
  assert.throws(() => load(root, '../escape'), /invalid persona name/);
});

test('loadPersona rejects invalid size, missing skills and an empty body', () => {
  const { root } = makeWorkspace();
  writePersona(root, 'huge', DEV_PERSONA.replace('size: medium', 'size: huge'));
  assert.throws(() => load(root, 'huge'), /invalid size/);
  writePersona(root, 'noskill', DEV_PERSONA.replace('dummy', 'missing'));
  assert.throws(() => load(root, 'noskill'), /unknown skill/);
  writePersona(root, 'empty', '---\nname: empty\nsize: small\n---\n');
  assert.throws(() => load(root, 'empty'), /body is empty/);
});

test('parseFrontMatter handles inline lists, quotes, booleans and allowed_tools', () => {
  const { metadata, body } = parseFrontMatter([
    '---',
    '# comment',
    'name: "quoted"',
    'flag: true',
    'allowed_tools: [Read, "Bash(git log:*)"]',
    'skills: []',
    '---',
    'Body',
  ].join('\n'));
  assert.equal(metadata.name, 'quoted');
  assert.equal(metadata.flag, true);
  assert.deepEqual(metadata.allowed_tools, ['Read', 'Bash(git log:*)']);
  assert.deepEqual(metadata.skills, []);
  assert.equal(body, 'Body');
  assert.throws(() => parseFrontMatter('---\nname: x\n'), /unclosed/);
});

test('loadPersona reads allowed_tools as a list', () => {
  const { root } = makeWorkspace();
  writePersona(root, 'tooled', DEV_PERSONA.replace('name: dev', 'name: tooled\nallowed_tools:\n  - Read\n  - Edit'));
  assert.deepEqual(load(root, 'tooled').allowedTools, ['Read', 'Edit']);
});

test('buildPrompt puts preamble, body, progressive # Skills section and task in order without inlining skill body', () => {
  const { root } = makeWorkspace();
  const prompt = buildPrompt(load(root, 'dev'), 'Do something', root, 'Workspace rules.');
  const skillPath = path.join(root, 'skills/dummy/SKILL.md');
  const order = ['Workspace rules.', 'Executing dev soul.', '# Skills', skillPath, '# Task\n\nDo something'].map((s) => prompt.indexOf(s));
  assert.ok(order.every((i) => i >= 0), prompt);
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.ok(!prompt.includes('# Dummy Skill'));
  assert.ok(!prompt.includes('Instructions here.'));
  assert.ok(!prompt.includes('ROLE:'));
});

test('buildPrompt without preamble starts with the persona body', () => {
  const { root } = makeWorkspace();
  assert.ok(buildPrompt(load(root, 'dev'), 'Task', root).startsWith('Executing dev soul.'));
});

test('loadPersona reads mode and disallowed_tools and rejects invalid values', () => {
  const { root } = makeWorkspace();
  writePersona(root, 'reader', DEV_PERSONA.replace('name: dev', 'name: reader\nmode: read\ndisallowed_tools: [Edit, Write]'));
  const persona = load(root, 'reader');
  assert.equal(persona.mode, 'read');
  assert.deepEqual(persona.disallowedTools, ['Edit', 'Write']);
  writePersona(root, 'badmode', DEV_PERSONA.replace('name: dev', 'name: badmode\nmode: plan'));
  assert.throws(() => load(root, 'badmode'), /invalid mode/);
  writePersona(root, 'badlist', DEV_PERSONA.replace('name: dev', 'name: badlist\ndisallowed_tools: Edit'));
  assert.throws(() => load(root, 'badlist'), /disallowed_tools must be a list/);
});

test('preflight front matter validates existing files and requires a list in write mode', () => {
  const { root } = makeWorkspace();
  writePersona(root, 'missingrule', '---\nname: missingrule\nsize: small\npreflight: [missing.md]\n---\nBody');
  assert.throws(() => load(root, 'missingrule'), /preflight file not found: missing.md/);
  writePersona(root, 'badpreflight', '---\nname: badpreflight\nsize: small\npreflight: rules.md\n---\nBody');
  assert.throws(() => load(root, 'badpreflight'), /preflight must be a list/);
  writePersona(root, 'readpreflight', '---\nname: readpreflight\nsize: small\nmode: read\npreflight: [rules.md]\n---\nBody');
  assert.deepEqual(load(root, 'readpreflight').preflight, []);
  fs.writeFileSync(path.join(root, 'rules.md'), 'Rules');
  assert.deepEqual(loadPersona('readpreflight', path.join(root, 'agents'), root, { runMode: 'write' }).preflight, ['rules.md']);
});

test('preflight rules resolve inside the mod for mod personas', () => {
  const { root } = makeWorkspace();
  const modDir = path.join(root, '.crewboss/mods/alpha');
  fs.mkdirSync(path.join(modDir, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(modDir, 'rules.md'), 'Mod rules');
  fs.writeFileSync(path.join(modDir, 'agents/dev.md'), '---\nname: dev\nsize: small\npreflight: [rules.md]\n---\nMod dev');
  const persona = loadPersona('dev', path.join(modDir, 'agents'), root, { mod: 'alpha', preflightRoot: modDir });
  assert.deepEqual(persona.preflight, ['rules.md']);
  fs.writeFileSync(path.join(modDir, 'agents/dev.md'), '---\nname: dev\nsize: small\npreflight: [../outside.md]\n---\nMod dev');
  fs.writeFileSync(path.join(root, '.crewboss/mods/outside.md'), 'Outside');
  assert.throws(() => loadPersona('dev', path.join(modDir, 'agents'), root, { mod: 'alpha', preflightRoot: modDir }), /preflight file must stay inside mod/);
});

test('buildPrompt includes preflight rules only in write mode before the task', () => {
  const { root } = makeWorkspace();
  fs.writeFileSync(path.join(root, 'agents/rules.md'), 'Extend existing handlers.');
  writePersona(root, 'planned', '---\nname: planned\nsize: small\npreflight: [agents/rules.md]\n---\nPersona body');
  const persona = load(root, 'planned');
  const prompt = buildPrompt(persona, 'Change behavior', root);
  assert.ok(prompt.indexOf('Persona body') < prompt.indexOf('# Before you edit'));
  assert.ok(prompt.indexOf('# Before you edit') < prompt.indexOf('# Task'));
  assert.match(prompt, /Extend existing handlers\./);
  assert.match(prompt, /PLAN: \.\.\./);
  assert.match(prompt, /wait for the answer via `crewboss inbox`/);
  assert.doesNotMatch(buildPrompt(persona, 'Inspect behavior', root, '', '', '', 'read'), /# Before you edit/);
});
