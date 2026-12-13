import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { runAgent } from '../src/agent.js';
import { loadConfig } from '../src/config.js';
import { buildMemberPrompt, selectMemberTask } from '../src/prompts.js';
import { sayToMember, validateMemberName } from '../src/recurring.js';
import { runMember, runRecurringTask, runTeam } from '../src/round.js';
import { schedulerPass } from '../src/scheduler.js';
import { sayToRun } from '../src/events.js';
import { startMcpServer } from '../src/mcp.js';
import { isValidScope } from '../src/memory.js';
import { makeRoutes } from '../src/server.js';
import { MIGRATIONS, migrate, openStore } from '../src/store.js';
import { answerWith, fakeLaunch, json, makeWorkspace, pluginSpawn, runCli, sink, tmpDir } from './helpers.js';

const at = '2026-12-06T10:00:00.000Z';
const clock = () => Date.parse(at);

function fixture(config = {}) {
  const ws = makeWorkspace(config);
  return { ...ws, config: loadConfig(ws.configPath), db: openStore(ws.root) };
}

function fakeDetachedSpawn() {
  const calls = [];
  const spawn = (command, args, options) => {
    calls.push({ command, args, options });
    return { pid: 6200 + calls.length, on() {}, unref() {} };
  };
  spawn.calls = calls;
  return spawn;
}

test('migration 23 migrates teams to lead members, moves duty ownership, attributes team runs, and preserves team memory', () => {
  const file = path.join(tmpDir(), 'v22-to-v23.db');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON');
  assert.equal(migrate(db, MIGRATIONS.slice(0, 22)), 22);

  const t1 = '2026-12-01T08:00:00.000Z';
  const t2 = '2026-12-01T09:00:00.000Z';

  // Seed v22 teams with persona/size/mode, team runs, duties with team_id, messages, and team: memory.
  db.prepare(`INSERT INTO teams (id, name, goal, persona, size, mode, rules, brief_at, created_at, updated_at)
    VALUES ('aa11bb22', 'Ops', 'Keep uptime high', 'dev', 'small', 'write', 'allow: read logs', '08:30', ?, ?)`).run(t1, t2);
  db.prepare(`INSERT INTO teams (id, name, goal, persona, size, mode, rules, created_at, updated_at)
    VALUES ('cc33dd44', 'Growth', 'Grow signups', NULL, NULL, 'read', '', ?, ?)`).run(t1, t2);
  db.prepare(`INSERT INTO runs (id, kind, name, status, started_at, ended_at, summary, team_id, actions)
    VALUES (10, 'team', 'Ops', 'ok', ?, ?, 'Ops round done', 'aa11bb22', '["Checked"]')`).run(t1, t2);
  db.prepare(`INSERT INTO duties (id, title, goal, team_id, status, next_check_at, created_at, updated_at)
    VALUES ('resp0001', 'Queue', 'Drain queue', 'aa11bb22', 'active', ?, ?, ?)`).run(t2, t1, t2);
  db.prepare(`INSERT INTO duties (id, title, goal, team_id, status, next_check_at, created_at, updated_at)
    VALUES ('solo0001', 'Solo', 'Check backups', NULL, 'active', ?, ?, ?)`).run(t2, t1, t2);
  db.prepare(`INSERT INTO messages (owner_kind, owner_id, direction, kind, text, at)
    VALUES ('team', 'aa11bb22', 'in', 'message', 'Status?', ?)`).run(t1);
  db.prepare(`INSERT INTO memory (scope, text, author, created_at, updated_at)
    VALUES ('team:aa11bb22', 'PREFERENCE: concise summaries', 'team:aa11bb22', ?, ?)`).run(t1, t1);

  assert.equal(migrate(db, MIGRATIONS.slice(0, 23)), 23);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);

  // teams dropped persona/size/mode; duties replaced team_id with member_id.
  const teamCols = db.prepare('PRAGMA table_info(teams)').all().map((c) => c.name);
  for (const dropped of ['persona', 'size', 'mode']) assert.ok(!teamCols.includes(dropped), dropped);
  const dutyCols = db.prepare('PRAGMA table_info(duties)').all().map((c) => c.name);
  assert.ok(!dutyCols.includes('team_id'));
  assert.ok(dutyCols.includes('member_id'));

  // Lead members created from existing teams with persona/size/mode preserved.
  const opsLead = db.prepare("SELECT * FROM members WHERE team_id = 'aa11bb22' AND lead = 1").get();
  assert.ok(opsLead);
  assert.match(opsLead.id, /^[a-f0-9]{8}$/);
  assert.equal(opsLead.name, 'Ops');
  assert.equal(opsLead.role, 'dev');
  assert.equal(opsLead.size, 'small');
  assert.equal(opsLead.mode, 'write');
  const growthLead = db.prepare("SELECT * FROM members WHERE team_id = 'cc33dd44' AND lead = 1").get();
  assert.ok(growthLead);
  assert.equal(growthLead.name, 'Growth');
  assert.equal(growthLead.role, null);
  assert.equal(growthLead.size, null);
  assert.equal(growthLead.mode, 'read');

  // Existing team runs got member_id = lead; duties moved to lead; standalone kept NULL.
  assert.equal(db.prepare('SELECT member_id FROM runs WHERE id = 10').get().member_id, opsLead.id);
  assert.equal(db.prepare("SELECT member_id FROM duties WHERE id = 'resp0001'").get().member_id, opsLead.id);
  assert.equal(db.prepare("SELECT member_id FROM duties WHERE id = 'solo0001'").get().member_id, null);

  // Team memory and messages preserved; member mailbox and member run kind work; triggers cascade.
  assert.deepEqual(db.prepare('SELECT scope, text FROM memory').all().map((r) => [r.scope, r.text]), [
    ['team:aa11bb22', 'PREFERENCE: concise summaries'],
  ]);
  assert.equal(db.prepare("SELECT text FROM messages WHERE owner_kind = 'team' AND owner_id = 'aa11bb22'").get().text, 'Status?');
  db.prepare("INSERT INTO messages (owner_kind, owner_id, direction, kind, text, at) VALUES ('member', ?, 'in', 'message', 'Hi', ?)").run(opsLead.id, t2);
  db.prepare("INSERT INTO runs (kind, name, member_id, status, started_at) VALUES ('member', 'Ops', ?, 'ok', ?)").run(opsLead.id, t2);

  // Deleting a team clears lead=0 and sets team_id=NULL without violating CHECK.
  db.prepare("DELETE FROM teams WHERE id = 'cc33dd44'").run();
  const formerLead = db.prepare('SELECT team_id, lead FROM members WHERE id = ?').get(growthLead.id);
  assert.deepEqual({ ...formerLead }, { team_id: null, lead: 0 });

  // Deleting a member cascades its mailbox messages.
  db.prepare('DELETE FROM members WHERE id = ?').run(opsLead.id);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE owner_kind = 'member' AND owner_id = ?").get(opsLead.id).n, 0);
  assert.equal(db.prepare("SELECT member_id FROM duties WHERE id = 'resp0001'").get().member_id, null);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  db.close();
});

