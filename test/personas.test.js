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
  assert.deepEqual(persona.skills, ['agents/skills/dummy.md']);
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
  writePersona(root, 'noskill', DEV_PERSONA.replace('dummy.md', 'missing.md'));
  assert.throws(() => load(root, 'noskill'), /skill file not found/);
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

test('buildPrompt puts preamble, body, skills and task in order', () => {
  const { root } = makeWorkspace();
  const prompt = buildPrompt(load(root, 'dev'), 'Do something', root, 'Workspace rules.');
  const order = ['Workspace rules.', 'Executing dev soul.', '# Dummy Skill', '# Task\n\nDo something'].map((s) => prompt.indexOf(s));
  assert.ok(order.every((i) => i >= 0), prompt);
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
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
