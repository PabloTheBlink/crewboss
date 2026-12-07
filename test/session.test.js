import assert from 'node:assert/strict';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';

import { runAgent } from '../src/agent.js';
import { main } from '../src/cli.js';
import { loadConfig } from '../src/config.js';
import { identitySuffix, presenceLabel } from '../src/presence.js';
import { launch } from '../src/runners/index.js';
import { startServer } from '../src/server.js';
import {
  MESSAGING_SOCKET_ENV, MESSAGING_TOKEN_ENV, resolveNotify, sessionFromEnv, withoutSessionCredentials,
} from '../src/session.js';
import { MIGRATIONS, Store, openStore, storePath } from '../src/store.js';
import {
  answerWith, fakeLaunch, fakeSpawn, makeWorkspace, sink, tmpDir,
} from './helpers.js';

const SOCKET = '/tmp/cc-socks/61164.sock';
const UDS = `uds:${SOCKET}`;

function inputOf(text = '') {
  const input = new PassThrough();
  input.end(text);
  return input;
}

/** A workspace and `cli(argv, {env, stdin, cwd})` against its store, without a real process. */
function setup() {
  const ws = makeWorkspace();
  const store = openStore(ws.root);
  const cli = async (argv, { env = {}, stdin = '', cwd = ws.root } = {}) => {
    const stdout = sink();
    const stderr = sink();
    const code = await main(['--config', ws.configPath, ...argv], { env, cwd, stdin: inputOf(stdin), stdout, stderr, store });
    return { code, out: stdout.text(), err: stderr.text() };
  };
  return { ...ws, store, cli };
}

// ---- Identity of the session ---------------------------------------------------------------

test('sessionFromEnv: uds:<socket path> from CLAUDE_CODE_MESSAGING_SOCKET, null without it', () => {
  assert.equal(sessionFromEnv({ [MESSAGING_SOCKET_ENV]: SOCKET }), UDS);
  assert.equal(sessionFromEnv({ [MESSAGING_SOCKET_ENV]: `  ${SOCKET}\n` }), UDS);
  assert.equal(sessionFromEnv({ [MESSAGING_SOCKET_ENV]: '' }), null);
  assert.equal(sessionFromEnv({}), null);
});

test('presence without --session uses the messaging socket as the session, and --session still wins', async () => {
  const { cli, store } = setup();
  const env = { [MESSAGING_SOCKET_ENV]: SOCKET };
  const result = await cli(['presence', 'busy'], { env, cwd: '/Users/p/Workspace' });
  assert.deepEqual([result.code, result.out, result.err], [0, '', '']);
  const [row] = store.listPresence();
  assert.deepEqual([row.session, row.state, row.cwd], [UDS, 'busy', '/Users/p/Workspace']);
  await cli(['presence', 'idle'], { env, cwd: '/Users/p/Workspace' });
  assert.equal(store.listPresence().length, 1, 'the same session updates its row');
  assert.equal(store.listPresence()[0].state, 'idle');
  await cli(['presence', 'busy', '--session', 'named'], { env });
  assert.deepEqual(store.listPresence().map((r) => r.session).sort(), ['named', UDS]);
  await cli(['presence', 'gone'], { env });
  assert.deepEqual(store.listPresence().map((r) => r.session), ['named']);
});

test('presence: the socket wins over the hook JSON (and stdin is not read); without it the hook JSON names the session', async () => {
  const { store, configPath } = setup();
  const never = new PassThrough(); // never ends: reading it would wait for the timeout
  const code = await main(['--config', configPath, 'presence', 'busy'], {
    env: { [MESSAGING_SOCKET_ENV]: SOCKET }, cwd: tmpDir(), stdin: never, stdout: sink(), stderr: sink(), store,
  });
  assert.equal(code, 0);
  assert.deepEqual(store.listPresence().map((r) => r.session), [UDS]);

  const hook = { session_id: '3f2a9c1d-7b0e-4c55-9a11-0123456789ab', cwd: '/Users/p/Workspace' };
  const other = await main(['--config', configPath, 'presence', 'busy'], {
    env: {}, cwd: tmpDir(), stdin: inputOf(JSON.stringify(hook)), stdout: sink(), stderr: sink(), store,
  });
  assert.equal(other, 0);
  assert.ok(store.listPresence().some((r) => r.session === 'claude-3f2a9c1d'));
});

test('presence inside a crewboss agent does nothing even if the socket is in the environment', async () => {
  const { cli, store } = setup();
  const result = await cli(['presence', 'busy'], { env: { [MESSAGING_SOCKET_ENV]: SOCKET, CREWBOSS_RUN_ID: '7' } });
  assert.deepEqual([result.code, result.out, result.err], [0, '', '']);
  assert.deepEqual(store.listPresence(), []);
});

// ---- Label ---------------------------------------------------------------------------------