test('one lead per team is enforced on create and update, and leads require a team', () => {
  const f = fixture();
  const team = f.db.createTeam({ name: 'Ops', lead: 'Alice', lead_role: 'dev' }, at);
  assert.equal(team.lead.name, 'Alice');

  // Cannot create a second lead for the same team.
  assert.throws(() => f.db.createMember({ name: 'Bob', team_id: team.id, lead: true }, at), /team already has a lead/);

  // Cannot create a lead without a team.
  assert.throws(() => f.db.createMember({ name: 'Lonely', lead: true }, at), /lead member must belong to a team/);

  // Non-lead member can be added, cannot be promoted while Alice is lead.
  const bob = f.db.createMember({ name: 'Bob', team_id: team.id, role: 'dev' }, at);
  assert.equal(bob.lead, false);
  assert.throws(() => f.db.updateMember(bob.id, { lead: true }, at), /team already has a lead/);

  // Demoting Alice allows promoting Bob.
  assert.equal(f.db.updateMember(team.lead.id, { lead: false }, at).lead, false);
  assert.equal(f.db.updateMember(bob.id, { lead: true }, at).lead, true);
  assert.equal(f.db.getTeamLead(team.id).id, bob.id);

  // Detaching a lead from its team clears lead automatically; explicit team_id=null + lead=true is rejected.
  assert.throws(() => f.db.updateMember(bob.id, { team_id: null, lead: true }, at), /lead member must belong to a team/);
  const detached = f.db.updateMember(bob.id, { team_id: null }, at);
  assert.equal(detached.team_id, null);
  assert.equal(detached.lead, false);
  assert.equal(f.db.getTeamLead(team.id), null);
  f.db.close();
});

test('member names validate display names and member memory scope validates 8-char hex IDs', () => {
  for (const ok of ['Ada', 'Ada Lovelace', 'dev-1', 'qa_bot', 'Ops 2']) {
    assert.equal(validateMemberName(ok), ok);
  }
  for (const bad of ['', '   ', 'a/b', 'a:b', 'line\nbreak', 'double  space', '@alice', 'x'.repeat(81)]) {
    assert.throws(() => validateMemberName(bad), /member name/, bad);
  }
  assert.equal(isValidScope('member:a1b2c3d4'), true);
  assert.equal(isValidScope('member:not-hex'), false);
  assert.equal(isValidScope('member:a1b2c3d'), false);
  assert.equal(isValidScope('member:'), false);
});

test('team round is lead-driven, uses lead role/tier/mode and member memory, and lead frame lists members with tasks and last runs', async () => {
  const f = fixture();
  const team = f.db.createTeam({ name: 'Ops', goal: 'Zero unplanned downtime', lead: 'Alice', lead_role: 'dev' }, at);
  f.db.updateMember(team.lead.id, { size: 'small', mode: 'read' }, at);
  const bob = f.db.createMember({ name: 'Bob', team_id: team.id, role: 'dev' }, at);
  const carol = f.db.createMember({ name: 'Carol', team_id: team.id }, at);
  f.db.setMemberPaused(carol.id, true, at);

  // Give Bob two open tasks and one completed task (completed must not appear), plus a finished run.
  const t1 = f.db.createTask({ project: 'infra', title: 'Rotate TLS cert', member_id: bob.id, priority: 'high' }).id;
  const t2 = f.db.createTask({ project: 'infra', title: 'Tune worker pool', member_id: bob.id }).id;
  const tDone = f.db.createTask({ project: 'infra', title: 'Old done task', member_id: bob.id }).id;
  f.db.updateTask(tDone, { status: 'done' });
  const bobRun = f.db.startRun({ kind: 'member', name: 'Bob', memberId: bob.id, startedAt: at });
  f.db.finishRun(bobRun, { status: 'ok', summary: 'Checked load balancer metrics', endedAt: at });

  // Add both team memory and Alice's member memory.
  f.db.addMemory({ scope: `team:${team.id}`, text: 'Team rule: always check staging first' });
  f.db.addMemory({ scope: `member:${team.lead.id}`, text: 'Alice habit: summarize latency p95' });

  const launch = fakeLaunch({
    answer: answerWith({ summary: 'Reviewed team status', actions: ['Checked members'], messages: ['All good.'], status: 'active' }),
  });
  assert.equal(await runTeam(f.config, f.db.getTeam(team.id), { store: f.db, clock, launch, stdout: sink() }), 0);

  // Lead's tier (small -> haiku) and mode (read) drove the round.
  assert.equal(launch.calls[0].candidate.model, 'haiku');
  assert.equal(launch.calls[0].opts.mode, 'read');

  const prompt = launch.calls[0].prompt;
  for (const phrase of [
    'Executing dev soul.',
    'You are Alice, lead of team Ops.',
    "Your team's goal: Zero unplanned downtime",
    'Team rule: always check staging first',
    'Alice habit: summarize latency p95',
    '# Team members',
    'Alice [lead, role: dev, active]',
    `Bob [role: dev, active] open tasks: 2 (#${t1} "Rotate TLS cert", #${t2} "Tune worker pool"); last run: ${at} [ok] Checked load balancer metrics`,
    'Carol [role: none, paused] open tasks: none; last run: no runs yet',
  ]) {
    assert.ok(prompt.includes(phrase), phrase);
  }
  assert.ok(!prompt.includes('Old done task'));

  // Team run attributed to lead member.
  const runs = f.db.listRuns({ kind: 'team', teamId: team.id });
  assert.equal(runs.length, 1);
  assert.equal(runs[0].member_id, team.lead.id);
  f.db.close();
});

test('recurring task owned by a member uses member role, tier, and memory, respects member pause, and reports updates to the team lead', async () => {
  const f = fixture();
  const team = f.db.createTeam({ name: 'Ops', lead: 'Alice', brief_at: null }, at);
  const bob = f.db.createMember({ name: 'Bob', team_id: team.id, role: 'dev', size: 'small' }, at);
  f.db.addMemory({ scope: `member:${bob.id}`, text: 'Bob note: restart workers softly' });
  const task = f.db.createTask({ title: 'Workers', goal: 'Keep workers healthy', member_id: bob.id, recurrence: 'adaptive' }, { now: at });
  assert.equal(task.member_id, bob.id);
  assert.equal(task.team_id, team.id);

  // Pausing Bob skips the task in both schedulerPass and runRecurringTask.
  f.db.setMemberPaused(bob.id, true, at);
  const skippedLaunch = fakeLaunch({ answer: answerWith({ summary: 'Should not run', status: 'active', next_check_in_minutes: 60 }) });
  const skippedSpawn = fakeDetachedSpawn();
  assert.equal(await schedulerPass(f.config, { store: f.db, clock, launch: skippedLaunch, spawn: skippedSpawn, stdout: sink() }), 0);
  assert.equal(skippedSpawn.calls.length, 0);
  assert.equal(await runRecurringTask(f.config, task, { store: f.db, clock, launch: skippedLaunch, stdout: sink() }), 0);
  assert.equal(skippedLaunch.calls.length, 0);

  // Resuming Bob runs the task with Bob's role, tier (small -> haiku), and member memory.
  f.db.setMemberPaused(bob.id, false, at);
  const launch = fakeLaunch({
    answer: answerWith({ summary: 'Workers healthy', messages: ['Restarted 1 stale worker.'], status: 'active', next_check_in_minutes: 60 }),
  });
  assert.equal(await runRecurringTask(f.config, task, { store: f.db, clock, launch, stdout: sink() }), 0);
  assert.equal(launch.calls[0].candidate.model, 'haiku');
  assert.match(launch.calls[0].prompt, /Executing dev soul\./);
  assert.match(launch.calls[0].prompt, /Bob note: restart workers softly/);

  // Run carries member_id = bob.id and update lands in lead's inbox and wakes the team lead.
  assert.equal(f.db.listRuns({ kind: 'task', taskId: task.id })[0].member_id, bob.id);
  const leadInbox = f.db.unreadMessages('member', team.lead.id);
  assert.equal(leadInbox.length, 1);
  assert.equal(leadInbox[0].kind, 'update');
  assert.equal(leadInbox[0].author, 'Bob');
  assert.equal(leadInbox[0].text, 'Workers: Restarted 1 stale worker.');
  assert.deepEqual(f.db.pendingWakeReasons('team', team.id), ['update from Workers']);
  f.db.close();
});

