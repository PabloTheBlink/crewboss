import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { runAgent } from '../src/agent.js';
import { loadConfig } from '../src/config.js';
import { ConfigError } from '../src/errors.js';
import { deliverToOwner } from '../src/events.js';
import { isTaskDue, planRound, planSession, syncConfigTasks } from '../src/recurring.js';
import { runMember, runRecurringTask, runTeam } from '../src/round.js';
import { manageSchedules } from '../src/schedule.js';
import { MIGRATIONS, isRecurringId, migrate, openStore } from '../src/store.js';
import { tick } from '../src/tick.js';
import {
  RECURRING_TASK, answerWith, fakeLaunch, fakeTracker, json, makeTaskWorkspace, makeWorkspace, pluginSpawn, runCli, sink, tmpDir,
} from './helpers.js';

const at = '2026-12-06T10:00:00.000Z';
const clock = () => Date.parse(at);

function fakeDetachedSpawn() {
  const calls = [];
  const spawn = (command, args, options) => {
    calls.push({ command, args, options });
    return { pid: 9000 + calls.length, on() {}, unref() {} };
  };
  spawn.calls = calls;
  return spawn;
}

// ---- Migration 24 -----------------------------------------------------------------------

test('migration 24 renames duties to recurring_tasks, unifies runs/messages/memory/reports, and remaps legacy routines on sync', () => {
  const file = path.join(tmpDir(), 'v23-to-v24.db');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON');
  assert.equal(migrate(db, MIGRATIONS.slice(0, 23)), 23);

  const t1 = '2026-12-01T08:00:00.000Z';
  const t2 = '2026-12-01T09:00:00.000Z';

  // Seed v23 team, lead member, team duty, standalone (NULL member) duty, duty & routine runs, messages, memory, reports.
  db.prepare(`INSERT INTO teams (id, name, goal, rules, created_at, updated_at)
    VALUES ('aa11bb22', 'Ops', 'Keep uptime', '', ?, ?)`).run(t1, t2);
  db.prepare(`INSERT INTO members (id, name, team_id, role, lead, created_at, updated_at)
    VALUES ('m1111111', 'Alice', 'aa11bb22', 'dev', 1, ?, ?)`).run(t1, t2);
  db.prepare(`INSERT INTO duties (id, title, goal, member_id, persona, size, mode, status, next_check_at, digest, deep_size, deep_allow_paid, deep_max_per_hour, created_at, updated_at)
    VALUES ('d1111111', 'Queue', 'Drain queue', 'm1111111', 'dev', 'small', 'write', 'active', ?, 'Queue digest', 'large', 1, 6, ?, ?)`).run(t2, t1, t2);
  db.prepare(`INSERT INTO duties (id, title, goal, member_id, status, next_check_at, created_at, updated_at)
    VALUES ('d2222222', 'Orphan', 'Check backups', NULL, 'active', ?, ?, ?)`).run(t2, t1, t2);

  db.prepare(`INSERT INTO runs (id, kind, name, status, started_at, ended_at, summary, duty_id, member_id, notify)
    VALUES (10, 'duty', 'Queue', 'ok', ?, ?, 'Queue ok', 'd1111111', 'm1111111', NULL)`).run(t1, t2);
  db.prepare(`INSERT INTO runs (id, kind, name, status, started_at, ended_at, summary)
    VALUES (11, 'routine', 'audit', 'issues', ?, ?, 'Audit found 1 issue')`).run(t1, t2);
  db.prepare(`INSERT INTO runs (id, kind, name, status, started_at, ended_at, notify)
    VALUES (12, 'agent', 'dev', 'ok', ?, ?, 'duty:d1111111')`).run(t1, t2);

  db.prepare(`INSERT INTO messages (owner_kind, owner_id, direction, kind, text, at)
    VALUES ('duty', 'd1111111', 'in', 'message', 'Check now', ?)`).run(t1);
  db.prepare(`INSERT INTO memory (scope, text, author, created_at, updated_at)
    VALUES ('duty:d1111111', 'Queue note', 'duty:d1111111', ?, ?)`).run(t1, t1);
  db.prepare(`INSERT INTO memory (scope, text, author, created_at, updated_at)
    VALUES ('routine:audit', 'Audit note', 'routine:audit', ?, ?)`).run(t1, t1);
  db.prepare(`INSERT INTO reports (run_id, project, source, title, status, summary, body, created_at)
    VALUES (10, 'p1', 'duty:d1111111', 'Queue report', 'ok', 'All green', '', ?)`).run(t2);

  assert.equal(migrate(db), 24);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);

  // Old duties table gone; recurring_tasks exists with rt- IDs and non-null member_id for every row.
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'duties'").get(), undefined);
  const queue = db.prepare("SELECT * FROM recurring_tasks WHERE id = 'rt-d1111111'").get();
  assert.ok(queue);
  assert.equal(queue.member_id, 'm1111111');
  assert.equal(queue.digest, 'Queue digest');
  assert.equal(queue.deep_size, 'large');
  assert.equal(queue.deep_allow_paid, 1);
  assert.equal(queue.deep_max_per_hour, 6);
  assert.equal(queue.source, 'store');

  const orphan = db.prepare("SELECT * FROM recurring_tasks WHERE id = 'rt-d2222222'").get();
  assert.ok(orphan);
  assert.ok(orphan.member_id, 'duty without member gets a fallback member');
  assert.ok(db.prepare('SELECT id FROM members WHERE id = ?').get(orphan.member_id));

  // Runs migrated: duty -> task with rt- task_id, routine -> task with name='audit' & NULL task_id, agent notify updated.
  const run10 = db.prepare('SELECT kind, task_id, member_id, summary FROM runs WHERE id = 10').get();
  assert.deepEqual({ ...run10 }, { kind: 'task', task_id: 'rt-d1111111', member_id: 'm1111111', summary: 'Queue ok' });
  const run11 = db.prepare('SELECT kind, name, task_id, summary FROM runs WHERE id = 11').get();
  assert.deepEqual({ ...run11 }, { kind: 'task', name: 'audit', task_id: null, summary: 'Audit found 1 issue' });
  assert.equal(db.prepare('SELECT notify FROM runs WHERE id = 12').get().notify, 'task:rt-d1111111');

  // Messages, memory, and reports migrated.
  const msg = db.prepare("SELECT owner_kind, owner_id, text FROM messages WHERE owner_id = 'rt-d1111111'").get();
  assert.deepEqual({ ...msg }, { owner_kind: 'task', owner_id: 'rt-d1111111', text: 'Check now' });
  assert.equal(db.prepare("SELECT text FROM memory WHERE scope = 'task:rt-d1111111'").get().text, 'Queue note');
  assert.equal(db.prepare("SELECT source FROM reports WHERE run_id = 10").get().source, 'task:rt-d1111111');
  db.close();

  // Reopen through Store and sync config tasks: legacy routine:audit runs and memory remap to the synced task ID.
  const ws = makeTaskWorkspace([RECURRING_TASK]);
  fs.mkdirSync(path.join(ws.root, '.crewboss'), { recursive: true });
  fs.copyFileSync(file, path.join(ws.root, '.crewboss', 'crewboss.db'));
  const store = openStore(ws.root);
  const config = loadConfig(ws.configPath);
  const { created } = syncConfigTasks(store, config, new Date(at));
  assert.equal(created.length, 1);
  const syncedId = created[0].id;
  assert.ok(isRecurringId(syncedId));
  assert.equal(store.getRun(11).task_id, syncedId);
  assert.equal(store.getRun(11).member_id, created[0].member_id);
  assert.deepEqual(store.listMemory({ scopes: [`task:${syncedId}`] }).map((n) => n.text), ['Audit note']);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM memory WHERE scope = 'routine:audit'").get().n, 0);
  store.close();
});