test('presenceLabel: --label wins; else the cwd folder plus a short stable suffix; a named session shows its name', () => {
  assert.equal(presenceLabel({ session: UDS, cwd: '/Users/p/Workspace', label: 'Main' }), 'Main');
  assert.equal(presenceLabel({ session: UDS, cwd: '/Users/p/Workspace' }), 'Workspace·61164');
  assert.equal(presenceLabel({ session: UDS, cwd: '/Users/p/Workspace/' }), 'Workspace·61164', 'a trailing slash does not matter');
  assert.equal(presenceLabel({ session: UDS, cwd: '' }), '61164');
  assert.equal(presenceLabel({ session: 'claude-3f2a9c1d', cwd: '/w/shop' }), 'shop·3f2a');
  assert.equal(presenceLabel({ session: 'workspace-fd', cwd: '/w/shop' }), 'workspace-fd');
  assert.equal(presenceLabel({ session: UDS, cwd: '/w/a', label: '   ' }), 'a·61164', 'a blank label is no label');
  assert.ok(!presenceLabel({ session: UDS, cwd: '/w/a' }).includes('/tmp'), 'never the socket path');
  assert.equal(identitySuffix('uds:/tmp/cc-socks/61164.sock'), '61164');
  assert.equal(identitySuffix('uds:/tmp/cc-socks/1234567890.sock'), '567890');
  assert.equal(identitySuffix(UDS), identitySuffix(UDS), 'stable');
});

test('presence stores the label: --label, else folder·suffix, and the column survives updates', async () => {
  const { cli, store } = setup();
  const env = { [MESSAGING_SOCKET_ENV]: SOCKET };
  await cli(['presence', 'busy'], { env, cwd: '/Users/p/Workspace' });
  assert.equal(store.listPresence()[0].label, 'Workspace·61164');
  await cli(['presence', 'busy', '--label', 'Pablo main'], { env, cwd: '/Users/p/Workspace' });
  assert.equal(store.listPresence()[0].label, 'Pablo main');
  await cli(['presence', 'idle', '--session', 'x', '--cwd', '/a/b']);
  assert.equal(store.listPresence().find((r) => r.session === 'x').label, 'x');
});

test('GET /api/presence gives every presence a label, also the rows saved before the column existed', async (t) => {
  const ws = setup();
  const config = loadConfig(ws.configPath);
  const srv = await startServer(config, { port: 0, token: 'tok', stderr: sink(), store: ws.store });
  t.after(() => srv.close());
  ws.store.setPresence(UDS, { state: 'busy', cwd: '/Users/p/Workspace', label: 'Workspace·61164' });
  ws.store.setPresence('uds:/tmp/cc-socks/999.sock', { state: 'idle', cwd: '/Users/p/other' }); // no label stored
  const json = await new Promise((resolve, reject) => {
    http.get({
      host: '127.0.0.1', port: srv.port, path: '/api/presence', headers: { Host: `127.0.0.1:${srv.port}`, Authorization: 'Bearer tok' },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve(JSON.parse(text)));
    }).on('error', reject);
  });
  assert.deepEqual(json.map((p) => p.label).sort(), ['Workspace·61164', 'other·999']);
});

// ---- Migration -----------------------------------------------------------------------------

test('migration 7 adds presence.label and upgrades a version 6 database keeping its rows', () => {
  const root = tmpDir();
  const v6 = new Store(storePath(root), { migrations: MIGRATIONS.slice(0, 6) });
  v6.db.prepare("INSERT INTO presence (session, state, cwd, updated_at, started_at) VALUES ('old', 'busy', '/w', 't', 't')").run();
  assert.equal(v6.version, 6);
  v6.close();
  const store = openStore(root);
  assert.equal(store.version, MIGRATIONS.at(-1).version);
  const [row] = store.listPresence();
  assert.deepEqual([row.session, row.state, row.cwd, row.label], ['old', 'busy', '/w', '']);
  store.setPresence('old', { state: 'idle', label: 'Old one' });
  assert.equal(store.listPresence()[0].label, 'Old one');
  store.setPresence('old', { state: 'busy' });
  assert.equal(store.listPresence()[0].label, 'Old one', 'an update without a label keeps it');
  store.close();
});

// ---- Default --notify ----------------------------------------------------------------------

test('resolveNotify: --notify, then CREWBOSS_NOTIFY, then the messaging socket; never the socket inside an agent', () => {
  const env = { [MESSAGING_SOCKET_ENV]: SOCKET };
  assert.deepEqual(resolveNotify('flag', { ...env, CREWBOSS_NOTIFY: 'var' }), { notify: 'flag', source: '--notify' });
  assert.deepEqual(resolveNotify(undefined, { ...env, CREWBOSS_NOTIFY: 'var' }), { notify: 'var', source: 'CREWBOSS_NOTIFY' });
  assert.deepEqual(resolveNotify(undefined, env), { notify: UDS, source: MESSAGING_SOCKET_ENV });
  assert.deepEqual(resolveNotify(undefined, { ...env, CREWBOSS_RUN_ID: '3' }), { notify: null, source: null });
  assert.deepEqual(resolveNotify(undefined, { CREWBOSS_RUN_ID: '3', CREWBOSS_NOTIFY: 'var' }), { notify: 'var', source: 'CREWBOSS_NOTIFY' });
  assert.deepEqual(resolveNotify(undefined, {}), { notify: null, source: null });
});