test('member say makes member due and scheduler pass spawns its shift detached with its own lock', async () => {
  const f = fixture();
  const team = f.db.createTeam({ name: 'Ops', lead: 'Alice', brief_at: null }, at);
  const bob = f.db.createMember({ name: 'Bob', team_id: team.id, role: 'dev' }, at);
  const carol = f.db.createMember({ name: 'Carol', team_id: team.id, role: 'dev' }, at);
  f.db.setMemberPaused(carol.id, true, at);

  // Nobody is due initially.
  assert.deepEqual(f.db.listDueMembers(), []);

  // Messaging Bob and Carol (paused) delivers to their mailboxes; only Bob is due.
  const msg = sayToMember(f.config, f.db, 'Bob', 'Check ticket #42', { now: at, author: 'Alice' });
  sayToMember(f.config, f.db, 'Carol', 'Wait until resumed', { now: at, author: 'Alice' });
  assert.equal(msg.owner_kind, 'member');
  assert.equal(msg.owner_id, bob.id);
  assert.deepEqual(f.db.listDueMembers().map((m) => m.name), ['Bob']);

  const spawn = fakeDetachedSpawn();
  assert.equal(await schedulerPass(f.config, { store: f.db, clock, spawn, stdout: sink() }), 0);
  assert.equal(spawn.calls.length, 1);
  assert.deepEqual(spawn.calls[0].args.slice(-3), ['member', 'run', 'Bob']);

  // A held member lock prevents the scheduler from spawning a duplicate shift.
  fs.mkdirSync(path.join(f.config.logsDir, 'members'), { recursive: true });
  fs.writeFileSync(path.join(f.config.logsDir, 'members', `${bob.id}.lock`), `${process.pid}\n`);
  assert.equal(await schedulerPass(f.config, { store: f.db, clock, spawn, stdout: sink() }), 0);
  assert.equal(spawn.calls.length, 1);
  fs.rmSync(path.join(f.config.logsDir, 'members', `${bob.id}.lock`));

  // Pausing the team also prevents the scheduler from spawning Bob's shift while keeping his unread message.
  f.db.setTeamPaused(team.id, true, at);
  assert.deepEqual(f.db.listDueMembers(), []);
  assert.equal(await schedulerPass(f.config, { store: f.db, clock, spawn, stdout: sink() }), 0);
  assert.equal(spawn.calls.length, 1);
  assert.equal(f.db.unreadMessages('member', bob.id).length, 1);
  f.db.close();
});

