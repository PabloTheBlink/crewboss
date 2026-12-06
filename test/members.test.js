import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { runAgent } from '../src/agent.js';
import { loadConfig } from '../src/config.js';
import { sayToMember, validateMemberName } from '../src/recurring.js';
import { runMember, runRecurringTask, runTeam } from '../src/round.js';
import { tick } from '../src/tick.js';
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

  // Pausing Bob skips the task in both tick and runRecurringTask.
  f.db.setMemberPaused(bob.id, true, at);
  const skippedLaunch = fakeLaunch({ answer: answerWith({ summary: 'Should not run', status: 'active', next_check_in_minutes: 60 }) });
  const skippedSpawn = fakeDetachedSpawn();
  assert.equal(await tick(f.config, { store: f.db, clock, launch: skippedLaunch, spawn: skippedSpawn, stdout: sink() }), 0);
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

test('member say makes member due and tick spawns its shift detached with its own lock', async () => {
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
  assert.equal(await tick(f.config, { store: f.db, clock, spawn, stdout: sink() }), 0);
  assert.equal(spawn.calls.length, 1);
  assert.deepEqual(spawn.calls[0].args.slice(-3), ['member', 'run', 'Bob']);

  // A held member lock prevents tick from spawning a duplicate shift.
  fs.mkdirSync(path.join(f.config.logsDir, 'members'), { recursive: true });
  fs.writeFileSync(path.join(f.config.logsDir, 'members', `${bob.id}.lock`), `${process.pid}\n`);
  assert.equal(await tick(f.config, { store: f.db, clock, spawn, stdout: sink() }), 0);
  assert.equal(spawn.calls.length, 1);
  fs.rmSync(path.join(f.config.logsDir, 'members', `${bob.id}.lock`));

  // Pausing the team also prevents tick from spawning Bob's shift while keeping his unread message.
  f.db.setTeamPaused(team.id, true, at);
  assert.deepEqual(f.db.listDueMembers(), []);
  assert.equal(await tick(f.config, { store: f.db, clock, spawn, stdout: sink() }), 0);
  assert.equal(spawn.calls.length, 1);
  assert.equal(f.db.unreadMessages('member', bob.id).length, 1);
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

  // Dry run shows prompt without marking inbox read or recording a run.
  const dry = sink();
  assert.equal(await runMember(f.config, bob, { store: f.db, clock, dryRun: true, stdout: dry }), 0);
  assert.match(dry.text(), /Look at the \/search latency spike/);
  assert.match(dry.text(), new RegExp(`#${taskId}.*Investigate p99 spike`));
  assert.equal(f.db.unreadMessages('member', bob.id).length, 1);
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

  // Tick spawns team Ops, and does NOT double-spawn member run Alice for the update.
  const tickSpawn = fakeDetachedSpawn();
  assert.equal(await tick(f.config, { store: f.db, clock, spawn: tickSpawn, stdout: sink() }), 0);
  assert.equal(tickSpawn.calls.length, 1);
  assert.deepEqual(tickSpawn.calls[0].args.slice(-3), ['team', 'run', team.id]);

  // Lead's team round sees Bob's update and marks it read on completion.
  const leadLaunch = fakeLaunch({ answer: answerWith({ summary: 'Relayed Bob finding', messages: ['Bob found a missing Redis index.'], status: 'active' }) });
  assert.equal(await runTeam(f.config, f.db.getTeam(team.id), { store: f.db, clock, launch: leadLaunch, stdout: sink() }), 0);
  assert.match(leadLaunch.calls[0].prompt, /# Unread member updates[\s\S]*Bob: Search spike is a missing Redis index; patch ready\./);
  assert.equal(f.db.unreadMessages('member', team.lead.id).length, 0);
  f.db.close();
});

test('lead member shift messages go to the user team thread and channel', async () => {
  const f = fixture({ channel: { command: ['channel'] } });
  const team = f.db.createTeam({ name: 'Ops', lead: 'Alice', lead_role: 'dev' }, at);
  sayToMember(f.config, f.db, 'Alice', 'Give me a quick status check', { now: at, author: 'User' });
  assert.deepEqual(f.db.listDueMembers().map((m) => m.name), ['Alice']);

  const channelSpawn = pluginSpawn(({ args }) => json({ result: { ref: `ext-${args.message_id}` } }));
  const launch = fakeLaunch({ answer: answerWith({ summary: 'Checked status', messages: ['All services healthy.'] }) });
  assert.equal(await runMember(f.config, team.lead, { store: f.db, clock, launch, channelSpawn, stdout: sink() }), 0);

  const teamMsgs = f.db.listMessages('team', team.id, { conversationOnly: true });
  assert.equal(teamMsgs.length, 1);
  assert.equal(teamMsgs[0].direction, 'out');
  assert.equal(teamMsgs[0].kind, 'message');
  assert.equal(teamMsgs[0].author, 'Alice');
  assert.equal(teamMsgs[0].text, 'All services healthy.');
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
