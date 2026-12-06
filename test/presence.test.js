import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';

import { runAgent } from '../src/agent.js';
import { main } from '../src/cli.js';
import { loadConfig } from '../src/config.js';
import {
  BUSY_TTL_MS, IDLE_TTL_MS, LOG_NAME, isPresent, livePresence, parseHookInput, readStdin, sessionFromHook,
} from '../src/presence.js';
import { startServer } from '../src/server.js';
import { MIGRATIONS, Store, openStore, storePath } from '../src/store.js';
import { BIN_PATH } from '../src/units.js';
import {
  answerWith, fakeLaunch, makeWorkspace, sink, tmpDir,
} from './helpers.js';

const MIN = 60_000;

/** An input stream with `text` already written and closed (nothing written: empty stdin). */
function inputOf(text = '') {
  const input = new PassThrough();
  input.end(text);
  return input;
}

/** A workspace and `cli(argv, {env, stdin})`, which runs crewboss against its store without a real process. */
function setup() {
  const ws = makeWorkspace();
  const store = openStore(ws.root);
  const cli = async (argv, { env = {}, stdin = '', cwd = ws.root } = {}) => {
    const stdout = sink();
    const stderr = sink();
    const text = typeof stdin === 'string' ? stdin : JSON.stringify(stdin);
    const code = await main(['--config', ws.configPath, ...argv], { env, cwd, stdin: inputOf(text), stdout, stderr, store });
    return { code, out: stdout.text(), err: stderr.text() };
  };
  const logFile = path.join(ws.root, 'logs/crewboss', LOG_NAME);
  return { ...ws, store, cli, logFile };
}

const rows = (store) => store.listPresence();

// ---- Migration ------------------------------------------------------------------------

test('migration 6 adds presence and runs.notify, and upgrades a version 5 database without touching its runs', () => {
  const root = tmpDir();
  const v5 = new Store(storePath(root), { migrations: MIGRATIONS.slice(0, 5) });
  v5.startRun({ kind: 'agent', name: 'dev' });
  assert.equal(v5.version, 5);
  v5.close();
  const store = openStore(root);
  assert.equal(store.version, MIGRATIONS.at(-1).version);
  assert.equal(store.listRuns().length, 1);
  assert.equal(store.listRuns()[0].notify, null);
  const columns = store.db.prepare('PRAGMA table_info(presence)').all().map((c) => c.name);
  assert.deepEqual(columns, ['session', 'state', 'cwd', 'updated_at', 'started_at', 'label']);
  assert.throws(() => store.setPresence('s', { state: 'asleep' }), /invalid presence state/);
  const id = store.startRun({ kind: 'agent', name: 'dev', notify: 'workspace-fd' });
  assert.equal(store.getRun(id).notify, 'workspace-fd');
  store.close();
});

// ---- crewboss presence -------------------------------------------------------------------

test('presence busy, idle and gone with --session: a row per session, started_at kept, gone deletes it', async () => {
  const ws = setup();
  const { cli, store } = ws;
  let result = await cli(['presence', 'busy', '--session', 'workspace-fd', '--cwd', '/work/space']);
  assert.deepEqual([result.code, result.out, result.err], [0, '', '']);
  const [first] = rows(store);
  assert.deepEqual([first.session, first.state, first.cwd], ['workspace-fd', 'busy', '/work/space']);
  result = await cli(['presence', 'idle', '--session', 'workspace-fd']);
  assert.deepEqual([result.code, result.out, result.err], [0, '', '']);
  assert.equal(rows(store).length, 1);
  assert.equal(rows(store)[0].state, 'idle');
  assert.equal(rows(store)[0].started_at, first.started_at);
  assert.equal(rows(store)[0].cwd, ws.root); // no --cwd and no hook JSON: the directory the hook runs in
  await cli(['presence', 'busy', '--session', 'other']);
  assert.equal(rows(store).length, 2);
  result = await cli(['presence', 'gone', '--session', 'workspace-fd']);
  assert.equal(result.code, 0);
  assert.deepEqual(rows(store).map((r) => r.session), ['other']);
  assert.equal((await cli(['presence', 'gone', '--session', 'never-there'])).code, 0);
});

