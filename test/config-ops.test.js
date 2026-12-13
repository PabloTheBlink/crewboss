import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { main } from '../src/cli.js';
import { loadConfig } from '../src/config.js';
import { OPERATION_BY_MCP } from '../src/operations.js';
import { startServer } from '../src/server.js';
import { openStore } from '../src/store.js';
import { fakeHttpServer, makeWorkspace, seedOwner, sink } from './helpers.js';

test('config_get returns raw crewboss.json and resolved summary via HTTP and CLI', async (t) => {
  const ws = makeWorkspace({ server: { host: '127.0.0.1', port: 0, public_url: null } });
  const cfg = loadConfig(ws.configPath);
  const { token } = seedOwner(ws.root);
  const srv = await startServer(cfg, {
    createServer: fakeHttpServer,
    stderr: sink(),
    schedulerOptions: { pass: async () => 0 },
  });
  t.after(() => srv.close());

  const httpRes = await srv.server.dispatch('GET', '/api/config', { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(httpRes.status, 200);
  assert.deepEqual(httpRes.json.raw, JSON.parse(fs.readFileSync(ws.configPath, 'utf8')));
  assert.equal(httpRes.json.resolved.root, ws.root);
  assert.equal(httpRes.json.resolved.coordinator_team, null);
  assert.deepEqual(httpRes.json.resolved.server, { host: '127.0.0.1', port: 0, public_url: null, trusted_identity_header: null });
  assert.deepEqual(httpRes.json.resolved.mods, []);
  assert.deepEqual(httpRes.json.resolved.uis, []);
  assert.deepEqual(httpRes.json.resolved.services, []);
  assert.deepEqual(httpRes.json.resolved.channels, []);
  assert.deepEqual(httpRes.json.resolved.tasks, []);

  const stdout = sink();
  const stderr = sink();
  const code = await main(['--config', ws.configPath, 'config', 'get', '--json'], { env: {}, stdout, stderr });
  assert.equal(code, 0, stderr.text());
  assert.deepEqual(JSON.parse(stdout.text()).resolved.root, ws.root);
});

test('config_set validates atomically, preserves formatting, rejects invalid config untouched, and hot-reloads in serve', async (t) => {
  const ws = makeWorkspace({ server: { host: '127.0.0.1', port: 0, public_url: null } });
  const cfg = loadConfig(ws.configPath);
  const store = openStore(ws.root);
  const { token } = seedOwner(store);
  const auth = { Authorization: `Bearer ${token}` };
  const srv = await startServer(cfg, {
    createServer: fakeHttpServer,
    store,
    stderr: sink(),
    schedulerOptions: { pass: async () => 0 },
  });
  t.after(async () => {
    await srv.close();
    store.close();
  });

  // Annotations check: destructive=false, idempotent=true.
  assert.deepEqual(OPERATION_BY_MCP.get('config_set').annotations, {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });

  const beforeText = fs.readFileSync(ws.configPath, 'utf8');
  const invalid = await srv.server.dispatch('PUT', '/api/config', {
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ config: { tiers: cfg.tiers, bogus_key: true } }),
  });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.json.error, 'unknown config keys: bogus_key');
  assert.equal(fs.readFileSync(ws.configPath, 'utf8'), beforeText);
  // No temp files left behind.
  assert.deepEqual(fs.readdirSync(ws.root).filter((name) => name.endsWith('.tmp')), []);

  // Valid update with a new recurring task is written with 2-space formatting + trailing newline.
  const nextRaw = {
    ...JSON.parse(beforeText),
    preamble: 'Updated workspace rules.',
    tasks: [{ name: 'check', member: 'Ops', enabled: true, every_minutes: 60, size: 'small', goal: 'Check health' }],
  };
  const ok = await srv.server.dispatch('PUT', '/api/config', {
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ config: nextRaw }),
  });
  assert.equal(ok.status, 200);
  const written = fs.readFileSync(ws.configPath, 'utf8');
  assert.equal(written, `${JSON.stringify(nextRaw, null, 2)}\n`);
  assert.deepEqual(fs.readdirSync(ws.root).filter((name) => name.endsWith('.tmp')), []);

  // Next API request triggers serve's hot reload and reflects the new config/task immediately.
  const afterGet = await srv.server.dispatch('GET', '/api/config', { headers: auth });
  assert.equal(afterGet.status, 200);
  assert.equal(afterGet.json.raw.preamble, 'Updated workspace rules.');
  assert.equal(afterGet.json.resolved.tasks.length, 1);
  assert.equal(afterGet.json.resolved.tasks[0].name, 'check');
  const status = await srv.server.dispatch('GET', '/api/status', { headers: auth });
  assert.equal(status.json.recurringTasks, 1);

  // CLI config set works with JSON object argument and rejects non-object.
  const stdout = sink();
  const stderr = sink();
  const cliNext = { ...nextRaw, preamble: 'CLI updated.' };
  const code = await main(['--config', ws.configPath, 'config', 'set', JSON.stringify(cliNext)], { env: {}, stdout, stderr });
  assert.equal(code, 0, stderr.text());
  assert.equal(JSON.parse(fs.readFileSync(ws.configPath, 'utf8')).preamble, 'CLI updated.');

  const badCliErr = sink();
  const badCode = await main(['--config', ws.configPath, 'config', 'set', 'not-json'], { env: {}, stdout: sink(), stderr: badCliErr });
  assert.equal(badCode, 2);
  assert.match(badCliErr.text(), /JSON object/);
});
