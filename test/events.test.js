import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';

import { runAgent } from '../src/agent.js';
import { main } from '../src/cli.js';
import { loadConfig } from '../src/config.js';
import { ConfigError } from '../src/errors.js';
import {
  claudeAllowedTools, communicationSection, detectLanguage, formatEventLine, runEventsCommand,
} from '../src/events.js';
import { syncConfigTasks } from '../src/recurring.js';
import { runRecurringTask } from '../src/round.js';
import { buildCommand, launch } from '../src/runners/index.js';
import { withoutSessionCredentials } from '../src/session.js';
import { makeRoutes, startServer } from '../src/server.js';
import { MIGRATIONS, Store, openStore, storePath } from '../src/store.js';
import { BIN_PATH } from '../src/units.js';
import {
  RECURRING_TASK, answerWith, fakeLaunch, fakeSpawn, makeTaskWorkspace, makeWorkspace, sink, tmpDir,
} from './helpers.js';

const COMM = ['Bash(crewboss notify:*)', 'Bash(crewboss inbox:*)'];

/** A workspace with a running agent run in repos/shop; `cli(...)` runs crewboss with an agent's environment. */
function setup(config = {}) {
  const ws = makeWorkspace(config);
  const cfg = loadConfig(ws.configPath);
  const store = openStore(ws.root);
  const runId = store.startRun({ kind: 'agent', name: 'dev', workDir: path.join(ws.root, 'repos', 'shop') });
  const cli = async (argv, { env = {}, cwd = tmpDir() } = {}) => {
    const stdout = sink();
    const stderr = sink();
    const code = await main(argv, { env, cwd, stdout, stderr });
    return { code, out: stdout.text(), err: stderr.text() };
  };
  const agentEnv = { CREWBOSS_RUN_ID: String(runId), CREWBOSS_CONFIG: ws.configPath };
  return { ...ws, config: cfg, store, runId, cli, agentEnv };
}

const events = (store, filter) => store.listRunEvents(filter);

/** An agent workspace plus its loaded config. */
function agentWorkspace(config = {}) {
  const ws = makeWorkspace(config);
  return { ...ws, config: loadConfig(ws.configPath) };
}

// ---- Migration ------------------------------------------------------------------------

test('migration 5 adds run_events and latest schema upgrades a version 4 database into messages without touching its runs', () => {
  const root = tmpDir();
  const v4 = new Store(storePath(root), { migrations: MIGRATIONS.slice(0, 4) });
  v4.startRun({ kind: 'agent', name: 'dev' });
  assert.equal(v4.version, 4);
  v4.close();
  const store = openStore(root);
  assert.equal(store.version, MIGRATIONS.at(-1).version);
  assert.ok(MIGRATIONS.some((m) => m.version === 5));
  assert.equal(store.listRuns().length, 1);
  const columns = store.db.prepare('PRAGMA table_info(messages)').all().map((c) => c.name);
  assert.deepEqual(columns, ['id', 'owner_kind', 'owner_id', 'direction', 'kind', 'text', 'author', 'ref', 'at', 'read_at', 'delivered_at', 'proactive', 'origin']);
  const [run] = store.listRuns();
  const event = store.deliver('run', run.id, { direction: 'in', kind: 'reply', text: 'hi' });
  assert.equal(event.read_at, null);
  assert.throws(() => store.deliver('run', run.id, { direction: 'sideways', kind: 'note', text: 'x' }), /invalid message direction/);
  assert.throws(() => store.deliver('run', run.id, { direction: 'out', kind: 'shout', text: 'x' }), /invalid message kind/);
  assert.throws(() => store.deliver('run', 9999, { direction: 'out', kind: 'note', text: 'x' }), /cannot add message/);
  store.close();
});

// ---- notify / inbox -------------------------------------------------------------------

