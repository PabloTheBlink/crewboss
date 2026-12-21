import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { loadConfig, loadPolicy } from '../src/config.js';
import { ConfigError } from '../src/errors.js';
import { isDurableNote, memorySection } from '../src/memory.js';
import { buildMemberPrompt, buildTaskPrompt, buildTeamPrompt, isBriefDue, localDateString, messageStyle, roundKindSection } from '../src/prompts.js';
import { parseReport } from '../src/report-parser.js';
import { planSession, sayToMember, sayToTeam } from '../src/recurring.js';
import { runMember, runRecurringTask, runTeam } from '../src/round.js';
import { openStore } from '../src/store.js';
import { schedulerPass } from '../src/scheduler.js';
import { answerWith, fakeLaunch, makeWorkspace, runCli, sink } from './helpers.js';

const at = '2026-12-06T10:00:00.000Z';
const clock = () => Date.parse(at);

function fixture(config = {}) {
  const ws = makeWorkspace(config);
  return { ...ws, config: loadConfig(ws.configPath), db: openStore(ws.root) };
}

test('team, member, task, and coordinator frames require self-contained user questions', () => {
  const f = fixture({ policy: { coordinator_team: 'Ops' } });
  try {
    const team = f.db.createTeam({ name: 'Ops', goal: 'Coordinate work' }, at);
    const lead = f.db.getTeamLead(team.id);
    const member = f.db.createMember({ name: 'Researcher', team_id: team.id }, at);
    const task = f.db.createTask({ title: 'Review', goal: 'Review work', recurrence: 'adaptive', member_id: lead.id }, { now: at });
    const prompts = [
      buildTeamPrompt(f.config, team, { lead }),
      buildMemberPrompt(f.config, member, { team, lead }),
      buildMemberPrompt(f.config, lead, { team, lead }),
      buildTaskPrompt(f.config, task, { member: lead, team, lead }).prompt,
      buildTaskPrompt(f.config, { ...task, prompt_file: 'agents/dev.md' }, { member: lead, team, lead }).prompt,
    ];
    for (const prompt of prompts) {
      assert.match(prompt, /Every question to the user must stand on its own: state what is being decided, the concrete options, and your recommendation/);
      assert.match(prompt, /Never refer only to "this" or "este criterio" without naming the decision/);
    }
    for (const prompt of [prompts[0], prompts[2], prompts[3]]) {
      assert.match(prompt, /When relaying a question, include the decision, concrete options, and recommendation so it stands on its own/);
    }
  } finally {
    f.db.close();
  }
});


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
    errorBackoffMinutes: 30,
    maxParallelAgents: 3,
    briefText: null,
    deepRoundText: null,
    coordinatorTeam: null,
    opsTeam: null,
    maxProactiveUserMessagesPerDay: null,
  });
  assert.throws(() => loadPolicy({ surprise: 1 }), /policy: unknown keys: surprise/);
  assert.throws(() => loadPolicy({ message_max_chars: 'x' }), ConfigError);
  assert.throws(() => loadPolicy({ heartbeat_minutes: 0 }), /heartbeat_minutes/);
  assert.throws(() => loadPolicy({ member_work_interval_minutes: -1 }), /member_work_interval_minutes/);
  assert.throws(() => loadPolicy({ brief_text: '' }), /brief_text/);
  assert.throws(() => loadPolicy({ deep_round_text: { en: { deep: '' } } }), /deep_round_text/);
  assert.throws(() => loadPolicy({ coordinator_team: '' }), /coordinator_team/);
  assert.throws(() => loadPolicy({ ops_team: 42 }), /ops_team/);
  assert.throws(() => loadPolicy({ max_proactive_user_messages_per_day: -1 }), /max_proactive_user_messages_per_day/);
  const legacy = loadPolicy({ approval: ['Bash(rm:*)'], approval_timeout_minutes: 30 });
  assert.equal('approval' in legacy, false);
  assert.equal('approvalTimeoutMinutes' in legacy, false);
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
  assert.equal(await schedulerPass(f.config, {
    store: f.db,
    clock,
    spawnMember: (_, name) => spawned.push(name),
    stdout: sink(),
  }), 0);
  assert.deepEqual(spawned, []);

  // An unread inbox message still makes the member due even when periodic interval is 0.
  sayToMember(f.config, f.db, 'Bob', 'Ping', { now: at });
  assert.equal(await schedulerPass(f.config, {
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

test('coordinator receives other teams proactive messages and questions and wakes for them', async () => {
  const f = fixture({ policy: { coordinator_team: 'Coord' } });
  const coord = f.db.createTeam({ name: 'Coord', lead: 'Casey' }, at);
  const other = f.db.createTeam({ name: 'Research', lead: 'Rae' }, at);
  const launch = fakeLaunch({ answer: answerWith({ summary: 'Found a result', messages: ['A useful result'], question: 'Choose A or B?', status: 'active' }) });
  assert.equal(await runTeam(f.config, other, { store: f.db, clock, launch, stdout: sink() }), 0);
  assert.equal(f.db.undeliveredMessages().length, 0);
  assert.deepEqual(f.db.unreadMessages('member', f.db.getTeamLead(coord.id).id).map((m) => m.kind), ['update', 'question']);
  assert.match(f.db.unreadMessages('member', f.db.getTeamLead(coord.id).id)[1].text, /Research: Choose A or B/);
  assert.equal(f.db.pendingWakeReasons('team', coord.id).length, 2);
  const coordLaunch = fakeLaunch({ answer: answerWith({ summary: 'Merged', status: 'active' }) });
  await runTeam(f.config, coord, { store: f.db, clock, launch: coordLaunch, stdout: sink() });
  assert.match(coordLaunch.calls[0].prompt, /only voice to the user/);
  assert.match(coordLaunch.calls[0].prompt, /Research: Choose A or B/);
  f.db.close();
});

test('lead member and recurring task messages route through the coordinator', async () => {
  const f = fixture({ policy: { coordinator_team: 'Coord' } });
  const coord = f.db.createTeam({ name: 'Coord', lead: 'Casey' }, at);
  const other = f.db.createTeam({ name: 'Research', lead: 'Rae' }, at);
  const lead = f.db.getTeamLead(other.id);
  const task = f.db.createTask({ title: 'Review signal', member_id: lead.id, recurrence: 'adaptive' }, { now: at });
  const launch = fakeLaunch({ answer: answerWith({ summary: 'Done', messages: ['Signal improved'], status: 'active' }) });
  await runMember(f.config, lead, { store: f.db, clock, launch, stdout: sink() });
  await runRecurringTask(f.config, task, { store: f.db, clock, launch, stdout: sink() });
  assert.equal(f.db.undeliveredMessages().length, 0);
  assert.equal(f.db.unreadMessages('member', f.db.getTeamLead(coord.id).id, { kind: 'update' }).length, 2);
  f.db.close();
});

test('a direct user message in another team thread receives a direct reply', async () => {
  const f = fixture({ policy: { coordinator_team: 'Coord' } });
  const coord = f.db.createTeam({ name: 'Coord', lead: 'Casey' }, at);
  const other = f.db.createTeam({ name: 'Research', lead: 'Rae' }, at);
  sayToTeam(f.config, f.db, other.id, 'Please answer here', { now: at, author: 'Visitor', spawnTeam: () => {} });
  await runTeam(f.config, other, { store: f.db, clock,
    launch: fakeLaunch({ answer: answerWith({ summary: 'Answered', messages: ['Here is the answer'], status: 'active' }) }), stdout: sink() });
  assert.equal(f.db.undeliveredMessages().filter((m) => m.owner_id === other.id && m.text === 'Here is the answer').length, 1);
  assert.equal(f.db.unreadMessages('member', f.db.getTeamLead(coord.id).id).length, 0);
  f.db.close();
});

test('an agent message in another team thread routes its answer through the coordinator', async () => {
  const f = fixture({ policy: { coordinator_team: 'Coord' } });
  const coord = f.db.createTeam({ name: 'Coord', lead: 'Casey' }, at);
  const other = f.db.createTeam({ name: 'Research', lead: 'Rae' }, at);
  const message = sayToTeam(f.config, f.db, other.id, 'Please investigate this', {
    now: at, author: 'Devetty', env: { CREWBOSS_RUN_ID: '42' }, spawnTeam: () => {},
  });
  assert.equal(message.origin, 'agent');
  await runTeam(f.config, other, { store: f.db, clock,
    launch: fakeLaunch({ answer: answerWith({ summary: 'Investigated', messages: ['Research result'], status: 'active' }) }), stdout: sink() });
  assert.equal(f.db.undeliveredMessages().some((m) => m.owner_id === other.id && m.text === 'Research result'), false);
  assert.ok(f.db.unreadMessages('member', f.db.getTeamLead(coord.id).id).some((m) => m.text === 'Research: Research result'));
  f.db.close();
});

test('automatic retry notices go to ops lead and never queue for the channel', async () => {
  const f = fixture({ policy: { ops_team: 'Ops' } });
  const ops = f.db.createTeam({ name: 'Ops', lead: 'Olive' }, at);
  const other = f.db.createTeam({ name: 'Research', lead: 'Rae' }, at);
  await runTeam(f.config, other, { store: f.db, clock, launch: fakeLaunch({ error: new Error('unavailable') }), stdout: sink(), stderr: sink() });
  f.db.deliver('team', other.id, { direction: 'out', kind: 'error', text: 'Older retry notice', at });
  assert.equal(f.db.undeliveredMessages().length, 0);
  assert.equal(f.db.listMessages('team', other.id).filter((m) => m.direction === 'out' && m.kind === 'update').length, 1);
  assert.match(f.db.unreadMessages('member', f.db.getTeamLead(ops.id).id)[0].text, /Research: I couldn't finish/);
  assert.equal(f.db.pendingWakeReasons('team', ops.id).length, 1);
  const opsLaunch = fakeLaunch({ answer: answerWith({ summary: 'Reviewed', status: 'active' }) });
  await runMember(f.config, f.db.getTeamLead(ops.id), { store: f.db, clock, launch: opsLaunch, stdout: sink() });
  assert.match(opsLaunch.calls[0].prompt, /Review internal retry errors and escalate only important failures/);
  f.db.close();
});

test('daily proactive cap holds excess updates for the next brief while answers and questions pass', async () => {
  const f = fixture({ policy: { coordinator_team: 'Coord', max_proactive_user_messages_per_day: 1 } });
  const coord = f.db.createTeam({ name: 'Coord', lead: 'Casey' }, at);
  let time = clock();
  const run = async (answer) => {
    const result = await runTeam(f.config, coord, { store: f.db, clock: () => time,
      launch: fakeLaunch({ answer: answerWith({ summary: 'Done', status: 'active', ...answer }) }), stdout: sink() });
    time += 60_000;
    return result;
  };
  await run({ messages: ['First'] });
  await run({ messages: ['Held'], question: 'Need a decision?' });
  sayToTeam(f.config, f.db, coord.id, 'What happened?', { now: at, spawnTeam: () => {} });
  await run({ messages: ['Answer'] });
  assert.deepEqual(f.db.undeliveredMessages().map((m) => m.text), ['First', 'Need a decision?', 'Answer']);
  assert.deepEqual(f.db.heldTeamMessages(coord.id).map((m) => m.text), ['Held']);
  const next = () => Date.parse('2026-12-07T10:00:00.000Z');
  const briefLaunch = fakeLaunch({ answer: answerWith({ summary: 'Briefed', messages: ['Daily brief'], status: 'active' }) });
  await runTeam(f.config, coord, { store: f.db, clock: next, brief: true, launch: briefLaunch, stdout: sink() });
  assert.match(briefLaunch.calls[0].prompt, /Held proactive updates for this brief[\s\S]*Held/);
  assert.equal(f.db.undeliveredMessages().at(-1).text, 'Daily brief');
  assert.equal(f.db.heldTeamMessages(coord.id).length, 0);
  f.db.close();
});

test('same-day daily brief bypasses proactiveCap, marks last_brief_on and held messages read, and does not loop', async () => {
  const f = fixture({ policy: { coordinator_team: 'Coord', max_proactive_user_messages_per_day: 1 } });
  const day = new Date(2026, 11, 6, 9, 0, 0, 0);
  const coord = f.db.createTeam({ name: 'Coord', lead: 'Casey', brief_at: '10:00' }, day.toISOString());
  let time = day.getTime();
  const run = async (answer) => {
    const result = await runTeam(f.config, coord, { store: f.db, clock: () => time,
      launch: fakeLaunch({ answer: answerWith({ summary: 'Done', status: 'active', ...answer }) }), stdout: sink() });
    time += 60_000;
    return result;
  };
  await run({ messages: ['First proactive'] });
  await run({ messages: ['Held proactive'] });
  assert.deepEqual(f.db.heldTeamMessages(coord.id).map((m) => m.text), ['Held proactive']);

  // Same local day at 10:00: proactive cap is already reached and brief is due.
  const briefAt = new Date(2026, 11, 6, 10, 0, 0, 0);
  assert.equal(isBriefDue(f.db.getTeam(coord.id), briefAt), true);
  const briefLaunch = fakeLaunch({ answer: answerWith({ summary: 'Briefed', messages: ['Same-day brief'], status: 'active' }) });
  await runTeam(f.config, coord, { store: f.db, clock: () => briefAt.getTime(), launch: briefLaunch, stdout: sink() });

  assert.match(briefLaunch.calls[0].prompt, /Held proactive updates for this brief[\s\S]*Held proactive/);
  const delivered = f.db.undeliveredMessages().filter((m) => m.owner_id === coord.id);
  assert.equal(delivered.at(-1).text, 'Same-day brief');
  assert.equal(delivered.at(-1).kind, 'message');
  assert.equal(f.db.heldTeamMessages(coord.id).length, 0);
  const updated = f.db.getTeam(coord.id);
  assert.equal(updated.last_brief_on, localDateString(briefAt));
  assert.equal(isBriefDue(updated, new Date(briefAt.getTime() + 2 * 60_000)), false);
  f.db.close();
});

test('daily brief still delivers and does not loop when max_proactive_user_messages_per_day is 0', async () => {
  const f = fixture({ policy: { coordinator_team: 'Coord', max_proactive_user_messages_per_day: 0 } });
  const morning = new Date(2026, 11, 6, 9, 0, 0, 0);
  const coord = f.db.createTeam({ name: 'Coord', lead: 'Casey', brief_at: '10:00' }, morning.toISOString());
  await runTeam(f.config, coord, { store: f.db, clock: () => morning.getTime(),
    launch: fakeLaunch({ answer: answerWith({ summary: 'Done', messages: ['Held under zero cap'], status: 'active' }) }), stdout: sink() });
  assert.deepEqual(f.db.heldTeamMessages(coord.id).map((m) => m.text), ['Held under zero cap']);

  const briefTime = new Date(2026, 11, 6, 10, 0, 0, 0);
  await runTeam(f.config, coord, { store: f.db, clock: () => briefTime.getTime(),
    launch: fakeLaunch({ answer: answerWith({ summary: 'Briefed', messages: ['Zero-cap brief'], status: 'active' }) }), stdout: sink() });
  assert.deepEqual(f.db.undeliveredMessages().map((m) => m.text), ['Zero-cap brief']);
  assert.equal(f.db.heldTeamMessages(coord.id).length, 0);
  const updated = f.db.getTeam(coord.id);
  assert.equal(updated.last_brief_on, localDateString(briefTime));
  assert.equal(isBriefDue(updated, new Date(briefTime.getTime() + 2 * 60_000)), false);
  f.db.close();
});

test('default policy keeps independent team messages and questions on their own threads', async () => {
  const f = fixture();
  const team = f.db.createTeam({ name: 'Research', lead: 'Rae' }, at);
  await runTeam(f.config, team, { store: f.db, clock,
    launch: fakeLaunch({ answer: answerWith({ summary: 'Done', messages: ['Result'], question: 'Approve?', status: 'active' }) }), stdout: sink() });
  assert.deepEqual(f.db.undeliveredMessages().map((m) => [m.owner_id, m.kind]), [[team.id, 'message'], [team.id, 'question']]);
  f.db.close();
});
