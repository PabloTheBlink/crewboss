import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { loadConfig } from '../src/config.js';
import { buildTaskPrompt, buildTeamPrompt } from '../src/prompts.js';
import { isTaskDue, sayToTask, sayToTeam } from '../src/recurring.js';
import { runRecurringTask, runTeam } from '../src/round.js';
import { tick } from '../src/tick.js';
import { deliverToOwner } from '../src/events.js';
import { startMcpServer } from '../src/mcp.js';
import { isValidScope } from '../src/memory.js';
import { parseReport } from '../src/report-parser.js';
import { makeRoutes, startServer } from '../src/server.js';
import { MIGRATIONS, migrate, openStore } from '../src/store.js';
import { answerWith, fakeLaunch, json, makeWorkspace, pluginSpawn, runCli, sink, tmpDir } from './helpers.js';

const parseTeam = (answer, now) => parseReport(answer, { kind: 'team', now });
const at = '2026-12-03T10:00:00.000Z';
const clock = () => Date.parse(at);

function fixture(config = {}) {
  const ws = makeWorkspace(config);
  return { ...ws, config: loadConfig(ws.configPath), db: openStore(ws.root) };
}

function fakeDetachedSpawn() {
  const calls = [];
  const spawn = (command, args, options) => {
    calls.push({ command, args, options });
    return { pid: 5151 + calls.length, on() {}, unref() {} };
  };
  spawn.calls = calls;
  return spawn;
}

function teamResponse(extra = {}) {
  return answerWith({
    summary: 'Answered user',
    actions: ['Replied'],
    messages: ['On it!'],
    status: 'active',
    ...extra,
  });
}