// ---- Config tasks validation & sync -----------------------------------------------------

test('config tasks validation enforces member, schedule/every_minutes, prompt containment, and tidy.stale_after_days', () => {
  const withCfg = (extra) => {
    const ws = makeTaskWorkspace([], extra);
    return loadConfig(ws.configPath);
  };
  assert.throws(() => withCfg({ tasks: [{ name: 'bad', schedule: 'hourly', prompt: 'agents/tasks/a.md', tool: 'claude', model: 'sonnet' }] }),
    (err) => err instanceof ConfigError && /member/.test(err.message));
  assert.throws(() => withCfg({ tasks: [{ ...RECURRING_TASK, schedule: 'hourly', every_minutes: 30 }] }),
    (err) => err instanceof ConfigError && /either schedule or every_minutes/.test(err.message));
  assert.throws(() => withCfg({ tasks: [{ ...RECURRING_TASK, prompt: '../outside.md' }] }),
    (err) => err instanceof ConfigError && /must be an existing file inside/.test(err.message));
  assert.throws(() => withCfg({ tasks: [{ ...RECURRING_TASK, name: 'bad/name' }] }),
    (err) => err instanceof ConfigError);
  assert.throws(() => withCfg({ tasks: [RECURRING_TASK, RECURRING_TASK] }),
    (err) => err instanceof ConfigError && /duplicate/.test(err.message));
  assert.throws(() => withCfg({ tasks: [{ ...RECURRING_TASK, collect_timeout_minutes: 20, timeout_minutes: 15 }] }),
    (err) => err instanceof ConfigError);
  assert.throws(() => withCfg({ tasks: 'not-a-list' }),
    (err) => err instanceof ConfigError);

  const ok = withCfg({
    tasks: [{ ...RECURRING_TASK, allowed_tools: ['Read'], disallowed_tools: ['WebFetch'] }],
    tidy: { stale_after_days: 14 },
  });
  assert.equal(ok.tasks.length, 1);
  assert.deepEqual(ok.tasks[0].allowed_tools, ['Read']);
  assert.deepEqual(ok.tasks[0].disallowed_tools, ['WebFetch']);
  assert.equal(ok.tidy.stale_after_days, 14);
});

