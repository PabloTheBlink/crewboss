import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { loadConfig, loadPolicy } from '../src/config.js';
import { ConfigError } from '../src/errors.js';
import { isDurableNote, memorySection } from '../src/memory.js';
import { buildTaskPrompt, buildTeamPrompt, messageStyle, roundKindSection } from '../src/prompts.js';
import { parseReport } from '../src/report-parser.js';
import { planSession, sayToMember, sayToTeam } from '../src/recurring.js';
import { runMember, runTeam } from '../src/round.js';
import { openStore } from '../src/store.js';
import { tick } from '../src/tick.js';
import { answerWith, fakeLaunch, makeWorkspace, runCli, sink } from './helpers.js';

const at = '2026-12-06T10:00:00.000Z';
const clock = () => Date.parse(at);

function fixture(config = {}) {
  const ws = makeWorkspace(config);
  return { ...ws, config: loadConfig(ws.configPath), db: openStore(ws.root) };
}


test('loadPolicy defaults match today\'s hardcoded values and rejects bad input', () => {
  const defaults = loadPolicy(undefined);
  assert.deepEqual(defaults, {
    messageMaxChars: 200,
    maxMessagesPerTurn: 1,
    heartbeatMinutes: 180,
    defaultNextCheckMinutes: 1440,
    sessionResumeWindowMinutes: 180,
    sessionMaxAgeMinutes: 1440,
    memberWorkIntervalMinutes: 60,
    briefText: null,
    deepRoundText: null,
  });
  assert.throws(() => loadPolicy({ surprise: 1 }), /policy: unknown keys: surprise/);
  assert.throws(() => loadPolicy({ message_max_chars: 'x' }), ConfigError);
  assert.throws(() => loadPolicy({ heartbeat_minutes: 0 }), /heartbeat_minutes/);
  assert.throws(() => loadPolicy({ member_work_interval_minutes: -1 }), /member_work_interval_minutes/);
  assert.throws(() => loadPolicy({ brief_text: '' }), /brief_text/);
  assert.throws(() => loadPolicy({ deep_round_text: { en: { deep: '' } } }), /deep_round_text/);
  const custom = loadPolicy({ message_max_chars: 80, heartbeat_minutes: 60, member_work_interval_minutes: 0 });
  assert.equal(custom.messageMaxChars, 80);
  assert.equal(custom.heartbeatMinutes, 60);
  assert.equal(custom.memberWorkIntervalMinutes, 0);
});

test('a bare config without a policy key still gets full policy defaults from loadConfig', () => {
  const f = fixture();
  assert.equal(f.config.policy.messageMaxChars, 200);
  assert.equal(f.config.policy.heartbeatMinutes, 180);
  assert.equal(f.config.policy.memberWorkIntervalMinutes, 60);
  f.db.close();
});

test('member_work_interval_minutes defaults to 60 and 0 disables periodic open-task member shifts', async () => {
  const f = fixture({ policy: { member_work_interval_minutes: 0 } });
  const bob = f.db.createMember({ name: 'Bob', role: 'dev' }, at);
  f.db.createTask({ project: 'api', title: 'Backlog item', member_id: bob.id }, { now: at });
  // Mark the initial assignment notice read so only the periodic open-task rule could trigger a shift.
  const unread = f.db.unreadMessages('member', bob.id);
  f.db.markMessagesRead(unread.map((m) => m.id), at);

  assert.equal(f.config.policy.memberWorkIntervalMinutes, 0);
  assert.deepEqual(f.db.listDueMembers({ now: at, workIntervalMinutes: 0 }), []);
  const spawned = [];
  assert.equal(await tick(f.config, {
    store: f.db,
    clock,
    spawnMember: (_, name) => spawned.push(name),
    stdout: sink(),
  }), 0);
  assert.deepEqual(spawned, []);

  // An unread inbox message still makes the member due even when periodic interval is 0.
  sayToMember(f.config, f.db, 'Bob', 'Ping', { now: at });
  assert.equal(await tick(f.config, {
    store: f.db,
    clock,
    spawnMember: (_, name) => spawned.push(name),
    stdout: sink(),
  }), 0);
  assert.deepEqual(spawned, ['Bob']);
  f.db.close();
});

test('message_max_chars flows into the message-style guidance text', () => {
  assert.match(messageStyle(), /at most 200 characters/);
  assert.match(messageStyle({ messageMaxChars: 80 }), /at most 80 characters/);
  assert.match(messageStyle({ maxMessagesPerTurn: 2 }), /at most 2 messages per turn/);
});

test('brief_text and deep_round_text replace only their configured prompt guidance', () => {
  const f = fixture({ policy: { brief_text: 'Review outcomes now.',
    deep_round_text: { en: { deep: 'Investigate one cause thoroughly.' } } } });
  const team = f.db.createTeam({ name: 'Nova' }, at);
  assert.match(buildTeamPrompt(f.config, team, { brief: true, now: new Date(at) }), /Review outcomes now/);
  assert.equal(roundKindSection('English instructions', 'deep', f.config.policy), 'Investigate one cause thoroughly.');
  assert.match(roundKindSection('English instructions', 'sweep', f.config.policy), /Round type: quick sweep/);
  f.db.close();
});

test('default_next_check_minutes appears in the adaptive task report contract', () => {
  const f = fixture({ policy: { default_next_check_minutes: 90 } });
  const member = f.db.createMember({ name: 'Bob' }, at);
  const task = f.db.createTask({ title: 'Review queue', member_id: member.id, recurrence: 'adaptive' }, { now: at });
  assert.match(buildTaskPrompt(f.config, task, { member }).prompt, /"next_check_in_minutes":90/);
  f.db.close();
});

test('heartbeat_minutes and default_next_check_minutes flow into report parsing', () => {
  const now = new Date(at);
  const team = parseReport(answerWith({ summary: 'ok', status: 'active' }), { kind: 'team', now, heartbeatMinutes: 60 });
  assert.equal(team.nextCheckAt, new Date(now.getTime() + 60 * 60_000).toISOString());
  const task = parseReport(answerWith({ summary: 'ok', status: 'active' }), {
    kind: 'task', adaptive: true, now, defaultNextCheckMinutes: 120,
  });
  assert.match(task.warning, /using 2 hours/);
  assert.equal(task.nextCheckAt, new Date(now.getTime() + 120 * 60_000).toISOString());
});

test('policy overrides heartbeat guidance text rendered in the team frame, with the default unchanged', () => {
  const f = fixture();
  const team = f.db.createTeam({ name: 'Nova' }, at);
  const defaultPrompt = buildTeamPrompt(f.config, team, { now: new Date(at) });
  assert.match(defaultPrompt, /your next team round is in 180 minutes/);
  const customConfig = { ...f.config, policy: { ...f.config.policy, heartbeatMinutes: 45, maxMessagesPerTurn: 2 } };
  const customPrompt = buildTeamPrompt(customConfig, team, { now: new Date(at) });
  assert.match(customPrompt, /your next team round is in 45 minutes/);
  assert.match(customPrompt, /Send at most 2 proactive \(unprompted\) messages per team round/);
  f.db.close();
});

test('policy session windows change whether a session resumes', () => {
  const now = new Date(at);
  const owner = { session_id: 's1', session_started_at: new Date(now.getTime() - 20 * 60_000).toISOString() };
  const lastRun = { status: 'ok', ended_at: new Date(now.getTime() - 10 * 60_000).toISOString() };
  assert.equal(planSession(owner, lastRun, now, () => 'new').resume, true);
  assert.equal(planSession(owner, lastRun, now, () => 'new', { resumeWindowMs: 5 * 60_000 }).resume, false);
});
