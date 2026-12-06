import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { loadConfig, loadPolicy } from '../src/config.js';
import { ConfigError } from '../src/errors.js';
import { isDurableNote, memorySection } from '../src/memory.js';
import { buildTeamPrompt, messageStyle } from '../src/prompts.js';
import { parseReport } from '../src/report-parser.js';
import { planSession, sayToMember, sayToTeam } from '../src/recurring.js';
import { runMember, runTeam } from '../src/round.js';
import { MIGRATIONS, openStore, Store, storePath } from '../src/store.js';
import { answerWith, fakeLaunch, makeWorkspace, runCli, sink } from './helpers.js';

const at = '2026-12-06T10:00:00.000Z';
const clock = () => Date.parse(at);

function fixture(config = {}) {
  const ws = makeWorkspace(config);
  return { ...ws, config: loadConfig(ws.configPath), db: openStore(ws.root) };
}

function fakeDetachedSpawn() {
  return () => ({ pid: 5151, on() {}, unref() {} });
}


test('a watch can be marked metric (one per team); setting a second clears the first, and a change records the previous value', async () => {
  const f = fixture();
  const team = f.db.createTeam({ name: 'Nova' }, at);
  const file = path.join(f.root, 'signal.txt');
  fs.writeFileSync(file, 'sales: 1\n');
  const stdout = sink(); const stderr = sink();
  assert.equal(await runCli(['watch', 'add', '--team', team.id, '--name', 'Sales', '--every', '5', '--metric', 'cat signal.txt'],
    { cwd: f.root, store: f.db, stdout, stderr }), 0, stderr.text());
  const sales = f.db.listWatches({ teamId: team.id })[0];
  assert.equal(sales.metric, 1);

  const other = f.db.createWatch({ team_id: team.id, name: 'Errors', command: 'true' }, at);
  assert.equal(f.db.getWatch(other.id).metric, 0);
  f.db.updateWatch(other.id, { metric: true }, at);
  assert.equal(f.db.getWatch(other.id).metric, 1);
  assert.equal(f.db.getWatch(sales.id).metric, 0);

  // Changing the metric's output keeps the previous value alongside the latest one.
  const updated1 = f.db.recordWatchRun(sales.id, { output: 'sales: 1\n', hash: 'h1', changed: false }, at);
  assert.equal(updated1.previous_output, null);
  const updated2 = f.db.recordWatchRun(sales.id, { output: 'sales: 2\n', hash: 'h2', changed: true }, at);
  assert.equal(updated2.last_output, 'sales: 2\n');
  assert.equal(updated2.previous_output, 'sales: 1\n');
  f.db.close();
});

test('the team metric is shown to the lead with its latest and previous value', async () => {
  const f = fixture();
  const team = f.db.createTeam({ name: 'Nova' }, at);
  const watch = f.db.createWatch({ team_id: team.id, name: 'Signups', command: 'true', metric: true }, at);
  f.db.recordWatchRun(watch.id, { output: '10', hash: 'h1', changed: true }, at);
  f.db.recordWatchRun(watch.id, { output: '12', hash: 'h2', changed: true }, at);
  const launch = fakeLaunch({ answer: answerWith({ summary: 'Reviewed', messages: ['All good.'], status: 'active' }) });
  assert.equal(await runTeam(f.config, f.db.getTeam(team.id), { store: f.db, clock, launch, stdout: sink() }), 0);
  assert.match(launch.calls[0].prompt, /Your team's metric is "Signups": latest 12 \(previous: 10\)/);
  f.db.close();
});

test('a new team has a daily review and the lead sees member work, overdue tasks, and an idle teammate', async () => {
  const f = fixture();
  const team = f.db.createTeam({ name: 'Nova', lead: 'Alice', goal: 'Grow signups' }, at);
  const bob = f.db.createMember({ name: 'Bob', team_id: team.id }, at);
  f.db.createMember({ name: 'Cara', team_id: team.id }, at);
  assert.equal(team.brief_at, '09:00');
  f.db.createTask({ title: 'Fix signup form', member_id: bob.id, due: '2026-12-05' }, { now: at });
  const run = f.db.startRun({ kind: 'member', name: bob.name, memberId: bob.id, startedAt: at });
  f.db.finishRun(run, { status: 'ok', summary: 'Found a validation bug', endedAt: at });
  const launch = fakeLaunch({ answer: answerWith({ summary: 'Reviewed', status: 'active' }) });
  assert.equal(await runTeam(f.config, team, { store: f.db, clock, launch, stdout: sink() }), 0);
  const prompt = launch.calls[0].prompt;
  assert.match(prompt, /# Daily brief/);
  assert.match(prompt, /Bob.*open tasks: 1/);
  assert.match(prompt, /since last review:.*Found a validation bug/);
  assert.match(prompt, /overdue:.*Fix signup form/);
  assert.match(prompt, /Cara.*open tasks: none/);
  assert.match(prompt, /crewboss task add "<clear outcome>" --project <project> --member <teammate>/);
  assert.equal(f.db.getTeam(team.id).last_brief_at, at);
  f.db.close();
});

test('migration 27 gives existing teams without a brief time a default daily review', () => {
  const ws = makeWorkspace();
  const older = new Store(storePath(ws.root), { migrations: MIGRATIONS.slice(0, 26) });
  older.createTeam({ name: 'Nova', brief_at: null }, at);
  older.close();
  const upgraded = openStore(ws.root);
  assert.equal(upgraded.getTeam('Nova').brief_at, '09:00');
  upgraded.close();
});

test('member and lead frames give exact teammate task and cross-team message commands', async () => {
  const f = fixture();
  const team = f.db.createTeam({ name: 'Nova', lead: 'Alice' }, at);
  const bob = f.db.createMember({ name: 'Bob', team_id: team.id }, at);
  f.db.createTeam({ name: 'Other', lead: 'Olive' }, at);
  const launch = fakeLaunch({ answer: answerWith({ summary: 'Worked', status: 'active' }) });
  assert.equal(await runMember(f.config, bob, { store: f.db, clock, launch, stdout: sink() }), 0);
  assert.match(launch.calls[0].prompt, /crewboss task add "<title>" --project <project> --member <teammate>/);
  assert.match(launch.calls[0].prompt, /crewboss team say <team> "<text>"/);
  const teamLaunch = fakeLaunch({ answer: answerWith({ summary: 'Planned', status: 'active' }) });
  assert.equal(await runTeam(f.config, team, { store: f.db, clock, launch: teamLaunch, stdout: sink() }), 0);
  assert.match(teamLaunch.calls[0].prompt, /crewboss team say <name> "<text>" --author/);
  assert.match(teamLaunch.calls[0].prompt, /crewboss team say <team> "<text>" --author "Alice"/);
  const stdout = sink(); const stderr = sink();
  assert.equal(await runCli(['task', 'add', 'Investigate signup drop', '--project', 'growth', '--member', 'Bob', '--json'],
    { cwd: f.root, store: f.db, stdout, stderr }), 0, stderr.text());
  assert.equal(JSON.parse(stdout.text()).member_id, bob.id);
  const spawn = fakeDetachedSpawn();
  assert.equal(await runCli(['team', 'say', 'Other', 'Please investigate shared login', '--author', 'Bob'],
    { cwd: f.root, store: f.db, stdout: sink(), stderr: sink(), spawn }), 0);
  assert.equal(f.db.listMessages('team', f.db.getTeam('Other').id).at(-1).author, 'Bob');
  f.db.close();
});