test('config tasks sync creates, auto-creates member with role and team, updates preserving pause, retires, reactivates, and guards CLI edit/rm', async () => {
  const ws = makeTaskWorkspace([
    { ...RECURRING_TASK, name: 'audit', member: 'Scout', role: 'dev', team: 'Security', schedule: 'hourly' },
  ]);
  const store = openStore(ws.root);
  const cfg1 = loadConfig(ws.configPath);
  const first = syncConfigTasks(store, cfg1, new Date(at));
  assert.equal(first.created.length, 1);
  const taskId = first.created[0].id;
  assert.equal(first.created[0].source, 'config');
  assert.equal(first.created[0].member_name, 'Scout');
  assert.equal(first.created[0].team_name, 'Security');
  const member = store.getMember('Scout');
  assert.equal(member.role, 'dev');
  assert.equal(member.team_name, 'Security');

  // CLI cannot edit or rm a config-owned task, but CAN pause and resume it.
  const errEdit = sink();
  assert.equal(await runCli(['task', 'update', taskId, '--title', 'Hacked'], { cwd: ws.root, store, stdout: sink(), stderr: errEdit }), 1);
  assert.match(errEdit.text(), /config|crewboss\.json/i);
  const errRm = sink();
  assert.equal(await runCli(['task', 'rm', taskId], { cwd: ws.root, store, stdout: sink(), stderr: errRm }), 1);
  assert.match(errRm.text(), /config|crewboss\.json/i);

  assert.equal(await runCli(['task', 'pause', taskId], { cwd: ws.root, store, stdout: sink(), stderr: sink(), now: clock }), 0);
  assert.equal(store.getRecurringTask(taskId).status, 'paused');

  // Updating config updates fields while keeping the same task ID and preserving CLI pause state.
  const data = JSON.parse(fs.readFileSync(ws.configPath, 'utf8'));
  data.tasks[0].title = 'Security audit';
  fs.writeFileSync(ws.configPath, JSON.stringify(data));
  const second = syncConfigTasks(store, loadConfig(ws.configPath), new Date(at));
  assert.equal(second.updated.length, 1);
  assert.equal(store.getRecurringTask(taskId).title, 'Security audit');
  assert.equal(store.getRecurringTask(taskId).status, 'paused');

  // Removing from config retires the task without deleting its history.
  const runId = store.startRun({ kind: 'task', taskId, name: 'audit', startedAt: at });
  store.finishRun(runId, { status: 'ok', summary: 'Clean', endedAt: at });
  data.tasks = [];
  fs.writeFileSync(ws.configPath, JSON.stringify(data));
  const third = syncConfigTasks(store, loadConfig(ws.configPath), new Date(at));
  assert.equal(third.retired.length, 1);
  assert.equal(store.getRecurringTask(taskId).status, 'retired');
  assert.equal(store.listRuns({ kind: 'task', taskId }).length, 1);

  // Re-adding reactivates the retired task with the same ID.
  data.tasks = [{ ...RECURRING_TASK, name: 'audit', member: 'Scout', role: 'dev', team: 'Security', schedule: 'hourly' }];
  fs.writeFileSync(ws.configPath, JSON.stringify(data));
  syncConfigTasks(store, loadConfig(ws.configPath), new Date(at));
  assert.equal(store.getRecurringTask(taskId).status, 'active');
  store.close();
});