test('presence without --session reads the hook JSON on stdin: claude-<first 8 of session_id>, cwd from the hook', async () => {
  const { cli, store } = setup();
  const hook = { session_id: '3f2a9c1d-7b0e-4c55-9a11-0123456789ab', cwd: '/Users/p/Workspace', hook_event_name: 'UserPromptSubmit' };
  const result = await cli(['presence', 'busy'], { stdin: hook });
  assert.deepEqual([result.code, result.out, result.err], [0, '', '']);
  const [row] = rows(store);
  assert.deepEqual([row.session, row.state, row.cwd], ['claude-3f2a9c1d', 'busy', '/Users/p/Workspace']);
  await cli(['presence', 'gone'], { stdin: { ...hook, hook_event_name: 'SessionEnd' } });
  assert.deepEqual(rows(store), []);
});

test('presence: --session wins over the stdin JSON and stdin is not even read', async () => {
  const { cli, store, configPath } = setup();
  const stdin = new PassThrough(); // never ends: reading it would wait for the timeout
  const code = await main(['--config', configPath, 'presence', 'idle', '--session', 'named'], {
    env: {}, cwd: tmpDir(), stdin, stdout: sink(), stderr: sink(), store,
  });
  assert.equal(code, 0);
  assert.deepEqual(rows(store).map((r) => r.session), ['named']);
  await cli(['presence', 'busy', '--session', 'from-flag'], { stdin: { session_id: 'zzzzzzzzzz' } });
  assert.deepEqual(rows(store).map((r) => r.session).sort(), ['from-flag', 'named']);
});

test('presence does nothing inside a crewboss agent (CREWBOSS_RUN_ID): agents are Claude sessions but not CEOs', async () => {
  const { cli, store } = setup();
  const result = await cli(['presence', 'busy', '--session', 'x'], { env: { CREWBOSS_RUN_ID: '7' } });
  assert.deepEqual([result.code, result.out, result.err], [0, '', '']);
  assert.deepEqual(rows(store), []);
  await cli(['presence', 'busy'], { env: { CREWBOSS_RUN_ID: '7' }, stdin: { session_id: 'abcdefghijkl' } });
  assert.deepEqual(rows(store), []);
});

test('presence always exits 0 and stays silent on errors, which go to the log', async () => {
  const { cli, store, logFile } = setup();
  // No session anywhere.
  let result = await cli(['presence', 'busy'], { stdin: '' });
  assert.deepEqual([result.code, result.out, result.err], [0, '', '']);
  assert.match(fs.readFileSync(logFile, 'utf8'), /presence busy: no session/);
  // Garbage on stdin.
  result = await cli(['presence', 'idle'], { stdin: 'not json at all {' });
  assert.deepEqual([result.code, result.out, result.err], [0, '', '']);
  // An invalid session name.
  result = await cli(['presence', 'busy', '--session', 'has space']);
  assert.deepEqual([result.code, result.out, result.err], [0, '', '']);
  assert.match(fs.readFileSync(logFile, 'utf8'), /invalid session name/);
  assert.deepEqual(rows(store), []);
  // A bad action and a bad option.
  for (const argv of [['presence', 'sleep', '--session', 'a'], ['presence', '--session', 'a'], ['presence', 'busy', '--nope']]) {
    result = await cli(argv);
    assert.deepEqual([result.code, result.out, result.err], [0, '', ''], argv.join(' '));
  }
  // A missing configuration: still 0, and the error goes to the temporary log, not to the terminal.
  const stdout = sink();
  const stderr = sink();
  const code = await main(['--config', path.join(tmpDir(), 'missing.json'), 'presence', 'busy', '--session', 'a'], {
    env: {}, cwd: tmpDir(), stdin: inputOf(), stdout, stderr,
  });
  assert.deepEqual([code, stdout.text(), stderr.text()], [0, '', '']);
});

test('presence survives a database that fails: exit 0, logged', async () => {
  const { cli, store, logFile } = setup();
  store.close(); // every call on it now throws
  const result = await cli(['presence', 'busy', '--session', 'a']);
  assert.deepEqual([result.code, result.out, result.err], [0, '', '']);
  assert.ok(fs.readFileSync(logFile, 'utf8').length > 0);
});

