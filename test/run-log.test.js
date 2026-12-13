import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { main } from '../src/cli.js';
import { loadConfig } from '../src/config.js';
import { executeOperation } from '../src/operations.js';
import { MAX_RUN_LOG_TAIL_BYTES } from '../src/rundir.js';
import { startServer } from '../src/server.js';
import { openStore } from '../src/store.js';
import { fakeHttpServer, makeWorkspace, seedOwner, sink, tmpDir } from './helpers.js';

test('run_log returns prompt.txt, answer.md, and bounded tail of agent.log via registry, HTTP, and CLI', async (t) => {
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

  const runDir = path.join(cfg.logsDir, 'agents', 'dev', '20261213-1000');
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, 'prompt.txt'), 'Prompt body\n', 'utf8');
  fs.writeFileSync(path.join(runDir, 'answer.md'), 'Answer body\n', 'utf8');
  const bigLog = `${'A'.repeat(MAX_RUN_LOG_TAIL_BYTES + 1000)}END_MARKER`;
  fs.writeFileSync(path.join(runDir, 'agent.log'), bigLog, 'utf8');

  const runId = store.startRun({ kind: 'agent', name: 'dev', logDir: runDir });
  store.finishRun(runId, { status: 'ok', exitCode: 0, summary: 'Done' });

  const httpRes = await srv.server.dispatch('GET', `/api/runs/${runId}/log`, { headers: auth });
  assert.equal(httpRes.status, 200);
  assert.equal(httpRes.json.run_id, runId);
  assert.equal(httpRes.json.prompt, 'Prompt body\n');
  assert.equal(httpRes.json.prompt_truncated, false);
  assert.equal(httpRes.json.answer, 'Answer body\n');
  assert.equal(httpRes.json.answer_truncated, false);
  assert.equal(httpRes.json.log_truncated, true);
  assert.equal(Buffer.byteLength(httpRes.json.log, 'utf8'), MAX_RUN_LOG_TAIL_BYTES);
  assert.ok(httpRes.json.log.endsWith('END_MARKER'));

  const small = await srv.server.dispatch('GET', `/api/runs/${runId}/log?tail_bytes=20`, { headers: auth });
  assert.equal(small.status, 200);
  assert.equal(small.json.log, `${'A'.repeat(10)}END_MARKER`);
  assert.equal(small.json.log_truncated, true);

  const outOfRange = await srv.server.dispatch('GET', `/api/runs/${runId}/log?tail_bytes=${MAX_RUN_LOG_TAIL_BYTES + 1}`, { headers: auth });
  assert.equal(outOfRange.status, 400);

  const missing = await srv.server.dispatch('GET', '/api/runs/9999/log', { headers: auth });
  assert.equal(missing.status, 404);

  const stdout = sink();
  const stderr = sink();
  const code = await main(['--config', ws.configPath, 'run', 'log', String(runId), '--tail-bytes', '10'], {
    env: {}, store, stdout, stderr,
  });
  assert.equal(code, 0, stderr.text());
  assert.match(stdout.text(), /--- prompt\.txt ---\nPrompt body/);
  assert.match(stdout.text(), /--- answer\.md ---\nAnswer body/);
  assert.match(stdout.text(), /--- agent\.log ---\nEND_MARKER/);
});

test('run_log refuses log_dir outside logsDir and refuses symlinked files', (t) => {
  const ws = makeWorkspace();
  const cfg = loadConfig(ws.configPath);
  const store = openStore(ws.root);
  t.after(() => store.close());

  const outsideDir = tmpDir();
  fs.writeFileSync(path.join(outsideDir, 'prompt.txt'), 'secret prompt', 'utf8');
  fs.writeFileSync(path.join(outsideDir, 'answer.md'), 'secret answer', 'utf8');
  fs.writeFileSync(path.join(outsideDir, 'agent.log'), 'secret log', 'utf8');

  const escapedRun = store.startRun({ kind: 'agent', name: 'dev', logDir: outsideDir });
  const escaped = executeOperation('run_log', { run_id: escapedRun }, { config: cfg, store });
  assert.equal(escaped.prompt, null);
  assert.equal(escaped.answer, null);
  assert.equal(escaped.log, null);

  const insideDir = path.join(cfg.logsDir, 'agents', 'dev', '20261213-1001');
  fs.mkdirSync(insideDir, { recursive: true });
  fs.symlinkSync(path.join(outsideDir, 'prompt.txt'), path.join(insideDir, 'prompt.txt'));
  fs.symlinkSync(path.join(outsideDir, 'agent.log'), path.join(insideDir, 'agent.log'));
  fs.writeFileSync(path.join(insideDir, 'answer.md'), 'safe answer', 'utf8');

  const symlinkRun = store.startRun({ kind: 'agent', name: 'dev', logDir: insideDir });
  const result = executeOperation('run_log', { run_id: symlinkRun }, { config: cfg, store });
  assert.equal(result.prompt, null);
  assert.equal(result.log, null);
  assert.equal(result.answer, 'safe answer');
});