function httpRequest(srv, method, urlPath, { headers = {}, body = undefined, auth = 'bearer', contentType = 'application/json' } = {}) {
  return new Promise((resolve, reject) => {
    const reqHeaders = { ...headers };
    if (auth === 'bearer' && srv.token) reqHeaders.Authorization = `Bearer ${srv.token}`;
    let payload = null;
    if (body !== undefined) {
      payload = typeof body === 'string' ? body : JSON.stringify(body);
      reqHeaders['Content-Type'] = contentType;
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request({ host: '127.0.0.1', port: srv.port, path: urlPath, method, headers: reqHeaders }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try { parsed = JSON.parse(text); } catch { /* non-json */ }
        resolve({ status: res.statusCode, text, json: parsed });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

test('migration 13 upgrades a pre-13 database and applies cleanly to a fresh database', () => {
  for (const prior of [true, false]) {
    const file = path.join(tmpDir(), 'dots.db');
    const db = new DatabaseSync(file);
    db.exec('PRAGMA foreign_keys = ON');
    if (prior) {
      assert.equal(migrate(db, MIGRATIONS.slice(0, 12)), 12);
      db.prepare("INSERT INTO duties (id, title, goal, next_check_at, created_at, updated_at) VALUES ('pre13dut', 'Existing', 'Keep running', ?, ?, ?)").run(at, at, at);
      db.prepare("INSERT INTO duty_messages (duty_id, at, direction, kind, text) VALUES ('pre13dut', ?, 'out', 'message', 'Hi')").run(at);
    }
    assert.equal(migrate(db, MIGRATIONS.slice(0, 13)), 13);
    assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'dots'").get());
    db.prepare("INSERT INTO dots (id, name, created_at, updated_at) VALUES ('11111111', 'Nova', ?, ?)").run(at, at);
    db.prepare("INSERT INTO duties (id, title, goal, dot_id, role, next_check_at, created_at, updated_at) VALUES ('22222222', 'Watch', 'Watch logs', '11111111', 'responsibility', ?, ?, ?)").run(at, at, at);
    db.prepare("DELETE FROM dots WHERE id = '11111111'").run();
    assert.equal(db.prepare("SELECT dot_id FROM duties WHERE id = '22222222'").get().dot_id, null);
    if (prior) {
      const existing = db.prepare("SELECT dot_id, role FROM duties WHERE id = 'pre13dut'").get();
      assert.equal(existing.dot_id, null);
      assert.equal(existing.role, 'responsibility');
      assert.equal(db.prepare("SELECT count(*) AS n FROM duty_messages WHERE duty_id = 'pre13dut'").get().n, 1);
    }
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    db.close();
  }
});

test('migration 15 preserves duty messages and accepts private updates', () => {
  const db = new DatabaseSync(path.join(tmpDir(), 'updates.db'));
  db.exec('PRAGMA foreign_keys = ON');
  assert.equal(migrate(db, MIGRATIONS.slice(0, 14)), 14);
  db.prepare("INSERT INTO duties (id, title, goal, created_at, updated_at) VALUES ('old-duty', 'Old', 'Keep going', ?, ?)").run(at, at);
  db.prepare("INSERT INTO duty_messages (duty_id, at, direction, kind, text, ref) VALUES ('old-duty', ?, 'out', 'question', 'Ready?', 'old-ref')").run(at);
  db.prepare("INSERT INTO dots (id, name, created_at, updated_at) VALUES ('old-dot', 'Old Dot', ?, ?)").run(at, at);
  db.prepare("INSERT INTO duties (id, title, goal, dot_id, created_at, updated_at) VALUES ('old-resp', 'Watch', 'Watch', 'old-dot', ?, ?)").run(at, at);
  db.prepare("INSERT INTO duty_messages (duty_id, at, direction, kind, text) VALUES ('old-resp', ?, 'out', 'message', 'Pending note')").run(at);
  assert.equal(migrate(db, MIGRATIONS.slice(0, 15)), 15);
  assert.equal(db.prepare("SELECT ref FROM duty_messages WHERE duty_id = 'old-duty'").get().ref, 'old-ref');
  assert.equal(db.prepare("SELECT kind FROM duty_messages WHERE duty_id = 'old-resp'").get().kind, 'update');
  db.prepare("INSERT INTO duty_messages (duty_id, at, direction, kind, text) VALUES ('old-duty', ?, 'out', 'update', 'Done')").run(at);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  db.prepare("DELETE FROM duties WHERE id = 'old-duty'").run();
  db.prepare("DELETE FROM duties WHERE id = 'old-resp'").run();
  assert.equal(db.prepare('SELECT count(*) AS n FROM duty_messages').get().n, 0);
  db.close();
});

test('migration 22 migrates dots, home duties, messages, runs, wake_reasons, run_events, watches, and dot memory into teams and messages without losing data', () => {
  const file = path.join(tmpDir(), 'v21-to-v22.db');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON');
  assert.equal(migrate(db, MIGRATIONS.slice(0, 21)), 21);

  const t1 = '2026-12-01T08:00:00.000Z';
  const t2 = '2026-12-01T09:00:00.000Z';
  const t3 = '2026-12-01T10:00:00.000Z';

  // Seed two dots (one active, one paused) and their home duties.
  db.prepare(`INSERT INTO dots (id, name, persona, size, mode, rules, brief_at, last_brief_on, paused_at, created_at, updated_at)
    VALUES ('aa11bb22', 'Ops', 'dev', 'small', 'write', 'allow: read logs', '08:30', '2026-12-01', NULL, ?, ?)`).run(t1, t2);
  db.prepare(`INSERT INTO dots (id, name, persona, size, mode, rules, brief_at, last_brief_on, paused_at, created_at, updated_at)
    VALUES ('cc33dd44', 'Growth', NULL, NULL, 'read', '', NULL, NULL, ?, ?, ?)`).run(t2, t1, t2);
  db.prepare(`INSERT INTO duties (id, title, goal, persona, size, mode, dot_id, role, status, next_check_at, session_id, session_started_at, digest, timeout_minutes, wake_reasons, created_at, updated_at)
    VALUES ('home0001', 'Ops', 'be Ops''s home conversation', 'dev', 'small', 'write', 'aa11bb22', 'home', 'active', ?, 'sess-ops', ?, 'Ops rolling digest', 45, ?, ?, ?)`)
    .run(t3, t1, JSON.stringify(['watch cpu changed', 'update from Queue']), t1, t2);
  db.prepare(`INSERT INTO duties (id, title, goal, dot_id, role, status, next_check_at, created_at, updated_at)
    VALUES ('home0002', 'Growth', 'be Growth''s home conversation', 'cc33dd44', 'home', 'active', NULL, ?, ?)`).run(t1, t2);

  // Seed a responsibility owned by Ops and a standalone duty, both with wake_reasons and messages.
  db.prepare(`INSERT INTO duties (id, title, goal, dot_id, role, status, next_check_at, wake_reasons, created_at, updated_at)
    VALUES ('resp0001', 'Queue', 'Keep queue short', 'aa11bb22', 'responsibility', 'active', ?, ?, ?, ?)`)
    .run(t3, JSON.stringify(['first wake', 'second wake']), t1, t2);
  db.prepare(`INSERT INTO duties (id, title, goal, dot_id, role, status, next_check_at, wake_reasons, created_at, updated_at)
    VALUES ('solo0001', 'Solo', 'Check backups', NULL, 'responsibility', 'active', ?, ?, ?, ?)`)
    .run(t3, JSON.stringify(['solo wake']), t1, t2);

  // Seed home duty messages, responsibility messages, and standalone duty messages.
  db.prepare(`INSERT INTO duty_messages (duty_id, at, direction, kind, text, author, ref, delivered_at, read_at)
    VALUES ('home0001', ?, 'in', 'message', 'How is prod?', 'Alice', NULL, NULL, ?)`).run(t1, t2);
  db.prepare(`INSERT INTO duty_messages (duty_id, at, direction, kind, text, author, ref, delivered_at, read_at)
    VALUES ('home0001', ?, 'out', 'message', 'All systems green.', NULL, 'ref-home-1', ?, NULL)`).run(t2, t2);
  db.prepare(`INSERT INTO duty_messages (duty_id, at, direction, kind, text, author, ref, delivered_at, read_at)
    VALUES ('resp0001', ?, 'out', 'update', 'Queue down to 2.', NULL, NULL, NULL, NULL)`).run(t2);
  db.prepare(`INSERT INTO duty_messages (duty_id, at, direction, kind, text, author, ref, delivered_at, read_at)
    VALUES ('resp0001', ?, 'out', 'question', 'Purge dead letters?', NULL, 'ref-resp-1', ?, NULL)`).run(t3, t3);
  db.prepare(`INSERT INTO duty_messages (duty_id, at, direction, kind, text, author, ref, delivered_at, read_at)
    VALUES ('solo0001', ?, 'in', 'message', 'Run now', NULL, NULL, NULL, NULL)`).run(t2);

  // Seed runs: an agent run notified to the home duty, a home duty run, and a responsibility run.
  db.prepare(`INSERT INTO runs (id, kind, name, status, started_at, ended_at, notify)
    VALUES (10, 'agent', 'dev', 'ok', ?, ?, 'duty:home0001')`).run(t1, t2);
  db.prepare(`INSERT INTO runs (id, kind, name, status, started_at, ended_at, summary, duty_id, actions, next_check_at)
    VALUES (11, 'duty', 'Ops', 'ok', ?, ?, 'Ops round done', 'home0001', '["Checked"]', ?)`).run(t1, t2, t3);
  db.prepare(`INSERT INTO runs (id, kind, name, status, started_at, ended_at, summary, duty_id, actions)
    VALUES (12, 'duty', 'Queue', 'ok', ?, ?, 'Queue round done', 'resp0001', '["Cleared"]')`).run(t2, t3);

  // Seed run_events for run 10.
  db.prepare(`INSERT INTO run_events (run_id, at, direction, kind, message, read_at)
    VALUES (10, ?, 'out', 'started', 'dev@repo: task', NULL)`).run(t1);
  db.prepare(`INSERT INTO run_events (run_id, at, direction, kind, message, read_at)
    VALUES (10, ?, 'out', 'note', 'PLAN: extend store', NULL)`).run(t1);
  db.prepare(`INSERT INTO run_events (run_id, at, direction, kind, message, read_at)
    VALUES (10, ?, 'in', 'reply', 'Looks good', ?)`).run(t2, t2);
  db.prepare(`INSERT INTO run_events (run_id, at, direction, kind, message, read_at)
    VALUES (10, ?, 'out', 'finished', 'ok, exit 0', NULL)`).run(t2);

  // Seed a watch and dot-scoped memory.
  db.prepare(`INSERT INTO watches (id, dot_id, name, command, every_minutes, last_output, created_at, updated_at)
    VALUES ('wat00001', 'aa11bb22', 'CPU', 'uptime', 10, 'ok', ?, ?)`).run(t1, t2);
  db.prepare(`INSERT INTO memory (scope, text, author, created_at, updated_at)
    VALUES ('dot:aa11bb22', 'PREFERENCE: short updates', 'dot:aa11bb22', ?, ?)`).run(t1, t1);
  db.prepare(`INSERT INTO memory (scope, text, author, created_at, updated_at)
    VALUES ('duty:resp0001', 'Keep queue under 10', 'duty:resp0001', ?, ?)`).run(t1, t1);

  assert.equal(migrate(db, MIGRATIONS.slice(0, 22)), 22);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);

  // Old tables and columns are gone.
  for (const dropped of ['dots', 'duty_messages', 'run_events']) {
    assert.equal(db.prepare('SELECT name FROM sqlite_master WHERE type = ? AND name = ?').get('table', dropped), undefined, dropped);
  }
  const dutyCols = db.prepare('PRAGMA table_info(duties)').all().map((c) => c.name);
  assert.ok(dutyCols.includes('team_id'));
  assert.ok(!dutyCols.includes('dot_id'));
  assert.ok(!dutyCols.includes('role'));
  assert.ok(!dutyCols.includes('wake_reasons'));

  // Teams migrated with all dot columns + goal + home duty conversation state.
  const ops = db.prepare("SELECT * FROM teams WHERE id = 'aa11bb22'").get();
  assert.equal(ops.name, 'Ops');
  assert.equal(ops.goal, '');
  assert.equal(ops.persona, 'dev');
  assert.equal(ops.size, 'small');
  assert.equal(ops.mode, 'write');
  assert.equal(ops.rules, 'allow: read logs');
  assert.equal(ops.brief_at, '08:30');
  assert.equal(ops.last_brief_on, '2026-12-01');
  assert.equal(ops.paused_at, null);
  assert.equal(ops.session_id, 'sess-ops');
  assert.equal(ops.session_started_at, t1);
  assert.equal(ops.digest, 'Ops rolling digest');
  assert.equal(ops.next_check_at, t3);
  assert.equal(ops.timeout_minutes, 45);
  assert.equal(db.prepare("SELECT paused_at FROM teams WHERE id = 'cc33dd44'").get().paused_at, t2);

  // Home duties deleted; responsibilities keep team_id.
  assert.deepEqual(db.prepare('SELECT id, team_id FROM duties ORDER BY id').all().map((r) => [r.id, r.team_id]), [
    ['resp0001', 'aa11bb22'], ['solo0001', null],
  ]);

  // Home duty runs became kind='team' with team_id; agent run notify migrated to team:<id>; responsibility run preserved.
  const run10 = db.prepare('SELECT * FROM runs WHERE id = 10').get();
  assert.equal(run10.notify, 'team:aa11bb22');
  const run11 = db.prepare('SELECT * FROM runs WHERE id = 11').get();
  assert.equal(run11.kind, 'team');
  assert.equal(run11.team_id, 'aa11bb22');
  assert.equal(run11.duty_id, null);
  assert.equal(run11.summary, 'Ops round done');
  const run12 = db.prepare('SELECT * FROM runs WHERE id = 12').get();
  assert.equal(run12.kind, 'duty');
  assert.equal(run12.duty_id, 'resp0001');
  assert.equal(run12.team_id, null);

  // Messages migrated with relative order preserved for every owner.
  const runMsgs = db.prepare("SELECT direction, kind, text, read_at FROM messages WHERE owner_kind = 'run' AND owner_id = '10' ORDER BY id").all();
  assert.deepEqual(runMsgs.map((m) => [m.direction, m.kind, m.text, m.read_at]), [
    ['out', 'started', 'dev@repo: task', null],
    ['out', 'note', 'PLAN: extend store', null],
    ['in', 'reply', 'Looks good', t2],
    ['out', 'finished', 'ok, exit 0', null],
  ]);
  const teamMsgs = db.prepare("SELECT direction, kind, text, author, ref, delivered_at, read_at FROM messages WHERE owner_kind = 'team' AND owner_id = 'aa11bb22' ORDER BY id").all();
  assert.deepEqual(teamMsgs.map((m) => [m.direction, m.kind, m.text, m.author, m.ref, m.delivered_at, m.read_at]), [
    ['in', 'message', 'How is prod?', 'Alice', null, null, t2],
    ['out', 'message', 'All systems green.', null, 'ref-home-1', t2, null],
    ['in', 'wake', 'watch cpu changed', null, null, null, null],
    ['in', 'wake', 'update from Queue', null, null, null, null],
  ]);
  const respMsgs = db.prepare("SELECT direction, kind, text, ref FROM messages WHERE owner_kind = 'duty' AND owner_id = 'resp0001' ORDER BY id").all();
  assert.deepEqual(respMsgs.map((m) => [m.direction, m.kind, m.text, m.ref]), [
    ['out', 'update', 'Queue down to 2.', null],
    ['out', 'question', 'Purge dead letters?', 'ref-resp-1'],
    ['in', 'wake', 'first wake', null],
    ['in', 'wake', 'second wake', null],
  ]);
  const soloMsgs = db.prepare("SELECT direction, kind, text FROM messages WHERE owner_kind = 'duty' AND owner_id = 'solo0001' ORDER BY id").all();
  assert.deepEqual(soloMsgs.map((m) => [m.direction, m.kind, m.text]), [
    ['in', 'message', 'Run now'],
    ['in', 'wake', 'solo wake'],
  ]);

  // Watches and memory scopes migrated cleanly.
  assert.equal(db.prepare("SELECT team_id FROM watches WHERE id = 'wat00001'").get().team_id, 'aa11bb22');
  assert.deepEqual(db.prepare('SELECT scope, author, text FROM memory ORDER BY id').all().map((m) => [m.scope, m.author, m.text]), [
    ['team:aa11bb22', 'team:aa11bb22', 'PREFERENCE: short updates'],
    ['duty:resp0001', 'duty:resp0001', 'Keep queue under 10'],
  ]);
  db.close();
});

test('waking teams and recurring tasks via the mailbox makes them due, delivers to prompt, and marks read only after a real round', async () => {
  const f = fixture();
  const team = f.db.createTeam({ name: 'Ops', goal: 'Keep latency low' }, at);
  const task = f.db.createTask({ title: 'Queue', goal: 'Drain queue', recurrence: 'adaptive', member_id: team.lead.id, next_check_at: '2026-12-05T00:00:00.000Z' }, { now: at });
  // Neither is due initially (team has next_check_at = NULL, task is in the future).
  assert.deepEqual(f.db.listDueTeams(at), []);
  assert.equal(isTaskDue(f.db.getTask(task.id), new Date(at)), false);

  // Deliver an `in` wake message via the mailbox to both.
  f.db.deliver('team', team.id, { direction: 'in', kind: 'wake', text: 'latency spiked', at });
  f.db.deliver('task', task.id, { direction: 'in', kind: 'wake', text: 'backlog grew', at });
  assert.deepEqual(f.db.listDueTeams(at).map((t) => t.id), [team.id]);
  assert.equal(isTaskDue(f.db.getTask(task.id), new Date(at)), true);

  // Dry run shows the wake message in the prompt without marking it read.
  const dryTeam = sink();
  assert.equal(await runTeam(f.config, team, { store: f.db, clock, dryRun: true, stdout: dryTeam }), 0);
  assert.match(dryTeam.text(), /latency spiked/);
  assert.equal(f.db.unreadMessages('team', team.id).length, 1);

  // Real team round consumes the wake message and records a kind='team' run.
  const launch = fakeLaunch({ answer: teamResponse({ next_check_in_minutes: 180 }) });
  assert.equal(await runTeam(f.config, team, { store: f.db, clock, launch, stdout: sink() }), 0);
  assert.match(launch.calls[0].prompt, /Te han despertado antes de tiempo: latency spiked/);
  assert.equal(f.db.unreadMessages('team', team.id).length, 0);
  assert.deepEqual(f.db.listDueTeams(at), []);

  // Even if next_check_at is pushed into the future, a raw unread `in` message makes the owner due.
  f.db.db.prepare("INSERT INTO messages (owner_kind, owner_id, direction, kind, text, at) VALUES ('team', ?, 'in', 'wake', 'external trigger', ?)").run(team.id, at);
  assert.deepEqual(f.db.listDueTeams(at).map((t) => t.id), [team.id]);
  f.db.close();
});

test('team goal appears at the top of the team frame, supports --goal and --no-goal, and crewboss team run records kind team', async () => {
  const f = fixture(); f.db.close();
  const call = async (argv, expected = 0, extra = {}) => {
    const stdout = sink(); const stderr = sink();
    const code = await runCli(argv, { cwd: f.root, stdout, stderr, now: clock, clock, ...extra });
    assert.equal(code, expected, stderr.text());
    return { out: stdout.text(), err: stderr.text() };
  };

  const created = JSON.parse((await call(['team', 'add', 'Growth', '--goal', 'Reach 100 paying customers', '--json'])).out);
  assert.equal(created.goal, 'Reach 100 paying customers');
  assert.match((await call(['team', 'show', 'Growth'])).out, /Goal: Reach 100 paying customers/);

  const launch = fakeLaunch({ answer: teamResponse({ summary: 'Reviewed growth funnel' }) });
  const ran = JSON.parse((await call(['team', 'run', 'Growth', '--json'], 0, { launch })).out);
  assert.equal(ran.status, 'Reviewed growth funnel');
  const prompt = launch.calls[0].prompt;
  assert.ok(prompt.includes("Your team's goal: Reach 100 paying customers"));
  assert.ok(prompt.indexOf("Your team's goal: Reach 100 paying customers") < prompt.indexOf('# How to write messages'));
  assert.equal(launch.calls[0].opts.env.CREWBOSS_NOTIFY, `team:${created.id}`);

  const db = openStore(f.root);
  const runs = db.listRuns({ kind: 'team', teamId: created.id });
  assert.equal(runs.length, 1);
  assert.equal(runs[0].kind, 'team');
  assert.equal(runs[0].team_id, created.id);
  assert.equal(runs[0].task_id, null);
  db.close();

  const updated = JSON.parse((await call(['team', 'update', 'Growth', '--goal', 'Reach 200 customers', '--json'])).out);
  assert.equal(updated.goal, 'Reach 200 customers');
  const dry = JSON.parse((await call(['team', 'run', 'Growth', '--dry-run'])).out);
  assert.ok(dry.prompt.includes("Your team's goal: Reach 200 customers"));

  const cleared = JSON.parse((await call(['team', 'update', 'Growth', '--no-goal', '--json'])).out);
  assert.equal(cleared.goal, '');
  const dryCleared = JSON.parse((await call(['team', 'run', 'Growth', '--dry-run'])).out);
  assert.ok(!dryCleared.prompt.includes("Your team's goal:"));
});

test('team say author appears in the team prompt while unlabelled messages remain User', async () => {
  const f = fixture();
  const team = f.db.createTeam({ name: 'Helper' }, at);
  const spawn = fakeDetachedSpawn();
  const call = async (args) => {
    const stdout = sink(); const stderr = sink();
    assert.equal(await runCli(['team', 'say', 'Helper', ...args, '--json'],
      { cwd: f.root, store: f.db, stdout, stderr, now: clock, spawn }), 0, stderr.text());
    return JSON.parse(stdout.text());
  };
  const named = await call(['First', '--author', 'Team member']);
  const plain = await call(['Second']);
  assert.equal(named.author, 'Team member');
  assert.equal(plain.author, null);
  const messages = f.db.listMessages('team', team.id, { conversationOnly: true });
  const prompt = buildTeamPrompt(f.config, team, { messages, unread: messages });
  assert.match(prompt, new RegExp(`#${named.id} .*Team member \\(message\\): First`));
  assert.match(prompt, new RegExp(`#${plain.id} .*User \\(message\\): Second`));
  assert.match(prompt, new RegExp(`#${named.id} Team member: First`));
  assert.match(prompt, new RegExp(`#${plain.id} Second`));
  f.db.close();
});

test('team and task CLI reject invalid message authors', async () => {
  const f = fixture();
  const team = f.db.createTeam({ name: 'Helper' }, at);
  const task = f.db.createTask({ title: 'Queue', goal: 'Watch queue', recurrence: 'adaptive', member_id: team.lead.id }, { now: at });
  const commands = [['team', 'say', 'Helper', 'Hello'], ['task', 'say', task.id, 'Hello']];
  for (const command of commands) for (const author of ['Line\nbreak', '  ', 'x'.repeat(81)]) {
    const stderr = sink();
    assert.equal(await runCli([...command, '--author', author], { cwd: f.root, store: f.db, stdout: sink(), stderr }), 2);
    assert.match(stderr.text(), /author/);
  }
  assert.deepEqual(f.db.listMessages('team', team.id), []);
  assert.deepEqual(f.db.listMessages('task', task.id), []);
  f.db.close();
});

test('team messages after lists newer team messages in order', async () => {
  const f = fixture(); const team = f.db.createTeam({ name: 'Helper' }, at);
  const ids = ['First', 'Second', 'Third'].map((text) => f.db.deliver('team', team.id, { direction: 'in', kind: 'message', text, at }).id);
  const stdout = sink(); const stderr = sink();
  assert.equal(await runCli(['team', 'messages', 'Helper', '--after', String(ids[0]), '--limit', '2', '--json'],
    { cwd: f.root, store: f.db, stdout, stderr }), 0, stderr.text());
  assert.deepEqual(JSON.parse(stdout.text()).map((m) => m.id), ids.slice(1));
  assert.equal(await runCli(['team', 'messages', 'Helper', '--after', '0'],
    { cwd: f.root, store: f.db, stdout: sink(), stderr: sink() }), 2);
  f.db.close();
});

test('team API stores authors, rejects invalid authors, and pages after a message ID', () => {
  const f = fixture(); const team = f.db.createTeam({ name: 'Helper' }, at);
  const routes = makeRoutes({ config: f.config, store: f.db, spawnTeam: () => 1 });
  const url = `/api/teams/${team.id}/messages`;
  const invoke = (method, body = {}, query = new URLSearchParams()) => {
    const route = routes.find(([m, pattern]) => m === method && pattern.test(url));
    return route[2]([team.id], query, body, {});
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

test('team add creates a team directly without any home duty and validates team memory scope', () => {
  const f = fixture();
  const team = f.db.createTeam({ name: 'Nova', goal: 'Ship weekly', rules: 'allow: publish locally', brief_at: '09:00' }, at);
  assert.match(team.id, /^[a-f0-9]{8}$/);
  assert.equal(team.lead.name, 'Nova');
  assert.equal(team.goal, 'Ship weekly');
  assert.equal(team.next_check_at, null);
  assert.equal(f.db.listTasks({ recurring: true }).length, 0);
  assert.throws(() => f.db.createTeam({ name: 'Nova' }, at), /team already exists: Nova/);
  assert.equal(isValidScope(`team:${team.id}`), true);
  assert.equal(isValidScope('team:not-hex'), false);
  assert.equal(isValidScope(`dot:${team.id}`), false);
  f.db.close();
});

test('team say and task say --ref to a team store message and spawn detached team run', async () => {
  const f = fixture();
  const team = f.db.createTeam({ name: 'Nova' }, at);
  const resp = f.db.createTask({ goal: 'Watch queue', title: 'Queue', recurrence: 'adaptive', member_id: team.lead.id }, { now: at });
  f.db.close();

  const spawn = fakeDetachedSpawn();
  const stdout = sink(); const stderr = sink();
  const code = await runCli(['team', 'say', 'Nova', 'Please watch our builds', '--json'],
    { cwd: f.root, stdout, stderr, now: clock, spawn });
  assert.equal(code, 0, stderr.text());
  const msg = JSON.parse(stdout.text());
  assert.equal(msg.owner_kind, 'team');
  assert.equal(msg.owner_id, team.id);
  assert.equal(msg.direction, 'in');
  assert.equal(msg.text, 'Please watch our builds');
  assert.equal(spawn.calls.length, 1);
  assert.deepEqual(spawn.calls[0].args.slice(-3), ['team', 'run', team.id]);
  assert.equal(spawn.calls[0].options.detached, true);
  assert.equal(spawn.calls[0].options.stdio, 'ignore');

  // task say via --ref pointing to a team message routes to the team and spawns; task say to a recurring task does not spawn.
  const db = openStore(f.root);
  const out = db.deliver('team', team.id, { direction: 'out', kind: 'message', text: 'Working on it', at });
  db.markMessageDelivered(out.id, 'team-ref-1', at);
  db.close();

  assert.equal(await runCli(['task', 'say', '--ref', 'team-ref-1', 'Thanks', '--json'],
    { cwd: f.root, stdout: sink(), stderr: sink(), now: clock, spawn }), 0);
  assert.equal(spawn.calls.length, 2);
  assert.deepEqual(spawn.calls[1].args.slice(-3), ['team', 'run', team.id]);

  assert.equal(await runCli(['task', 'say', resp.id, 'Keep going', '--json'],
    { cwd: f.root, stdout: sink(), stderr: sink(), now: clock, spawn }), 0);
  assert.equal(spawn.calls.length, 2);
});

test('locked team keeps incoming message unread and picks it up after the current turn', async () => {
  const f = fixture();
  const team = f.db.createTeam({ name: 'Nova' }, at);
  f.db.deliver('team', team.id, { direction: 'in', kind: 'message', text: 'First message', at });
  const saySpawn = fakeDetachedSpawn();

  const firstLaunch = async (candidate, prompt, dir) => {
    assert.match(prompt, /First message/);
    assert.doesNotMatch(prompt, /Second message during turn/);
    // Arrives while the team lock is held by runTeam.
    sayToTeam(f.config, f.db, team.id, 'Second message during turn', { now: at, spawn: saySpawn });
    fs.writeFileSync(path.join(dir, 'answer.md'), teamResponse({ messages: ['Got first'], next_check_in_minutes: null }));
    return { returncode: 0, duration: 1 };
  };

  assert.equal(await runTeam(f.config, team, { store: f.db, clock, launch: firstLaunch, stdout: sink() }), 0);
  assert.equal(saySpawn.calls.length, 0);
  assert.equal(f.db.unreadMessages('team', team.id).length, 1);
  assert.equal(f.db.getTeam(team.id).next_check_at, at);

  // Next tick sees the team is due and spawns a detached turn.
  const tickSpawn = fakeDetachedSpawn();
  assert.equal(await tick(f.config, { store: f.db, clock, spawn: tickSpawn, stdout: sink() }), 0);
  assert.equal(tickSpawn.calls.length, 1);
  assert.deepEqual(tickSpawn.calls[0].args.slice(-3), ['team', 'run', team.id]);

  // Running that turn delivers the unread message and schedules the next heartbeat.
  const secondLaunch = fakeLaunch({ answer: teamResponse({ messages: ['Got second'] }) });
  assert.equal(await runTeam(f.config, f.db.getTeam(team.id), { store: f.db, clock, launch: secondLaunch, stdout: sink() }), 0);
  assert.match(secondLaunch.calls[0].prompt, /Second message during turn/);
  assert.equal(f.db.unreadMessages('team', team.id).length, 0);
  assert.equal(f.db.getTeam(team.id).next_check_at, new Date(clock() + 180 * 60_000).toISOString());
  f.db.close();
});

test('tick spawns due teams and recurring tasks detached in their own processes', async () => {
  const f = fixture();
  const team = f.db.createTeam({ name: 'Nova' }, at);
  const task = f.db.createTask({ goal: 'Long audit', title: 'Audit', recurrence: 'adaptive', member_id: team.lead.id }, { now: at });
  f.db.deliver('team', team.id, { direction: 'in', kind: 'message', text: 'Quick question', at });

  const spawned = [];
  const spawn = (command, args) => {
    spawned.push(args.slice(-3));
    return { pid: 6161 + spawned.length, on() {}, unref() {} };
  };

  assert.equal(await tick(f.config, { store: f.db, clock, spawn, stdout: sink() }), 0);
  assert.deepEqual(spawned, [
    ['task', 'run', task.id],
    ['team', 'run', team.id],
  ]);
  f.db.close();
});

test('team frame includes goal, recurring tasks, rules, unread messages, CLI instructions, and optional next_check', async () => {
  const f = fixture();
  const team = f.db.createTeam({
    name: 'Nova',
    goal: 'Keep releases smooth and predictable',
    lead_role: 'dev',
    rules: 'allow: publish to our own websites\nask: post on external platforms\nblock: delete data',
  }, at);
  const resp = f.db.createTask({ goal: 'Track releases', title: 'Releases', recurrence: 'adaptive', member_id: team.lead.id }, { now: at });
  const rId = f.db.startRun({ kind: 'task', taskId: resp.id, name: 'Queue', logDir: '/tmp/r1', startedAt: at });
  f.db.finishRun(rId, { status: 'ok', summary: 'All 3 packages green', actions: ['Checked npm'], nextCheckAt: at, endedAt: at });
  f.db.deliver('task', resp.id, { direction: 'out', kind: 'question', text: 'May I tag v1.4?', at });
  f.db.setTaskAwaitingReply(resp.id, true, at);
  f.db.addMemory({ scope: `team:${team.id}`, text: 'PREFERENCE: concise bullet points' });
  f.db.deliver('team', team.id, { direction: 'in', kind: 'message', text: 'How are releases looking?', at });

  const launch = fakeLaunch({
    answer: teamResponse({
      messages: ['Releases are green and waiting on your v1.4 tag approval.'],
      memory: ['PREFERENCE: send release updates as bullets'],
      next_check_in_minutes: 120,
    }),
  });
  assert.equal(await runTeam(f.config, f.db.getTeam(team.id), { store: f.db, clock, launch, stdout: sink() }), 0);
  const prompt = launch.calls[0].prompt;

  for (const phrase of [
    '# Team: Nova',
    'You are Nova, lead of team Nova.',
    "Your team's goal: Keep releases smooth and predictable",
    'allow: publish to our own websites',
    'ask: post on external platforms',
    'block: delete data',
    'crewboss task add "<title>" --member "Nova"',
    'crewboss task list --recurring --member "Nova"',
    'crewboss member say <name>',
    'crewboss task show|update|pause|resume|rm <id>',
    'crewboss task say <id>',
    'crewboss agent <persona>',
    'crewboss task',
    `crewboss memory add "<text>" --scope team:${team.id}`,
    'PREFERENCE:',
    'How to write messages',
    'at most 200 characters, 1–2 sentences',
    'plain text',
    'detailed account in summary, actions, and findings',
    'APPROVED:',
    'DENIED:',
    'Relay every concrete result to the user',
    'something published or shipped, a metric that moved, money, a blocker, or a decision needed',
    'Merge several updates into one message',
    'at most one proactive (unprompted) message per team round',
    'Releases',
    'All 3 packages green',
    'May I tag v1.4?',
    'How are releases looking?',
    'PREFERENCE: concise bullet points',
    'Executing dev soul.',
  ]) assert.ok(prompt.includes(phrase), phrase);

  // Team rules appear above generic approval guidance.
  assert.ok(prompt.indexOf('block: delete data') < prompt.indexOf("Before an action that leaves the user's own systems"));

  // The lead's returned memory belongs to its member, and next_check_in_minutes schedules the team.
  const leadNotes = f.db.listMemory({ scopes: [`member:${team.lead.id}`] });
  assert.ok(leadNotes.some((n) => n.text === 'PREFERENCE: send release updates as bullets'));
  assert.equal(f.db.getTeam(team.id).next_check_at, new Date(clock() + 120 * 60_000).toISOString());

  // An omitted or null team interval gets a three-hour heartbeat without a warning.
  const heartbeatAt = new Date(clock() + 180 * 60_000).toISOString();
  for (const answer of [teamResponse(), teamResponse({ next_check_in_minutes: null })]) {
    const parsed = parseTeam(answer, new Date(at));
    assert.equal(parsed.nextCheckAt, heartbeatAt);
    assert.equal(parsed.warning, null);
  }
  const clamped = parseTeam(teamResponse({ next_check_in_minutes: 2 }), new Date(at));
  assert.equal(clamped.nextCheckAt, new Date(clock() + 15 * 60_000).toISOString());
  f.db.close();
});

test('team keeps its rolling digest across rounds', async () => {
  const f = fixture();
  const team = f.db.createTeam({ name: 'Helper' }, at);
  const first = fakeLaunch({ answer: teamResponse({ digest: 'Decision: keep reports brief' }) });
  assert.equal(await runTeam(f.config, team, { store: f.db, clock, launch: first, stdout: sink() }), 0);
  assert.match(first.calls[0].prompt, /"digest":"rolling conversation summary"/);
  assert.equal(f.db.getTeam(team.id).digest, 'Decision: keep reports brief');
  const second = fakeLaunch({ answer: teamResponse({ digest: null }) });
  assert.equal(await runTeam(f.config, f.db.getTeam(team.id), { store: f.db, clock, launch: second, stdout: sink() }), 0);
  assert.match(second.calls[0].prompt, /Summary so far: Decision: keep reports brief/);
  assert.equal(f.db.getTeam(team.id).digest, 'Decision: keep reports brief');
  f.db.close();
});

test('team rounds schedule an omitted interval and show heartbeat guidance only without messages, wakes or brief', async () => {
  const f = fixture();
  const team = f.db.createTeam({ name: 'Nova', brief_at: null }, at);
  const launch = fakeLaunch({ answer: teamResponse({ messages: ['I am reviewing your goals.'] }) });
  assert.equal(await runTeam(f.config, team, { store: f.db, clock, launch, stdout: sink() }), 0);
  assert.equal(f.db.getTeam(team.id).next_check_at, new Date(clock() + 180 * 60_000).toISOString());
  assert.match(launch.calls[0].prompt, /# Heartbeat round/);
  assert.match(launch.calls[0].prompt, /Review your team's recurring tasks and goals/);
  assert.match(launch.calls[0].prompt, /Relay every concrete result to the user/);

  const options = { now: new Date(at) };
  for (const variant of [
    { unread: [{ id: 1, text: 'Hello' }] },
    { wakeReasons: ['update from Releases'] },
    { brief: true },
  ]) {
    const prompt = buildTeamPrompt(f.config, team, { ...options, ...variant });
    assert.doesNotMatch(prompt, /# Heartbeat round/);
    assert.match(prompt, /Relay every concrete result to the user/);
  }
  f.db.close();
});

test('team prompt lists sorted workspace and mod agents with descriptions and delegation guidance', () => {
  const ws = makeWorkspace({ mods: { alpha: {} } });
  const modDir = path.join(ws.root, '.crewboss/mods/alpha');
  fs.mkdirSync(path.join(modDir, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(modDir, 'crewboss-mod.json'), JSON.stringify({ name: 'alpha', personas: 'agents' }));
  fs.writeFileSync(path.join(modDir, 'agents/artist.md'), '---\nname: artist\nsize: small\n---\n# Designs visual assets.\n');
  fs.writeFileSync(path.join(ws.root, 'agents/writer.md'), `---\nname: writer\nsize: small\n---\n## ${'Writes useful content. '.repeat(8)}\n`);
  const prompt = buildTeamPrompt(loadConfig(ws.configPath), { id: 'team1', name: 'Nova', mode: 'write' }, { now: new Date(at) });
  const section = prompt.split('# Agents\n\n')[1].split('\n\nWhen a task')[0];
  const lines = section.split('\n');
  assert.deepEqual(lines.map((line) => line.split(':')[0]), ['- alpha/artist', '- dev', '- writer']);
  assert.equal(lines[0], '- alpha/artist: Designs visual assets.');
  assert.equal(lines[1], '- dev: Executing dev soul.');
  assert.ok(lines[2].startsWith('- writer: Writes useful content.'));
  assert.ok(lines[2].split(': ')[1].length <= 100);
  assert.match(prompt, /crewboss agent <name> "<task with all context it needs>"/);
  assert.match(prompt, /tell the user in one short message and check the result in a later round/);
  assert.match(prompt, /Do the work yourself only when it is quick or no agent fits/);
});

test('team prompt omits Agents section when no personas are configured', () => {
  const ws = makeWorkspace();
  fs.rmSync(path.join(ws.root, 'agents/dev.md'));
  const prompt = buildTeamPrompt(loadConfig(ws.configPath), { id: 'team1', name: 'Nova', mode: 'write' }, { now: new Date(at) });
  assert.doesNotMatch(prompt, /# Agents\n/);
});

test('recurring task without a persona gets the Agents section', () => {
  const f = fixture();
  const team = { id: 'team1', name: 'Nova' };
  const task = { goal: 'Keep docs accurate', mode: 'write', persona: null };
  const prompt = buildTaskPrompt(f.config, task, { team, now: new Date(at) }).prompt;
  assert.match(prompt, /# Agents\n\n- dev: Executing dev soul\./);
  assert.match(prompt, /crewboss agent <name> "<task with all context it needs>"/);
  f.db.close();
});

test('recurring task with its own or inherited persona omits Agents section', () => {
  const f = fixture();
  const task = { goal: 'Keep docs accurate', mode: 'write', persona: null };
  const team = { id: 'team1', name: 'Nova' };
  assert.doesNotMatch(buildTaskPrompt(f.config, { ...task, persona: 'dev' }, { team, now: new Date(at) }).prompt, /# Agents\n/);
  assert.doesNotMatch(buildTaskPrompt(f.config, task, { team, member: { id: 'm1', name: 'Nova', role: 'dev' }, now: new Date(at) }).prompt, /# Agents\n/);
  f.db.close();
});

test('team prompt skips a persona that fails to load', () => {
  const ws = makeWorkspace();
  fs.writeFileSync(path.join(ws.root, 'agents/broken.md'), '---\nname: broken\nsize: invalid\n---\nBroken agent.\n');
  const prompt = buildTeamPrompt(loadConfig(ws.configPath), { id: 'team1', name: 'Nova', mode: 'write' }, { now: new Date(at) });
  assert.match(prompt, /# Agents\n\n- dev: Executing dev soul\./);
  assert.doesNotMatch(prompt, /- broken:/);
});

test('team prompt limits the Agents directory to 20 names', () => {
  const ws = makeWorkspace();
  for (let i = 0; i < 21; i++) {
    const name = `agent${String(i).padStart(2, '0')}`;
    fs.writeFileSync(path.join(ws.root, `agents/${name}.md`), `---\nname: ${name}\nsize: small\n---\nHandles tasks.\n`);
  }
  const prompt = buildTeamPrompt(loadConfig(ws.configPath), { id: 'team1', name: 'Nova', mode: 'write' }, { now: new Date(at) });
  const section = prompt.split('# Agents\n\n')[1].split('\n\nWhen a task')[0];
  assert.equal(section.split('\n').length, 20);
  assert.match(section, /- agent00: Handles tasks/);
  assert.doesNotMatch(section, /- agent20:/);
  assert.doesNotMatch(section, /- dev:/);
});

test('recurring task prompts include team rules above approval guidance, inherit persona, and read team memory', async () => {
  const f = fixture();
  const team = f.db.createTeam({
    name: 'Nova',
    lead_role: 'dev',
    rules: 'allow: update staging docs\nblock: touch billing',
  }, at);
  f.db.addMemory({ scope: `team:${team.id}`, text: 'APPROVED: update staging docs' });
  const resp = f.db.createTask({ goal: 'Keep docs accurate', title: 'Docs', recurrence: 'adaptive', member_id: team.lead.id }, { now: at });
  assert.equal(resp.persona, null);

  const launch = fakeLaunch({ answer: answerWith({ summary: 'Checked docs', next_check_in_minutes: 60, status: 'active' }) });
  assert.equal(await runRecurringTask(f.config, resp, { store: f.db, clock, launch, stdout: sink() }), 0);

  const prompt = launch.calls[0].prompt;
  assert.match(prompt, /Executing dev soul\./);
  assert.match(prompt, /allow: update staging docs/);
  assert.match(prompt, /block: touch billing/);
  assert.match(prompt, /APPROVED: update staging docs/);
  assert.ok(prompt.indexOf('block: touch billing') < prompt.indexOf("Before an action that leaves the user's own systems"));
  assert.equal(launch.calls[0].candidate.model, 'sonnet');
  f.db.close();
});

test('outgoing messages carry team info for teams and standalone tasks and route replies by ref', async () => {
  const f = fixture({ channel: { command: ['channel'], options: { room: 'main' } } });
  const team = f.db.createTeam({ name: 'Nova' }, at);
  const soloMember = f.db.createMember({ name: 'SoloBot' }, at);
  const standalone = f.db.createTask({ goal: 'Standalone task', title: 'Solo', recurrence: 'adaptive', member_id: soloMember.id }, { now: at });

  const mTeam = f.db.deliver('team', team.id, { direction: 'out', kind: 'message', text: 'Hello from Nova', at });
  const mSolo = f.db.deliver('task', standalone.id, { direction: 'out', kind: 'message', text: 'Solo update', at });

  const channelSpawn = pluginSpawn(({ args }) => json({ result: { ref: `ext-${args.message_id}` } }));
  await tick(f.config, {
    store: f.db, clock, channelSpawn, spawn: fakeDetachedSpawn(), stdout: sink(),
  });

  const sent = channelSpawn.calls.map((c) => JSON.parse(c.input).args);
  assert.deepEqual(sent[0], { task: null, team: { id: team.id, name: 'Nova' }, kind: 'message', text: 'Hello from Nova', message_id: mTeam.id });
  assert.deepEqual(sent[1], { task: { id: standalone.id, title: 'Solo' }, team: null, kind: 'message', text: 'Solo update', message_id: mSolo.id });

  // Reply to task ref goes to the task; team ref goes to the team.
  assert.deepEqual(f.db.ownerForRef(`ext-${mSolo.id}`), { owner_kind: 'task', owner_id: standalone.id });
  assert.deepEqual(f.db.ownerForRef(`ext-${mTeam.id}`), { owner_kind: 'team', owner_id: team.id });
  f.db.close();
});

test('non-lead recurring task messages stay private as lead updates, wake the team, and are read only after its real round', async () => {
  const f = fixture({ channel: { command: ['channel'] } });
  const team = f.db.createTeam({ name: 'Nova', lead: 'Alice' }, at);
  const bob = f.db.createMember({ name: 'Bob', team_id: team.id }, at);
  const soloMember = f.db.createMember({ name: 'SoloBot' }, at);
  const a = f.db.createTask({ goal: 'Watch traffic', title: 'Traffic', recurrence: 'adaptive', member_id: bob.id }, { now: at });
  const b = f.db.createTask({ goal: 'Watch releases', title: 'Releases', recurrence: 'adaptive', member_id: bob.id }, { now: at });
  const solo = f.db.createTask({ goal: 'Watch queue', title: 'Queue', recurrence: 'adaptive', member_id: soloMember.id }, { now: at });
  const sent = pluginSpawn(({ args }) => json({ result: { ref: `ref-${args.message_id}` } }));
  for (const [task, note] of [[a, 'Traffic changed enough to review.'], [b, 'Release shipped.']]) {
    const taskLaunch = fakeLaunch({ answer: answerWith({ summary: note, messages: [note], status: 'active', next_check_in_minutes: 60 }) });
    await runRecurringTask(f.config, task, { store: f.db, clock, channelSpawn: sent, launch: taskLaunch, stdout: sink() });
    assert.match(taskLaunch.calls[0].prompt, /Your messages go to your team lead/);
  }
  await runRecurringTask(f.config, solo, { store: f.db, clock, channelSpawn: sent,
    launch: fakeLaunch({ answer: answerWith({ summary: 'Queue checked', messages: ['Queue checked.'], status: 'active', next_check_in_minutes: 60 }) }), stdout: sink() });
  const leadUpdates = f.db.unreadMessages('member', team.lead.id);
  assert.deepEqual(leadUpdates.map((m) => [m.kind, m.author, m.text]), [
    ['update', 'Bob', 'Traffic: Traffic changed enough to review.'],
    ['update', 'Bob', 'Releases: Release shipped.'],
  ]);
  assert.equal(f.db.listMessages('task', a.id)[0].delivered_at, null);
  assert.deepEqual(sent.calls.map((c) => JSON.parse(c.input).args.text), ['Queue checked.']);
  assert.deepEqual(f.db.pendingWakeReasons('team', team.id), ['update from Traffic', 'update from Releases']);
  const dry = sink();
  await runTeam(f.config, f.db.getTeam(team.id), { store: f.db, clock, dryRun: true, stdout: dry });
  assert.match(dry.text(), /Unread member updates.*Traffic changed enough to review.*Release shipped/s);
  assert.equal(f.db.unreadMessages('member', team.lead.id).length, 2);
  const launch = fakeLaunch({ answer: teamResponse({ messages: ['The release shipped, and I’m reviewing traffic.'] }) });
  await runTeam(f.config, f.db.getTeam(team.id), { store: f.db, clock, launch, channelSpawn: sent, stdout: sink() });
  assert.match(launch.calls[0].prompt, /Traffic changed enough to review.*Release shipped/s);
  assert.equal(f.db.unreadMessages('member', team.lead.id).length, 0);
  assert.deepEqual(sent.calls.map((c) => JSON.parse(c.input).args.text), ['Queue checked.', 'The release shipped, and I’m reviewing traffic.']);
  assert.ok(f.db.listMessages('task', a.id).some((m) => m.kind === 'update'));
  f.db.close();
});

test('lead recurring task questions reach the channel with the team label while retry errors stay internal', async () => {
  const f = fixture({ channel: { command: ['channel'] } });
  const team = f.db.createTeam({ name: 'Nova' }, at);
  const resp = f.db.createTask({ goal: 'Watch traffic', title: 'Traffic', recurrence: 'adaptive', member_id: team.lead.id }, { now: at });
  const sent = pluginSpawn(({ args }) => json({ result: { ref: `ref-${args.message_id}` } }));
  await runRecurringTask(f.config, resp, { store: f.db, clock, channelSpawn: sent,
    launch: fakeLaunch({ answer: answerWith({ summary: 'Need approval', question: 'May I publish?', status: 'active', next_check_in_minutes: 60 }) }), stdout: sink() });
  await runRecurringTask(f.config, resp, { store: f.db, clock, channelSpawn: sent,
    launch: fakeLaunch({ error: new Error('Runner broke') }), stdout: sink(), stderr: sink() });
  const delivered = sent.calls.map((c) => JSON.parse(c.input).args);
  assert.deepEqual(delivered.map((m) => m.kind), ['question']);
  assert.ok(delivered.every((m) => m.team.id === team.id && m.team.name === 'Nova'));
  assert.ok(f.db.listMessages('team', team.id).some((m) => m.kind === 'update' && m.text.includes("couldn't finish")));
  f.db.close();
});

test('daily brief runs once per local day at or after brief_at and not before', async () => {
  const f = fixture();
  const team = f.db.createTeam({ name: 'Nova', brief_at: '09:00' }, at);
  const resp = f.db.createTask({ goal: 'Check metrics', title: 'Metrics', recurrence: 'adaptive', member_id: team.lead.id, next_check_at: '2026-12-05T00:00:00.000Z' }, { now: at });
  const rId = f.db.startRun({ kind: 'task', taskId: resp.id, name: 'Queue', logDir: '/tmp/m1', startedAt: at });
  f.db.finishRun(rId, { status: 'ok', summary: 'Traffic up 12%', actions: ['Checked analytics'], nextCheckAt: '2026-12-05T00:00:00.000Z', endedAt: at });

  const beforeBrief = () => new Date(2026, 11, 3, 8, 59).getTime();
  const atBrief = () => new Date(2026, 11, 3, 9, 0).getTime();
  const laterSameDay = () => new Date(2026, 11, 3, 9, 5).getTime();
  const nextDayAtBrief = () => new Date(2026, 11, 4, 9, 0).getTime();

  // Before 09:00 local: tick does not spawn team round.
  const spawnBefore = fakeDetachedSpawn();
  assert.equal(await tick(f.config, { store: f.db, clock: beforeBrief, spawn: spawnBefore, stdout: sink() }), 0);
  assert.equal(spawnBefore.calls.length, 0);
  assert.equal(f.db.getTeam(team.id).last_brief_on, null);

  // At 09:00 local: tick spawns team round.
  const spawnAt = fakeDetachedSpawn();
  assert.equal(await tick(f.config, { store: f.db, clock: atBrief, spawn: spawnAt, stdout: sink() }), 0);
  assert.equal(spawnAt.calls.length, 1);
  assert.deepEqual(spawnAt.calls[0].args.slice(-3), ['team', 'run', team.id]);

  // Execute the team turn at 09:00 local: prompt carries daily brief instruction & task summary, updates last_brief_on.
  f.db.deliver('task', resp.id, { direction: 'out', kind: 'update', text: 'Conversion completed; traffic rose.', at });
  const briefLaunch = fakeLaunch({ answer: teamResponse({ messages: ['Daily brief: Traffic up 12%.'] }) });
  assert.equal(await runTeam(f.config, f.db.getTeam(team.id), { store: f.db, clock: atBrief, launch: briefLaunch, stdout: sink() }), 0);
  assert.match(briefLaunch.calls[0].prompt, /# Daily brief/);
  assert.match(briefLaunch.calls[0].prompt, /ONE concise message within the 200-character rule/);
  assert.match(briefLaunch.calls[0].prompt, /Traffic up 12%/);
  assert.match(briefLaunch.calls[0].prompt, /Conversion completed; traffic rose/);
  assert.equal(f.db.unreadTeamUpdates(team.id).length, 0);
  assert.equal(f.db.getTeam(team.id).last_brief_on, '2026-12-03');

  // At 09:05 same day: tick does NOT trigger another brief.
  const spawnLater = fakeDetachedSpawn();
  assert.equal(await tick(f.config, { store: f.db, clock: laterSameDay, spawn: spawnLater, stdout: sink() }), 0);
  assert.equal(spawnLater.calls.length, 0);

  // Next day at 09:00: tick triggers the brief again.
  const spawnNextDay = fakeDetachedSpawn();
  assert.equal(await tick(f.config, { store: f.db, clock: nextDayAtBrief, spawn: spawnNextDay, stdout: sink() }), 0);
  assert.equal(spawnNextDay.calls.length, 1);
  f.db.close();
});

test('team rm refuses while owning active recurring tasks unless --with-tasks is passed', async () => {
  const f = fixture();
  const team = f.db.createTeam({ name: 'Nova' }, at);
  const resp = f.db.createTask({ goal: 'Active work', title: 'Work', recurrence: 'adaptive', member_id: team.lead.id }, { now: at });
  f.db.close();

  const err = sink();
  assert.equal(await runCli(['team', 'rm', 'Nova'], { cwd: f.root, stdout: sink(), stderr: err }), 1);
  assert.match(err.text(), /owns 1 active recurring task/);

  // Pausing allows removing the team while leaving the paused task owned by the detached former lead member (team_id = null).
  assert.equal(await runCli(['task', 'pause', resp.id], { cwd: f.root, stdout: sink(), stderr: sink() }), 0);
  const out = sink();
  assert.equal(await runCli(['team', 'rm', 'Nova', '--json'], { cwd: f.root, stdout: out, stderr: sink() }), 0);
  assert.equal(JSON.parse(out.text()).removed, true);

  const db = openStore(f.root);
  assert.equal(db.getTeam('Nova'), null);
  assert.equal(db.getTask(resp.id).team_id, null);

  // With --with-tasks, active recurring tasks are deleted together with the team.
  const team2 = db.createTeam({ name: 'Aria' }, at);
  const active2 = db.createTask({ goal: 'Still active', title: 'Active2', recurrence: 'adaptive', member_id: team2.lead.id }, { now: at });
  db.close();

  assert.equal(await runCli(['team', 'rm', 'Aria', '--with-tasks', '--json'], { cwd: f.root, stdout: sink(), stderr: sink() }), 0);
  const db2 = openStore(f.root);
  assert.equal(db2.getTeam('Aria'), null);
  assert.equal(db2.getTask(active2.id), null);
  db2.close();
});

test('team CLI and recurring task --member commands work end to end against a real store', async () => {
  const f = fixture(); f.db.close();
  const call = async (argv, expected = 0, extra = {}) => {
    const stdout = sink(); const stderr = sink();
    const code = await runCli(argv, { cwd: f.root, stdout, stderr, now: clock, ...extra });
    assert.equal(code, expected, stderr.text());
    return { out: stdout.text(), err: stderr.text() };
  };

  const created = JSON.parse((await call([
    'team', 'add', 'Nova', '--goal', 'Keep builds green', '--lead', 'Alice', '--lead-role', 'dev',
    '--brief-at', '08:30', '--rules', 'allow: read logs', '--json',
  ])).out);
  assert.equal(created.name, 'Nova');
  assert.equal(created.goal, 'Keep builds green');
  assert.equal(created.lead.name, 'Alice');
  assert.equal(created.lead.role, 'dev');
  assert.equal(created.brief_at, '08:30');
  assert.equal(created.rules, 'allow: read logs');

  assert.equal(JSON.parse((await call(['team', 'list', '--json'])).out).length, 1);

  const bob = JSON.parse((await call(['member', 'add', 'Bob', '--json'])).out);

  // task add/list/update --member (recurring tasks always require a member)
  const d1 = JSON.parse((await call(['task', 'add', 'Logs', '--goal', 'Check logs', '--member', 'Alice', '--adaptive', '--json'])).out);
  const d2 = JSON.parse((await call(['task', 'add', 'Other', '--goal', 'Other task', '--member', 'Bob', '--every', '30', '--json'])).out);
  assert.equal(d1.member_id, created.lead.id);
  assert.equal(d1.team_id, created.id);
  assert.equal(d2.member_id, bob.id);
  assert.equal(d2.team_id, null);

  const filtered = JSON.parse((await call(['task', 'list', '--recurring', '--member', 'Alice', '--json'])).out);
  assert.deepEqual(filtered.map((d) => d.id), [d1.id]);

  const reassigned = JSON.parse((await call(['task', 'update', d2.id, '--member', created.lead.id, '--json'])).out);
  assert.equal(reassigned.member_id, created.lead.id);
  assert.equal(reassigned.team_id, created.id);
  const reassignedBack = JSON.parse((await call(['task', 'update', d2.id, '--member', 'Bob', '--json'])).out);
  assert.equal(reassignedBack.member_id, bob.id);
  assert.equal(reassignedBack.team_id, null);

  // team show human activity view and JSON
  const spawn = fakeDetachedSpawn();
  await call(['team', 'say', 'Nova', 'Status update?'], 0, { spawn });
  assert.equal(spawn.calls.length, 1);

  const shownHuman = (await call(['team', 'show', 'Nova'])).out;
  for (const phrase of ['Nova', 'Goal: Keep builds green', 'Lead: Alice (dev)', 'Members:', 'Brief: 08:30', 'allow: read logs', 'Logs', 'Status update?']) {
    assert.ok(shownHuman.includes(phrase), phrase);
  }
  const shownJson = JSON.parse((await call(['team', 'show', created.id, '--json'])).out);
  assert.equal(shownJson.members.length, 1);
  assert.equal(shownJson.members[0].name, 'Alice');
  assert.equal(shownJson.tasks.length, 1);
  assert.equal(shownJson.messages.length, 1);

  // team update + --no-goal + --no-brief + --no-rules
  const updated = JSON.parse((await call([
    'team', 'update', 'Nova', '--name', 'Nova2', '--no-goal', '--no-brief', '--no-rules', '--json',
  ])).out);
  assert.equal(updated.name, 'Nova2');
  assert.equal(updated.goal, '');
  assert.equal(updated.brief_at, null);
  assert.equal(updated.rules, '');

  // Validation errors
  assert.match((await call(['team', 'add', 'Bad', '--lead-role', 'nobody'], 1)).err, /member role 'nobody'/);
  assert.match((await call(['team', 'add', 'BadTime', '--brief-at', '25:00'], 2)).err, /HH:MM/);
  assert.match((await call(['team', 'update', 'Nova2'], 2)).err, /team update needs at least one/);
  assert.match((await call(['team', 'update', 'Nova2', '--brief-at', '09:00', '--no-brief'], 2)).err, /cannot be combined/);
});

test('team CLI list and show expose the latest finished team status, pause time and message cursor', async () => {
  const f = fixture();
  const team = f.db.createTeam({ name: 'Alpha' }, at);
  const call = async (args) => {
    const stdout = sink(); const stderr = sink();
    assert.equal(await runCli(['team', ...args, '--json'], { cwd: f.root, store: f.db, stdout, stderr }), 0, stderr.text());
    return JSON.parse(stdout.text());
  };
  const empty = (await call(['list']))[0];
  assert.deepEqual([empty.status, empty.status_at, empty.paused_at, empty.last_message_id], [null, null, null, null]);
  const first = f.db.startRun({ kind: 'team', teamId: team.id, name: 'Alpha', logDir: '/tmp/team-first', startedAt: at });
  f.db.finishRun(first, { status: 'ok', summary: 'Earlier result', nextCheckAt: at, endedAt: at });
  const finishedAt = '2026-12-03T11:00:00.000Z';
  const latest = f.db.startRun({ kind: 'team', teamId: team.id, name: 'Alpha', logDir: '/tmp/team-latest', startedAt: finishedAt });
  f.db.finishRun(latest, { status: 'ok', summary: `  ${'Summary '.repeat(30)}\ncomplete  `, nextCheckAt: at, endedAt: finishedAt });
  f.db.startRun({ kind: 'team', teamId: team.id, name: 'Alpha', logDir: '/tmp/team-running', startedAt: '2026-12-03T12:00:00.000Z' });
  const message = f.db.deliver('team', team.id, { direction: 'out', kind: 'message', text: 'Ready', at: finishedAt });
  const expected = { status: `${'Summary '.repeat(30)} complete`.slice(0, 200), status_at: finishedAt, paused_at: null, last_message_id: message.id };
  for (const view of [(await call(['list']))[0], await call(['show', 'Alpha'])]) {
    assert.deepEqual({ status: view.status, status_at: view.status_at, paused_at: view.paused_at, last_message_id: view.last_message_id }, expected);
    assert.equal(view.status.length, 200);
    assert.ok(!view.status.includes('\n'));
  }
  f.db.close();
});

test('team prompts list other teams with status and lookup rules only when another team exists', async () => {
  const f = fixture();
  const alpha = f.db.createTeam({ name: 'Alpha' }, at);
  const alone = buildTeamPrompt(f.config, alpha, { otherTeams: f.db.listTeams() });
  assert.ok(!alone.includes('# Other teams'));
  const beta = f.db.createTeam({ name: 'Beta' }, at);
  const betaRun = f.db.startRun({ kind: 'team', teamId: beta.id, name: 'Beta', logDir: '/tmp/beta-team', startedAt: at });
  f.db.finishRun(betaRun, { status: 'ok', summary: 'Checked the queue', nextCheckAt: at, endedAt: at });
  f.db.createTeam({ name: 'Gamma' }, at);
  const peers = f.db.listTeams();
  const prompt = buildTeamPrompt(f.config, alpha, { otherTeams: peers });
  assert.match(prompt, /# Other teams\n\n- Beta: Checked the queue\n- Gamma: no recent activity/);
  f.db.setTeamPaused(beta.id, true, at);
  const withPausedPeer = buildTeamPrompt(f.config, alpha, { otherTeams: f.db.listTeams() });
  assert.match(withPausedPeer, /- Beta \[paused\]: Checked the queue/);
  f.db.setTeamPaused(beta.id, false, at);
  assert.ok(!prompt.includes('- Alpha:'));
  for (const phrase of ['conversations are separate', 'not in your context', "only when the user's request needs it",
    'crewboss team show <name>', 'crewboss team messages <name> --limit 20',
    'crewboss team say <name> "<text>" --author "<your name>"', "Never copy another team's conversation into yours."]) {
    assert.ok(prompt.includes(phrase), phrase);
  }
  const responsibility = f.db.createTask({ title: 'Queue', goal: 'Check the queue', recurrence: 'adaptive', member_id: alpha.lead.id }, { now: at });
  const responsibilityPrompt = buildTaskPrompt(f.config, responsibility, { team: alpha }).prompt;
  assert.ok(!responsibilityPrompt.includes('# Other teams'));
  const crowded = Array.from({ length: 14 }, (_, i) => ({ id: `other-${i}`, name: `Peer ${String(i).padStart(2, '0')}`,
    status: 'Long update '.repeat(30) }));
  const directory = buildTeamPrompt(f.config, alpha, { otherTeams: crowded }).split('# Other teams\n\n')[1].split('\n\n')[0];
  const lines = directory.split('\n');
  assert.equal(lines.length, 12);
  assert.ok(lines.every((line) => line.length <= 160));
  const launch = fakeLaunch({ answer: teamResponse() });
  assert.equal(await runTeam(f.config, alpha, { store: f.db, clock, launch, stdout: sink() }), 0);
  assert.match(launch.calls[0].prompt, /# Other teams/);
  assert.match(launch.calls[0].prompt, /- Beta: Checked the queue/);
  f.db.close();
});

test('team API list and show expose team status, pause time and message cursor', () => {
  const f = fixture();
  const team = f.db.createTeam({ name: 'Alpha' }, at);
  const routes = makeRoutes({ config: f.config, store: f.db });
  const get = (url) => {
    const route = routes.find(([method, pattern]) => method === 'GET' && pattern.test(url));
    return route[2](route[1].exec(url).slice(1), new URLSearchParams(), {}, {});
  };
  assert.deepEqual([get('/api/teams')[0].status, get(`/api/teams/${team.id}`).paused_at,
    get(`/api/teams/${team.id}`).last_message_id], [null, null, null]);
  const run = f.db.startRun({ kind: 'team', teamId: team.id, name: 'Alpha', logDir: '/tmp/team', startedAt: at });
  f.db.finishRun(run, { status: 'ok', summary: 'Queue checked', nextCheckAt: at, endedAt: at });
  const message = f.db.deliver('team', team.id, { direction: 'out', kind: 'message', text: 'Ready', at });
  for (const view of [get('/api/teams')[0], get(`/api/teams/${team.id}`)]) {
    assert.deepEqual([view.status, view.status_at, view.paused_at, view.last_message_id], ['Queue checked', at, null, message.id]);
  }
  f.db.close();
});

test('MCP team list and show expose team status, pause time and message cursor', async () => {
  const f = fixture();
  const team = f.db.createTeam({ name: 'Alpha' }, at);
  const run = f.db.startRun({ kind: 'team', teamId: team.id, name: 'Alpha', logDir: '/tmp/team', startedAt: at });
  f.db.finishRun(run, { status: 'ok', summary: 'Queue checked', nextCheckAt: at, endedAt: at });
  const message = f.db.deliver('team', team.id, { direction: 'out', kind: 'message', text: 'Ready', at });
  f.db.close();
  const stdin = new PassThrough(); const stdout = sink();
  const done = startMcpServer(f.config, { stdin, stdout, stderr: sink() });
  for (const [id, name, args] of [[1, 'team_list', {}], [2, 'team_show', { id: 'Alpha' }]]) {
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })}\n`);
  }
  stdin.end();
  await done;
  const responses = stdout.text().trim().split('\n').map(JSON.parse);
  for (const view of [responses[0].result.structuredContent.items[0], responses[1].result.structuredContent]) {
    assert.deepEqual([view.status, view.status_at, view.paused_at, view.last_message_id], ['Queue checked', at, null, message.id]);
  }
});

test('MCP team tools and recurring task member parameter work end to end', async () => {
  const f = fixture(); f.db.close();
  const spawn = fakeDetachedSpawn();
  const stdin = new PassThrough(); const stdout = sink();
  const done = startMcpServer(f.config, { stdin, stdout, stderr: sink(), spawn });
  const send = (id, name, args = {}) => stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })}\n`);

  send(1, 'team_add', { name: 'Nova', goal: 'Ship safely', lead_role: 'dev', brief_at: '09:00', rules: 'allow: local' });
  send(2, 'team_list', {});
  send(3, 'task_add', { title: 'Deploys', goal: 'Check deploys', member: 'Nova', adaptive: true });
  send(4, 'task_list', { recurring: true, member: 'Nova' });
  send(5, 'team_say', { id: 'Nova', text: 'Hi Nova' });
  send(6, 'team_show', { id: 'Nova' });
  send(7, 'team_update', { id: 'Nova', goal: 'Ship fast', brief_at: null, rules: 'ask: external' });
  send(8, 'team_remove', { id: 'Nova' });
  send(9, 'team_remove', { id: 'Nova', with_tasks: true });
  stdin.end();
  await done;

  const responses = stdout.text().trim().split('\n').map(JSON.parse);
  const team = responses[0].result.structuredContent;
  assert.equal(team.name, 'Nova');
  assert.equal(team.goal, 'Ship safely');
  assert.equal(responses[1].result.structuredContent.items.length, 1);
  const task = responses[2].result.structuredContent;
  assert.equal(task.team_id, team.id);
  assert.deepEqual(responses[3].result.structuredContent.items.map((d) => d.id), [task.id]);
  assert.equal(responses[4].result.structuredContent.text, 'Hi Nova');
  assert.equal(spawn.calls.length, 1);
  assert.deepEqual(spawn.calls[0].args.slice(-3), ['team', 'run', team.id]);
  assert.equal(responses[5].result.structuredContent.tasks.length, 1);
  assert.equal(responses[5].result.structuredContent.messages.length, 1);
  assert.equal(responses[6].result.structuredContent.goal, 'Ship fast');
  assert.equal(responses[6].result.structuredContent.brief_at, null);
  assert.equal(responses[6].result.structuredContent.rules, 'ask: external');
  assert.equal(responses[7].result.isError, true);
  assert.match(responses[7].result.structuredContent.error, /active recurring task/);
  assert.equal(responses[8].result.structuredContent.removed, true);
});

test('HTTP API /api/teams and /api/tasks team routes enforce auth, origin, content-type, and spawn on team messages', async (t) => {
  const f = fixture(); f.db.close();
  const spawned = [];
  const srv = await startServer(f.config, {
    host: '127.0.0.1', port: 0, publicUrl: 'http://api.example.test:4317', token: 'secret-tok',
    spawnTeam: (_, id, dryRun) => { spawned.push({ id, dryRun }); return 7171; },
    stderr: sink(),
  });
  t.after(() => srv.close());
  const host = { Host: 'api.example.test:4317' };

  // Auth, Origin, Content-Type enforcement
  assert.equal((await httpRequest(srv, 'GET', '/api/teams', { auth: 'none', headers: host })).status, 401);
  assert.equal((await httpRequest(srv, 'POST', '/api/teams', { headers: { ...host, Origin: 'http://evil.example' }, body: { name: 'X' } })).status, 403);
  assert.equal((await httpRequest(srv, 'POST', '/api/teams', { headers: host, body: '{"name":"X"}', contentType: 'text/plain' })).status, 415);

  // Create team
  const created = await httpRequest(srv, 'POST', '/api/teams', {
    headers: host, body: { name: 'Nova', goal: 'Keep API healthy', lead_role: 'dev', brief_at: '08:00', rules: 'allow: local' },
  });
  assert.equal(created.status, 201);
  const team = created.json;
  assert.equal(team.name, 'Nova');
  assert.equal(team.goal, 'Keep API healthy');

  // Duplicate name -> 409; invalid brief_at -> 400
  assert.equal((await httpRequest(srv, 'POST', '/api/teams', { headers: host, body: { name: 'Nova' } })).status, 409);
  assert.equal((await httpRequest(srv, 'POST', '/api/teams', { headers: host, body: { name: 'Bad', brief_at: '99:99' } })).status, 400);

  // List teams
  const list = await httpRequest(srv, 'GET', '/api/teams', { headers: host });
  assert.equal(list.status, 200);
  assert.equal(list.json.length, 1);

  // Create recurring task attached to team lead member and filter /api/tasks?recurring=1&member=Nova
  const dRes = await httpRequest(srv, 'POST', '/api/tasks', { headers: host, body: { title: 'API', goal: 'Check API', member: 'Nova', adaptive: true } });
  assert.equal(dRes.status, 201);
  assert.equal(dRes.json.member_id, team.lead.id);
  assert.equal(dRes.json.team_id, team.id);
  const dList = await httpRequest(srv, 'GET', '/api/tasks?recurring=1&member=Nova', { headers: host });
  assert.equal(dList.status, 200);
  assert.deepEqual(dList.json.map((d) => d.id), [dRes.json.id]);

  // Send message to team -> 201 and spawns detached team run
  const msg = await httpRequest(srv, 'POST', `/api/teams/${team.id}/messages`, { headers: host, body: { text: 'Hello API' } });
  assert.equal(msg.status, 201);
  assert.equal(msg.json.text, 'Hello API');
  assert.deepEqual(spawned, [{ id: team.id, dryRun: false }]);

  // Trigger POST /api/teams/:id/run -> 202
  const run = await httpRequest(srv, 'POST', `/api/teams/${team.id}/run`, { headers: host, body: { dry_run: true } });
  assert.equal(run.status, 202);
  assert.deepEqual(spawned[1], { id: team.id, dryRun: true });

  const msgs = await httpRequest(srv, 'GET', `/api/teams/${team.id}/messages`, { headers: host });
  assert.equal(msgs.status, 200);
  assert.equal(msgs.json.length, 1);

  // GET /api/teams/:id activity view
  const shown = await httpRequest(srv, 'GET', `/api/teams/${team.id}`, { headers: host });
  assert.equal(shown.status, 200);
  assert.equal(shown.json.tasks.length, 1);
  assert.equal(shown.json.messages.length, 1);

  // PATCH /api/teams/:id
  const patched = await httpRequest(srv, 'PATCH', `/api/teams/${team.id}`, {
    headers: host, body: { brief_at: null, rules: 'block: delete', goal: null },
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.json.brief_at, null);
  assert.equal(patched.json.rules, 'block: delete');
  assert.equal(patched.json.goal, '');

  // DELETE /api/teams/:id refused with 409 while active recurring task exists, allowed with with_tasks=true
  assert.equal((await httpRequest(srv, 'DELETE', `/api/teams/${team.id}`, { headers: host, body: {} })).status, 409);
  const del = await httpRequest(srv, 'DELETE', `/api/teams/${team.id}?with_tasks=true`, { headers: host, body: {} });
  assert.equal(del.status, 200);
  assert.equal(del.json.removed, true);
  assert.equal((await httpRequest(srv, 'GET', `/api/teams/${team.id}`, { headers: host })).status, 404);
});

test('migration 20 adds nullable paused_at to existing and new dots', () => {
  const db = new DatabaseSync(path.join(tmpDir(), 'dot-paused-at.db'));
  db.exec('PRAGMA foreign_keys = ON');
  assert.equal(migrate(db, MIGRATIONS.slice(0, 19)), 19);
  db.prepare("INSERT INTO dots (id, name, created_at, updated_at) VALUES ('old-dot', 'Helper', ?, ?)").run(at, at);
  assert.equal(migrate(db, MIGRATIONS.slice(0, 20)), 20);
  const dotColumns = db.prepare('PRAGMA table_info(dots)').all();
  assert.deepEqual(dotColumns.filter((column) => column.name === 'paused_at').map((column) => column.notnull), [0]);
  assert.equal(dotColumns.some((column) => column.name === 'status'), false);
  assert.equal(db.prepare("SELECT paused_at FROM dots WHERE id = 'old-dot'").get().paused_at, null);
  db.prepare("INSERT INTO dots (id, name, created_at, updated_at) VALUES ('new-dot', 'Other', ?, ?)").run(at, at);
  assert.equal(db.prepare("SELECT paused_at FROM dots WHERE id = 'new-dot'").get().paused_at, null);
  db.prepare("UPDATE dots SET paused_at = ? WHERE id = 'old-dot'").run(at);
  assert.equal(db.prepare("SELECT paused_at FROM dots WHERE id = 'old-dot'").get().paused_at, at);
  assert.equal(migrate(db, MIGRATIONS.slice(0, 20)), 20);
  db.close();
});

test('team CLI pause and resume show pause time by name or ID without changing recurring task status', async () => {
  const f = fixture();
  const team = f.db.createTeam({ name: 'Helper' }, at);
  const task = f.db.createTask({ title: 'Review', goal: 'Review notes', recurrence: 'adaptive', member_id: team.lead.id }, { now: at });
  const run = f.db.startRun({ kind: 'team', teamId: team.id, name: 'Helper', logDir: '/tmp/team-cli-pause', startedAt: at });
  f.db.finishRun(run, { status: 'ok', summary: 'Queue checked', nextCheckAt: at, endedAt: at });
  f.db.setTaskStatus(task.id, 'paused', { now: at });
  const call = async (args) => {
    const stdout = sink(); const stderr = sink();
    assert.equal(await runCli(['team', ...args], { cwd: f.root, store: f.db, stdout, stderr, now: clock }), 0, stderr.text());
    return stdout.text();
  };
  const paused = JSON.parse(await call(['pause', 'Helper', '--json']));
  assert.deepEqual([paused.status, paused.paused_at], ['Queue checked', at]);
  assert.match(await call(['list']), /Helper .*paused since 2026-12-03T10:00:00.000Z/);
  assert.match(await call(['show', team.id]), /paused since 2026-12-03T10:00:00.000Z/);
  for (const view of [JSON.parse(await call(['list', '--json']))[0], JSON.parse(await call(['show', 'Helper', '--json']))]) {
    assert.deepEqual([view.status, view.paused_at], ['Queue checked', at]);
  }
  assert.equal(f.db.getTask(task.id).status, 'paused');
  const resumed = JSON.parse(await call(['resume', team.id, '--json']));
  assert.deepEqual([resumed.status, resumed.paused_at], ['Queue checked', null]);
  assert.doesNotMatch(await call(['show', team.id]), /paused since/);
  assert.equal(f.db.getTask(task.id).status, 'paused');
  f.db.close();
});

test('paused team retains messages and wakes while tick skips rounds, briefs and watches until resume', async () => {
  const f = fixture();
  const team = f.db.createTeam({ name: 'Helper', brief_at: '00:00' }, at);
  const active = f.db.createTask({ title: 'Active work', goal: 'Review queue', recurrence: 'adaptive', member_id: team.lead.id }, { now: at });
  const paused = f.db.createTask({ title: 'Held work', goal: 'Review later', recurrence: 'adaptive', member_id: team.lead.id }, { now: at });
  f.db.setTaskStatus(paused.id, 'paused', { now: at });
  const watch = f.db.createWatch({ team_id: team.id, name: 'Queue', command: 'printf stable' }, at);
  f.db.setTeamPaused(team.id, true, at);
  const saySpawn = fakeDetachedSpawn();
  sayToTeam(f.config, f.db, team.id, 'First request', { now: at, spawn: saySpawn });
  sayToTeam(f.config, f.db, team.id, 'Second request', { now: at, spawn: saySpawn });
  sayToTask(f.config, f.db, active.id, 'Task request', { now: at });
  sayToTask(f.config, f.db, paused.id, 'Held request', { now: at });
  assert.equal(saySpawn.calls.length, 0);
  assert.equal(deliverToOwner(f.db, { notify: `team:${team.id}` }, 'agent finished').delivered, true);
  assert.equal(deliverToOwner(f.db, { notify: `team:${team.id}` }, 'agent blocked').delivered, true);
  assert.equal(deliverToOwner(f.db, { notify: `task:${active.id}` }, 'agent failed').delivered, true);
  f.db.deliver('team', team.id, { direction: 'in', kind: 'wake', text: '', at });
  f.db.wakeTask(active.id, null, at);
  const tickSpawn = fakeDetachedSpawn();
  const tickOptions = { store: f.db, clock, spawn: tickSpawn, stdout: sink(), stderr: sink() };
  assert.equal(await tick(f.config, tickOptions), 0);
  assert.equal(tickSpawn.calls.length, 0);
  assert.equal(f.db.getWatch(watch.id).last_run_at, null);
  assert.equal(f.db.getTeam(team.id).last_brief_on, null);
  assert.equal(f.db.unreadMessages('team', team.id, { excludeKind: 'wake' }).length, 2);
  assert.deepEqual(f.db.pendingWakeReasons('team', team.id), ['agent finished', 'agent blocked']);
  assert.deepEqual(f.db.pendingWakeReasons('task', active.id), ['agent failed']);
  assert.equal(f.db.getTask(paused.id).status, 'paused');

  f.db.setTeamPaused(team.id, false, at);
  assert.equal(await tick(f.config, tickOptions), 0);
  assert.deepEqual(tickSpawn.calls.map((c) => c.args.slice(-3)), [
    ['task', 'run', active.id],
    ['team', 'run', team.id],
  ]);
  assert.ok(f.db.getWatch(watch.id).last_run_at);
  assert.equal(f.db.listRuns({ kind: 'task', taskId: paused.id }).length, 0);
  assert.equal(f.db.getTask(paused.id).status, 'paused');

  // Execute the spawned recurring task round.
  const taskLaunch = fakeLaunch({ answer: answerWith({ summary: 'Reviewed queue', status: 'active', next_check_in_minutes: 60 }) });
  assert.equal(await runRecurringTask(f.config, f.db.getTask(active.id), { store: f.db, clock, launch: taskLaunch, stdout: sink() }), 0);
  assert.match(taskLaunch.calls[0].prompt, /agent failed/);
  assert.match(taskLaunch.calls[0].prompt, /Task request/);

  const teamLaunch = fakeLaunch({ answer: teamResponse({ next_check_in_minutes: 180 }) });
  assert.equal(await runTeam(f.config, f.db.getTeam(team.id), { store: f.db, clock, launch: teamLaunch, stdout: sink() }), 0);
  assert.equal(teamLaunch.calls.length, 1);
  for (const text of ['First request', 'Second request', 'agent finished', 'agent blocked']) {
    assert.ok(teamLaunch.calls[0].prompt.includes(text), text);
  }
  assert.doesNotMatch(teamLaunch.calls[0].prompt, /# Daily brief/);
  assert.deepEqual(f.db.pendingWakeReasons('team', team.id), []);
  assert.equal(f.db.unreadMessages('team', team.id).length, 0);
  assert.equal(await tick(f.config, tickOptions), 0);
  assert.equal(tickSpawn.calls.length, 3);
  assert.deepEqual(tickSpawn.calls[2].args.slice(-3), ['team', 'run', team.id]);
  const briefLaunch = fakeLaunch({ answer: teamResponse() });
  assert.equal(await runTeam(f.config, f.db.getTeam(team.id), { store: f.db, clock, launch: briefLaunch, stdout: sink() }), 0);
  assert.match(briefLaunch.calls[0].prompt, /# Daily brief/);
  assert.doesNotMatch(briefLaunch.calls[0].prompt, /agent finished|agent blocked/);
  assert.equal(f.db.getTeam(team.id).last_brief_on, '2026-12-03');
  assert.equal(await tick(f.config, tickOptions), 0);
  assert.equal(tickSpawn.calls.length, 3);
  f.db.close();
});

test('a queued team or recurring task round skips after pause while an already running round can finish', async () => {
  const f = fixture();
  const team = f.db.createTeam({ name: 'Helper' }, at);
  const task = f.db.createTask({ title: 'Review', goal: 'Review queue', recurrence: 'adaptive', member_id: team.lead.id }, { now: at });
  f.db.wakeTask(task.id, 'queued work', at);
  f.db.setTeamPaused(team.id, true, at);
  const skippedLaunch = fakeLaunch({ answer: teamResponse() });
  assert.equal(await runRecurringTask(f.config, task, { store: f.db, clock, launch: skippedLaunch, stdout: sink() }), 0);
  assert.equal(skippedLaunch.calls.length, 0);
  assert.deepEqual(f.db.getTask(task.id).wake_reasons, ['queued work']);
  assert.equal(await runTeam(f.config, team, { store: f.db, clock, launch: skippedLaunch, stdout: sink() }), 0);
  assert.equal(skippedLaunch.calls.length, 0);
  f.db.setTeamPaused(team.id, false, at);
  const runningLaunch = async (_candidate, _prompt, dir) => {
    f.db.setTeamPaused(team.id, true, at);
    fs.writeFileSync(path.join(dir, 'answer.md'), answerWith({ summary: 'Finished current work', status: 'active', next_check_in_minutes: 60 }));
    return { returncode: 0, duration: 1 };
  };
  assert.equal(await runRecurringTask(f.config, f.db.getTask(task.id), { store: f.db, clock, launch: runningLaunch, stdout: sink() }), 0);
  assert.equal(f.db.listRuns({ kind: 'task', taskId: task.id })[0].summary, 'Finished current work');
  assert.equal(f.db.getTeam(team.id).paused_at, at);
  f.db.close();
});

test('team HTTP pause and resume routes keep messages and return 404 for missing teams', () => {
  const f = fixture();
  const team = f.db.createTeam({ name: 'Helper' }, at);
  const run = f.db.startRun({ kind: 'team', teamId: team.id, name: 'Helper', logDir: '/tmp/team-http', startedAt: at });
  f.db.finishRun(run, { status: 'ok', summary: 'Queue checked', nextCheckAt: at, endedAt: at });
  const spawned = [];
  const routes = makeRoutes({ config: f.config, store: f.db, spawnTeam: (_, id) => { spawned.push(id); return 1; } });
  const call = (method, url, body = {}) => {
    const route = routes.find(([m, pattern]) => m === method && pattern.test(url));
    assert.ok(route);
    return route[2](route[1].exec(url).slice(1), new URLSearchParams(), body, {});
  };
  const paused = call('POST', `/api/teams/${team.id}/pause`);
  assert.equal(paused.status, 'Queue checked');
  assert.match(paused.paused_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.equal(call('POST', `/api/teams/${team.id}/messages`, { text: 'Keep this' })[1].text, 'Keep this');
  assert.deepEqual(spawned, []);
  assert.deepEqual([call('GET', `/api/teams/${team.id}`).status, call('GET', '/api/teams')[0].paused_at], ['Queue checked', paused.paused_at]);
  const resumed = call('POST', `/api/teams/${team.id}/resume`);
  assert.deepEqual([resumed.status, resumed.paused_at], ['Queue checked', null]);
  assert.equal(call('GET', `/api/teams/${team.id}/messages`)[0].text, 'Keep this');
  assert.throws(() => call('POST', '/api/teams/missing/pause'), (err) => err.status === 404);
  assert.throws(() => call('POST', '/api/teams/missing/resume'), (err) => err.status === 404);
  f.db.close();
});

test('MCP team pause and resume tools preserve team status and update pause time', async () => {
  const f = fixture();
  const team = f.db.createTeam({ name: 'Helper' }, at);
  const run = f.db.startRun({ kind: 'team', teamId: team.id, name: 'Helper', logDir: '/tmp/team-mcp', startedAt: at });
  f.db.finishRun(run, { status: 'ok', summary: 'Queue checked', nextCheckAt: at, endedAt: at });
  const stdin = new PassThrough(); const stdout = sink();
  const done = startMcpServer(f.config, { stdin, stdout, stderr: sink(), store: f.db });
  for (const [id, name, args] of [[1, 'team_pause', { id: 'Helper' }], [2, 'team_show', { id: team.id }],
    [3, 'team_resume', { id: team.id }]]) {
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })}\n`);
  }
  stdin.end(); await done;
  const responses = stdout.text().trim().split('\n').map(JSON.parse);
  const pausedAt = responses[0].result.structuredContent.paused_at;
  assert.match(pausedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.deepEqual(responses.map((r) => [r.result.structuredContent.status, r.result.structuredContent.paused_at]),
    [['Queue checked', pausedAt], ['Queue checked', pausedAt], ['Queue checked', null]]);
  assert.equal(f.db.getTeam(team.id).paused_at, null);
  f.db.close();
});