// ---- Tick due rules & detached spawning -------------------------------------------------

test('tick enforces OnCalendar schedule, every_minutes, adaptive next_check_at, unread wake, pause, and lock rules', async () => {
  const ws = makeWorkspace();
  const config = loadConfig(ws.configPath);
  const db = openStore(ws.root);
  const team = db.createTeam({ name: 'Ops', lead: 'Alice' }, at);
  const bob = db.createMember({ name: 'Bob', team_id: team.id, role: 'dev' }, at);

  // 1. OnCalendar schedule ('hourly'): not due before next hour, due once hour passes.
  const tSched = db.createRecurringTask({
    title: 'Hourly', goal: 'Check hourly', member_id: bob.id, schedule: 'hourly',
    next_check_at: '2026-12-06T11:00:00.000Z',
  }, at);
  db.updateRecurringTask(tSched.id, { last_run_at: '2026-12-06T10:05:00.000Z' }, at);
  assert.equal(isTaskDue(db.getRecurringTask(tSched.id), new Date('2026-12-06T10:30:00.000Z')), false);
  assert.equal(isTaskDue(db.getRecurringTask(tSched.id), new Date('2026-12-06T11:00:00.000Z')), true);

  // 2. every_minutes (30): not due at +20m, due at +30m.
  const tEvery = db.createRecurringTask({
    title: 'Every30', goal: 'Check every 30m', member_id: bob.id, every_minutes: 30,
    next_check_at: '2026-12-06T10:30:00.000Z',
  }, at);
  db.updateRecurringTask(tEvery.id, { last_run_at: '2026-12-06T10:00:00.000Z' }, at);
  assert.equal(isTaskDue(db.getRecurringTask(tEvery.id), new Date('2026-12-06T10:20:00.000Z')), false);
  assert.equal(isTaskDue(db.getRecurringTask(tEvery.id), new Date('2026-12-06T10:30:00.000Z')), true);

  // 3. Adaptive: not due while next_check_at is in the future, due immediately on unread message or when time arrives.
  const tAdapt = db.createRecurringTask({
    title: 'Adaptive', goal: 'Watch queue', member_id: bob.id, next_check_at: '2026-12-06T12:00:00.000Z',
  }, at);
  assert.equal(isTaskDue(db.getRecurringTask(tAdapt.id), new Date('2026-12-06T10:30:00.000Z')), false);
  db.deliver('task', tAdapt.id, { direction: 'in', kind: 'message', text: 'Run early', at: '2026-12-06T10:30:00.000Z' });
  assert.equal(isTaskDue(db.getRecurringTask(tAdapt.id), new Date('2026-12-06T10:30:00.000Z')), true);

  // 4. Paused task skipped even with unread message.
  const tPaused = db.createRecurringTask({ title: 'Paused', goal: 'Skip me', member_id: bob.id }, at);
  db.setRecurringTaskStatus(tPaused.id, 'paused', at);
  db.deliver('task', tPaused.id, { direction: 'in', kind: 'message', text: 'Still paused', at });
  assert.equal(isTaskDue(db.getRecurringTask(tPaused.id), new Date('2026-12-06T11:00:00.000Z')), false);

  // 5. Held lock prevents spawning tEvery; due member shift & due team round also spawn detached.
  fs.mkdirSync(path.join(config.logsDir, 'tasks'), { recursive: true });
  fs.writeFileSync(path.join(config.logsDir, 'tasks', `${tEvery.id}.lock`), `${process.pid}\n`);
  db.deliver('member', bob.id, { direction: 'in', kind: 'message', text: 'Check PR', at: '2026-12-06T11:00:00.000Z' });
  db.deliver('team', team.id, { direction: 'in', kind: 'message', text: 'Status?', at: '2026-12-06T11:00:00.000Z' });

  const spawn = fakeDetachedSpawn();
  assert.equal(await tick(config, { store: db, clock: () => Date.parse('2026-12-06T11:00:00.000Z'), spawn, stdout: sink() }), 0);
  const spawnedCmds = spawn.calls.map((c) => c.args.slice(-3));
  assert.deepEqual(spawnedCmds, [
    ['task', 'run', tAdapt.id],
    ['task', 'run', tSched.id],
    ['member', 'run', 'Bob'],
    ['team', 'run', team.id],
  ]);
  db.close();
});