test('notify writes an out event of the run in CREWBOSS_RUN_ID, finding the config only through CREWBOSS_CONFIG', async () => {
  const { cli, agentEnv, store, runId } = setup();
  const sent = await cli(['notify', '--kind', 'blocked', 'permission denied on deploy.sh'], { env: agentEnv });
  assert.equal(sent.code, 0, sent.err);
  assert.match(sent.out, /^sent \(event #\d+\)\n$/);
  await cli(['notify', 'plain note'], { env: agentEnv });
  const list = events(store, { runId });
  assert.deepEqual(list.map((e) => [e.direction, e.kind, e.message]), [
    ['out', 'blocked', 'permission denied on deploy.sh'],
    ['out', 'note', 'plain note'],
  ]);
  store.close();
});

test('notify and inbox leave a running launcher run untouched when its pid is invisible', async () => {
  const ws = makeWorkspace();
  const launcher = openStore(ws.root, { pid: 98765 });
  const runId = launcher.startRun({ kind: 'agent', name: 'dev' });
  launcher.close();
  const env = { CREWBOSS_RUN_ID: String(runId), CREWBOSS_CONFIG: ws.configPath };
  for (const argv of [['notify', 'still working'], ['inbox']]) {
    const stdout = sink();
    const stderr = sink();
    assert.equal(await main(argv, { env, stdout, stderr }), 0, stderr.text());
  }
  const observer = openStore(ws.root, { reap: false });
  assert.equal(observer.getRun(runId).status, 'running');
  assert.equal(observer.listRunEvents({ runId }).at(-1).message, 'still working');
  observer.close();
});

test('run preflight planned becomes true for any note event starting with PLAN, case-insensitively', () => {
  const { root } = makeWorkspace();
  const store = openStore(root);
  const id = store.startRun({ kind: 'agent', name: 'dev', preflightRequired: true });
  assert.deepEqual(store.getRun(id).preflight, { required: true, planned: false });
  store.deliver('run', id, { direction: 'out', kind: 'note', text: 'planning files' });
  assert.equal(store.getRun(id).preflight.planned, false);
  store.deliver('run', id, { direction: 'out', kind: 'note', text: 'pLaN: extend handler' });
  assert.equal(store.getRun(id).preflight.planned, true);
  assert.equal(store.listRuns()[0].preflight.planned, true);
  store.close();
});

test('notify and inbox fail with a clear message and code 1 without CREWBOSS_RUN_ID or --run', async () => {
  const { cli, configPath, store, runId } = setup();
  for (const argv of [['notify', 'hi'], ['inbox']]) {
    const result = await cli(argv, { env: { CREWBOSS_CONFIG: configPath } });
    assert.equal(result.code, 1);
    assert.match(result.err, /CREWBOSS_RUN_ID is not set.*--run <id>/);
  }
  // Even with no config at all the message is about the run, not the config.
  const noConfig = await cli(['inbox'], { env: {} });
  assert.equal(noConfig.code, 1);
  assert.match(noConfig.err, /CREWBOSS_RUN_ID is not set/);
  // --run works instead of the variable.
  const viaFlag = await cli(['notify', '--run', String(runId), 'hello'], { env: { CREWBOSS_CONFIG: configPath } });
  assert.equal(viaFlag.code, 0, viaFlag.err);
  assert.equal(events(store, { runId }).at(-1).message, 'hello');
  // Bad ids and unknown runs.
  assert.match((await cli(['inbox', '--run', 'abc'], { env: { CREWBOSS_CONFIG: configPath } })).err, /--run must be a positive integer/);
  const unknown = await cli(['inbox', '--run', '999'], { env: { CREWBOSS_CONFIG: configPath } });
  assert.equal(unknown.code, 1);
  assert.match(unknown.err, /run not found: 999/);
  store.close();
});

test('notify rejects kinds an agent cannot send and empty messages', async () => {
  const { cli, agentEnv, store } = setup();
  assert.equal((await cli(['notify', '--kind', 'finished', 'x'], { env: agentEnv })).code, 2);
  assert.equal((await cli(['notify', '--kind', 'reply', 'x'], { env: agentEnv })).code, 2);
  assert.equal((await cli(['notify', '  '], { env: agentEnv })).code, 2);
  assert.equal(events(store, {}).length, 0);
  store.close();
});

test('inbox prints unread in messages once, marks them read, and prints nothing when empty', async () => {
  const { cli, agentEnv, store, runId } = setup();
  const other = store.startRun({ kind: 'agent', name: 'dev' });
  const empty = await cli(['inbox'], { env: agentEnv });
  assert.deepEqual([empty.code, empty.out, empty.err], [0, '', '']);

  store.deliver('run', runId, { direction: 'in', kind: 'reply', text: 'use the staging DB' });
  store.deliver('run', runId, { direction: 'in', kind: 'reply', text: 'and skip the e2e' });
  store.deliver('run', other, { direction: 'in', kind: 'reply', text: 'for the other run' });
  store.deliver('run', runId, { direction: 'out', kind: 'note', text: 'my own note' });

  const first = await cli(['inbox'], { env: agentEnv });
  assert.equal(first.code, 0);
  assert.match(first.out, /^\[#\d+ \d\d:\d\d:\d\d\] use the staging DB\n\[#\d+ \d\d:\d\d:\d\d\] and skip the e2e\n$/);
  assert.ok(!first.out.includes('other run') && !first.out.includes('my own note'));
  const second = await cli(['inbox'], { env: agentEnv });
  assert.equal(second.out, '', 'read messages are not repeated');

  store.deliver('run', runId, { direction: 'in', kind: 'reply', text: 'one more' });
  const json = await cli(['inbox', '--json'], { env: agentEnv });
  const parsed = JSON.parse(json.out);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].message, 'one more');
  assert.ok(parsed[0].read_at);
  assert.equal((await cli(['inbox', '--json'], { env: agentEnv })).out.trim(), '[]');
  // The other run's message is still unread.
  assert.equal(JSON.parse((await cli(['inbox', '--json', '--run', String(other)], { env: agentEnv })).out).length, 1);
  store.close();
});

// ---- say ------------------------------------------------------------------------------

test('say sends a reply to a running run, which the agent then reads with inbox', async () => {
  const { cli, agentEnv, store, runId } = setup();
  const said = await cli(['say', String(runId), 'go ahead with option B'], { env: { CREWBOSS_CONFIG: agentEnv.CREWBOSS_CONFIG } });
  assert.equal(said.code, 0, said.err);
  assert.match(said.out, new RegExp(`^sent to run ${runId} \\(event #\\d+\\)\\n$`));
  const [event] = events(store, { runId });
  assert.deepEqual([event.direction, event.kind, event.read_at], ['in', 'reply', null]);
  assert.equal(event.origin, 'user');
  assert.deepEqual(store.listMemory({ scopes: ['persona:dev'] }).map(({ scope, text, author }) => ({ scope, text, author })), [
    { scope: 'persona:dev', text: 'A: go ahead with option B', author: 'say' },
  ]);
  assert.match((await cli(['inbox'], { env: agentEnv })).out, /go ahead with option B/);
  store.close();
});

test('say stores Q/A in persona scope for agent runs', async () => {
  const { cli, agentEnv, store, runId } = setup();
  store.deliver('run', runId, { direction: 'out', kind: 'note', text: 'progress' });
  store.deliver('run', runId, { direction: 'out', kind: 'question', text: 'Which branch?' });
  const result = await cli(['say', String(runId), 'main', '--json'], { env: { CREWBOSS_CONFIG: agentEnv.CREWBOSS_CONFIG } });
  const payload = JSON.parse(result.out);
  assert.equal(payload.remembered, true);
  assert.ok(payload.memory_id);
  assert.deepEqual(store.listMemory({ scopes: ['persona:dev'] }).map((note) => [note.text, note.author]), [['Q: Which branch? A: main', 'say']]);
  store.close();
});

test('say stores Q/A in task scope for recurring task runs', async () => {
  const ws = makeWorkspace();
  const config = loadConfig(ws.configPath);
  const store = openStore(ws.root);
  const member = store.createMember({ name: 'Auditor', role: 'dev' });
  const task = store.createTask({ title: 'Audit', goal: 'Audit repo', member_id: member.id, every_minutes: 60 });
  const runId = store.startRun({ kind: 'task', name: 'Audit', taskId: task.id, memberId: member.id });
  store.deliver('run', runId, { direction: 'out', kind: 'blocked', text: 'Need credentials' });
  const out = sink();
  await runEventsCommand(config, 'say', { run: String(runId), message: 'Use the test account' }, { store, stdout: out, stderr: sink() });
  assert.deepEqual(store.listMemory({ scopes: [`task:${task.id}`] }).map((note) => note.text), ['Q: Need credentials A: Use the test account']);
  store.close();
});

test('say --no-remember and memory.remember_answers false opt out', async () => {
  const { cli, agentEnv, store, runId } = setup();
  const env = { CREWBOSS_CONFIG: agentEnv.CREWBOSS_CONFIG };
  const noRemember = await cli(['say', String(runId), 'do not save', '--no-remember', '--json'], { env });
  assert.equal(JSON.parse(noRemember.out).remembered, false);
  const disabled = makeWorkspace({ memory: { remember_answers: false } });
  const disabledStore = openStore(disabled.root);
  const disabledRun = disabledStore.startRun({ kind: 'agent', name: 'dev' });
  const eventOutput = sink();
  await runEventsCommand(loadConfig(disabled.configPath), 'say', { run: String(disabledRun), message: 'no save' }, { store: disabledStore, stdout: eventOutput, stderr: sink() });
  assert.equal(disabledStore.listMemory().length, 0);
  assert.equal(store.listMemory().length, 0);
  const capped = makeWorkspace({ memory_max_bytes: 0 });
  const cappedStore = openStore(capped.root);
  const cappedRun = cappedStore.startRun({ kind: 'agent', name: 'dev' });
  const cappedOutput = sink();
  await runEventsCommand(loadConfig(capped.configPath), 'say', { run: String(cappedRun), message: 'disabled by cap' },
    { store: cappedStore, stdout: cappedOutput, stderr: sink() });
  assert.equal(cappedStore.listMemory().length, 0);
  cappedStore.close();
  disabledStore.close();
  store.close();
});

test('say memory storage failure does not fail the reply', async () => {
  const { config, store, runId } = setup();
  const addMemory = store.addMemory.bind(store);
  store.addMemory = () => { throw new Error('disk full'); };
  const stderr = sink();
  const stdout = sink();
  assert.equal(await runEventsCommand(config, 'say', { run: String(runId), message: 'continue' }, { store, stdout, stderr }), 0);
  assert.match(stderr.text(), /could not remember answer.*disk full/);
  assert.match(stdout.text(), /sent to run/);
  assert.equal(events(store, { runId, direction: 'in' }).length, 1);
  store.addMemory = addMemory;
  store.close();
});

test('memory appears in the next prompt of that persona', async () => {
  const { cli, agentEnv, store, runId, config } = setup();
  store.deliver('run', runId, { direction: 'out', kind: 'question', text: 'Which branch?' });
  await cli(['say', String(runId), 'main'], { env: { CREWBOSS_CONFIG: agentEnv.CREWBOSS_CONFIG } });
  const launch = fakeLaunch();
  await runAgent(config, 'dev', 'Next task', { launch, store, stdout: sink(), stderr: sink() });
  assert.match(launch.calls[0].prompt, /# Memory\n\n- \[persona:dev\] Q: Which branch\? A: main/);
  store.close();
});

test('say fails for a run that does not exist or has finished', async () => {
  const { cli, agentEnv, store, runId } = setup();
  const env = { CREWBOSS_CONFIG: agentEnv.CREWBOSS_CONFIG };
  const missing = await cli(['say', '4242', 'hi'], { env });
  assert.equal(missing.code, 1);
  assert.match(missing.err, /run not found: 4242/);
  store.finishRun(runId, { status: 'ok', exitCode: 0 });
  const done = await cli(['say', String(runId), 'hi'], { env });
  assert.equal(done.code, 1);
  assert.match(done.err, /already finished \(ok\)/);
  assert.equal(events(store, { direction: 'in' }).length, 0);
  assert.equal((await cli(['say', 'x', 'hi'], { env })).code, 2);
  store.close();
});

// ---- events ---------------------------------------------------------------------------

test('events lists out events as one short line each, with --since, --run, --all and --json', async () => {
  const { cli, agentEnv, store, runId } = setup();
  const second = store.startRun({ kind: 'agent', name: 'reviewer', workDir: '/work/api' });
  const a = store.deliver('run', runId, { direction: 'out', kind: 'blocked', text: 'cannot write\nto /etc' });
  store.deliver('run', runId, { direction: 'in', kind: 'reply', text: 'use /tmp' });
  const b = store.deliver('run', second, { direction: 'out', kind: 'question', text: 'which branch?' });
  const env = { CREWBOSS_CONFIG: agentEnv.CREWBOSS_CONFIG };

  const all = await cli(['events'], { env });
  assert.equal(all.code, 0, all.err);
  const lines = all.out.trimEnd().split('\n');
  assert.equal(lines.length, 2, 'only agent to launcher events by default');
  assert.match(lines[0], new RegExp(`^#${a.id} \\d\\d:\\d\\d:\\d\\d run ${runId} dev@shop blocked \\[system\\]: cannot write to /etc$`));
  assert.match(lines[1], new RegExp(`^#${b.id} \\d\\d:\\d\\d:\\d\\d run ${second} reviewer@api question \\[system\\]: which branch\\?$`));

  assert.equal((await cli(['events', '--since', String(a.id)], { env })).out.trimEnd().split('\n').length, 1);
  assert.equal((await cli(['events', '--run', String(second)], { env })).out.trimEnd().split('\n').length, 1);
  assert.equal((await cli(['events', '--all'], { env })).out.trimEnd().split('\n').length, 3);
  assert.equal((await cli(['events', '--run', String(second), '--since', String(b.id)], { env })).out, '');

  const json = (await cli(['events', '--json', '--all'], { env })).out.trimEnd().split('\n').map((l) => JSON.parse(l));
  assert.equal(json.length, 3);
  assert.deepEqual(json[0], {
    id: a.id, run_id: runId, at: a.at, direction: a.direction, kind: a.kind, message: a.text, read_at: a.read_at,
    origin: 'system',
    run_name: 'dev', repo: 'shop', notify: null, team: null,
  });
  assert.equal(json[2].repo, 'api');
  assert.equal((await cli(['events', '--limit', '1'], { env })).out.trimEnd().split('\n').length, 1);
  assert.equal((await cli(['events', '--since', 'x'], { env })).code, 2);
  store.close();
});

test('events filters by the calling session by default, with --session, --all-sessions and --run', async () => {
  const { cli, agentEnv, store } = setup();
  const mine = store.startRun({ kind: 'agent', name: 'dev', workDir: '/work/a', notify: 'uds:/tmp/mine.sock' });
  const theirs = store.startRun({ kind: 'agent', name: 'dev', workDir: '/work/b', notify: 'uds:/tmp/theirs.sock' });
  store.deliver('run', mine, { direction: 'out', kind: 'note', text: 'from mine' });
  store.deliver('run', theirs, { direction: 'out', kind: 'note', text: 'from theirs' });
  const base = { CREWBOSS_CONFIG: agentEnv.CREWBOSS_CONFIG };
  const inSession = { ...base, CLAUDE_CODE_MESSAGING_SOCKET: '/tmp/mine.sock' };
  const messages = async (argv, env) => (await cli(argv, { env })).out.trimEnd().split('\n').filter(Boolean).map((l) => l.split(': ').pop());

  assert.deepEqual(await messages(['events'], inSession), ['from mine']);
  assert.deepEqual(await messages(['events', '--all-sessions'], inSession), ['from theirs', 'from mine'].reverse());
  assert.deepEqual(await messages(['events', '--session', 'uds:/tmp/theirs.sock'], inSession), ['from theirs']);
  assert.deepEqual(await messages(['events', '--run', String(theirs)], inSession), ['from theirs']);
  assert.deepEqual(await messages(['events'], base), ['from mine', 'from theirs'], 'no session: no filter');
  assert.deepEqual(await messages(['events'], { ...inSession, CREWBOSS_RUN_ID: '1' }), ['from mine', 'from theirs'], 'inside an agent the socket is ignored');
  const json = JSON.parse((await cli(['events', '--json'], { env: inSession })).out.trimEnd());
  assert.equal(json.message, 'from mine');
  assert.equal(json.repo, 'a');

  const both = await cli(['events', '--session', 'uds:/x', '--all-sessions'], { env: inSession });
  assert.equal(both.code, 2);
  assert.match(both.err, /cannot be combined/);
  store.close();
});

test('events --follow starts from now, prints new events as they arrive and stops on its signal', async () => {
  const { config, store, runId } = setup();
  store.deliver('run', runId, { direction: 'out', kind: 'note', text: 'old news' });
  const stdout = sink();
  let stop;
  const stopped = new Promise((resolve) => { stop = resolve; });
  const running = runEventsCommand(config, 'events', { follow: true }, { stdout, stopped, pollMs: 5, env: {} });
  store.deliver('run', runId, { direction: 'out', kind: 'question', text: 'new news' });
  store.deliver('run', runId, { direction: 'in', kind: 'reply', text: 'not for the watcher' });
  await new Promise((resolve) => {
    const timer = setInterval(() => {
      if (stdout.text()) { clearInterval(timer); resolve(); }
    }, 5);
  });
  stop();
  assert.equal(await running, 0);
  assert.match(stdout.text(), /question \[system\]: new news\n$/);
  assert.ok(!stdout.text().includes('old news') && !stdout.text().includes('not for the watcher'));
  store.close();
});

test('CLI JSON events and follow identify a team launcher and leave session events unassigned', async () => {
  const { config, store, cli, agentEnv } = setup();
  const team = store.createTeam({ name: 'Alpha' });
  const notify = `team:${team.id}`;
  const launcher = fakeLaunch({ answer: 'Done.' });
  assert.equal(await runAgent(config, 'dev', 'Check the task', { notify, launch: launcher, stdout: sink(), stderr: sink() }), 0);
  const run = store.listRuns({ kind: 'agent' }).find((item) => item.notify === notify);
  assert.ok(run);
  const env = { CREWBOSS_CONFIG: agentEnv.CREWBOSS_CONFIG };
  const listed = (await cli(['events', '--json', '--run', String(run.id)], { env })).out.trim().split('\n').map(JSON.parse);
  assert.deepEqual(listed.map((event) => [event.notify, event.team]), [
    [notify, { id: team.id, name: team.name }], [notify, { id: team.id, name: team.name }],
  ]);
  const session = store.startRun({ kind: 'agent', name: 'dev', notify: 'uds:/tmp/test-session.sock' });
  store.deliver('run', session, { direction: 'out', kind: 'note', text: 'Session update' });
  const sessionEvent = JSON.parse((await cli(['events', '--json', '--run', String(session)], { env })).out);
  assert.equal(sessionEvent.notify, 'uds:/tmp/test-session.sock');
  assert.equal(sessionEvent.team, null);
  const stdout = sink();
  let stop;
  const stopped = new Promise((resolve) => { stop = resolve; });
  const following = runEventsCommand(config, 'events', { follow: true, json: true, since: store.lastRunEventId() },
    { stdout, stopped, pollMs: 5, env });
  store.deliver('run', run.id, { direction: 'out', kind: 'note', text: 'Follow update' });
  await new Promise((resolve) => {
    const timer = setInterval(() => { if (stdout.text()) { clearInterval(timer); resolve(); } }, 5);
  });
  stop();
  assert.equal(await following, 0);
  assert.deepEqual(JSON.parse(stdout.text()).team, { id: team.id, name: team.name });
  assert.equal(JSON.parse(stdout.text()).notify, notify);
  store.close();
});

/** Resolve with the first stdout line of a child process, or reject after `ms`. */
const firstLine = (child, ms = 15000) => new Promise((resolve, reject) => {
  let text = '';
  const timer = setTimeout(() => reject(new Error(`no output in ${ms} ms: ${text}`)), ms);
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    text += chunk;
    if (text.includes('\n')) { clearTimeout(timer); resolve(text); }
  });
});
const exited = (child) => new Promise((resolve) => { child.once('exit', (code, signal) => resolve({ code, signal })); });

test('events --follow in a real process prints a new event and exits 0 on SIGTERM and on SIGINT', async () => {
  for (const signal of ['SIGTERM', 'SIGINT']) {
    const { configPath, store, runId } = setup();
    // Without the session credentials: a Claude Code session's socket would filter these events out.
    const child = spawn(process.execPath, [BIN_PATH, '--config', configPath, 'events', '--follow', '--since', String(store.lastRunEventId())], {
      stdio: ['ignore', 'pipe', 'pipe'], env: withoutSessionCredentials(process.env),
    });
    const done = exited(child);
    store.deliver('run', runId, { direction: 'out', kind: 'blocked', text: `stuck ${signal}` });
    const line = await firstLine(child);
    assert.match(line, new RegExp(`dev@shop blocked \\[system\\]: stuck ${signal}\\n$`));
    child.kill(signal);
    assert.deepEqual(await done, { code: 0, signal: null });
    store.close();
  }
});

test('events --follow exits quietly with 0 when its stdout is closed (EPIPE)', async () => {
  const { configPath, store, runId } = setup();
  const child = spawn(process.execPath, [BIN_PATH, '--config', configPath, 'events', '--follow', '--since', '0'], {
    stdio: ['ignore', 'pipe', 'pipe'], env: withoutSessionCredentials(process.env),
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const done = exited(child);
  child.stdout.destroy();
  store.deliver('run', runId, { direction: 'out', kind: 'note', text: 'into the void' });
  const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
  const result = await done;
  clearTimeout(timer);
  assert.deepEqual(result, { code: 0, signal: null });
  assert.ok(!/EPIPE/.test(stderr), stderr);
  store.close();
});

test('formatEventLine drops the label a started message already carries', () => {
  const run = { id: 3, name: 'dev', work_dir: '/w/shop' };
  const line = formatEventLine({ id: 9, run_id: 3, kind: 'started', at: '2026-11-23T10:01:02+01:00', message: 'dev@shop: fix it' }, run);
  assert.equal(line, '#9 10:01:02 run 3 dev@shop started [system]: fix it');
});

// ---- Automatic events and the agent's environment ---------------------------------------

test('an agent run records started and finished, and puts its identity in the agent environment', async () => {
  const { config, root, configPath } = agentWorkspace();
  const launcher = fakeLaunch({ answer: 'Done.' });
  fs.mkdirSync(path.join(root, 'repos/shop'), { recursive: true });
  const code = await runAgent(config, 'dev', 'Fix the\nlogin page', { dir: 'repos/shop', launch: launcher, stdout: sink(), stderr: sink() });
  assert.equal(code, 0);
  const store = openStore(root);
  const [run] = store.listRuns();
  const list = events(store, { runId: run.id });
  assert.deepEqual(list.map((e) => [e.direction, e.kind]), [['out', 'started'], ['out', 'finished']]);
  assert.equal(list[0].message, 'dev@shop: Fix the login page');
  assert.match(list[1].message, /^ok, exit 0, \d+s, answer: .*answer\.md$/);
  assert.deepEqual(launcher.calls[0].opts.env, { CREWBOSS_RUN_ID: String(run.id), CREWBOSS_CONFIG: path.resolve(configPath) });
  store.close();
});

test('finished is recorded when the runner fails, throws or no candidate is left', async () => {
  const cases = [
    ['runner exits 3', { launch: fakeLaunch({ returncode: 3, duration: 100 }) }, /^error, exit 3, /],
    ['launch throws', { launch: fakeLaunch({ error: new Error('boom'), duration: 100 }) }, /^error, exit 1, /],
  ];
  for (const [name, options, expected] of cases) {
    const { config, root } = agentWorkspace();
    await runAgent(config, 'dev', 'Task', { ...options, stdout: sink(), stderr: sink() }).catch(() => {});
    const store = openStore(root);
    assert.deepEqual(events(store, {}).map((e) => e.kind), ['started', 'finished'], name);
    assert.match(events(store, {}).at(-1).message, expected, name);
    store.close();
  }
  // Every candidate paid: nothing starts, the run is skipped and only `finished` is told.
  const { config, root } = agentWorkspace();
  const paidOnly = { ...config, tiers: { ...config.tiers, medium: [{ tool: 'claude', model: 'opus', paid: true }] } };
  assert.equal(await runAgent(paidOnly, 'dev', 'Task', { launch: fakeLaunch(), stdout: sink(), stderr: sink() }), 1);
  const store = openStore(root);
  assert.deepEqual(events(store, {}).map((e) => e.kind), ['finished']);
  assert.match(events(store, {})[0].message, /^skipped, exit 1/);
  store.close();
});

test('a dry run launches nothing and records no events', async () => {
  const { config, root } = agentWorkspace();
  await runAgent(config, 'dev', 'Task', { dryRun: true, stdout: sink(), stderr: sink() });
  const store = openStore(root);
  assert.equal(events(store, {}).length, 0);
  store.close();
});

test('a recurring task records started and finished and runs its agent with the run identity', async () => {
  const ws = makeTaskWorkspace([RECURRING_TASK]);
  const config = loadConfig(ws.configPath);
  const store = openStore(ws.root);
  syncConfigTasks(store, config);
  const [task] = store.listTasks({ recurring: true, status: 'all' });
  const launcher = fakeLaunch({ answer: answerWith({ status: 'ok', summary: 'fine', findings: [] }) });
  const code = await runRecurringTask(config, task, {
    store, launch: launcher, which: () => '/bin/claude', collect: async () => '', stdout: sink(), stderr: sink(),
  });
  assert.equal(code, 0);
  const [run] = store.listRuns({ kind: 'task', taskId: task.id });
  const list = events(store, { runId: run.id });
  assert.deepEqual(list.map((e) => e.kind), ['started', 'finished']);
  assert.match(list[0].message, /^audit: read mode, project project-20$/);
  assert.match(list[1].message, /^ok, exit 0, .*answer\.md$/);
  assert.equal(launcher.calls[0].opts.env.CREWBOSS_RUN_ID, String(run.id));
  assert.match(launcher.calls[0].prompt, /# Communication/);
  store.close();
});

test('every runner passes the run identity to the agent process', async () => {
  for (const tool of ['claude', 'codex', 'agy', 'opencode']) {
    const spawnFn = fakeSpawn({ stdout: 'ok' });
    await launch({ tool, model: 'm' }, 'Prompt', tmpDir(), tmpDir(), {
      env: { CREWBOSS_RUN_ID: '12', CREWBOSS_CONFIG: '/ws/crewboss.json' }, spawn: spawnFn, which: () => `/bin/${tool}`,
    });
    const { env } = spawnFn.calls[0].opts;
    assert.equal(env.CREWBOSS_RUN_ID, '12', tool);
    assert.equal(env.CREWBOSS_CONFIG, '/ws/crewboss.json', tool);
    assert.equal(env.PATH, process.env.PATH, `${tool} keeps the rest of the environment`);
  }
});

// ---- Prompt section ---------------------------------------------------------------------

test('every runner gets the Communication section in its prompt', async () => {
  for (const model of ['claude:haiku', 'codex:gpt-sol', 'agy:flash', 'opencode:beam']) {
    const { config } = agentWorkspace();
    const launcher = fakeLaunch();
    await runAgent(config, 'dev', 'Do it', { model, launch: launcher, stdout: sink(), stderr: sink() });
    const { prompt } = launcher.calls[0];
    assert.match(prompt, /\n# Communication\n/, model);
    assert.match(prompt, /crewboss notify --kind blocked/, model);
    assert.match(prompt, /crewboss notify --kind question/, model);
    assert.match(prompt, /`crewboss inbox`/, model);
    assert.match(prompt, /always before you call the work finished/, model);
    assert.match(prompt, /Do not send routine progress/, model);
    assert.ok(!prompt.includes('SendMessage'), `${model}: no live session without --notify`);
    assert.ok(prompt.indexOf('# Communication') < prompt.lastIndexOf('# Task'), model);
  }
});

test('the section follows the language of the preamble', async () => {
  const { config } = agentWorkspace({ preamble: 'Eres un desarrollador del equipo. Responde siempre en español.' });
  const launcher = fakeLaunch();
  await runAgent(config, 'dev', 'Hazlo', { launch: launcher, stdout: sink(), stderr: sink() });
  assert.match(launcher.calls[0].prompt, /\n# Comunicación\n/);
  assert.match(launcher.calls[0].prompt, /crewboss inbox` imprime los mensajes/);
  assert.equal(detectLanguage(''), 'en');
  assert.equal(detectLanguage('You are a careful developer.'), 'en');
  assert.equal(detectLanguage('Trabaja en la rama de cada repo'), 'es');
});

test('--notify (or CREWBOSS_NOTIFY) adds SendMessage to the prompt and allowed tools of claude only', async () => {
  const { config, configPath } = agentWorkspace();

  const withSession = fakeLaunch();
  await runAgent(config, 'dev', 'Do it', { model: 'claude:haiku', notify: 'workspace-fd', launch: withSession, stdout: sink(), stderr: sink() });
  assert.match(withSession.calls[0].prompt, /SendMessage.*"workspace-fd"/);
  assert.equal(withSession.calls[0].opts.notify, 'workspace-fd');

  const other = fakeLaunch();
  await runAgent(config, 'dev', 'Do it', { model: 'codex:gpt-sol', notify: 'workspace-fd', launch: other, stdout: sink(), stderr: sink() });
  assert.ok(!other.calls[0].prompt.includes('SendMessage'));

  // Through the CLI: the flag, and the environment variable.
  for (const [argv, env] of [[['--notify', 'sess-a'], {}], [[], { CREWBOSS_NOTIFY: 'sess-a' }]]) {
    const launcher = fakeLaunch();
    const code = await main(['--config', configPath, 'agent', 'dev', 'Do it', '--model', 'claude:haiku', ...argv], {
      env, launch: launcher, stdout: sink(), stderr: sink(),
    });
    assert.equal(code, 0);
    assert.equal(launcher.calls[0].opts.notify, 'sess-a');
    assert.match(launcher.calls[0].prompt, /"sess-a"/);
  }
});

// ---- Permissions ------------------------------------------------------------------------

test('claude always gets the two channel commands in --allowedTools, without duplicates', () => {
  const claude = { tool: 'claude', model: 'sonnet' };
  const allowed = (opts) => {
    const cmd = buildCommand(claude, 'P', { mode: 'write', ...opts });
    return cmd[cmd.indexOf('--allowedTools') + 1].split(',');
  };
  assert.deepEqual(allowed({}), COMM);
  assert.deepEqual(allowed({ allowedTools: ['Read', COMM[0]] }), ['Read', ...COMM]);
  assert.deepEqual(allowed({ notify: 'sess' }), [...COMM, 'SendMessage', 'ListAgents']);
  assert.deepEqual(allowed({ allowedTools: ['SendMessage'], notify: 'sess' }), ['SendMessage', ...COMM, 'ListAgents']);
  assert.ok(!allowed({}).includes('SendMessage'));
  assert.deepEqual(claudeAllowedTools(['A'], {}), ['A', ...COMM]);
  // The other runners take no tool lists at all.
  for (const tool of ['codex', 'agy', 'opencode']) {
    const cmd = buildCommand({ tool, model: 'm' }, 'P', { mode: 'write', runDir: '/r', workDir: '/w', notify: 'sess' });
    assert.ok(!cmd.some((arg) => /allowedTools|crewboss notify/.test(arg)), tool);
  }
});

test('a persona that forbids notify or inbox is a clear configuration error for claude', async () => {
  for (const forbidden of COMM) {
    const { config, root } = agentWorkspace();
    fs.writeFileSync(path.join(root, 'agents/strict.md'), `---\nname: strict\nsize: medium\ndisallowed_tools: ["${forbidden}"]\n---\nBody\n`);
    const launcher = fakeLaunch();
    await assert.rejects(runAgent(config, 'strict', 'Task', { launch: launcher, stdout: sink(), stderr: sink() }),
      (err) => err instanceof ConfigError && err.message.includes(forbidden) && /persona 'strict' disallowed_tools forbids/.test(err.message));
    assert.equal(launcher.calls.length, 0);
    await assert.rejects(runAgent(config, 'strict', 'Task', { dryRun: true, stdout: sink(), stderr: sink() }), /forbids/);
    // A runner without tool lists is not affected.
    assert.equal(await runAgent(config, 'strict', 'Task', { model: 'codex:gpt-sol', launch: fakeLaunch(), stdout: sink(), stderr: sink() }), 0);
  }
  assert.throws(() => buildCommand({ tool: 'claude', model: 'm' }, 'P', { mode: 'read', disallowedTools: [COMM[1]] }), /forbids Bash\(crewboss inbox:\*\)/);
});

test('a recurring task that forbids the commands reports an error instead of launching', async () => {
  const taskCfg = { ...RECURRING_TASK, disallowed_tools: [COMM[0]] };
  const ws = makeTaskWorkspace([taskCfg]);
  const config = loadConfig(ws.configPath);
  const store = openStore(ws.root);
  syncConfigTasks(store, config);
  const [task] = store.listTasks({ recurring: true, status: 'all' });
  const launcher = fakeLaunch();
  const code = await runRecurringTask(config, task, {
    store, launch: launcher, which: () => '/bin/claude', collect: async () => '', stdout: sink(), stderr: sink(),
  });
  assert.equal(code, 1);
  assert.equal(launcher.calls.length, 0);
  assert.match(store.listReports()[0].summary, /forbids Bash\(crewboss notify:\*\)/);
  store.close();
});

test('runners that cannot run the commands say so in agent.log', async () => {
  const noteFor = async (tool, mode) => {
    const runDir = tmpDir();
    await launch({ tool, model: 'm' }, 'P', runDir, tmpDir(), { mode, spawn: fakeSpawn({ stdout: 'ok' }), which: () => `/bin/${tool}` });
    return fs.readFileSync(path.join(runDir, 'agent.log'), 'utf8');
  };
  assert.match(await noteFor('codex', 'read'), /codex read-only sandbox blocks `crewboss notify`/);
  assert.doesNotMatch(await noteFor('codex', 'write'), /workspace-write sandbox may block/);
  assert.match(await noteFor('agy', 'read'), /agy read-mode sandbox may block/);
  assert.match(await noteFor('opencode', 'read'), /opencode plan agent may deny/);
  assert.ok(!/crewboss notify/.test(await noteFor('agy', 'write')));
  assert.ok(!/crewboss notify/.test(await noteFor('opencode', 'write')));
  assert.ok(!/crewboss notify/.test(await noteFor('claude', 'read')));

  const runDir = tmpDir();
  await launch({ tool: 'claude', model: 'm' }, 'P', runDir, tmpDir(), {
    mode: 'write', disallowedTools: ['Bash'], spawn: fakeSpawn({ stdout: 'ok' }), which: () => '/bin/claude',
  });
  assert.match(fs.readFileSync(path.join(runDir, 'agent.log'), 'utf8'), /forbids Bash, so this agent cannot run `crewboss notify`/);
});

test('communicationSection names the live session only for claude', () => {
  assert.ok(communicationSection('', { notify: 's', claude: true }).includes('"s"'));
  assert.ok(!communicationSection('', { notify: 's', claude: false }).includes('SendMessage'));
  assert.ok(!communicationSection('', { claude: true }).includes('SendMessage'));
});

// ---- Web API ----------------------------------------------------------------------------

const TOKEN = 'events-token';

function request(srv, method, pathname, { headers = {}, body, auth = true, contentType = 'application/json' } = {}) {
  return new Promise((resolve, reject) => {
    const h = { Host: `127.0.0.1:${srv.port}`, ...headers };
    if (auth) h.Authorization = `Bearer ${srv.token}`;
    let payload;
    if (body !== undefined) {
      payload = typeof body === 'string' ? body : JSON.stringify(body);
      if (contentType) h['Content-Type'] = contentType;
      h['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request({ host: '127.0.0.1', port: srv.port, method, path: pathname, headers: h }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => {
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          // not JSON
        }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

async function serve(t, options = {}) {
  const ws = makeTaskWorkspace([RECURRING_TASK]);
  const config = loadConfig(ws.configPath);
  const srv = await startServer(config, { port: 0, token: TOKEN, stderr: sink(), spawnTask: () => 1, ...options });
  t.after(() => srv.close());
  const store = openStore(ws.root);
  t.after(() => store.close());
  const logDir = path.join(config.logsDir, 'agents', 'dev', '20260101-0000');
  fs.mkdirSync(logDir, { recursive: true });
  const runId = store.startRun({ kind: 'agent', name: 'dev', logDir, workDir: path.join(ws.root, 'repos', 'shop') });
  return { ...ws, srv, store, runId };
}

test('GET /api/events lists events with run name and repo, filtered by since, run and direction', async (t) => {
  const { srv, store, runId } = await serve(t);
  const other = store.startRun({ kind: 'agent', name: 'reviewer' });
  const first = store.deliver('run', runId, { direction: 'out', kind: 'question', text: 'which DB?' });
  store.deliver('run', runId, { direction: 'in', kind: 'reply', text: 'staging' });
  store.deliver('run', other, { direction: 'out', kind: 'note', text: '<img src=x onerror=alert(1)>' });

  const all = (await request(srv, 'GET', '/api/events')).json;
  assert.equal(all.length, 3);
  assert.deepEqual([all[0].run_name, all[0].repo, all[0].kind], ['dev', 'shop', 'question']);
  assert.equal(all[2].repo, null);
  assert.equal(all[2].message, '<img src=x onerror=alert(1)>', 'text is returned verbatim; the UI inserts it as text');
  assert.equal((await request(srv, 'GET', `/api/events?since=${first.id}`)).json.length, 2);
  assert.equal((await request(srv, 'GET', `/api/events?run=${other}`)).json.length, 1);
  assert.equal((await request(srv, 'GET', '/api/events?direction=in')).json.length, 1);
  assert.equal((await request(srv, 'GET', '/api/events?limit=1')).json.length, 1);
  for (const bad of ['since=x', 'run=0', 'direction=up', 'limit=0']) {
    assert.equal((await request(srv, 'GET', `/api/events?${bad}`)).status, 400, bad);
  }
  assert.equal((await request(srv, 'GET', '/api/events', { auth: false })).status, 200, 'loopback does not require a token');
  assert.equal((await request(srv, 'GET', '/api/events', { auth: false, headers: { Origin: 'http://evil.example' } })).status, 403, 'foreign Origin is still rejected');
});

test('API events identify a team launcher and leave session events unassigned', () => {
  const ws = makeWorkspace();
  const config = loadConfig(ws.configPath);
  const store = openStore(ws.root);
  const team = store.createTeam({ name: 'Alpha' });
  const notify = `team:${team.id}`;
  const teamRun = store.startRun({ kind: 'agent', name: 'dev', notify });
  const sessionRun = store.startRun({ kind: 'agent', name: 'dev', notify: 'uds:/tmp/test-session.sock' });
  store.deliver('run', teamRun, { direction: 'out', kind: 'note', text: 'Team update' });
  store.deliver('run', sessionRun, { direction: 'out', kind: 'note', text: 'Session update' });
  const routes = makeRoutes({ config, store });
  const route = routes.find(([method, pattern]) => method === 'GET' && pattern.test('/api/events'));
  const rows = route[2]([], new URLSearchParams(), {}, {});
  assert.deepEqual(rows.map(({ notify: address, team: owner }) => [address, owner]), [
    [notify, { id: team.id, name: team.name }], ['uds:/tmp/test-session.sock', null],
  ]);
  store.close();
});

test('GET /api/runs/<id> includes the events of the run, both directions', async (t) => {
  const { srv, store, runId } = await serve(t);
  store.deliver('run', runId, { direction: 'out', kind: 'started', text: 'dev@shop: task' });
  store.deliver('run', runId, { direction: 'in', kind: 'reply', text: 'hello' });
  const detail = (await request(srv, 'GET', `/api/runs/${runId}`)).json;
  assert.deepEqual(detail.events.map((e) => [e.direction, e.kind, e.message]), [['out', 'started', 'dev@shop: task'], ['in', 'reply', 'hello']]);
});

test('POST /api/runs/<id>/messages sends a reply that the agent reads with inbox', async (t) => {
  const { srv, store, runId, configPath } = await serve(t);
  const sent = await request(srv, 'POST', `/api/runs/${runId}/messages`, { body: { message: '  use staging  ' } });
  assert.equal(sent.status, 201);
  assert.deepEqual([sent.json.direction, sent.json.kind, sent.json.message, sent.json.run_name], ['in', 'reply', 'use staging', 'dev']);
  const out = sink();
  assert.equal(await main(['inbox'], { env: { CREWBOSS_RUN_ID: String(runId), CREWBOSS_CONFIG: configPath }, stdout: out, stderr: sink() }), 0);
  assert.match(out.text(), /use staging/);
  assert.notEqual(store.listRunEvents({ direction: 'in' })[0].read_at, null);
});

test('POST /api/runs/<id>/messages validates the run and the message', async (t) => {
  const { srv, store, runId } = await serve(t);
  const post = (id, body) => request(srv, 'POST', `/api/runs/${id}/messages`, { body });
  assert.equal((await post(9999, { message: 'x' })).status, 404);
  assert.equal((await post(runId, {})).status, 400);
  assert.equal((await post(runId, { message: '   ' })).status, 400);
  assert.equal((await post(runId, { message: 5 })).status, 400);
  assert.equal((await post(runId, { message: 'x'.repeat(10001) })).status, 400);
  store.finishRun(runId, { status: 'ok', exitCode: 0 });
  const done = await post(runId, { message: 'too late' });
  assert.equal(done.status, 409);
  assert.match(done.json.error, /already finished/);
  assert.equal(store.listRunEvents({ direction: 'in' }).length, 0);
});

test('the new write endpoint has the same access control as the rest of the API', async (t) => {
  const { srv, store, runId } = await serve(t, { publicUrl: 'http://api.example.test:4317' });
  const url = `/api/runs/${runId}/messages`;
  const body = { message: 'hi' };
  const exposed = { Host: 'api.example.test:4317' };
  assert.equal((await request(srv, 'POST', url, { body, auth: false, headers: exposed })).status, 401, 'no token');
  assert.equal((await request(srv, 'POST', url, { body, headers: { ...exposed, Authorization: 'Bearer nope' }, auth: false })).status, 401, 'wrong token');
  assert.equal((await request(srv, 'POST', url, { body, headers: { ...exposed, Origin: 'http://evil.example' } })).status, 403, 'foreign Origin (CSRF)');
  assert.equal((await request(srv, 'POST', url, { body, headers: { Host: 'evil.example' } })).status, 403, 'foreign Host (DNS rebinding)');
  assert.equal((await request(srv, 'POST', url, { body: 'message=hi', headers: exposed, contentType: 'application/x-www-form-urlencoded' })).status, 415, 'form post');
  assert.equal((await request(srv, 'POST', url, { body: 'message=hi', headers: exposed, contentType: 'text/plain' })).status, 415, 'text/plain');
  assert.equal((await request(srv, 'POST', url, { body: '[1]', headers: exposed })).status, 400, 'not an object');
  assert.equal((await request(srv, 'PUT', url, { body, headers: exposed })).status, 405);
  assert.equal(store.listRunEvents({ direction: 'in' }).length, 0, 'nothing got through');
  // A same-origin request still works.
  assert.equal((await request(srv, 'POST', url, { body, headers: { ...exposed, Origin: 'http://api.example.test:4317' } })).status, 201);
  assert.equal((await request(srv, 'GET', '/api/events', { headers: { ...exposed, Origin: 'http://evil.example' } })).status, 403);
});
