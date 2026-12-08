import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { runAgent } from '../src/agent.js';
import { loadChannel, loadConfig } from '../src/config.js';
import { ConfigError } from '../src/errors.js';
import { deliverToOwner } from '../src/events.js';
import { renderPlist } from '../src/launchd.js';
import { startMcpServer } from '../src/mcp.js';
import { isValidScope, memorySection } from '../src/memory.js';
import { buildTaskPrompt } from '../src/prompts.js';
import { isTaskDue, planRound, planSession, syncConfigTasks } from '../src/recurring.js';
import { parseReport } from '../src/report-parser.js';
import { runMember, runRecurringTask, runTeam } from '../src/round.js';
import { manageSchedules } from '../src/schedule.js';
import { makeRoutes } from '../src/server.js';
import { MIGRATIONS, ORPHAN_SUMMARY, isRecurringTask, migrate, openStore } from '../src/store.js';
import { tick } from '../src/tick.js';
import { renderUnits } from '../src/units.js';
import {
  RECURRING_TASK, answerWith, fakeLaunch, fakeSyncExtension, json, makeTaskWorkspace, makeWorkspace, pluginSpawn, runCli, sink, tmpDir,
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

  assert.equal(migrate(db, MIGRATIONS.slice(0, 24)), 24);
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
  assert.ok(isRecurringTask(created[0]));
  assert.match(syncedId, /^[a-f0-9]{8}$/);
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
  assert.equal(store.getTask(taskId).status, 'paused');

  // Updating config updates fields while keeping the same task ID and preserving CLI pause state.
  const data = JSON.parse(fs.readFileSync(ws.configPath, 'utf8'));
  data.tasks[0].title = 'Security audit';
  fs.writeFileSync(ws.configPath, JSON.stringify(data));
  const second = syncConfigTasks(store, loadConfig(ws.configPath), new Date(at));
  assert.equal(second.updated.length, 1);
  assert.equal(store.getTask(taskId).title, 'Security audit');
  assert.equal(store.getTask(taskId).status, 'paused');

  // Removing from config retires the task without deleting its history.
  const runId = store.startRun({ kind: 'task', taskId, name: 'audit', startedAt: at });
  store.finishRun(runId, { status: 'ok', summary: 'Clean', endedAt: at });
  data.tasks = [];
  fs.writeFileSync(ws.configPath, JSON.stringify(data));
  const third = syncConfigTasks(store, loadConfig(ws.configPath), new Date(at));
  assert.equal(third.retired.length, 1);
  assert.equal(store.getTask(taskId).status, 'retired');
  assert.equal(store.listRuns({ kind: 'task', taskId }).length, 1);

  // Re-adding reactivates the retired task with the same ID.
  data.tasks = [{ ...RECURRING_TASK, name: 'audit', member: 'Scout', role: 'dev', team: 'Security', schedule: 'hourly' }];
  fs.writeFileSync(ws.configPath, JSON.stringify(data));
  syncConfigTasks(store, loadConfig(ws.configPath), new Date(at));
  assert.equal(store.getTask(taskId).status, 'open');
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
  const tSched = db.createTask({
    title: 'Hourly', goal: 'Check hourly', recurrence: 'schedule', member_id: bob.id, schedule: 'hourly',
    next_check_at: '2026-12-06T11:00:00.000Z',
  }, { now: at });
  db.updateTask(tSched.id, { last_run_at: '2026-12-06T10:05:00.000Z' }, { now: at });
  assert.equal(isTaskDue(db.getTask(tSched.id), new Date('2026-12-06T10:30:00.000Z')), false);
  assert.equal(isTaskDue(db.getTask(tSched.id), new Date('2026-12-06T11:00:00.000Z')), true);

  // 2. every_minutes (30): not due at +20m, due at +30m.
  const tEvery = db.createTask({
    title: 'Every30', goal: 'Check every 30m', recurrence: 'every_minutes', member_id: bob.id, every_minutes: 30,
    next_check_at: '2026-12-06T10:30:00.000Z',
  }, { now: at });
  db.updateTask(tEvery.id, { last_run_at: '2026-12-06T10:00:00.000Z' }, { now: at });
  assert.equal(isTaskDue(db.getTask(tEvery.id), new Date('2026-12-06T10:20:00.000Z')), false);
  assert.equal(isTaskDue(db.getTask(tEvery.id), new Date('2026-12-06T10:30:00.000Z')), true);

  // 3. Adaptive: not due while next_check_at is in the future, due immediately on unread message or when time arrives.
  const tAdapt = db.createTask({
    title: 'Adaptive', goal: 'Watch queue', recurrence: 'adaptive', member_id: bob.id, next_check_at: '2026-12-06T12:00:00.000Z',
  }, { now: at });
  assert.equal(isTaskDue(db.getTask(tAdapt.id), new Date('2026-12-06T10:30:00.000Z')), false);
  db.deliver('task', tAdapt.id, { direction: 'in', kind: 'message', text: 'Run early', at: '2026-12-06T10:30:00.000Z' });
  assert.equal(isTaskDue(db.getTask(tAdapt.id), new Date('2026-12-06T10:30:00.000Z')), true);

  // 4. Paused task skipped even with unread message.
  const tPaused = db.createTask({ title: 'Paused', goal: 'Skip me', recurrence: 'adaptive', member_id: bob.id }, { now: at });
  db.setTaskStatus(tPaused.id, 'paused', { now: at });
  db.deliver('task', tPaused.id, { direction: 'in', kind: 'message', text: 'Still paused', at });
  assert.equal(isTaskDue(db.getTask(tPaused.id), new Date('2026-12-06T11:00:00.000Z')), false);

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
  const [cfgTask] = db.listTasks({ recurring: true, source: 'config' });

  const team = db.createTeam({ name: 'Eng', goal: 'Ship clean code', lead: 'Alice', lead_role: 'dev' }, at);
  const bob = db.createMember({ name: 'Bob', team_id: team.id, role: 'dev', size: 'small' }, at);
  db.deliver('member', bob.id, { direction: 'in', kind: 'message', text: 'Fix lint', at });
  db.deliver('team', team.id, { direction: 'in', kind: 'message', text: 'Any updates?', at });

  // 1. Agent run
  const agentLaunch = fakeLaunch({ answer: 'Done fixing.' });
  assert.equal(await runAgent(config, 'dev', 'Run checks', { store: db, launch: agentLaunch, stdout: sink(), stderr: sink() }), 0);

  // 2. Recurring task with collect + project findings -> creates deduplicated store task and syncs report
  db.createTask({ project: 'project-20', title: 'Existing bug', member_id: cfgTask.member_id }, { now: at });
  const sync = fakeSyncExtension();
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
    store: db, syncExtensions: { fake: sync }, launch: taskLaunch, collect: async () => 'metric=42', which: () => '/bin/claude', clock, stdout: sink(), stderr: sink(),
  }), 0);
  assert.equal(db.listTasks({ recurring: false }).length, 2);
  assert.equal(sync.upserts().length, 1);
  assert.equal(sync.reports().length, 1);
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
  const task = db.createTask({
    title: 'Deep watch', goal: 'Investigate anomalies', recurrence: 'adaptive', member_id: member.id,
    deep_size: 'large', deep_allow_paid: true, deep_max_per_hour: 1,
  }, { now: at });

  // First round: no prior session -> deep round (cap 0 < 1) using large paid tier and starting a new session.
  const plan1 = planRound(db, task, { now: new Date(at) });
  assert.deepEqual(plan1, { deep: true, capped: false });

  const launch1 = fakeLaunch({ answer: answerWith({ summary: 'Deep sweep ok', status: 'active', next_check_in_minutes: 30 }) });
  assert.equal(await runRecurringTask(config, task, { store: db, launch: launch1, which: () => '/bin/claude', clock, stdout: sink() }), 0);
  const after1 = db.getTask(task.id);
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
  assert.ok(!isRecurringTask(oneOff1));
  assert.match(oneOff1.id, /^[a-f0-9]{8}$/);

  // One-off with --member sets member_id / member_name
  const oneOff2 = JSON.parse((await call(['task', 'add', 'Review PR', '--project', 'web', '--member', 'Alice', '--json'])).out);
  assert.ok(!isRecurringTask(oneOff2));
  const shownOneOff = JSON.parse((await call(['task', 'show', oneOff2.id, '--json'])).out);
  assert.equal(shownOneOff.member_name, 'Alice');

  // Recurring task with --every, --schedule, --adaptive
  const rEvery = JSON.parse((await call(['task', 'add', 'Health check', '--member', 'Alice', '--every', '15', '--json'])).out);
  const rSched = JSON.parse((await call(['task', 'add', 'Weekly digest', '--member', 'Alice', '--schedule', 'Mon *-*-* 09:00:00', '--json'])).out);
  const rAdapt = JSON.parse((await call(['task', 'add', 'Watch inbox', '--member', 'Alice', '--adaptive', '--goal', 'Keep inbox clear', '--json'])).out);
  for (const r of [rEvery, rSched, rAdapt]) {
    assert.ok(isRecurringTask(r));
    assert.match(r.id, /^[a-f0-9]{8}$/);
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

// ---- Ported coverage from deleted duties.test.js (61 tests) -----------------------------

const parseAdaptiveTask = (answer, now, options = {}) => parseReport(answer, { kind: 'task', adaptive: true, now, ...options });
const response = (extra = {}) => answerWith({
  summary: 'Checked progress', actions: ['Reviewed queue'],
  next_check_in_minutes: 60, status: 'active', memory: [], findings: [], ...extra,
});

function taskFixture(config = {}) {
  const ws = makeWorkspace(config);
  const db = openStore(ws.root);
  const member = db.createMember({ name: 'Worker' }, at);
  return { ...ws, config: loadConfig(ws.configPath), db, member };
}

function addTask(db, member, extra = {}) {
  return db.createTask({
    title: 'Queue', goal: 'Keep queue short', recurrence: 'adaptive', member_id: member.id, ...extra,
  }, { now: at });
}

function toolsPersona(root, extra = '') {
  fs.mkdirSync(path.join(root, 'tools/sec'), { recursive: true });
  fs.writeFileSync(path.join(root, 'agents/supervisor.md'), [
    '---', 'name: supervisor', 'size: medium', 'dir: tools/sec', 'allowed_tools:', '  - Bash(php:*)',
    'disallowed_tools:', '  - Write', extra, '---', 'Supervisor soul.', '',
  ].join('\n'), 'utf8');
}

// 1. duty migrations 11 and 12 apply to a phase-1 database and a fresh database
test('historical migrations 11 and 12 apply to a phase-1 database and a fresh database', () => {
  for (const prior of [true, false]) {
    const file = path.join(tmpDir(), 'duty.db');
    const db = new DatabaseSync(file);
    db.exec('PRAGMA foreign_keys = ON');
    if (prior) {
      assert.equal(migrate(db, MIGRATIONS.slice(0, 11)), 11);
      db.prepare("INSERT INTO tasks (id, project, title, created_at, updated_at) VALUES ('old', 'p', 'Old', ?, ?)").run(at, at);
      db.prepare("INSERT INTO duties (id, title, goal, next_check_at, created_at, updated_at) VALUES ('old-duty', 'Old duty', 'Goal', ?, ?, ?)").run(at, at, at);
      db.prepare("INSERT INTO duty_runs (duty_id, started_at, status) VALUES ('old-duty', ?, 'ok')").run(at);
    }
    assert.equal(migrate(db, MIGRATIONS.slice(0, 12)), 12);
    assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE name = 'duties'").get());
    assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE name = 'duty_runs'").get());
    assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE name = 'duty_messages'").get());
    db.prepare("INSERT INTO duties (id, title, goal, next_check_at, created_at, updated_at) VALUES ('nullable', 'Nullable', 'Goal', ?, ?, ?)").run(at, at, at);
    assert.equal(db.prepare("SELECT size FROM duties WHERE id = 'nullable'").get().size, null);
    assert.equal(db.prepare("SELECT awaiting_reply FROM duties WHERE id = 'nullable'").get().awaiting_reply, 0);
    db.prepare("INSERT INTO duty_messages (duty_id, at, direction, kind, text) VALUES ('nullable', ?, 'out', 'message', 'Hello')").run(at);
    db.prepare("DELETE FROM duties WHERE id = 'nullable'").run();
    assert.equal(db.prepare("SELECT count(*) AS n FROM duty_messages WHERE duty_id = 'nullable'").get().n, 0);
    if (prior) {
      assert.equal(db.prepare("SELECT title FROM tasks WHERE id = 'old'").get().title, 'Old');
      assert.equal(db.prepare("SELECT duty_id FROM duty_runs WHERE duty_id = 'old-duty'").get().duty_id, 'old-duty');
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    }
    db.close();
  }
});

// 2. migration 19 adds a nullable digest to an existing duty store
test('historical migration 19 adds a nullable digest to an existing store', () => {
  const db = new DatabaseSync(path.join(tmpDir(), 'digest.db'));
  db.exec('PRAGMA foreign_keys = ON');
  assert.equal(migrate(db, MIGRATIONS.slice(0, 18)), 18);
  db.prepare("INSERT INTO duties (id, title, goal, created_at, updated_at) VALUES ('old-duty', 'Old', 'Keep going', ?, ?)").run(at, at);
  assert.equal(migrate(db, MIGRATIONS.slice(0, 19)), 19);
  assert.equal(db.prepare("SELECT digest FROM duties WHERE id = 'old-duty'").get().digest, null);
  db.prepare("UPDATE duties SET digest = 'Decision retained' WHERE id = 'old-duty'").run();
  assert.equal(db.prepare("SELECT digest FROM duties WHERE id = 'old-duty'").get().digest, 'Decision retained');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  db.close();
});

// 3. duty CLI add list show pause resume and rm support JSON
test('recurring task CLI add list show pause resume and rm support JSON', async () => {
  const f = taskFixture(); f.db.close();
  const call = async (...argv) => {
    const stdout = sink(); const stderr = sink();
    const code = await runCli(['task', ...argv, '--json'], { cwd: f.root, stdout, stderr, now: clock });
    assert.equal(code, 0, stderr.text());
    return JSON.parse(stdout.text());
  };
  const created = await call('add', 'Queue', '--member', 'Worker', '--adaptive', '--goal', 'Keep queue short');
  assert.equal(created.status, 'open');
  assert.equal(created.size, null);
  assert.equal(created.next_check_at, at);
  assert.equal((await call('list', '--recurring')).length, 1);
  assert.deepEqual((await call('show', created.id)).runs, []);
  assert.equal((await call('pause', created.id)).status, 'paused');
  assert.equal((await call('list', '--recurring', '--status', 'open')).length, 0);
  assert.equal((await call('resume', created.id)).next_check_at, at);
  assert.equal((await call('rm', created.id)).removed, true);
  assert.equal((await call('list', '--recurring')).length, 0);
});

// 4. duty runs CLI orders after and recent limits oldest first with joined duty and team fields
test('task runs CLI orders after and recent limits oldest first with joined task and team fields', async () => {
  const f = taskFixture();
  const team = f.db.createTeam({ name: 'Test team', lead_role: 'helper' }, at);
  const owned = addTask(f.db, team.lead, { title: 'Review queue' });
  const standalone = addTask(f.db, f.member, { title: 'Check logs' });
  const first = f.db.startRun({ kind: 'team', teamId: team.id, name: team.name, logDir: null, startedAt: at });
  const second = f.db.startRun({ kind: 'task', taskId: owned.id, memberId: team.lead.id, name: 'Queue', logDir: null, startedAt: '2026-12-06T10:01:00.000Z' });
  const third = f.db.startRun({ kind: 'task', taskId: standalone.id, memberId: f.member.id, name: 'Queue', logDir: null, startedAt: '2026-12-06T10:02:00.000Z' });
  f.db.setRunPlan(second, { deep: true, tier: 'large', model: 'example:model' });
  f.db.db.prepare('UPDATE runs SET status = ?, summary = ?, actions = ?, ended_at = ? WHERE id = ?')
    .run('ok', 'Reviewed the queue', '["Checked items"]', '2026-12-06T10:03:00.000Z', second);
  const call = async (...argv) => {
    const stdout = sink(); const stderr = sink();
    const code = await runCli(['task', 'runs', ...argv, '--json'], { cwd: f.root, stdout, stderr, now: clock });
    assert.equal(code, 0, stderr.text());
    return JSON.parse(stdout.text());
  };
  assert.deepEqual((await call('--limit', '2')).map((run) => run.id), [second, third]);
  assert.deepEqual((await call('--after', String(first), '--limit', '1')).map((run) => run.id), [second]);
  assert.deepEqual((await call('--team', team.name)).map((run) => run.id), [first, second]);
  assert.deepEqual((await call('--team', team.id)).map((run) => run.id), [first, second]);
  const [run] = await call('--after', String(first), '--limit', '1');
  assert.deepEqual(run.task, { id: owned.id, title: 'Review queue', name: null, persona: null, source: 'store' });
  assert.deepEqual(run.team, { id: team.id, name: team.name });
  assert.deepEqual(run.actions, ['Checked items']);
  assert.equal(run.deep, true);
  assert.equal(run.tier, 'large');
  assert.equal(run.model, 'example:model');
  assert.equal((await call('--after', String(second)))[0].team, null);
  const stdout = sink(); const stderr = sink();
  assert.equal(await runCli(['task', 'runs', '--after', String(first)], { cwd: f.root, stdout, stderr }), 0);
  assert.match(stdout.text(), new RegExp(`#${second} Test team · Review queue \\[ok\\]`));
  f.db.close();
});

// 5. duty runs changed-since returns an older run finished after the poll time
test('task runs changed-since returns an older run finished after the poll time', async () => {
  const f = taskFixture();
  const task = addTask(f.db, f.member);
  const old = f.db.startRun({ kind: 'task', taskId: task.id, memberId: f.member.id, name: 'Queue', logDir: null, startedAt: '2026-12-06T09:00:00.000Z' });
  f.db.startRun({ kind: 'task', taskId: task.id, memberId: f.member.id, name: 'Queue', logDir: null, startedAt: '2026-12-06T09:10:00.000Z' });
  f.db.db.prepare('UPDATE runs SET status = ?, ended_at = ? WHERE id = ?')
    .run('ok', '2026-12-06T10:05:00.000Z', old);
  const stdout = sink(); const stderr = sink();
  assert.equal(await runCli(['task', 'runs', '--changed-since', '2026-12-06T10:00:00Z', '--json'],
    { cwd: f.root, stdout, stderr }), 0, stderr.text());
  assert.deepEqual(JSON.parse(stdout.text()).map((run) => run.id), [old]);
  f.db.close();
});

// 6. tick runs only due active duties and respects both locks
test('tick spawns only due active recurring tasks and respects both tick and task locks', async () => {
  const f = taskFixture();
  const due = addTask(f.db, f.member);
  const paused = addTask(f.db, f.member); f.db.setTaskStatus(paused.id, 'paused', { now: at });
  const done = addTask(f.db, f.member); f.db.setTaskStatus(done.id, 'done', { now: at });
  const later = addTask(f.db, f.member); f.db.updateTask(later.id, { next_check_at: '2026-12-07T10:00:00.000Z' }, { now: at });
  const spawned = [];
  assert.equal(await tick(f.config, { store: f.db, clock, spawnTask: (_, id) => spawned.push(id), stdout: sink() }), 0);
  assert.deepEqual(spawned, [due.id]);

  // tick.lock held -> nothing spawns
  fs.mkdirSync(f.config.logsDir, { recursive: true });
  fs.writeFileSync(path.join(f.config.logsDir, 'tick.lock'), `${process.pid}\n`);
  assert.equal(await tick(f.config, { store: f.db, clock, spawnTask: (_, id) => spawned.push(id), stdout: sink() }), 0);
  assert.deepEqual(spawned, [due.id]);
  fs.rmSync(path.join(f.config.logsDir, 'tick.lock'));

  // per-task lock held -> runRecurringTask skips without launching
  fs.mkdirSync(path.join(f.config.logsDir, 'tasks'), { recursive: true });
  fs.writeFileSync(path.join(f.config.logsDir, 'tasks', `${due.id}.lock`), `${process.pid}\n`);
  const launch = fakeLaunch({ answer: response() });
  assert.equal(await runRecurringTask(f.config, due, { store: f.db, clock, launch, stdout: sink() }), 0);
  assert.equal(launch.calls.length, 0);
  f.db.close();
});

// 7. tick marks an orphaned running duty round as error and can run the duty again
test('tick marks an orphaned running task round as error and spawns the task again', async () => {
  const f = taskFixture();
  const task = addTask(f.db, f.member);
  const interrupted = f.db.startRun({ kind: 'task', taskId: task.id, memberId: f.member.id, name: task.title, logDir: path.join(f.config.logsDir, 'tasks', task.id, 'interrupted'), startedAt: at });
  const spawned = [];
  const afterBackoff = () => Date.now() + 31 * 60_000;
  assert.equal(await tick(f.config, { store: f.db, clock: afterBackoff, spawnTask: (_, id) => spawned.push(id), stdout: sink() }), 0);
  const runs = f.db.listRuns({ kind: 'task', taskId: task.id });
  const orphan = runs.find((run) => run.id === interrupted);
  assert.equal(orphan.status, 'error');
  assert.equal(orphan.summary, ORPHAN_SUMMARY);
  assert.match(orphan.ended_at, /T/);
  assert.deepEqual(spawned, [task.id]);
  assert.equal(f.db.getTask(task.id).status, 'open');
  f.db.close();
});

// 8. tick leaves a running duty round alone while its lock is held
test('tick leaves a running task round alone while its lock is held', async () => {
  const f = taskFixture();
  const task = addTask(f.db, f.member);
  const running = f.db.startRun({ kind: 'task', taskId: task.id, memberId: f.member.id, name: task.title, logDir: path.join(f.config.logsDir, 'tasks', task.id, 'running'), startedAt: at });
  const lockFile = path.join(f.config.logsDir, 'tasks', `${task.id}.lock`);
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  fs.writeFileSync(lockFile, `${process.pid}\n`);
  const spawned = [];
  assert.equal(await tick(f.config, { store: f.db, clock, spawnTask: (_, id) => spawned.push(id), stdout: sink() }), 0);
  assert.deepEqual(spawned, []);
  const [run] = f.db.listRuns({ kind: 'task', taskId: task.id });
  assert.equal(run.id, running);
  assert.equal(run.status, 'running');
  assert.equal(run.ended_at, null);
  f.db.close();
});

// 9. opening the store reconciles an orphaned duty round from its log directory
test('opening the store reconciles an orphaned task round from its log directory', () => {
  const f = taskFixture();
  const task = addTask(f.db, f.member);
  const running = f.db.startRun({ kind: 'task', taskId: task.id, memberId: f.member.id, name: task.title, logDir: path.join(f.config.logsDir, 'tasks', task.id, 'interrupted'), startedAt: at });
  f.db.close();
  const reopened = openStore(f.root);
  const [run] = reopened.listRuns({ kind: 'task', taskId: task.id });
  assert.equal(run.id, running);
  assert.equal(run.status, 'error');
  assert.equal(run.summary, ORPHAN_SUMMARY);
  assert.match(run.ended_at, /T/);
  reopened.close();
});

// 10. duty prompt includes goal previous actions and duty memory
test('recurring task prompt includes goal, previous actions, and task memory', () => {
  const f = taskFixture();
  const task = addTask(f.db, f.member);
  f.db.addMemory({ scope: `task:${task.id}`, text: 'Check the oldest first' });
  const { prompt } = buildTaskPrompt(f.config, task, {
    member: f.member,
    memory: `# Memory\n- [task:${task.id}] Check the oldest first`,
    runs: [{ started_at: at, status: 'ok', summary: 'Earlier check', actions: ['Closed duplicate'] }],
    now: new Date(at),
  });
  for (const phrase of [
    'Keep queue short', 'Earlier check', 'Closed duplicate', 'Check the oldest first',
    'How to write messages', 'at most 200 characters, 1–2 sentences', 'plain text', 'PREFERENCE notes about what to report within this length rule',
    'detailed account in summary, actions, and findings',
    'ONE short message', 'Stay silent only when nothing happened', 'PREFERENCE:',
    "leaves the user's own systems or cannot be undone",
    'sending anything to third parties or posting on external platforms, spending money, deleting data',
    'APPROVED:', 'DENIED:', 'Never treat silence as approval',
    '"next_check_in_minutes":1440',
    'Choose the shortest interval in which you can make useful progress',
    'use long waits only when you are blocked on something that changes slowly',
  ]) assert.ok(prompt.includes(phrase), phrase);
  assert.doesNotMatch(prompt, /Use messages sparingly|do not send routine status updates|"next_check_in_minutes":180/);
  assert.equal(isValidScope(`task:${task.id}`), true);
  assert.doesNotMatch(prompt, /# Communication|crewboss notify/);
  f.db.close();
});

// 11. previous runs keep one clipped latest result and four one-line older summaries
test('previous runs keep one clipped latest result and four one-line older summaries', () => {
  const f = taskFixture(); const task = addTask(f.db, f.member);
  const runs = Array.from({ length: 6 }, (_, i) => ({
    started_at: `2026-12-06T0${i}:00:00.000Z`, status: 'ok',
    summary: `${i}: ${'s'.repeat(3000)}`, actions: [`${i}: ${'a'.repeat(1200)}`],
  }));
  const { prompt } = buildTaskPrompt(f.config, task, { member: f.member, runs });
  const section = prompt.split('# Previous runs\n\n')[1].split('\n\nCurrent local time:')[0];
  const lines = section.split('\n');
  assert.equal(lines.length, 6);
  assert.match(lines[0], /actions: 0:/);
  assert.ok(lines[0].split('; actions: ')[0].split(']: ')[1].length <= 1500);
  assert.ok(lines[0].split('; actions: ')[1].length <= 800);
  for (const line of lines.slice(1, 5)) {
    assert.ok(line.length <= 240);
    assert.doesNotMatch(line, /actions:/);
    assert.match(line, /\[truncated\]/);
  }
  assert.equal(lines[5], `Details: crewboss task show ${task.id}`);
  assert.doesNotMatch(section, /0[5]:00:00/);
  f.db.close();
});

test('recurring task prompt tolerates non-array actions in a previous run', () => {
  const f = taskFixture(); const task = addTask(f.db, f.member);
  const { prompt } = buildTaskPrompt(f.config, task, {
    member: f.member,
    runs: [{ started_at: at, status: 'ok', summary: 'Earlier check', actions: 'legacy serialized value' }],
  });
  assert.match(prompt, /Earlier check/);
  assert.doesNotMatch(prompt, /actions: legacy serialized value/);
  f.db.close();
});

// 12. store updateTask changes fields, clears nullable fields with null, and updates updated_at
test('store updateTask changes fields, clears nullable fields with null, and updates updated_at', () => {
  const f = taskFixture();
  const later = '2026-12-06T11:00:00.000Z';
  const later2 = '2026-12-06T12:00:00.000Z';
  const bob = f.db.createMember({ name: 'Bob' }, at);
  const task = addTask(f.db, f.member, { persona: 'dev', size: 'small', mode: 'read', project: 'p1' });
  const updated = f.db.updateTask(task.id, {
    title: 'New queue', goal: 'Keep queue empty', persona: 'dev', size: 'large', mode: 'write', project: 'p2', member_id: bob.id,
  }, { now: later });
  assert.equal(updated.title, 'New queue');
  assert.equal(updated.goal, 'Keep queue empty');
  assert.equal(updated.persona, 'dev');
  assert.equal(updated.size, 'large');
  assert.equal(updated.mode, 'write');
  assert.equal(updated.project, 'p2');
  assert.equal(updated.member_id, bob.id);
  assert.equal(updated.member_name, 'Bob');
  assert.equal(updated.updated_at, later);
  assert.equal(updated.created_at, at);
  assert.equal(updated.status, 'open');
  const cleared = f.db.updateTask(task.id, { persona: null, size: null, project: null }, { now: later2 });
  assert.equal(cleared.persona, null);
  assert.equal(cleared.size, null);
  assert.equal(cleared.project, null);
  assert.equal(cleared.title, 'New queue');
  assert.equal(cleared.updated_at, later2);
  assert.equal(f.db.updateTask('missing', { title: 'Nope' }, { now: later2 }), null);
  f.db.close();
});

// 13. duty CLI update edits fields, clears with --no-* flags, validates persona, and rejects empty updates
test('task CLI update edits recurring fields, clears with --no-* flags, validates persona, and rejects empty updates', async () => {
  const f = taskFixture(); f.db.close();
  const later = () => Date.parse('2026-12-06T11:00:00.000Z');
  const call = async (argv, expected = 0, now = clock) => {
    const stdout = sink(); const stderr = sink();
    const code = await runCli(['task', ...argv], { cwd: f.root, stdout, stderr, now });
    assert.equal(code, expected, stderr.text());
    return { out: stdout.text(), err: stderr.text() };
  };
  const created = JSON.parse((await call(['add', 'Queue', '--member', 'Worker', '--adaptive', '--goal', 'Keep queue short', '--persona', 'dev',
    '--size', 'small', '--project', 'demo', '--json'])).out);
  const edited = JSON.parse((await call(['update', created.id, '--title', 'Updated queue', '--goal', 'Keep queue clear',
    '--mode', 'write', '--size', 'large', '--json'], 0, later)).out);
  assert.equal(edited.title, 'Updated queue');
  assert.equal(edited.goal, 'Keep queue clear');
  assert.equal(edited.mode, 'write');
  assert.equal(edited.size, 'large');
  assert.equal(edited.updated_at, '2026-12-06T11:00:00.000Z');
  const cleared = JSON.parse((await call(['update', created.id, '--no-persona', '--no-size', '--no-project', '--json'])).out);
  assert.equal(cleared.persona, null);
  assert.equal(cleared.size, null);
  assert.equal(cleared.project, null);
  const badPersona = await call(['update', created.id, '--persona', 'nobody'], 1);
  assert.match(badPersona.err, /task persona 'nobody': persona file not found/);
  const noChanges = await call(['update', created.id], 2);
  assert.match(noChanges.err, /task update needs at least one/);
  assert.match((await call(['update', created.id, '--persona', 'dev', '--no-persona'], 2)).err, /cannot be combined/);
  assert.match((await call(['update', created.id, '--mode', 'invalid'], 2)).err, /mode must be one of read, write/);
  const db = openStore(f.root);
  const stored = db.getTask(created.id);
  assert.equal(stored.title, 'Updated queue');
  assert.equal(stored.persona, null);
  db.close();
});

// 14. duty CLI test without --config never touches a store named by an inherited CREWBOSS_CONFIG
test('task CLI test without --config never touches a store named by an inherited CREWBOSS_CONFIG', async () => {
  const inherited = makeWorkspace();
  const local = makeWorkspace();
  const setupDb = openStore(local.root);
  setupDb.createMember({ name: 'Worker' }, at);
  setupDb.close();
  const prevConfig = process.env.CREWBOSS_CONFIG;
  const prevRunId = process.env.CREWBOSS_RUN_ID;
  process.env.CREWBOSS_CONFIG = inherited.configPath;
  process.env.CREWBOSS_RUN_ID = '999';
  try {
    const stdout = sink(); const stderr = sink();
    const code = await runCli(['task', 'add', 'Local goal', '--member', 'Worker', '--adaptive', '--json'], { cwd: local.root, stdout, stderr, now: clock });
    assert.equal(code, 0, stderr.text());
    assert.equal(JSON.parse(stdout.text()).goal, 'Local goal');
  } finally {
    if (prevConfig === undefined) delete process.env.CREWBOSS_CONFIG; else process.env.CREWBOSS_CONFIG = prevConfig;
    if (prevRunId === undefined) delete process.env.CREWBOSS_RUN_ID; else process.env.CREWBOSS_RUN_ID = prevRunId;
  }
  const localDb = openStore(local.root);
  assert.equal(localDb.listTasks({ recurring: true }).length, 1);
  localDb.close();
  assert.equal(fs.existsSync(path.join(inherited.root, '.crewboss', 'crewboss.db')), false);
});

// 15. duty prompt keeps the last 10 recent messages
test('recurring task prompt keeps the last 10 recent messages', () => {
  const f = taskFixture(); const task = addTask(f.db, f.member);
  const messages = Array.from({ length: 35 }, (_, i) => ({ id: i + 1, at, direction: 'out', kind: 'message', text: `message ${i + 1}` }));
  const { prompt } = buildTaskPrompt(f.config, task, { member: f.member, messages });
  assert.doesNotMatch(prompt, /#25 /);
  assert.match(prompt, /#26 .*message 26/);
  assert.match(prompt, /#35 .*message 35/);
  f.db.close();
});

// 16. duty prompt caps conversation bytes and truncates a huge message
test('recurring task prompt caps conversation bytes and truncates a huge message', () => {
  const f = taskFixture(); const task = addTask(f.db, f.member);
  const messages = [{ id: 1, at, direction: 'out', kind: 'message', text: 'é'.repeat(10_000) }];
  const { prompt } = buildTaskPrompt(f.config, task, { member: f.member, messages });
  const section = prompt.split('# Conversation\n\n')[1].split('\n\nCurrent local time:')[0];
  assert.ok(Buffer.byteLength(section) <= 4096);
  assert.match(section, /\[truncated\]/);
  f.db.close();
});

// 17. duty prompt preserves unread user messages when dropping old context
test('recurring task prompt preserves unread user messages when dropping old context', () => {
  const f = taskFixture(); const task = addTask(f.db, f.member);
  const messages = Array.from({ length: 30 }, (_, i) => ({ id: i + 1, at, direction: 'out', kind: 'message', text: 'x'.repeat(400) }));
  const unread = [{ id: 31, text: 'Important reply' }, { id: 32, text: 'z'.repeat(12_000) }];
  const { prompt } = buildTaskPrompt(f.config, task, { member: f.member, messages, unread });
  assert.match(prompt, /#31 Important reply/);
  assert.match(prompt, /#32 .*\[truncated\]/);
  assert.doesNotMatch(prompt, /#1 2026/);
  f.db.close();
});

// 18. conversation shows a digest, ten recent messages, and every unread message
test('conversation shows a digest, ten recent messages, and every unread message', () => {
  const f = taskFixture(); const task = addTask(f.db, f.member);
  const messages = Array.from({ length: 30 }, (_, i) => ({ id: i + 1, at, direction: 'out', kind: 'message', text: `message ${i + 1}` }));
  const unread = [{ id: 31, text: 'First unread' }, { id: 32, text: 'Second unread' }];
  const { prompt } = buildTaskPrompt(f.config, { ...task, digest: 'Approved the review; answer still pending' }, { member: f.member, messages, unread });
  const section = prompt.split('# Conversation\n\n')[1].split('\n\nCurrent local time:')[0];
  assert.match(section, /^Summary so far: Approved the review; answer still pending/);
  assert.doesNotMatch(section, /#20 /);
  assert.match(section, /#21 .*message 21/);
  assert.match(section, /#30 .*message 30/);
  assert.match(section, /#31 First unread/);
  assert.match(section, /#32 Second unread/);
  assert.ok(Buffer.byteLength(section) <= 4096);
  f.db.close();
});

// 19. five long runs, thirty messages, and near-cap memory fit under 16 KB
test('five long runs, thirty messages, and near-cap memory fit under 16 KB', () => {
  const f = taskFixture({ memory_max_bytes: 5120 });
  const task = addTask(f.db, f.member);
  for (let i = 0; i < 26; i++) f.db.addMemory({ scope: `task:${task.id}`, text: `Memory ${i}: ${'m'.repeat(180)}` });
  const runs = Array.from({ length: 5 }, (_, i) => ({
    started_at: at, status: 'ok',
    summary: `Run ${i}: ${'s'.repeat(3000)}`, actions: Array.from({ length: 10 }, (_, j) => `Action ${j}: ${'a'.repeat(120)}`),
  }));
  const messages = Array.from({ length: 30 }, (_, i) => ({ id: i + 1, at, direction: 'in', kind: 'message', text: `Message ${i}: ${'c'.repeat(260)}` }));
  const { prompt } = buildTaskPrompt(f.config, task, {
    member: f.member, runs, messages,
    memory: memorySection(f.db, [`task:${task.id}`], f.config.memoryMaxBytes), now: new Date(at),
  });
  assert.ok(Buffer.byteLength(prompt) < 16 * 1024, `prompt was ${Buffer.byteLength(prompt)} bytes`);
  f.db.close();
});

// 20. duty explicit size overrides persona size and write instructions shape the run prompt
test('recurring task explicit size overrides persona size and write instructions shape the run prompt', async () => {
  const f = taskFixture({ write_instructions: 'Record edits before finishing.' });
  const task = addTask(f.db, f.member, { persona: 'dev', size: 'small', mode: 'write' });
  const launch = fakeLaunch({ answer: response() });
  assert.equal(await runRecurringTask(f.config, task, { store: f.db, clock, launch, stdout: sink() }), 0);
  assert.equal(launch.calls[0].candidate.model, 'haiku');
  assert.match(launch.calls[0].prompt, /Executing dev soul/);
  assert.match(launch.calls[0].prompt, /Record edits before finishing/);
  assert.equal(launch.calls[0].opts.mode, 'write');
  f.db.close();
});

// 21. duty without explicit size uses persona size
test('recurring task without explicit size uses persona size', async () => {
  const f = taskFixture();
  const task = addTask(f.db, f.member, { persona: 'dev' });
  assert.equal(task.size, null);
  const launch = fakeLaunch({ answer: response() });
  assert.equal(await runRecurringTask(f.config, task, { store: f.db, clock, launch, stdout: sink() }), 0);
  assert.equal(launch.calls[0].candidate.model, 'sonnet');
  f.db.close();
});

// 22. duty with persona passes its tool lists and dir to the runner
test('recurring task with persona passes its tool lists and dir to the runner', async () => {
  const f = taskFixture();
  toolsPersona(f.root);
  const task = addTask(f.db, f.member, { persona: 'supervisor' });
  const launch = fakeLaunch({ answer: response() });
  assert.equal(await runRecurringTask(f.config, task, { store: f.db, clock, launch, stdout: sink() }), 0);
  assert.deepEqual(launch.calls[0].opts.allowedTools, ['Bash(php:*)']);
  assert.deepEqual(launch.calls[0].opts.disallowedTools, ['Write']);
  assert.equal(launch.calls[0].workDir, path.resolve(f.config.root, 'tools/sec'));
  f.db.close();
});

// 23. duty without persona keeps empty tool lists and the workspace root
test('recurring task without persona keeps empty tool lists and the workspace root', async () => {
  const f = taskFixture();
  const task = addTask(f.db, f.member);
  const launch = fakeLaunch({ answer: response() });
  assert.equal(await runRecurringTask(f.config, task, { store: f.db, clock, launch, stdout: sink() }), 0);
  assert.deepEqual(launch.calls[0].opts.allowedTools, []);
  assert.deepEqual(launch.calls[0].opts.disallowedTools, []);
  assert.equal(launch.calls[0].workDir, f.config.root);
  f.db.close();
});

// 24. duty inheriting the team persona gets its tools and dir, on both the responsibility and the team round
test('recurring task inheriting member role gets its tools and dir on both the task and the team round', async () => {
  const f = taskFixture();
  toolsPersona(f.root);
  const team = f.db.createTeam({ name: 'Nova', lead_role: 'supervisor' }, at);
  const task = f.db.createTask({ goal: 'Watch', title: 'W', recurrence: 'adaptive', member_id: team.lead.id }, { now: at });
  const taskLaunch = fakeLaunch({ answer: response() });
  assert.equal(await runRecurringTask(f.config, task, { store: f.db, clock, launch: taskLaunch, stdout: sink() }), 0);
  const teamLaunch = fakeLaunch({ answer: response() });
  assert.equal(await runTeam(f.config, team, { store: f.db, clock, launch: teamLaunch, stdout: sink(), brief: false }), 0);
  for (const launch of [taskLaunch, teamLaunch]) {
    assert.deepEqual(launch.calls[0].opts.allowedTools, ['Bash(php:*)']);
    assert.deepEqual(launch.calls[0].opts.disallowedTools, ['Write']);
    assert.equal(launch.calls[0].workDir, path.resolve(f.config.root, 'tools/sec'));
  }
  f.db.close();
});

// 25. duty persona forbidding crewboss communication fails visibly with claude
test('recurring task persona forbidding crewboss communication fails visibly with claude', async () => {
  const f = taskFixture();
  toolsPersona(f.root, '  - Bash(crewboss notify:*)');
  const task = addTask(f.db, f.member, { persona: 'supervisor' });
  const launch = fakeLaunch({ answer: response() });
  await runRecurringTask(f.config, task, { store: f.db, clock, launch, stdout: sink() });
  assert.equal(launch.calls.length, 0);
  assert.match(f.db.listRuns({ kind: 'task', taskId: task.id, limit: 1 })[0].summary, /forbids/);
  f.db.close();
});

// 26. duty quota skips candidates and paid-only tiers do not launch
test('recurring task quota skips candidates and paid-only tiers do not launch', async () => {
  const f = taskFixture();
  const medium = addTask(f.db, f.member);
  const paid = addTask(f.db, f.member, { size: 'large' });
  const launch = fakeLaunch({ answer: response() });
  const quota = async (candidate) => (candidate.model === 'sonnet' ? 'over quota' : null);
  await runRecurringTask(f.config, medium, { store: f.db, clock, launch, quota, stdout: sink() });
  assert.equal(launch.calls[0].candidate.model, 'opus');
  await runRecurringTask(f.config, paid, { store: f.db, clock, launch, stdout: sink() });
  assert.equal(launch.calls.length, 1);
  assert.equal(f.db.listRuns({ kind: 'task', taskId: paid.id })[0].status, 'skipped');
  f.db.close();
});

// 27. duty report clamps short and long checks and defaults missing checks
test('adaptive recurring task report clamps short and long checks and defaults missing checks', () => {
  const now = new Date(at);
  const read = (minutes) => parseAdaptiveTask(response({ next_check_in_minutes: minutes }), now);
  assert.equal(read(1).nextCheckAt, new Date(now.getTime() + 15 * 60_000).toISOString());
  assert.equal(read(20_000).nextCheckAt, new Date(now.getTime() + 7 * 24 * 60 * 60_000).toISOString());
  assert.equal(read(undefined).nextCheckAt, new Date(now.getTime() + 24 * 60 * 60_000).toISOString());
  assert.match(read(undefined).warning, /Invalid or missing/);
});

// 28. duty report defaults omitted findings memory and actions to empty arrays
test('recurring task report defaults omitted findings, memory, and actions to empty arrays', () => {
  const parsed = parseAdaptiveTask(answerWith({ summary: 'Nothing new', status: 'active', next_check_in_minutes: 60 }), new Date(at));
  assert.deepEqual(parsed.findings, []);
  assert.deepEqual(parsed.memory, []);
  assert.deepEqual(parsed.actions, []);
});

// 29. duty report clips valid digest and ignores empty or invalid digest
test('recurring task report clips valid digest and ignores empty or invalid digest', () => {
  const parsed = parseAdaptiveTask(response({ digest: 'D'.repeat(1300) }), new Date(at));
  assert.equal(parsed.digest, 'D'.repeat(1200));
  for (const digest of ['', '   ', null, 42, { note: 'wrong type' }]) {
    assert.equal(parseAdaptiveTask(response({ digest }), new Date(at)).digest, undefined);
  }
  assert.equal(parseAdaptiveTask(response({ summary: 'S'.repeat(2000) }), new Date(at)).summary.length, 2000);
});

// 30. duty digest is stored with the full summary and appears in the next round
test('recurring task digest is stored with the full summary and appears in the next round', async () => {
  const f = taskFixture(); const task = addTask(f.db, f.member);
  const first = fakeLaunch({ answer: response({ summary: 'S'.repeat(2000), digest: 'Decision: review approved' }) });
  assert.equal(await runRecurringTask(f.config, task, { store: f.db, clock, launch: first, stdout: sink() }), 0);
  assert.equal(f.db.listRuns({ kind: 'task', taskId: task.id })[0].summary.length, 2000);
  assert.equal(f.db.getTask(task.id).digest, 'Decision: review approved');
  const second = fakeLaunch({ answer: response({ digest: '' }) });
  assert.equal(await runRecurringTask(f.config, f.db.getTask(task.id), { store: f.db, clock, launch: second, stdout: sink() }), 0);
  assert.match(second.calls[0].prompt, /Summary so far: Decision: review approved/);
  assert.equal(f.db.getTask(task.id).digest, 'Decision: review approved');
  f.db.close();
});

// 31. duty run accepts a report without findings memory or actions
test('recurring task run accepts a report without findings, memory, or actions', async () => {
  const f = taskFixture(); const task = addTask(f.db, f.member);
  const answer = answerWith({ summary: 'Nothing new', status: 'active', next_check_in_minutes: 60 });
  assert.equal(await runRecurringTask(f.config, task, { store: f.db, clock, launch: fakeLaunch({ answer }), stdout: sink() }), 0);
  assert.equal(f.db.listRuns({ kind: 'task', taskId: task.id })[0].status, 'ok');
  assert.deepEqual(f.db.listRuns({ kind: 'task', taskId: task.id })[0].actions, []);
  f.db.close();
});

// 32. duty report drops invalid entries and keeps valid actions memory and findings
test('adaptive recurring task report drops invalid entries and keeps valid actions, memory, and findings', () => {
  const base = { summary: 'Checked progress', status: 'active', next_check_in_minutes: 60 };
  for (const [key, value] of [['findings', null], ['memory', 'remember'], ['actions', null]]) {
    assert.match(parseAdaptiveTask(answerWith({ ...base, [key]: value }), new Date(at)).warning, /dropped 1 invalid/);
  }
  const parsed = parseAdaptiveTask(answerWith({ ...base, findings: ['Minor observation', {}], memory: [null, 'Useful'], actions: [4, 'Checked'] }), new Date(at));
  assert.deepEqual(parsed.findings, [{ severity: 'low', title: 'Minor observation', evidence: '', proposal: '' }]);
  assert.deepEqual(parsed.memory, ['Useful']);
  assert.deepEqual(parsed.actions, ['Checked']);
  assert.match(parsed.warning, /dropped 1 invalid findings/);
  assert.match(parsed.warning, /dropped 1 invalid actions/);
  assert.match(parsed.warning, /dropped 1 invalid memory entries/);
});

// 33. team run delivers after string finding and logs dropped finding
test('team run delivers after string finding and logs dropped finding', async () => {
  const f = taskFixture(); const team = f.db.createTeam({ name: 'Nova' }, at);
  const answer = response({ messages: ['Your visits are up today.'], findings: ['Últimas 24h: 8 visitas…', {}] });
  assert.equal(await runTeam(f.config, team, { store: f.db, clock, launch: fakeLaunch({ answer }), stdout: sink() }), 0);
  assert.equal(f.db.listRuns({ kind: 'team', teamId: team.id })[0].status, 'issues');
  assert.equal(f.db.listMessages('team', team.id, { conversationOnly: true }).find((m) => m.direction === 'out').text, 'Your visits are up today.');
  assert.match(fs.readFileSync(path.join(f.db.listRuns({ kind: 'team', teamId: team.id })[0].log_dir, 'agent.log'), 'utf8'), /dropped 1 invalid findings/);
  f.db.close();
});

// 34. failed team notice follows the latest incoming language and keeps the raw failure in the run
test('failed team notice follows the latest incoming language and keeps the raw failure in the run', async () => {
  for (const [incoming, expected] of [
    ['Please review the queue', "I couldn't finish that; I'll retry shortly."],
    ['Por favor, revisa la cola', 'No he podido terminarlo; lo reintento en un rato.'],
  ]) {
    const f = taskFixture(); const team = f.db.createTeam({ name: 'Nova' }, at);
    f.db.deliver('team', team.id, { direction: 'in', kind: 'message', text: incoming, at });
    await runTeam(f.config, team, { store: f.db, clock, launch: fakeLaunch({ error: new Error('invalid finding') }), stdout: sink(), stderr: sink() });
    assert.equal(f.db.listMessages('team', team.id, { conversationOnly: true }).find((m) => m.direction === 'out' && m.kind === 'update').text, expected);
    assert.match(f.db.listRuns({ kind: 'team', teamId: team.id })[0].summary, /all candidates failed at startup/);
    f.db.close();
  }
});

// 35. duty invalid next check leaves a warning in the run log
test('recurring task invalid next check leaves a warning in the run log', async () => {
  const f = taskFixture(); const task = addTask(f.db, f.member);
  const launch = fakeLaunch({ answer: response({ next_check_in_minutes: undefined }) });
  await runRecurringTask(f.config, task, { store: f.db, clock, launch, stdout: sink() });
  const run = f.db.listRuns({ kind: 'task', taskId: task.id })[0];
  assert.equal(run.next_check_at, new Date(clock() + 24 * 60 * 60_000).toISOString());
  assert.match(fs.readFileSync(path.join(run.log_dir, 'agent.log'), 'utf8'), /using 24 hours/);
  f.db.close();
});

// 36. duty run stores done status and scoped memory
test('recurring task run stores done status and scoped memory', async () => {
  const f = taskFixture(); const task = addTask(f.db, f.member);
  const launch = fakeLaunch({ answer: response({ status: 'done', memory: ['Keep examples short'] }) });
  assert.equal(await runRecurringTask(f.config, task, { store: f.db, clock, launch, stdout: sink() }), 0);
  assert.equal(f.db.getTask(task.id).status, 'done');
  assert.equal(f.db.listRuns({ kind: 'task', taskId: task.id })[0].status, 'ok');
  assert.equal(f.db.listMemory({ scopes: [`task:${task.id}`] })[0].text, 'Keep examples short');
  f.db.close();
});

// 37. duty findings create deduplicated tasks only with a project
test('recurring task findings create deduplicated tasks only with a project', async () => {
  const f = taskFixture(); const withProject = addTask(f.db, f.member, { project: 'p' }); const without = addTask(f.db, f.member);
  const finding = { severity: 'high', title: 'Fix queue', evidence: 'Too many items', proposal: 'Triage now' };
  const launch = fakeLaunch({ answer: response({ findings: [finding] }) });
  const sync = fakeSyncExtension();
  await runRecurringTask(f.config, withProject, { store: f.db, clock, launch, syncExtensions: { fake: sync }, stdout: sink() });
  await runRecurringTask(f.config, withProject, { store: f.db, clock, launch, syncExtensions: { fake: sync }, stdout: sink() });
  await runRecurringTask(f.config, without, { store: f.db, clock, launch, syncExtensions: { fake: sync }, stdout: sink() });
  assert.equal(f.db.listTasks({ recurring: false }).length, 1);
  assert.equal(sync.upserts().length, 1);
  assert.equal(sync.reports().length, 2);
  f.db.close();
});

// 38. duty startup fallback tries the next nonpaid candidate
test('recurring task startup fallback tries the next nonpaid candidate', async () => {
  const f = taskFixture(); const task = addTask(f.db, f.member); let calls = 0;
  const launch = async (candidate, prompt, dir) => {
    calls += 1;
    fs.writeFileSync(path.join(dir, 'answer.md'), response());
    return { returncode: calls === 1 ? 1 : 0, duration: 1 };
  };
  assert.equal(await runRecurringTask(f.config, task, { store: f.db, clock, launch, stdout: sink(), stderr: sink() }), 0);
  assert.equal(calls, 2);
  f.db.close();
});

// 39. duty dry run prints candidate and prompt without launching or writing history
test('recurring task dry run prints candidate and prompt without launching or writing history', async () => {
  const f = taskFixture(); const task = addTask(f.db, f.member); const output = sink(); const launch = fakeLaunch();
  await runRecurringTask(f.config, task, { store: f.db, clock, launch, dryRun: true, stdout: output });
  assert.equal(launch.calls.length, 0);
  assert.deepEqual(f.db.listRuns({ kind: 'task', taskId: task.id }), []);
  assert.match(output.text(), /Keep queue short/);
  assert.match(output.text(), /sonnet/);
  f.db.close();
});

// 40. duty CLI run with JSON emits one object and records an error retry
test('task CLI run with JSON emits one object and records an error retry in 1 hour', async () => {
  const f = taskFixture(); const task = addTask(f.db, f.member); const out = sink(); const err = sink();
  const launch = fakeLaunch({ error: new Error('runner unavailable') });
  const code = await runCli(['task', 'run', task.id, '--json'], {
    cwd: f.root, store: f.db, launch, stdout: out, stderr: err, clock,
  });
  assert.equal(code, 1);
  const shown = JSON.parse(out.text());
  assert.equal(shown.runs[0].status, 'error');
  assert.equal(shown.runs[0].next_check_at, new Date(clock() + 60 * 60_000).toISOString());
  f.db.close();
});

// 41. duty CLI dry run keeps its real store open through prompt preparation
test('task CLI dry run keeps its real store open through prompt preparation', async () => {
  const f = taskFixture(); const task = addTask(f.db, f.member); f.db.close();
  const stdout = sink(); const stderr = sink();
  const code = await runCli(['task', 'run', task.id, '--dry-run'], { cwd: f.root, stdout, stderr, clock });
  assert.equal(code, 0, stderr.text());
  assert.match(stdout.text(), /Keep queue short/);
  assert.doesNotMatch(stderr.text(), /database is not open/);
  const db = openStore(f.root);
  assert.deepEqual(db.listRuns({ kind: 'task', taskId: task.id }), []);
  db.close();
});

// 42. duty CLI run with a real store records an injected launcher result
test('task CLI run with a real store records an injected launcher result', async () => {
  const f = taskFixture(); const task = addTask(f.db, f.member); f.db.close();
  const launch = fakeLaunch({ answer: response() }); const stdout = sink(); const stderr = sink();
  const code = await runCli(['task', 'run', task.id], { cwd: f.root, launch, stdout, stderr, clock });
  assert.equal(code, 0, stderr.text());
  assert.equal(launch.calls.length, 1);
  const db = openStore(f.root);
  assert.equal(db.listRuns({ kind: 'task', taskId: task.id })[0].summary, 'Checked progress');
  db.close();
});

// 43. duty CLI dry run reports missing persona through the normal error path
test('task CLI dry run reports missing persona through the normal error path', async () => {
  const f = taskFixture(); const task = addTask(f.db, f.member, { persona: 'nobody' }); f.db.close();
  const stderr = sink();
  const code = await runCli(['task', 'run', task.id, '--dry-run'], { cwd: f.root, stdout: sink(), stderr, clock });
  assert.equal(code, 1);
  assert.match(stderr.text(), /^crewboss: error: persona file not found:/);
  assert.doesNotMatch(stderr.text(), /\n\s+at |Error: database is not open/);
});

// 44. duty CLI rejects a missing persona at creation
test('task CLI rejects a missing persona at recurring task creation', async () => {
  const f = taskFixture(); f.db.close();
  const stderr = sink();
  const code = await runCli(['task', 'add', 'Watch queue', '--member', 'Worker', '--adaptive', '--persona', 'nobody'], { cwd: f.root, stdout: sink(), stderr });
  assert.equal(code, 1);
  assert.match(stderr.text(), /task persona 'nobody': persona file not found/);
  const db = openStore(f.root);
  assert.deepEqual(db.listTasks({ recurring: true }), []);
  db.close();
});

// 45. duty show prints details and recent runs in human output
test('task show prints recurring task details and recent runs in human output', async () => {
  const f = taskFixture(); const task = addTask(f.db, f.member, { persona: 'dev', project: 'demo', size: 'small' });
  const runId = f.db.startRun({ kind: 'task', taskId: task.id, memberId: f.member.id, name: 'Queue', logDir: '/tmp/task-test', startedAt: at });
  f.db.finishRun(runId, { status: 'ok', summary: 'Checked progress', actions: ['Reviewed queue'], nextCheckAt: at, endedAt: at });
  f.db.close();
  const stdout = sink(); const stderr = sink();
  assert.equal(await runCli(['task', 'show', task.id], { cwd: f.root, stdout, stderr }), 0, stderr.text());
  for (const phrase of ['Queue', 'Status: open', 'Mode: read', 'Size: small', 'Persona: dev', 'Project: demo',
    'Next check:', 'Last run:', 'Goal: Keep queue short', 'Last runs:', '[ok] Checked progress', 'Actions: Reviewed queue']) {
    assert.ok(stdout.text().includes(phrase), phrase);
  }
  assert.match(stdout.text(), /Next check: .+\d/);
});

// 46. tick records preparation errors and continues to the next duty
test('recurring task run records preparation errors and tick continues past spawn failures', async () => {
  const f = taskFixture();
  const failing = addTask(f.db, f.member, { project: 'p', collect: 'echo hi' });
  const next = addTask(f.db, f.member);
  const collect = async () => { throw new Error('collect unavailable'); };
  assert.equal(await runRecurringTask(f.config, failing, { store: f.db, clock, launch: fakeLaunch({ answer: response() }), collect, stdout: sink(), stderr: sink() }), 1);
  assert.equal(f.db.listRuns({ kind: 'task', taskId: failing.id })[0].status, 'error');
  assert.match(f.db.listRuns({ kind: 'task', taskId: failing.id })[0].summary, /collect unavailable/);

  const spawned = [];
  const stderr = sink();
  f.db.updateTask(failing.id, { next_check_at: at }, { now: at });
  assert.equal(await tick(f.config, {
    store: f.db, clock: () => Date.now() + 31 * 60_000, stderr, stdout: sink(),
    spawnTask: (_, id) => {
      if (id === failing.id) throw new Error('spawn boom');
      spawned.push(id);
    },
  }), 0);
  assert.match(stderr.text(), /spawn warning: spawn boom/);
  assert.deepEqual(spawned, [next.id]);
  f.db.close();
});

// 47. tick units render every five minutes on systemd and launchd
test('tick units render every five minutes on systemd and launchd', () => {
  const f = taskFixture(); const entry = { name: 'tick', tick: true, schedule: '*-*-* *:00/5:00' };
  const opts = { env: { PATH: '/bin', HOME: '/tmp' }, nodeCommand: ['/usr/bin/node'], binPath: '/opt/crewboss/bin/crewboss.js' };
  const { service, timer } = renderUnits(f.config, entry, opts);
  assert.match(service, /--config .* tick$/m);
  assert.match(timer, /OnCalendar=\*-\*-\* \*:00\/5:00/);
  assert.match(timer, /Persistent=true/);
  const plist = renderPlist(f.config, entry, opts);
  assert.match(plist, /<key>StartInterval<\/key><integer>300<\/integer>/);
  assert.match(plist, /<string>tick<\/string>/);
  f.db.close();
});

// 48. duty say and messages CLI use a real store and wake a waiting or done duty
test('task say and messages CLI use a real store and wake a waiting or done recurring task', async () => {
  const f = taskFixture(); const task = addTask(f.db, f.member);
  f.db.setTaskAwaitingReply(task.id, true, at);
  f.db.setTaskStatus(task.id, 'done', { now: at });
  f.db.close();
  const call = async (...argv) => {
    const stdout = sink(); const stderr = sink();
    const code = await runCli(['task', ...argv, '--json'], { cwd: f.root, stdout, stderr, now: clock });
    assert.equal(code, 0, stderr.text());
    return JSON.parse(stdout.text());
  };
  const message = await call('say', task.id, 'Proceed with the approved step');
  assert.equal(message.direction, 'in');
  assert.equal(message.text, 'Proceed with the approved step');
  assert.equal((await call('messages', task.id, '--limit', '1'))[0].id, message.id);
  const db = openStore(f.root);
  assert.equal(db.getTask(task.id).status, 'open');
  assert.equal(db.getTask(task.id).awaiting_reply, 0);
  assert.equal(db.getTask(task.id).next_check_at, at);
  db.close();
});

// 49. duty messages after returns only newer messages in order and respects limit
test('task messages after returns only newer messages in order and respects limit', async () => {
  const f = taskFixture(); const task = addTask(f.db, f.member);
  const ids = ['First', 'Second', 'Third'].map((text) => f.db.deliver('task', task.id, { direction: 'in', kind: 'message', text, at }).id);
  const stdout = sink(); const stderr = sink();
  assert.equal(await runCli(['task', 'messages', task.id, '--after', String(ids[0]), '--limit', '2', '--json'],
    { cwd: f.root, store: f.db, stdout, stderr }), 0, stderr.text());
  assert.deepEqual(JSON.parse(stdout.text()).map((m) => m.id), ids.slice(1));
  for (const after of ['0', '-1', '1.2', '99999999999999999999']) {
    assert.equal(await runCli(['task', 'messages', task.id, '--after', after],
      { cwd: f.root, store: f.db, stdout: sink(), stderr: sink() }), 2);
  }
  f.db.close();
});

// 50. duty say --ref routes replies and rejects unknown refs
test('task say --ref routes replies and rejects unknown refs', async () => {
  const f = taskFixture(); const first = addTask(f.db, f.member); const second = addTask(f.db, f.member);
  const outbound = f.db.deliver('task', second.id, { direction: 'out', kind: 'question', text: 'Continue?', at });
  f.db.markMessageDelivered(outbound.id, 'external-2', at);
  f.db.close();
  const stdout = sink(); const stderr = sink();
  assert.equal(await runCli(['task', 'say', '--ref', 'external-2', 'Yes', '--json'],
    { cwd: f.root, stdout, stderr, now: clock }), 0, stderr.text());
  assert.equal(JSON.parse(stdout.text()).owner_id, second.id);
  const bad = sink();
  assert.equal(await runCli(['task', 'say', '--ref', 'missing', 'No'], { cwd: f.root, stdout: sink(), stderr: bad }), 1);
  assert.match(bad.text(), /ref not found/);
  const db = openStore(f.root);
  assert.equal(db.listMessages('task', first.id).length, 0);
  db.close();
});

// 51. duty reports create outbound messages and questions suspend tick until say
test('recurring task reports create outbound messages and questions suspend tick until say', async () => {
  const f = taskFixture(); const task = addTask(f.db, f.member);
  const launch = fakeLaunch({ answer: response({ messages: ['A useful finding'], question: 'May I publish?' }) });
  assert.equal(await runRecurringTask(f.config, task, { store: f.db, clock, launch, stdout: sink() }), 0);
  assert.deepEqual(f.db.listMessages('task', task.id, { conversationOnly: true }).map((m) => m.kind), ['message', 'question']);
  assert.equal(f.db.getTask(task.id).awaiting_reply, 1);
  assert.equal(f.db.getTask(task.id).next_check_at, null);
  const shown = sink();
  assert.equal(await runCli(['task', 'show', task.id], { cwd: f.root, store: f.db, stdout: shown, stderr: sink() }), 0);
  assert.match(shown.text(), /Status: waiting for reply/);
  assert.match(shown.text(), /May I publish\?/);
  const spawned = [];
  assert.equal(await tick(f.config, { store: f.db, clock, spawnTask: (_, id) => spawned.push(id), stdout: sink() }), 0);
  assert.deepEqual(spawned, []);
  f.db.deliver('task', task.id, { direction: 'in', kind: 'message', text: 'Yes', at });
  assert.equal(await tick(f.config, { store: f.db, clock, spawnTask: (_, id) => spawned.push(id), stdout: sink() }), 0);
  assert.deepEqual(spawned, [task.id]);
  assert.equal(await runRecurringTask(f.config, f.db.getTask(task.id), { store: f.db, clock, launch: fakeLaunch({ answer: response() }), stdout: sink() }), 0);
  assert.equal(f.db.listRuns({ kind: 'task', taskId: task.id }).length, 2);
  f.db.close();
});

// 52. duty error notification occurs once per error streak
test('recurring task error notification occurs once per error streak', async () => {
  const f = taskFixture(); const task = addTask(f.db, f.member);
  const failed = fakeLaunch({ error: new Error('runner unavailable') });
  await runRecurringTask(f.config, task, { store: f.db, clock, launch: failed, stderr: sink(), stdout: sink() });
  await runRecurringTask(f.config, task, { store: f.db, clock, launch: failed, stderr: sink(), stdout: sink() });
  assert.equal(f.db.listMessages('task', task.id).filter((m) => m.kind === 'update' && m.text.includes("couldn't finish")).length, 1);
  await runRecurringTask(f.config, task, { store: f.db, clock, launch: fakeLaunch({ answer: response() }), stdout: sink() });
  await runRecurringTask(f.config, task, { store: f.db, clock, launch: failed, stderr: sink(), stdout: sink() });
  assert.equal(f.db.listMessages('task', task.id).filter((m) => m.kind === 'update' && m.text.includes("couldn't finish")).length, 2);
  f.db.close();
});

// 53. duty prompt includes unread messages and only a real run marks them read
test('recurring task prompt includes unread messages and only a real run marks them read', async () => {
  const f = taskFixture(); const task = addTask(f.db, f.member);
  f.db.deliver('task', task.id, { direction: 'in', kind: 'message', text: 'Remember this answer', at });
  const dry = sink();
  await runRecurringTask(f.config, task, { store: f.db, clock, dryRun: true, stdout: dry });
  assert.match(dry.text(), /# Conversation/);
  assert.match(dry.text(), /Unread user messages.*Remember this answer/s);
  assert.equal(f.db.unreadMessages('task', task.id).length, 1);
  const launch = fakeLaunch({ answer: response() });
  await runRecurringTask(f.config, task, { store: f.db, clock, launch, stdout: sink() });
  assert.match(launch.calls[0].prompt, /Remember this answer/);
  assert.equal(f.db.unreadMessages('task', task.id).length, 0);
  assert.equal(f.db.getTask(task.id).next_check_at, new Date(clock() + 60 * 60_000).toISOString());
  f.db.close();
});

// 54. duty reply during a run stays due and appears in the next tick prompt
test('recurring task reply during a run stays due and appears in the next round prompt', async () => {
  const f = taskFixture(); const task = addTask(f.db, f.member);
  const first = async (candidate, prompt, dir) => {
    assert.doesNotMatch(prompt, /Reply during run/);
    f.db.deliver('task', task.id, { direction: 'in', kind: 'message', text: 'Reply during run', at });
    fs.writeFileSync(path.join(dir, 'answer.md'), response({ next_check_in_minutes: 7 * 24 * 60, question: 'Continue?' }));
    return { returncode: 0, duration: 1 };
  };
  assert.equal(await runRecurringTask(f.config, task, { store: f.db, clock, launch: first, stdout: sink() }), 0);
  assert.equal(f.db.getTask(task.id).next_check_at, at);
  assert.equal(f.db.getTask(task.id).awaiting_reply, 0);
  assert.equal(f.db.unreadMessages('task', task.id).length, 1);
  const spawned = [];
  assert.equal(await tick(f.config, { store: f.db, clock, spawnTask: (_, id) => spawned.push(id), stdout: sink() }), 0);
  assert.deepEqual(spawned, [task.id]);
  const next = fakeLaunch({ answer: response() });
  assert.equal(await runRecurringTask(f.config, f.db.getTask(task.id), { store: f.db, clock, launch: next, stdout: sink() }), 0);
  assert.equal(next.calls.length, 1);
  assert.match(next.calls[0].prompt, /Unread user messages \(newest last\):\n- #[0-9]+ Reply during run/);
  assert.equal(f.db.unreadMessages('task', task.id).length, 0);
  f.db.close();
});

// 55. duty channel sends, stores refs, retries failures, and stays idle when absent
test('recurring task channel sends, stores refs, retries failures, and stays idle when absent', async () => {
  const f = taskFixture(); const task = addTask(f.db, f.member);
  f.db.setTaskStatus(task.id, 'paused', { now: at });
  f.config.channel = { command: ['channel'], options: { room: 'test' }, timeout_seconds: 30 };
  const message = f.db.deliver('task', task.id, { direction: 'out', kind: 'message', text: 'Hello', at });
  let fails = true;
  const spawn = pluginSpawn(() => (fails ? json({ error: 'unavailable' }) : json({ result: { ref: 'ref-1' } })));
  const warning = sink();
  await tick(f.config, { store: f.db, clock, channelSpawn: spawn, stderr: warning, stdout: sink() });
  assert.match(warning.text(), /channel warning: unavailable/);
  assert.equal(f.db.listMessages('task', task.id)[0].delivered_at, null);
  fails = false;
  await tick(f.config, { store: f.db, clock, channelSpawn: spawn, stdout: sink() });
  const delivered = f.db.listMessages('task', task.id)[0];
  assert.equal(delivered.ref, 'ref-1');
  assert.equal(delivered.delivered_at, at);
  assert.deepEqual(JSON.parse(spawn.calls[0].input), {
    op: 'send', options: { room: 'test' },
    args: { task: { id: task.id, title: task.title }, team: null, kind: 'message', text: 'Hello', message_id: message.id },
  });
  f.config.channel = null;
  f.db.deliver('task', task.id, { direction: 'out', kind: 'message', text: 'Stored only', at });
  await tick(f.config, { store: f.db, clock, channelSpawn: spawn, stdout: sink() });
  assert.equal(spawn.calls.length, 2);
  assert.equal(f.db.undeliveredMessages().length, 1);
  f.db.close();
});

// 56. duty run delivers newly reported messages through the channel
test('recurring task run delivers newly reported messages through the channel', async () => {
  const f = taskFixture(); const task = addTask(f.db, f.member);
  f.config.channel = { command: ['channel'], options: {}, timeout_seconds: 30 };
  const spawn = pluginSpawn(({ args }) => json({ result: { ref: `ref-${args.message_id}` } }));
  await runRecurringTask(f.config, task, {
    store: f.db, clock, launch: fakeLaunch({ answer: response({ messages: ['A finding'] }) }),
    channelSpawn: spawn, stdout: sink(),
  });
  assert.equal(spawn.calls.length, 1);
  const message = f.db.listMessages('task', task.id)[0];
  assert.equal(message.ref, `ref-${message.id}`);
  assert.equal(message.delivered_at, at);
  f.db.close();
});

// 57. long outgoing messages are logged and delivered intact
test('long outgoing messages are logged and delivered intact', async () => {
  const f = taskFixture(); const task = addTask(f.db, f.member);
  f.config.channel = { command: ['channel'], options: {}, timeout_seconds: 30 };
  const longText = 'x'.repeat(301);
  const spawn = pluginSpawn(({ args }) => {
    assert.equal(args.text, longText);
    return json({ result: { ref: 'long-ref' } });
  });
  await runRecurringTask(f.config, task, {
    store: f.db, clock, launch: fakeLaunch({ answer: response({ messages: [longText] }) }),
    channelSpawn: spawn, stdout: sink(),
  });
  const run = f.db.listRuns({ kind: 'task', taskId: task.id })[0];
  assert.match(fs.readFileSync(path.join(run.log_dir, 'agent.log'), 'utf8'), /long message: 301 chars/);
  assert.equal(f.db.listMessages('task', task.id)[0].text, longText);
  f.db.close();
});

// 58. channel config validates command options timeout and unknown keys
test('channel config validates command, options, timeout, and unknown keys', () => {
  assert.deepEqual(loadChannel({ command: ['channel'] }), { command: ['channel'], options: {}, timeout_seconds: 30 });
  assert.throws(() => loadChannel({ command: ['channel'], extra: true }), /unknown keys/);
  assert.throws(() => loadChannel({ command: ['channel'], options: [] }), /options must be an object/);
  assert.throws(() => loadChannel({ command: [] }), /command must be a nonempty/);
  assert.throws(() => loadChannel({ command: ['channel'], timeout_seconds: 0 }), /positive integer/);
  const ws = makeWorkspace({ channel: { command: ['channel'], options: { room: 'x' } } });
  assert.deepEqual(loadConfig(ws.configPath).channel.options, { room: 'x' });
});

// 59. duty MCP say and messages expose the stored conversation
test('task MCP say and messages expose the stored conversation', async () => {
  const f = taskFixture(); const task = addTask(f.db, f.member); f.db.close();
  const stdin = new PassThrough(); const stdout = sink();
  const done = startMcpServer(f.config, { stdin, stdout, stderr: sink() });
  for (const [id, name, args] of [
    [1, 'task_say', { id: task.id, text: 'Go ahead', author: 'Team member' }],
    [2, 'task_messages', { id: task.id }],
    [3, 'task_say', { id: task.id, text: 'Follow up' }],
    [4, 'task_messages', { id: task.id, after: 1 }],
  ]) {
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })}\n`);
  }
  stdin.end(); await done;
  const [said, listed, followup, newer] = stdout.text().trim().split('\n').map(JSON.parse);
  assert.equal(said.result.structuredContent.direction, 'in');
  assert.equal(said.result.structuredContent.author, 'Team member');
  assert.equal(listed.result.structuredContent.items[0].text, 'Go ahead');
  assert.equal(followup.result.structuredContent.author, null);
  assert.deepEqual(newer.result.structuredContent.items.map((m) => m.text), ['Follow up']);
});

// 60. duty API say and messages routes validate and store replies
test('task API say and messages routes validate and store replies', () => {
  const f = taskFixture(); const task = addTask(f.db, f.member);
  const routes = makeRoutes({ config: f.config, store: f.db });
  const invoke = (method, url, body = {}, query = new URLSearchParams()) => {
    const route = routes.find(([m, pattern]) => m === method && pattern.test(url));
    const match = route[1].exec(url);
    return route[2](match.slice(1), query, body, {});
  };
  const [status, message] = invoke('POST', `/api/tasks/${task.id}/messages`, { text: 'Proceed' });
  assert.equal(status, 201);
  assert.equal(message.direction, 'in');
  assert.equal(invoke('GET', `/api/tasks/${task.id}/messages`)[0].text, 'Proceed');
  assert.throws(() => invoke('POST', `/api/tasks/${task.id}/messages`, { text: 'x'.repeat(10_001) }), /10000/);
  f.db.close();
});

// 61. duty API stores authors, rejects invalid authors, and pages after a message ID
test('task API stores authors, rejects invalid authors, and pages after a message ID', () => {
  const f = taskFixture(); const task = addTask(f.db, f.member);
  const routes = makeRoutes({ config: f.config, store: f.db });
  const invoke = (method, body = {}, query = new URLSearchParams()) => {
    const url = `/api/tasks/${task.id}/messages`;
    const route = routes.find(([m, pattern]) => m === method && pattern.test(url));
    return route[2]([task.id], query, body, {});
  };
  const first = invoke('POST', { text: 'First', author: 'Team member' })[1];
  const second = invoke('POST', { text: 'Second' })[1];
  assert.equal(first.author, 'Team member');
  assert.equal(second.author, null);
  assert.deepEqual(invoke('GET', {}, new URLSearchParams(`after=${first.id}&limit=1`)).map((m) => m.id), [second.id]);
  for (const author of ['Line\nbreak', '  ', 'x'.repeat(81)]) {
    assert.throws(() => invoke('POST', { text: 'Invalid', author }), (err) => err.status === 400);
  }
  assert.throws(() => invoke('GET', {}, new URLSearchParams('after=0')), (err) => err.status === 400);
  f.db.close();
});