// ---- Single pipeline across all 4 kinds -------------------------------------------------

test('single round pipeline executes agent, recurring task, member shift, and team round with findings, fallback, and routing', async () => {
  const ws = makeTaskWorkspace([{ ...RECURRING_TASK, collect: 'echo metric=42' }]);
  const config = loadConfig(ws.configPath);
  const db = openStore(ws.root);
  syncConfigTasks(db, config, new Date(at));
  const [cfgTask] = db.listRecurringTasks({ source: 'config' });

  const team = db.createTeam({ name: 'Eng', goal: 'Ship clean code', lead: 'Alice', lead_role: 'dev' }, at);
  const bob = db.createMember({ name: 'Bob', team_id: team.id, role: 'dev', size: 'small' }, at);
  db.deliver('member', bob.id, { direction: 'in', kind: 'message', text: 'Fix lint', at });
  db.deliver('team', team.id, { direction: 'in', kind: 'message', text: 'Any updates?', at });

  // 1. Agent run
  const agentLaunch = fakeLaunch({ answer: 'Done fixing.' });
  assert.equal(await runAgent(config, 'dev', 'Run checks', { store: db, launch: agentLaunch, stdout: sink(), stderr: sink() }), 0);

  // 2. Recurring task with collect + project findings -> creates deduplicated tracker task and publishes report
  const tracker = fakeTracker([{ id: 'existing-1', project: 'project-20', title: 'Existing bug', assignee: '12' }]);
  const taskLaunch = fakeLaunch({
    answer: answerWith({
      status: 'issues',
      summary: 'Found one new bug',
      actions: ['Scanned logs'],
      findings: [
        { severity: 'high', title: 'Existing bug', evidence: 'dup', proposal: 'ignore' },
        { severity: 'high', title: 'New memory leak', evidence: 'RSS doubled', proposal: 'Fix pool' },
      ],
      memory: ['Pool leaks under burst load'],
    }),
  });
  assert.equal(await runRecurringTask(config, cfgTask, {
    store: db, tracker, launch: taskLaunch, collect: async () => 'metric=42', which: () => '/bin/claude', clock, stdout: sink(), stderr: sink(),
  }), 0);
  assert.equal(tracker.calls.filter(([op]) => op === 'createTask').length, 1);
  assert.equal(tracker.reports().length, 1);
  assert.match(taskLaunch.calls[0].prompt, /metric=42/);
  assert.ok(db.listMemory({ scopes: [`task:${cfgTask.id}`] }).some((n) => n.text === 'Pool leaks under burst load'));

  // 3. Member shift (non-lead) -> routes message to lead inbox and wakes team
  const memberLaunch = fakeLaunch({ answer: answerWith({ summary: 'Lint fixed', messages: ['Fixed lint warnings.'] }) });
  assert.equal(await runMember(config, bob, { store: db, launch: memberLaunch, clock, stdout: sink(), stderr: sink() }), 0);
  assert.equal(db.unreadMessages('member', team.lead.id).length, 1);

  // 4. Team round -> consumes member update and replies to user thread
  const teamLaunch = fakeLaunch({ answer: answerWith({ summary: 'Relayed update', messages: ['Bob fixed the lint warnings.'], status: 'active' }) });
  assert.equal(await runTeam(config, db.getTeam(team.id), { store: db, launch: teamLaunch, clock, stdout: sink(), stderr: sink() }), 0);
  assert.match(teamLaunch.calls[0].prompt, /Fixed lint warnings/);

  // All 4 kinds recorded cleanly in the single runs table.
  const kinds = new Set(db.listRuns({ limit: 20 }).map((r) => r.kind));
  assert.deepEqual([...kinds].sort(), ['agent', 'member', 'task', 'team']);
  db.close();
});