test('crewboss agent links to the session of the socket by default, and the claude agent can SendMessage to it', async () => {
  const ws = makeWorkspace();
  const launcher = fakeLaunch({ answer: answerWith('ok') });
  const code = await main(['--config', ws.configPath, 'agent', 'dev', 'Do it', '--model', 'claude:haiku'], {
    env: { [MESSAGING_SOCKET_ENV]: SOCKET }, launch: launcher, stdout: sink(), stderr: sink(),
  });
  assert.equal(code, 0);
  assert.equal(launcher.calls[0].opts.notify, UDS);
  assert.ok(launcher.calls[0].prompt.includes(`SendMessage\` (to: "${UDS}")`));
  const store = openStore(ws.root);
  assert.equal(store.listRuns()[0].notify, UDS);
  store.close();
});

test('crewboss agent run inside an agent queues without taking the parent session socket as notify', async () => {
  const ws = makeWorkspace();
  const launcher = fakeLaunch({ answer: answerWith('ok') });
  const stdout = sink();
  const code = await main(['--config', ws.configPath, 'agent', 'dev', 'Do it', '--model', 'claude:haiku'], {
    env: { [MESSAGING_SOCKET_ENV]: SOCKET, CREWBOSS_RUN_ID: '9' }, launch: launcher, stdout, stderr: sink(),
  });
  assert.equal(code, 0);
  assert.match(stdout.text(), /^queued agent run \d+\n$/);
  assert.equal(launcher.calls.length, 0);
  const db = openStore(ws.root);
  assert.equal(db.listQueuedAgents()[0].notify, 'run:9');
  db.close();
});

test('agent --dry-run says where the notify came from', async () => {
  const ws = makeWorkspace();
  const dry = async (env, extra = []) => {
    const stdout = sink();
    const code = await main(['--config', ws.configPath, 'agent', 'dev', 'Do it', '--model', 'claude:haiku', '--dry-run', ...extra], {
      env, stdout, stderr: sink(),
    });
    assert.equal(code, 0);
    return stdout.text();
  };
  assert.ok((await dry({ [MESSAGING_SOCKET_ENV]: SOCKET })).includes(`Notify: ${UDS} (from CLAUDE_CODE_MESSAGING_SOCKET)`));
  assert.match(await dry({}, ['--notify', 'sess']), /Notify: sess \(from --notify\)/);
  assert.match(await dry({ CREWBOSS_NOTIFY: 'sess2' }), /Notify: sess2 \(from CREWBOSS_NOTIFY\)/);
  assert.ok(!(await dry({})).includes('Notify:'));
  assert.ok(!(await dry({ [MESSAGING_SOCKET_ENV]: SOCKET, CREWBOSS_RUN_ID: '4' })).includes('Notify:'), 'not inside an agent');
});

// ---- The agent's environment -----------------------------------------------------------------

test('withoutSessionCredentials drops the socket and the token and keeps the rest', () => {
  const clean = withoutSessionCredentials({
    [MESSAGING_SOCKET_ENV]: SOCKET, [MESSAGING_TOKEN_ENV]: 'secret', PATH: '/bin', CREWBOSS_RUN_ID: '3',
  });
  assert.deepEqual(clean, { PATH: '/bin', CREWBOSS_RUN_ID: '3' });
});

test('launch never passes the parent session socket or token to the child, for any runner', async () => {
  const saved = [process.env[MESSAGING_SOCKET_ENV], process.env[MESSAGING_TOKEN_ENV]];
  process.env[MESSAGING_SOCKET_ENV] = SOCKET;
  process.env[MESSAGING_TOKEN_ENV] = 'secret';
  try {
    for (const tool of ['claude', 'codex', 'agy', 'opencode']) {
      const spawn = fakeSpawn({ stdout: 'x' });
      await launch({ tool, model: 'm' }, 'Prompt', tmpDir(), tmpDir(), {
        spawn, which: () => `/bin/${tool}`, env: { CREWBOSS_RUN_ID: '5', [MESSAGING_TOKEN_ENV]: 'also-secret' },
      });
      const { env } = spawn.calls[0].opts;
      assert.ok(!(MESSAGING_SOCKET_ENV in env) && !(MESSAGING_TOKEN_ENV in env), tool);
      assert.equal(env.CREWBOSS_RUN_ID, '5', `${tool} keeps crewboss's own variables`);
    }
  } finally {
    for (const [name, value] of [[MESSAGING_SOCKET_ENV, saved[0]], [MESSAGING_TOKEN_ENV, saved[1]]]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('an agent run through runAgent gets CREWBOSS_RUN_ID, and the notify session stays out of its environment', async () => {
  const ws = makeWorkspace();
  const launcher = fakeLaunch({ answer: answerWith('ok') });
  await runAgent(loadConfig(ws.configPath), 'dev', 'Do it', {
    model: 'claude:haiku', notify: UDS, launch: launcher, stdout: sink(), stderr: sink(),
  });
  const { env } = launcher.calls[0].opts;
  assert.ok(env.CREWBOSS_RUN_ID);
  assert.ok(!(MESSAGING_SOCKET_ENV in env) && !(MESSAGING_TOKEN_ENV in env));
});