test('lead inbox and assigned tasks are handled by the team round, not a member shift', async () => {
  const f = fixture();
  const team = f.db.createTeam({ name: 'Ops', lead: 'Alice', brief_at: null }, at);
  const lead = team.lead;
  f.db.deliver('member', lead.id, {
    direction: 'in', kind: 'message', text: 'Review the launch plan', author: 'Bob', origin: 'agent', at,
  });
  const task = f.db.createTask({ project: 'api', title: 'Review rollout checklist', member_id: lead.id }, { now: at });
  const pendingQuestion = {
    id: 100, at, direction: 'out', kind: 'question', origin: 'agent', text: 'Which rollout window should I use?',
  };
  const memberPrompt = buildMemberPrompt(f.config, lead, {
    team: f.db.getTeam(team.id), lead, messages: [pendingQuestion],
  });
  assert.match(memberPrompt, /# Pending user questions[\s\S]*Which rollout window should I use\?/);
  assert.match(memberPrompt, /At most send one reminder per pending question in any 24-hour period/);

  const addressedToLead = sayToMember(f.config, f.db, lead.id, 'Please confirm the launch window', { now: at, author: 'User' });
  assert.equal(addressedToLead.owner_kind, 'team');
  assert.equal(addressedToLead.owner_id, team.id);
  assert.deepEqual(f.db.listDueMembers({ now: at }).map((member) => member.name), []);
  assert.deepEqual(f.db.listDueTeams(at).map((dueTeam) => dueTeam.id), [team.id]);

  const launch = fakeLaunch({ answer: answerWith({ summary: 'Reviewed launch plan' }) });
  assert.equal(await runTeam(f.config, team, { store: f.db, clock, launch, stdout: sink() }), 0);
  const prompt = launch.calls[0].prompt;
  assert.match(prompt, /Review the launch plan/);
  assert.match(prompt, /Please confirm the launch window/);
  assert.match(prompt, new RegExp(`#${task.id}.*Review rollout checklist`));
  assert.equal(f.db.unreadMessages('member', lead.id).length, 0);
  assert.equal(f.db.unreadMessages('team', team.id).length, 0);
  assert.deepEqual(f.db.listDueMembers({ now: at }).map((member) => member.name), []);
  f.db.close();
});

test('member shift reads inbox and open tasks, saves memory, and delivers updates to lead inbox', async () => {
  const f = fixture();
  const team = f.db.createTeam({ name: 'Ops', goal: 'Keep API fast', lead: 'Alice', lead_role: 'dev' }, at);
  const bob = f.db.createMember({ name: 'Bob', team_id: team.id, role: 'dev', size: 'small' }, at);
  f.db.addMemory({ scope: `member:${bob.id}`, text: 'Bob note: check Redis first' });
  const other = f.db.createMember({ name: 'Other' }, at);
  const taskId = f.db.createTask({ project: 'api', title: 'Investigate p99 spike', member_id: bob.id, priority: 'high' }).id;
  f.db.createTask({ project: 'api', title: 'Someone else task', member_id: other.id });
  sayToMember(f.config, f.db, 'Bob', 'Look at the /search latency spike', { now: at, author: 'Alice' });

  // Dry run shows prompt without marking inbox read, changing task status, or recording a run.
  const dry = sink();
  assert.equal(await runMember(f.config, bob, { store: f.db, clock, dryRun: true, stdout: dry }), 0);
  assert.match(dry.text(), /Look at the \/search latency spike/);
  assert.match(dry.text(), new RegExp(`#${taskId}.*Investigate p99 spike`));
  assert.equal(f.db.unreadMessages('member', bob.id).length, 2);
  assert.equal(f.db.getTask(taskId).status, 'open');
  assert.equal(f.db.listRuns({ kind: 'member', memberId: bob.id }).length, 0);

  // Real shift runs with Bob's role/tier/memory, records kind='member', marks inbox read, and sends update to Alice's inbox.
  const launch = fakeLaunch({
    answer: answerWith({
      summary: 'Found missing Redis index on search cache',
      actions: ['Inspected slowlog'],
      messages: ['Search spike is a missing Redis index; patch ready.'],
      memory: ['Redis search cache uses db 2'],
      findings: [{ severity: 'high', title: 'Missing cache index', evidence: 'p99 1.2s', proposal: 'Add index' }],
    }),
  });
  assert.equal(await runMember(f.config, bob, { store: f.db, clock, launch, stdout: sink() }), 0);
  assert.equal(launch.calls[0].candidate.model, 'haiku');
  const prompt = launch.calls[0].prompt;
  assert.match(prompt, /Executing dev soul\./);
  assert.match(prompt, /Your team's goal: Keep API fast/);
  assert.match(prompt, /Bob note: check Redis first/);
  assert.match(prompt, /Look at the \/search latency spike/);
  assert.match(prompt, new RegExp(`#${taskId}.*Investigate p99 spike`));
  assert.ok(!prompt.includes('Someone else task'));

  const [run] = f.db.listRuns({ kind: 'member', memberId: bob.id });
  assert.equal(run.kind, 'member');
  assert.equal(run.name, 'Bob');
  assert.equal(run.status, 'issues');
  assert.equal(run.summary, 'Found missing Redis index on search cache');
  assert.equal(f.db.unreadMessages('member', bob.id).length, 0);
  assert.ok(f.db.listMemory({ scopes: [`member:${bob.id}`] }).some((n) => n.text === 'Redis search cache uses db 2'));

  // Update landed in lead Alice's inbox as kind='update' and woke team Ops.
  const leadInbox = f.db.unreadMessages('member', team.lead.id);
  assert.equal(leadInbox.length, 1);
  assert.equal(leadInbox[0].kind, 'update');
  assert.equal(leadInbox[0].author, 'Bob');
  assert.equal(leadInbox[0].text, 'Search spike is a missing Redis index; patch ready.');
  assert.deepEqual(f.db.pendingWakeReasons('team', team.id), ['update from Bob']);

  // The scheduler pass spawns team Ops (and Other, who has an open assigned task), and does NOT double-spawn member run Alice for the update.
  const schedulerSpawn = fakeDetachedSpawn();
  assert.equal(await schedulerPass(f.config, { store: f.db, clock, spawn: schedulerSpawn, stdout: sink() }), 0);
  const spawnedCmds = schedulerSpawn.calls.map((c) => c.args.slice(-3));
  assert.ok(spawnedCmds.some((a) => a.join(' ') === `team run ${team.id}`));
  assert.ok(spawnedCmds.some((a) => a.join(' ') === 'member run Other'));
  assert.ok(!spawnedCmds.some((a) => a.join(' ') === 'member run Alice'));

  // Lead's team round sees Bob's update and marks it read on completion.
  const leadLaunch = fakeLaunch({ answer: answerWith({ summary: 'Relayed Bob finding', messages: ['Bob found a missing Redis index.'], status: 'active' }) });
  assert.equal(await runTeam(f.config, f.db.getTeam(team.id), { store: f.db, clock, launch: leadLaunch, stdout: sink() }), 0);
  assert.match(leadLaunch.calls[0].prompt, /# Unread member updates[\s\S]*Bob: Search spike is a missing Redis index; patch ready\./);
  assert.equal(f.db.unreadMessages('member', team.lead.id).length, 0);
  f.db.close();
});

test('messages addressed to a lead enter the team thread and lead output goes to the channel', async () => {
  const f = fixture({ channel: { command: ['channel'] } });
  const team = f.db.createTeam({ name: 'Ops', lead: 'Alice', lead_role: 'dev' }, at);
  const inbound = sayToMember(f.config, f.db, 'Alice', 'Give me a quick status check', { now: at, author: 'User' });
  assert.equal(inbound.owner_kind, 'team');
  assert.deepEqual(f.db.listDueMembers().map((m) => m.name), []);

  const channelSpawn = pluginSpawn(({ args }) => json({ result: { ref: `ext-${args.message_id}` } }));
  const launch = fakeLaunch({ answer: answerWith({ summary: 'Checked status', messages: ['All services healthy.'] }) });
  assert.equal(await runMember(f.config, team.lead, { store: f.db, clock, launch, channelSpawn, stdout: sink() }), 0);

  const teamMsgs = f.db.listMessages('team', team.id, { conversationOnly: true });
  assert.equal(teamMsgs.length, 2);
  assert.deepEqual(teamMsgs.map((message) => [message.direction, message.kind, message.author, message.text]), [
    ['in', 'message', 'User', 'Give me a quick status check'],
    ['out', 'message', 'Alice', 'All services healthy.'],
  ]);
  assert.equal(channelSpawn.calls.length, 1);
  assert.equal(JSON.parse(channelSpawn.calls[0].input).args.text, 'All services healthy.');
  f.db.close();
});

test('agent --member uses member role, tier, mode, and memory, stores member_id, and saves say answers to member memory', async () => {
  const f = fixture();
  const team = f.db.createTeam({ name: 'Ops', lead: 'Alice' }, at);
  const bob = f.db.createMember({ name: 'Bob', team_id: team.id, role: 'dev', size: 'small', mode: 'read' }, at);
  const generic = f.db.createMember({ name: 'Helper', team_id: team.id, size: 'small', mode: 'read' }, at);
  f.db.addMemory({ scope: `member:${bob.id}`, text: 'Bob prefers concise diffs' });

  // CLI: crewboss agent --member Bob "<task>" (persona omitted -> uses Bob's role)
  const launch = fakeLaunch({ answer: 'Audit done.' });
  const stdout = sink(); const stderr = sink();
  const code = await runCli(['agent', '--member', 'Bob', 'Audit auth module'], {
    cwd: f.root, store: f.db, launch, stdout, stderr,
  });
  assert.equal(code, 0, stderr.text());
  assert.equal(launch.calls[0].candidate.model, 'haiku');
  assert.equal(launch.calls[0].opts.mode, 'read');
  assert.match(launch.calls[0].prompt, /Executing dev soul\./);
  assert.match(launch.calls[0].prompt, /Bob prefers concise diffs/);
  assert.match(launch.calls[0].prompt, /# Task\n\nAudit auth module/);

  const [memberRun] = f.db.listRuns({ kind: 'agent', memberId: bob.id });
  assert.equal(memberRun.member_id, bob.id);
  assert.equal(memberRun.name, 'Bob');

  // sayToRun on a member-attributed run stores Q/A in member:<id> memory (not persona:dev).
  const activeRunId = f.db.startRun({ kind: 'agent', name: 'Bob', memberId: bob.id });
  f.db.deliver('run', activeRunId, { direction: 'out', kind: 'question', text: 'Use staging?' });
  const activeRun = f.db.getRun(activeRunId);
  const reply = sayToRun(f.db, activeRun, 'Yes, use staging');
  assert.equal(reply.remembered, true);
  assert.ok(f.db.listMemory({ scopes: [`member:${bob.id}`] }).some((n) => n.text === 'Q: Use staging? A: Yes, use staging'));
  assert.equal(f.db.listMemory({ scopes: ['persona:dev'] }).length, 0);

  // Generic member without role works with agent --member.
  assert.equal(await runAgent(f.config, null, 'Check readme', { member: generic.name, store: f.db, launch, stdout: sink(), stderr: sink() }), 0);
  assert.equal(f.db.listRuns({ kind: 'agent', memberId: generic.id }).length, 1);

  // Ad-hoc agent <persona> without --member still works and stores member_id = null.
  assert.equal(await runAgent(f.config, 'dev', 'Ad-hoc task', { store: f.db, launch, stdout: sink(), stderr: sink() }), 0);
  const adHoc = f.db.listRuns({ kind: 'agent', name: 'dev' })[0];
  assert.equal(adHoc.member_id, null);
  f.db.close();
});

test('member CLI, MCP, and HTTP operations cover full lifecycle and team show includes members', async () => {
  const f = fixture();
  const team = f.db.createTeam({ name: 'Ops', goal: 'Keep prod healthy', lead: 'Alice', lead_role: 'dev' }, at);
  f.db.close();

  const callCli = async (argv, expected = 0, extra = {}) => {
    const stdout = sink(); const stderr = sink();
    const code = await runCli(argv, { cwd: f.root, stdout, stderr, now: clock, ...extra });
    assert.equal(code, expected, stderr.text());
    return { out: stdout.text(), err: stderr.text() };
  };

  // CLI: member add, list, show, update, pause, resume, say, messages, run, rm
  const added = JSON.parse((await callCli(['member', 'add', 'Bob', '--team', 'Ops', '--role', 'dev', '--size', 'small', '--mode', 'read', '--json'])).out);
  assert.equal(added.name, 'Bob');
  assert.equal(added.team_id, team.id);
  assert.equal(added.role, 'dev');
  assert.equal(added.lead, false);

  const listed = JSON.parse((await callCli(['member', 'list', '--team', 'Ops', '--json'])).out);
  assert.deepEqual(listed.map((m) => m.name), ['Alice', 'Bob']);

  const paused = JSON.parse((await callCli(['member', 'pause', 'Bob', '--json'])).out);
  assert.equal(paused.paused_at, at);
  const resumed = JSON.parse((await callCli(['member', 'resume', 'Bob', '--json'])).out);
  assert.equal(resumed.paused_at, null);

  await callCli(['member', 'say', 'Bob', 'Check alerts', '--author', 'Alice']);
  const msgs = JSON.parse((await callCli(['member', 'messages', 'Bob', '--json'])).out);
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].text, 'Check alerts');

  const shownHuman = (await callCli(['member', 'show', 'Bob'])).out;
  for (const phrase of ['Bob', 'Team: Ops', 'Role: dev', 'Check alerts']) assert.ok(shownHuman.includes(phrase), phrase);

  const launch = fakeLaunch({ answer: answerWith({ summary: 'Checked alerts', messages: ['No active alerts.'] }) });
  const runOut = JSON.parse((await callCli(['member', 'run', 'Bob', '--json'], 0, { launch })).out);
  assert.equal(runOut.runs.length, 1);
  assert.equal(runOut.runs[0].kind, 'member');

  const updated = JSON.parse((await callCli(['member', 'update', 'Bob', '--name', 'Bobby', '--no-size', '--no-mode', '--json'])).out);
  assert.equal(updated.name, 'Bobby');
  assert.equal(updated.size, null);
  assert.equal(updated.mode, null);

  // team show includes both members.
  const teamJson = JSON.parse((await callCli(['team', 'show', 'Ops', '--json'])).out);
  assert.deepEqual(teamJson.members.map((m) => m.name), ['Alice', 'Bobby']);

  // Duplicate lead via CLI fails with conflict (exit 1).
  assert.match((await callCli(['member', 'update', 'Bobby', '--lead'], 1)).err, /team already has a lead/);

  // MCP: member_add, member_list, member_show, member_update, member_pause, member_resume, member_say, member_messages, member_run, member_remove
  const spawn = fakeDetachedSpawn();
  const stdin = new PassThrough(); const mcpOut = sink();
  const done = startMcpServer(f.config, { stdin, stdout: mcpOut, stderr: sink(), spawn });
  const send = (id, name, args = {}) => stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })}\n`);
  send(1, 'member_add', { name: 'Carol', team: 'Ops', role: 'dev' });
  send(2, 'member_list', { team: 'Ops' });
  send(3, 'member_say', { id: 'Carol', text: 'Hello Carol' });
  send(4, 'member_messages', { id: 'Carol' });
  send(5, 'member_run', { id: 'Carol', dry_run: true });
  send(6, 'member_pause', { id: 'Carol' });
  send(7, 'member_resume', { id: 'Carol' });
  send(8, 'member_show', { id: 'Carol' });
  send(9, 'member_update', { id: 'Carol', role: null });
  send(10, 'member_remove', { id: 'Carol' });
  stdin.end();
  await done;
  const res = mcpOut.text().trim().split('\n').map(JSON.parse);
  assert.equal(res[0].result.structuredContent.name, 'Carol');
  assert.equal(res[1].result.structuredContent.items.length, 3);
  assert.equal(res[2].result.structuredContent.text, 'Hello Carol');
  assert.equal(res[3].result.structuredContent.items.length, 1);
  assert.equal(res[4].result.structuredContent.started, true);
  assert.deepEqual(spawn.calls[0].args.slice(-4), ['member', 'run', 'Carol', '--dry-run']);
  assert.ok(res[5].result.structuredContent.paused_at);
  assert.equal(res[6].result.structuredContent.paused_at, null);
  assert.equal(res[7].result.structuredContent.name, 'Carol');
  assert.equal(res[8].result.structuredContent.role, null);
  assert.equal(res[9].result.structuredContent.removed, true);

  // HTTP routes via makeRoutes
  const db = openStore(f.root);
  const spawnedMembers = [];
  const routes = makeRoutes({
    config: f.config, store: db, tracker: () => ({}),
    spawnMember: (_, ref, dryRun) => { spawnedMembers.push({ ref, dryRun }); return 8181; },
  });
  const callHttp = (method, urlPath, body = {}, query = '') => {
    const found = routes.find(([m, pattern]) => m === method && pattern.test(urlPath));
    assert.ok(found, `${method} ${urlPath}`);
    return found[2](found[1].exec(urlPath).slice(1), new URLSearchParams(query), body, {});
  };
  try {
    const [st, created] = callHttp('POST', '/api/members', { name: 'Dana', team: 'Ops', role: 'dev' });
    assert.equal(st, 201);
    assert.equal(created.name, 'Dana');
    assert.throws(() => callHttp('POST', '/api/members', { name: 'Dana' }), (err) => err.status === 409);
    assert.throws(() => callHttp('POST', '/api/members', { name: 'DupLead', team: 'Ops', lead: true }), (err) => err.status === 409);
    assert.throws(() => callHttp('GET', '/api/members/nobody'), (err) => err.status === 404);
    assert.equal(callHttp('GET', '/api/members', {}, 'team=Ops').length, 3);
    assert.equal(callHttp('GET', `/api/members/${created.id}`).name, 'Dana');
    assert.equal(callHttp('PATCH', `/api/members/${created.id}`, { size: 'large' }).size, 'large');
    assert.ok(callHttp('POST', `/api/members/${created.id}/pause`).paused_at);
    assert.equal(callHttp('POST', `/api/members/${created.id}/resume`).paused_at, null);
    const [mSt, sentMsg] = callHttp('POST', `/api/members/${created.id}/messages`, { text: 'Ping Dana' });
    assert.equal(mSt, 201);
    assert.equal(sentMsg.text, 'Ping Dana');
    assert.equal(callHttp('GET', `/api/members/${created.id}/messages`).length, 1);
    const [rSt, started] = callHttp('POST', `/api/members/${created.id}/run`, { dry_run: true });
    assert.equal(rSt, 202);
    assert.equal(started.started, true);
    assert.deepEqual(spawnedMembers, [{ ref: 'Dana', dryRun: true }]);
    assert.equal(callHttp('DELETE', `/api/members/${created.id}`).removed, true);
  } finally {
    db.close();
  }

  // CLI remove Bobby
  assert.equal(JSON.parse((await callCli(['member', 'rm', 'Bobby', '--json'])).out).removed, true);
});

test('open one-off task due rule respects work interval, pauses, and ignores recurring tasks while lead work wakes its team', async () => {
  const f = fixture();
  const team = f.db.createTeam({ name: 'Ops', lead: 'Alice', brief_at: null }, at);
  const bob = f.db.createMember({ name: 'Bob', team_id: team.id, role: 'dev' }, at);
  const carol = f.db.createMember({ name: 'Carol', team_id: team.id, role: 'dev' }, at);
  const recOnly = f.db.createMember({ name: 'RecOnly', team_id: team.id, role: 'dev' }, at);

  // Recurring tasks do NOT make a member due for a member shift.
  f.db.createTask({ title: 'Nightly check', goal: 'Check logs', member_id: recOnly.id, recurrence: 'adaptive' }, { now: at });
  assert.deepEqual(f.db.listDueMembers({ now: at, workIntervalMinutes: 60 }), []);

  // Assigning a one-off task to Bob makes Bob due (and NOT lead Alice).
  const bobTask = f.db.createTask({ project: 'api', title: 'Fix timeout', member_id: bob.id }, { now: at });
  // Mark assignment message read so we isolate the periodic open-task due rule.
  f.db.markMessagesRead(f.db.unreadMessages('member', bob.id).map((m) => m.id), at);
  assert.deepEqual(f.db.listDueMembers({ now: at, workIntervalMinutes: 60 }).map((m) => m.name), ['Bob']);

  // After Bob starts a member shift, Bob is NOT due while within the 60-minute interval.
  const runId = f.db.startRun({ kind: 'member', name: 'Bob', memberId: bob.id, startedAt: at });
  f.db.finishRun(runId, { status: 'ok', summary: 'Started work', endedAt: at });
  const at30m = new Date(Date.parse(at) + 30 * 60_000).toISOString();
  const at59m = new Date(Date.parse(at) + 59 * 60_000).toISOString();
  const at60m = new Date(Date.parse(at) + 60 * 60_000).toISOString();
  const at61m = new Date(Date.parse(at) + 61 * 60_000).toISOString();
  assert.deepEqual(f.db.listDueMembers({ now: at30m, workIntervalMinutes: 60 }), []);
  assert.deepEqual(f.db.listDueMembers({ now: at59m, workIntervalMinutes: 60 }), []);

  // Once the interval has elapsed, Bob is due again (for both open and in_progress tasks).
  assert.deepEqual(f.db.listDueMembers({ now: at60m, workIntervalMinutes: 60 }).map((m) => m.name), ['Bob']);
  f.db.setTaskStatus(bobTask.id, 'in_progress', { now: at30m });
  assert.deepEqual(f.db.listDueMembers({ now: at61m, workIntervalMinutes: 60 }).map((m) => m.name), ['Bob']);

  // Paused member is excluded even with an open task and elapsed interval.
  f.db.setMemberPaused(bob.id, true, at61m);
  assert.deepEqual(f.db.listDueMembers({ now: at61m, workIntervalMinutes: 60 }), []);
  f.db.setMemberPaused(bob.id, false, at61m);

  // Member in a paused team is excluded.
  f.db.setTeamPaused(team.id, true, at61m);
  assert.deepEqual(f.db.listDueMembers({ now: at61m, workIntervalMinutes: 60 }), []);
  f.db.setTeamPaused(team.id, false, at61m);

  // Completed or paused one-off tasks do not count.
  f.db.setTaskStatus(bobTask.id, 'paused', { now: at61m });
  assert.deepEqual(f.db.listDueMembers({ now: at61m, workIntervalMinutes: 60 }), []);
  f.db.setTaskStatus(bobTask.id, 'done', { now: at61m });
  assert.deepEqual(f.db.listDueMembers({ now: at61m, workIntervalMinutes: 60 }), []);

  // Leads never get a member shift; a lead inbox message wakes the team instead.
  f.db.createTask({ project: 'api', title: 'Carol task', member_id: carol.id }, { now: at61m });
  f.db.markMessagesRead(f.db.unreadMessages('member', carol.id).map((m) => m.id), at61m);
  assert.deepEqual(f.db.listDueMembers({ now: at61m, workIntervalMinutes: 60 }).map((m) => m.name), ['Carol']);

  f.db.createTask({ project: 'api', title: 'Lead own task', member_id: team.lead.id }, { now: at61m });
  assert.deepEqual(f.db.listDueMembers({ now: at61m, workIntervalMinutes: 60 }).map((m) => m.name), ['Carol']);
  assert.deepEqual(f.db.listDueTeams(at61m, { workIntervalMinutes: 60 }).map((t) => t.id), [team.id]);
  f.db.markMessagesRead(f.db.unreadMessages('member', team.lead.id).map((m) => m.id), at61m);
  const teamRunId = f.db.startRun({ kind: 'team', name: 'Ops', teamId: team.id, memberId: team.lead.id, startedAt: at61m });
  f.db.finishRun(teamRunId, { status: 'ok', summary: 'Team round', endedAt: at61m });
  assert.deepEqual(f.db.listDueMembers({ now: at61m, workIntervalMinutes: 60 }).map((m) => m.name), ['Carol']);
  const at121m = new Date(Date.parse(at61m) + 60 * 60_000).toISOString();
  assert.deepEqual(f.db.listDueTeams(at121m, { workIntervalMinutes: 60 }).map((t) => t.id), [team.id]);

  // Interval 0 disables open-task due checks completely.
  assert.deepEqual(f.db.listDueMembers({ now: at61m, workIntervalMinutes: 0 }), []);
  assert.deepEqual(f.db.listDueTeams(at121m, { workIntervalMinutes: 0 }), []);

  // The scheduler pass uses config.policy.memberWorkIntervalMinutes and spawns due members with open tasks.
  const spawned = [];
  assert.equal(await schedulerPass(f.config, {
    store: f.db,
    clock: () => Date.parse(at61m),
    spawnMember: (_, name) => spawned.push(name),
    spawnTask: () => {},
    spawnTeam: () => {},
    stdout: sink(),
  }), 0);
  assert.deepEqual(spawned, ['Carol']);
  f.db.close();
});

test('assigning a one-off task via CLI, MCP, HTTP, or update delivers an inbox message to the member', async () => {
  const f = fixture();
  const team = f.db.createTeam({ name: 'Ops', lead: 'Alice', brief_at: null }, at);
  const bob = f.db.createMember({ name: 'Bob', team_id: team.id, role: 'dev' }, at);
  const carol = f.db.createMember({ name: 'Carol', team_id: team.id, role: 'dev' }, at);

  // CLI task add with --member delivers "New task assigned: <title> (<id>)"
  const addOut = sink();
  assert.equal(await runCli(['task', 'add', 'Patch auth', '--project', 'api', '--member', 'Bob'], {
    cwd: f.root, store: f.db, stdout: addOut, stderr: sink(), now: clock,
  }), 0);
  const cliTaskId = addOut.text().trim();
  const bobInbox = f.db.unreadMessages('member', bob.id);
  assert.equal(bobInbox.length, 1);
  assert.equal(bobInbox[0].direction, 'in');
  assert.equal(bobInbox[0].kind, 'message');
  assert.equal(bobInbox[0].text, `New task assigned: Patch auth (${cliTaskId})`);

  // Next scheduler pass spawns Bob even if Bob just had a member shift (inbox message wakes immediately).
  const recentRun = f.db.startRun({ kind: 'member', name: 'Bob', memberId: bob.id, startedAt: at });
  f.db.finishRun(recentRun, { status: 'ok', summary: 'Recent', endedAt: at });
  const spawned = [];
  assert.equal(await schedulerPass(f.config, {
    store: f.db, clock, spawnMember: (_, name) => spawned.push(name), stdout: sink(),
  }), 0);
  assert.deepEqual(spawned, ['Bob']);

  // CLI task update keeping same member does NOT send duplicate; reassigning to Carol notifies Carol.
  assert.equal(await runCli(['task', 'update', cliTaskId, '--title', 'Patch auth v2', '--member', 'Bob'], {
    cwd: f.root, store: f.db, stdout: sink(), stderr: sink(), now: clock,
  }), 0);
  assert.equal(f.db.unreadMessages('member', bob.id).length, 1);

  assert.equal(await runCli(['task', 'update', cliTaskId, '--member', 'Carol'], {
    cwd: f.root, store: f.db, stdout: sink(), stderr: sink(), now: clock,
  }), 0);
  assert.deepEqual(f.db.unreadMessages('member', carol.id).map((m) => m.text), [
    `New task assigned: Patch auth v2 (${cliTaskId})`,
  ]);

  // Unassigning (--no-member) or creating a recurring task does NOT send an assignment message.
  assert.equal(await runCli(['task', 'update', cliTaskId, '--no-member'], {
    cwd: f.root, store: f.db, stdout: sink(), stderr: sink(), now: clock,
  }), 0);
  assert.equal(f.db.unreadMessages('member', carol.id).length, 1);
  assert.equal(await runCli(['task', 'add', 'Hourly check', '--member', 'Alice', '--every', '60', '--goal', 'Check'], {
    cwd: f.root, store: f.db, stdout: sink(), stderr: sink(), now: clock,
  }), 0);
  assert.equal(f.db.unreadMessages('member', team.lead.id).length, 0);

  // HTTP POST /api/tasks and PATCH /api/tasks/:id deliver assignment messages.
  const routes = makeRoutes({ config: f.config, store: f.db, tracker: () => ({}) });
  const callHttp = async (method, urlPath, body = {}) => {
    const found = routes.find(([m, pattern]) => m === method && pattern.test(urlPath));
    assert.ok(found, `${method} ${urlPath}`);
    return await found[2](found[1].exec(urlPath).slice(1), new URLSearchParams(), body, {});
  };
  const [, httpCreated] = await callHttp('POST', '/api/tasks', {
    project: 'api', title: 'Audit headers', member: 'Alice',
  });
  assert.deepEqual(f.db.unreadMessages('member', team.lead.id).map((m) => m.text), [
    `New task assigned: Audit headers (${httpCreated.id})`,
  ]);
  await callHttp('PATCH', `/api/tasks/${httpCreated.id}`, { member: 'Bob' });
  assert.ok(f.db.unreadMessages('member', bob.id).some((m) => m.text === `New task assigned: Audit headers (${httpCreated.id})`));

  // MCP task_add and task_update deliver assignment messages.
  f.db.close();
  const stdin = new PassThrough();
  const mcpOut = sink();
  const mcpDone = startMcpServer(f.config, { stdin, stdout: mcpOut, stderr: sink() });
  stdin.write(`${JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'task_add', arguments: { project: 'api', title: 'Tune DB pool', member: 'Alice' } },
  })}\n`);
  stdin.end();
  await mcpDone;
  const mcpTask = JSON.parse(mcpOut.text().trim()).result.structuredContent;

  const stdin2 = new PassThrough();
  const mcpOut2 = sink();
  const mcpDone2 = startMcpServer(f.config, { stdin: stdin2, stdout: mcpOut2, stderr: sink() });
  stdin2.write(`${JSON.stringify({
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'task_update', arguments: { id: mcpTask.id, member: 'Carol' } },
  })}\n`);
  stdin2.end();
  await mcpDone2;

  const verifyDb = openStore(f.root);
  assert.ok(verifyDb.unreadMessages('member', team.lead.id).some((m) => m.text === `New task assigned: Tune DB pool (${mcpTask.id})`));
  assert.ok(verifyDb.unreadMessages('member', carol.id).some((m) => m.text === `New task assigned: Tune DB pool (${mcpTask.id})`));
  verifyDb.close();
});

test('member shift task selection order: inbox target first, then earliest due, highest priority, oldest', () => {
  const f = fixture();
  const team = f.db.createTeam({ name: 'Ops', lead: 'Alice', brief_at: null }, at);
  const bob = f.db.createMember({ name: 'Bob', team_id: team.id, role: 'dev' }, at);

  const tOldMed = f.db.createTask({ project: 'api', title: 'Oldest medium', priority: 'medium', member_id: bob.id }, { now: '2026-12-01T10:00:00.000Z' });
  const tNewMed = f.db.createTask({ project: 'api', title: 'Newer medium', priority: 'medium', member_id: bob.id }, { now: '2026-12-02T10:00:00.000Z' });
  const tHighNoDue = f.db.createTask({ project: 'api', title: 'High no due', priority: 'high', member_id: bob.id }, { now: '2026-12-03T10:00:00.000Z' });
  const tLateHigh = f.db.createTask({ project: 'api', title: 'Late due high', priority: 'high', due: '2026-12-10', member_id: bob.id }, { now: '2026-12-04T10:00:00.000Z' });
  const tEarlyLow = f.db.createTask({ project: 'api', title: 'Early due low', priority: 'low', due: '2026-12-08', member_id: bob.id }, { now: '2026-12-05T10:00:00.000Z' });
  const tEarlyHigh = f.db.createTask({ project: 'api', title: 'Early due high', priority: 'high', due: '2026-12-08', member_id: bob.id }, { now: '2026-12-06T10:00:00.000Z' });

  // 1. Earliest due beats later due and no-due; tied due breaks by highest priority.
  assert.equal(selectMemberTask([tOldMed, tNewMed, tHighNoDue, tLateHigh, tEarlyLow, tEarlyHigh], []).id, tEarlyHigh.id);
  // 2. Earliest due (even low priority) beats later due (high priority) and no due (high priority).
  assert.equal(selectMemberTask([tOldMed, tHighNoDue, tLateHigh, tEarlyLow], []).id, tEarlyLow.id);
  // 3. With no due dates, highest priority wins over older lower priority.
  assert.equal(selectMemberTask([tOldMed, tNewMed, tHighNoDue], []).id, tHighNoDue.id);
  // 4. With tied due and priority, oldest created_at wins.
  assert.equal(selectMemberTask([tNewMed, tOldMed], []).id, tOldMed.id);
  // 5. Datetime due values compare chronologically as well.
  const tDueAfternoon = { ...tEarlyLow, id: 'aaaa1111', due: '2026-12-08T15:00:00.000Z' };
  const tDueMorning = { ...tEarlyLow, id: 'bbbb2222', due: '2026-12-08T09:00:00.000Z' };
  assert.equal(selectMemberTask([tDueAfternoon, tDueMorning], []).id, 'bbbb2222');

  // 6. Inbox message pointing to a specific task overrides due/priority/age order.
  const explicitMsg = { id: 1, text: `Please work on #${tNewMed.id} right now` };
  assert.equal(selectMemberTask([tEarlyHigh, tOldMed, tNewMed], [explicitMsg]).id, tNewMed.id);

  // 7. Explicit inbox message takes precedence over an automatic assignment notice.
  const assignedMsg = { id: 2, text: `New task assigned: Early due high (${tEarlyHigh.id})` };
  assert.equal(selectMemberTask([tEarlyHigh, tNewMed], [assignedMsg, explicitMsg]).id, tNewMed.id);

  // 8. When only automatic assignment notices are in inbox, pick highest-ranked among those newly assigned.
  const assignedLow = { id: 3, text: `New task assigned: Newer medium (${tNewMed.id})` };
  const assignedEarly = { id: 4, text: `New task assigned: Early due low (${tEarlyLow.id})` };
  assert.equal(selectMemberTask([tEarlyHigh, tNewMed, tEarlyLow], [assignedLow, assignedEarly]).id, tEarlyLow.id);

  // 9. Prompt renders # Current task for the picked task and the full queue (id, title, due, priority) for overload awareness.
  const prompt = buildMemberPrompt(f.config, bob, {
    team, lead: team.lead,
    openTasks: [tOldMed, tEarlyHigh],
    runs: [{ started_at: at, status: 'ok', summary: 'Earlier shift', actions: 'legacy serialized value' }],
    unread: [explicitMsg],
    now: new Date(at),
  });
  assert.match(prompt, /Earlier shift/);
  assert.doesNotMatch(prompt, /actions: legacy serialized value/);
  assert.match(prompt, new RegExp(`# Current task[\\s\\S]*#${tEarlyHigh.id}[\\s\\S]*Early due high`));
  assert.match(prompt, new RegExp(`# Open tasks \\(queue: 2\\)[\\s\\S]*#${tEarlyHigh.id}.*priority: high.*due: 2026-12-08.*Early due high \\[current\\]`));
  assert.match(prompt, new RegExp(`#${tOldMed.id}.*priority: medium.*due: none.*Oldest medium`));
  assert.match(prompt, /overloaded/i);
  f.db.close();
});