test('sessionFromHook, parseHookInput and readStdin', async () => {
  assert.equal(sessionFromHook({ session_id: 'abcdef12-3456' }), 'claude-abcdef12');
  assert.equal(sessionFromHook({ session_id: 'ab/../cd' }), 'claude-abcd');
  assert.equal(sessionFromHook({}), null);
  assert.equal(sessionFromHook(null), null);
  assert.deepEqual(parseHookInput('{"cwd":"/x"}'), { cwd: '/x' });
  assert.deepEqual(parseHookInput('[1]'), {});
  assert.deepEqual(parseHookInput(''), {});
  assert.equal(await readStdin({ isTTY: true }), '');
  assert.equal(await readStdin(inputOf('{"a":1}')), '{"a":1}');
  assert.equal(await readStdin(new PassThrough(), 20), ''); // a stream that never ends gives up
});

test('bin/crewboss.js presence in a real process: exit 0, nothing on stdout or stderr, the row is stored; fast enough for a hook', () => {
  const { configPath, root } = setup();
  const env = { PATH: process.env.PATH, HOME: process.env.HOME }; // no CREWBOSS_RUN_ID, whatever runs the tests
  const started = Date.now();
  const hook = spawnSync(process.execPath, [BIN_PATH, '--config', configPath, 'presence', 'busy'], {
    env, encoding: 'utf8', input: JSON.stringify({ session_id: 'feedface-0000', cwd: '/real/cwd' }),
  });
  assert.deepEqual([hook.status, hook.stdout, hook.stderr], [0, '', '']);
  assert.ok(Date.now() - started < 5000);
  const broken = spawnSync(process.execPath, [BIN_PATH, '--config', configPath, 'presence', 'nonsense'], { env, encoding: 'utf8' });
  assert.deepEqual([broken.status, broken.stdout, broken.stderr], [0, '', '']);
  const store = openStore(root);
  assert.deepEqual(store.listPresence().map((r) => [r.session, r.state, r.cwd]), [['claude-feedface', 'busy', '/real/cwd']]);
  store.close();
});

// ---- Expiry -----------------------------------------------------------------------------

test('a presence not updated for 15 minutes (idle) or 60 minutes (busy) is gone; a new call starts it over', () => {
  assert.equal(IDLE_TTL_MS, 15 * MIN);
  assert.equal(BUSY_TTL_MS, 60 * MIN);
  const now = Date.now();
  const at = (state, ms) => ({ state, updated_at: new Date(now - ms).toISOString() });
  assert.equal(isPresent(at('idle', 14 * MIN), now), true);
  assert.equal(isPresent(at('idle', 16 * MIN), now), false);
  assert.equal(isPresent(at('busy', 59 * MIN), now), true);
  assert.equal(isPresent(at('busy', 61 * MIN), now), false);
  assert.equal(isPresent({ state: 'busy', updated_at: 'garbage' }, now), false);

  const store = openStore(tmpDir());
  store.setPresence('old-idle', { state: 'idle' });
  store.setPresence('old-busy', { state: 'busy' });
  store.setPresence('fresh', { state: 'idle' });
  assert.deepEqual(livePresence(store, now + 20 * MIN).map((r) => r.session), ['old-busy']);
  assert.deepEqual(livePresence(store, now + 70 * MIN).map((r) => r.session), []);
  assert.deepEqual(livePresence(store, now).map((r) => r.session).sort(), ['fresh', 'old-busy', 'old-idle']);

  // An expired row starts over: started_at is renewed.
  const old = '2020-01-01T00:00:00+00:00';
  store.db.prepare('UPDATE presence SET started_at = ?, updated_at = ? WHERE session = ?').run(old, old, 'old-idle');
  store.setPresence('old-idle', { state: 'busy', expired: (row) => !isPresent(row, now) });
  assert.notEqual(store.listPresence().find((r) => r.session === 'old-idle').started_at, old);
  store.close();
});

// ---- Runs launched with --notify --------------------------------------------------------

function workspaceWithConfig() {
  const ws = makeWorkspace();
  return { ...ws, config: loadConfig(ws.configPath), store: openStore(ws.root) };
}

