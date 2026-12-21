import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { loadConfig, loadPolicy } from '../src/config.js';
import { ConfigError } from '../src/errors.js';
import { isDurableNote, memorySection } from '../src/memory.js';
import { buildTeamPrompt, messageStyle } from '../src/prompts.js';
import { parseReport } from '../src/report-parser.js';
import { planSession, sayToMember, sayToTask, sayToTeam } from '../src/recurring.js';
import { runMember, runTeam } from '../src/round.js';
import { openStore } from '../src/store.js';
import { answerWith, fakeLaunch, makeWorkspace, runCli, sink } from './helpers.js';

const at = '2026-12-06T10:00:00.000Z';
const clock = () => Date.parse(at);

function fixture(config = {}) {
  const ws = makeWorkspace(config);
  return { ...ws, config: loadConfig(ws.configPath), db: openStore(ws.root) };
}


test('durable RULE/PREFERENCE notes are prioritized ahead of plain notes under the byte cap', () => {
  const f = fixture();
  f.db.addMemory({ scope: 'global', text: 'just a regular observation' });
  f.db.addMemory({ scope: 'global', text: 'RULE: always ask before deploying' });
  const tiny = Buffer.byteLength('- [global] RULE: always ask before deploying\n');
  const section = memorySection(f.db, ['global'], tiny);
  assert.match(section, /RULE: always ask before deploying/);
  assert.doesNotMatch(section, /just a regular observation/);
  f.db.close();
});

test('isDurableNote recognizes the four standing-rule prefixes only', () => {
  for (const ok of ['RULE: x', 'PREFERENCE: x']) assert.equal(isDurableNote(ok), true);
  for (const text of ['APPROVED: x', 'DENIED: x']) assert.equal(isDurableNote(text), false);
  for (const no of ['rule: x', 'x RULE:', 'just text']) assert.equal(isDurableNote(no), false);
});

test('a user message starting with RULE: is captured into memory immediately, a plain message is not', async () => {
  const f = fixture();
  const team = f.db.createTeam({ name: 'Nova' }, at);
  sayToTeam(f.config, f.db, team.id, 'RULE: never publish on weekends', { now: at, spawnTeam: () => 1 });
  assert.ok(f.db.listMemory({ scopes: [`team:${team.id}`] }).some((n) => n.text === 'RULE: never publish on weekends'));
  sayToTeam(f.config, f.db, team.id, 'just checking in', { now: at, spawnTeam: () => 1 });
  assert.equal(f.db.listMemory({ scopes: [`team:${team.id}`] }).length, 1);

  const bob = f.db.createMember({ name: 'Bob' }, at);
  sayToMember(f.config, f.db, bob.id, 'PREFERENCE: short updates only', { now: at });
  assert.ok(f.db.listMemory({ scopes: [`member:${bob.id}`] }).some((n) => n.text === 'PREFERENCE: short updates only'));
  const task = f.db.createTask({ title: 'Review signups', member_id: bob.id, recurrence: 'adaptive' }, { now: at });
  sayToTask(f.config, f.db, task.id, 'RULE: include conversion rate', { now: at });
  assert.ok(f.db.listMemory({ scopes: [`member:${bob.id}`] }).some((n) => n.text === 'RULE: include conversion rate'));
  f.db.close();
});

test('standing rules remain in prompts beyond the ordinary 500-note window and byte cap', () => {
  const f = fixture();
  f.db.addMemory({ scope: 'global', text: 'RULE: keep the original contract' });
  for (let i = 0; i < 510; i++) f.db.addMemory({ scope: 'global', text: `ordinary note ${i}` });
  const section = memorySection(f.db, ['global'], 1);
  assert.match(section, /RULE: keep the original contract/);
  assert.doesNotMatch(section, /ordinary note/);
  f.db.close();
});

test('a lead round saves returned memory to the lead member and reads it on the next round', async () => {
  const f = fixture();
  const team = f.db.createTeam({ name: 'Nova', lead: 'Alice' }, at);
  const first = fakeLaunch({ answer: answerWith({ summary: 'Reviewed', status: 'active', memory: ['The queue peaks on Mondays'] }) });
  assert.equal(await runTeam(f.config, team, { store: f.db, clock, launch: first, stdout: sink() }), 0);
  assert.equal(f.db.listMemory({ scopes: [`member:${team.lead.id}`] })[0].text, 'The queue peaks on Mondays');
  const second = fakeLaunch({ answer: answerWith({ summary: 'Planned', status: 'active' }) });
  assert.equal(await runTeam(f.config, team, { store: f.db, clock, launch: second, stdout: sink() }), 0);
  assert.match(second.calls[0].prompt, /The queue peaks on Mondays/);
  f.db.close();
});