test('member shift marks picked task in_progress at start and closes or comments on completion', async () => {
  const f = fixture();
  const team = f.db.createTeam({ name: 'Ops', lead: 'Alice', brief_at: null }, at);
  const bob = f.db.createMember({ name: 'Bob', team_id: team.id, role: 'dev', size: 'small' }, at);
  const t1 = f.db.createTask({ project: 'api', title: 'Fix billing retry', priority: 'high', due: '2026-12-08', member_id: bob.id }, { now: at });
  const t2 = f.db.createTask({ project: 'api', title: 'Refactor logs', priority: 'low', member_id: bob.id }, { now: at });

  // Dry run must NOT change status or add comments.
  assert.equal(await runMember(f.config, bob, { store: f.db, clock, dryRun: true, stdout: sink() }), 0);
  assert.equal(f.db.getTask(t1.id).status, 'open');
  assert.equal(f.db.comments(t1.id).length, 0);

  // Real shift with no usable candidate (skipped) must NOT mark task in_progress.
  const skippedConfig = { ...f.config, tiers: { small: [], medium: [], large: [] } };
  assert.equal(await runMember(skippedConfig, bob, { store: f.db, clock, stdout: sink() }), 0);
  assert.equal(f.db.getTask(t1.id).status, 'open');

  // Real shift with active report + question marks t1 in_progress BEFORE launch and leaves a comment on t1 (t2 stays open).
  let statusAtLaunch = null;
  const activeLaunch = (candidate, prompt, opts) => {
    statusAtLaunch = f.db.getTask(t1.id).status;
    return fakeLaunch({
      answer: answerWith({
        summary: 'Reproduced retry race condition',
        status: 'active',
        question: 'Should retries cap at 3 attempts?',
        messages: ['Reproduced the retry bug; need retry cap confirmation.'],
      }),
    })(candidate, prompt, opts);
  };
  assert.equal(await runMember(f.config, bob, { store: f.db, clock, launch: activeLaunch, stdout: sink() }), 0);
  assert.equal(statusAtLaunch, 'in_progress');
  assert.equal(f.db.getTask(t1.id).status, 'in_progress');
  assert.equal(f.db.getTask(t2.id).status, 'open');
  const t1Comments = f.db.comments(t1.id);
  assert.equal(t1Comments.length, 1);
  assert.equal(t1Comments[0].author, 'Bob');
  assert.match(t1Comments[0].body, /Reproduced retry race condition/);
  assert.match(t1Comments[0].body, /Should retries cap at 3 attempts\?/);

  // If the agent adds its own comment during the shift, afterRun does not add a duplicate comment.
  const selfCommentLaunch = (candidate, prompt, opts) => {
    f.db.addComment(t1.id, { author: 'Bob', body: 'Applied patch locally, running tests' }, { now: at });
    return fakeLaunch({ answer: answerWith({ summary: 'Patch applied', status: 'active' }) })(candidate, prompt, opts);
  };
  assert.equal(await runMember(f.config, bob, { store: f.db, clock, launch: selfCommentLaunch, stdout: sink() }), 0);
  assert.equal(f.db.comments(t1.id).length, 2);
  assert.equal(f.db.comments(t1.id)[1].body, 'Applied patch locally, running tests');

  // Real shift returning status: 'done' closes t1 as done while leaving t2 open for the next shift.
  const doneLaunch = fakeLaunch({ answer: answerWith({ summary: 'Shipped retry fix', status: 'done' }) });
  assert.equal(await runMember(f.config, bob, { store: f.db, clock, launch: doneLaunch, stdout: sink() }), 0);
  assert.equal(f.db.getTask(t1.id).status, 'done');
  assert.equal(f.db.getTask(t2.id).status, 'open');
  f.db.close();
});