test('recurring task continuity resumes Claude session, deep rounds obey hourly cap, and task notify wakes owner', async () => {
  const ws = makeWorkspace({
    tiers: {
      small: [{ tool: 'claude', model: 'haiku' }],
      medium: [{ tool: 'claude', model: 'sonnet' }],
      large: [{ tool: 'claude', model: 'opus', paid: true }],
    },
  });
  const config = loadConfig(ws.configPath);
  const db = openStore(ws.root);
  const member = db.createMember({ name: 'Watchdog', role: 'dev', size: 'small' }, at);
  const task = db.createRecurringTask({
    title: 'Deep watch', goal: 'Investigate anomalies', member_id: member.id,
    deep_size: 'large', deep_allow_paid: true, deep_max_per_hour: 1,
  }, at);

  // First round: no prior session -> deep round (cap 0 < 1) using large paid tier and starting a new session.
  const plan1 = planRound(db, task, { now: new Date(at) });
  assert.deepEqual(plan1, { deep: true, capped: false });

  const launch1 = fakeLaunch({ answer: answerWith({ summary: 'Deep sweep ok', status: 'active', next_check_in_minutes: 30 }) });
  assert.equal(await runRecurringTask(config, task, { store: db, launch: launch1, which: () => '/bin/claude', clock, stdout: sink() }), 0);
  const after1 = db.getRecurringTask(task.id);
  assert.ok(after1.session_id);
  assert.equal(launch1.calls[0].candidate.model, 'opus');
  assert.match(launch1.calls[0].prompt, /# Round type: deep/);

  // Second round 15 minutes later: deep cap (1/hour) reached -> quick sweep (capped), resuming Claude session.
  const t2 = Date.parse(at) + 15 * 60_000;
  const plan2 = planRound(db, after1, { wakeReasons: ['urgent'], now: new Date(t2) });
  assert.deepEqual(plan2, { deep: false, capped: true });
  const lastRun = db.listRuns({ kind: 'task', taskId: task.id, limit: 1 })[0];
  const sessionPlan = planSession(after1, lastRun, new Date(t2));
  assert.equal(sessionPlan.resume, true);
  assert.equal(sessionPlan.id, after1.session_id);

  // Agent notify addressed to task:<id> wakes the recurring task.
  const wakeRes = deliverToOwner(db, { notify: `task:${task.id}` }, 'background job done');
  assert.equal(wakeRes.delivered, true);
  assert.deepEqual(db.pendingWakeReasons('task', task.id), ['background job done']);
  db.close();
});

// ---- CLI task add one-off vs recurring --------------------------------------------------

test('CLI task add creates one-off tracker tasks vs recurring tasks and requires member for recurring tasks', async () => {
  const ws = makeWorkspace();
  const db = openStore(ws.root);
  const alice = db.createMember({ name: 'Alice', role: 'dev' }, at);
  db.close();

  const call = async (argv, expected = 0) => {
    const stdout = sink(); const stderr = sink();
    const code = await runCli(argv, { cwd: ws.root, stdout, stderr, now: clock });
    assert.equal(code, expected, stderr.text());
    return { out: stdout.text(), err: stderr.text() };
  };

  // One-off without --member
  const oneOff1 = JSON.parse((await call(['task', 'add', 'Fix typo', '--project', 'web', '--json'])).out);
  assert.ok(!isRecurringId(oneOff1.id));

  // One-off with --member sets assignee to member.name
  const oneOff2 = JSON.parse((await call(['task', 'add', 'Review PR', '--project', 'web', '--member', 'Alice', '--json'])).out);
  assert.ok(!isRecurringId(oneOff2.id));
  const shownOneOff = JSON.parse((await call(['task', 'show', oneOff2.id, '--json'])).out);
  assert.equal(shownOneOff.assignee, 'Alice');

  // Recurring task with --every, --schedule, --adaptive
  const rEvery = JSON.parse((await call(['task', 'add', 'Health check', '--member', 'Alice', '--every', '15', '--json'])).out);
  const rSched = JSON.parse((await call(['task', 'add', 'Weekly digest', '--member', 'Alice', '--schedule', 'Mon *-*-* 09:00:00', '--json'])).out);
  const rAdapt = JSON.parse((await call(['task', 'add', 'Watch inbox', '--member', 'Alice', '--adaptive', '--goal', 'Keep inbox clear', '--json'])).out);
  for (const r of [rEvery, rSched, rAdapt]) {
    assert.ok(isRecurringId(r.id));
    assert.equal(r.member_id, alice.id);
  }
  assert.equal(rEvery.every_minutes, 15);
  assert.equal(rSched.schedule, 'Mon *-*-* 09:00:00');
  assert.equal(rAdapt.every_minutes, null);
  assert.equal(rAdapt.schedule, null);

  // Recurring task without --member is rejected; mixing --every and --schedule is rejected; one-off without --project is rejected.
  assert.match((await call(['task', 'add', 'No owner', '--every', '10'], 2)).err, /member/);
  assert.match((await call(['task', 'add', 'Both', '--member', 'Alice', '--every', '10', '--schedule', 'hourly'], 2)).err, /cannot be combined|only one/i);
  assert.match((await call(['task', 'add', 'No project'], 2)).err, /project/);

  // task list vs task list --recurring
  assert.equal(JSON.parse((await call(['task', 'list', '--json'])).out).length, 2);
  assert.equal(JSON.parse((await call(['task', 'list', '--recurring', '--json'])).out).length, 3);
});

// ---- Top-level install / uninstall removing leftover routine units ----------------------

test('crewboss install and uninstall manage only tick, tidy, and mod services and clean leftover per-routine units on systemd and launchd', () => {
  const ws = makeTaskWorkspace([RECURRING_TASK], { tidy: { stale_after_days: 7 } });
  const config = loadConfig(ws.configPath);

  // Systemd (injected unitDir and systemctl): pre-create a leftover per-routine unit and verify install removes it.
  const unitDir = tmpDir();
  fs.writeFileSync(path.join(unitDir, `${config.unitPrefix}audit.service`), '[Unit]\n');
  fs.writeFileSync(path.join(unitDir, `${config.unitPrefix}audit.timer`), '[Timer]\n');
  const sysCalls = [];
  const fakeSystemctl = (args) => { sysCalls.push(args); };
  const sysInstall = manageSchedules(config, { platform: 'linux', unitDir, systemctl: fakeSystemctl });
  assert.deepEqual(sysInstall.installed.sort(), ['tick', 'tidy']);
  assert.ok(fs.existsSync(path.join(unitDir, `${config.unitPrefix}tick.timer`)));
  assert.ok(fs.existsSync(path.join(unitDir, `${config.unitPrefix}tidy.timer`)));
  assert.equal(fs.existsSync(path.join(unitDir, `${config.unitPrefix}audit.service`)), false);
  assert.equal(fs.existsSync(path.join(unitDir, `${config.unitPrefix}audit.timer`)), false);
  assert.ok(sysCalls.some((a) => a.includes('disable') && a.includes(`${config.unitPrefix}audit.timer`)));

  const sysUninstall = manageSchedules(config, { platform: 'linux', unitDir, systemctl: fakeSystemctl, uninstall: true });
  assert.deepEqual(sysUninstall.removed.sort(), ['tick', 'tidy']);
  assert.deepEqual(fs.readdirSync(unitDir), []);

  // launchd (injected agentsDir and launchctl): pre-create a leftover per-routine plist and verify install removes it.
  const agentsDir = tmpDir();
  fs.writeFileSync(path.join(agentsDir, `${config.unitPrefix}audit.plist`), '<plist/>');
  const launchCalls = [];
  const fakeLaunchctl = (args) => { launchCalls.push(args); };
  const macInstall = manageSchedules(config, { platform: 'darwin', agentsDir, launchctl: fakeLaunchctl, uid: 501 });
  assert.deepEqual(macInstall.installed.sort(), ['tick', 'tidy']);
  assert.ok(fs.existsSync(path.join(agentsDir, `${config.unitPrefix}tick.plist`)));
  assert.ok(fs.existsSync(path.join(agentsDir, `${config.unitPrefix}tidy.plist`)));
  assert.equal(fs.existsSync(path.join(agentsDir, `${config.unitPrefix}audit.plist`)), false);
  assert.ok(launchCalls.some((a) => a[0] === 'bootout' && a[1].endsWith(`/${config.unitPrefix}audit`)));

  const macUninstall = manageSchedules(config, { platform: 'darwin', agentsDir, launchctl: fakeLaunchctl, uid: 501, uninstall: true });
  assert.deepEqual(macUninstall.removed.sort(), ['tick', 'tidy']);
  assert.deepEqual(fs.readdirSync(agentsDir), []);
});