test('crewboss agent --notify records the session on the run (runs.notify)', async () => {
  const { config, store } = workspaceWithConfig();
  const launch = fakeLaunch({ answer: answerWith('done') });
  await runAgent(config, 'dev', 'do it', { launch, notify: 'workspace-fd', store, stdout: sink(), stderr: sink() });
  await runAgent(config, 'dev', 'again', { launch, notify: null, store, stdout: sink(), stderr: sink() });
  assert.deepEqual(store.listRuns().map((r) => r.notify), [null, 'workspace-fd']);
});

// ---- API --------------------------------------------------------------------------------

function get(srv, pathname, { token = srv.token, host = `127.0.0.1:${srv.port}` } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { Host: host };
    if (token) headers.Authorization = `Bearer ${token}`;
    http.get({ host: '127.0.0.1', port: srv.port, path: pathname, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, json: text ? JSON.parse(text) : null }));
    }).on('error', reject);
  });
}

test('GET /api/presence: live presences with the running agents that have them as notify and their events', async (t) => {
  const { config, store, root } = workspaceWithConfig();
  const srv = await startServer(config, { port: 0, token: 'tok', stderr: sink(), store });
  t.after(() => srv.close());
  assert.deepEqual((await get(srv, '/api/presence')).json, []);

  store.setPresence('workspace-fd', { state: 'busy', cwd: '/w' });
  store.setPresence('lonely', { state: 'idle' });
  store.setPresence('stale', { state: 'idle' });
  store.db.prepare("UPDATE presence SET updated_at = '2020-01-01T00:00:00+00:00' WHERE session = 'stale'").run();
  const mine = store.startRun({ kind: 'agent', name: 'dev', workDir: path.join(root, 'repos/shop'), notify: 'workspace-fd' });
  const mine2 = store.startRun({ kind: 'agent', name: 'dev', notify: 'workspace-fd' });
  const finished = store.startRun({ kind: 'agent', name: 'dev', notify: 'workspace-fd' });
  store.finishRun(finished, { status: 'ok', exitCode: 0 });
  const other = store.startRun({ kind: 'agent', name: 'dev', notify: 'somebody-else' });
  const dry = store.startRun({ kind: 'agent', name: 'dev', dryRun: true, notify: 'workspace-fd' });
  store.deliver('run', mine, { direction: 'out', kind: 'started', text: 'dev@shop: task' });
  store.deliver('run', mine, { direction: 'in', kind: 'reply', text: 'goes to the agent: not shown' });
  store.deliver('run', other, { direction: 'out', kind: 'note', text: 'not mine' });
  store.deliver('run', finished, { direction: 'out', kind: 'finished', text: 'ok' });

  const { status, json } = await get(srv, '/api/presence');
  assert.equal(status, 200);
  assert.deepEqual(json.map((p) => p.session).sort(), ['lonely', 'workspace-fd']); // 'stale' expired
  const ceo = json.find((p) => p.session === 'workspace-fd');
  const lonely = json.find((p) => p.session === 'lonely');
  assert.deepEqual([ceo.state, ceo.cwd, ceo.agent_count], ['busy', '/w', 2]);
  assert.deepEqual(ceo.agents.map((a) => a.id).sort(), [mine, mine2].sort());
  assert.equal(ceo.agents.find((a) => a.id === mine).repo, 'shop');
  assert.ok(!ceo.agents.some((a) => a.id === dry || a.id === finished));
  assert.deepEqual(ceo.events.map((e) => e.message), ['dev@shop: task', 'ok']);
  assert.deepEqual([lonely.agent_count, lonely.agents, lonely.events], [0, [], []]);
  assert.ok(ceo.started_at && ceo.updated_at);

  store.removePresence('workspace-fd');
  assert.deepEqual((await get(srv, '/api/presence')).json.map((p) => p.session), ['lonely']);
});

test('GET /api/presence needs the token like the rest of the API', async (t) => {
  const { config, store } = workspaceWithConfig();
  const srv = await startServer(config, { port: 0, token: 'tok', publicUrl: 'http://api.example.test:4317', stderr: sink(), store });
  t.after(() => srv.close());
  assert.equal((await get(srv, '/api/presence', { token: null, host: 'api.example.test:4317' })).status, 401);
});
