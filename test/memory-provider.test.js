import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { main } from '../src/cli.js';
import { loadConfig } from '../src/config.js';
import { memorySection } from '../src/memory.js';
import { withMemoryStore } from '../src/memory-store.js';
import { cleanTestEnv, makeWorkspace, sink } from './helpers.js';

function providerWorkspace({ source = 'memory-provider.js', providers = ['alpha'] } = {}) {
  const mods = Object.fromEntries(providers.map((name) => [name, { memory: name === 'alpha' }]));
  const ws = makeWorkspace({ mods });
  for (const name of providers) {
    const dir = path.join(ws.root, '.crewboss/mods', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(new URL(`./fixtures/${source}.txt`, import.meta.url), path.join(dir, 'memory.js'));
    fs.writeFileSync(path.join(dir, 'crewboss-mod.json'), JSON.stringify({
      name, memory: { command: ['node', './memory.js'], description: 'Test memory provider' },
    }));
  }
  return { ...ws, config: loadConfig(ws.configPath) };
}

function fakeSpawn({ fail = false, noteId = null } = {}) {
  const notes = [];
  let nextId = 1;
  return () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.killed = false;
    child.exitCode = null;
    child.kill = () => { child.killed = true; child.exitCode = 0; child.emit('close', 0, null); };
    let input = '';
    child.stdin.on('data', (chunk) => {
      input += chunk;
      const lines = input.split('\n');
      input = lines.pop();
      for (const line of lines) {
        const { id, op, input: args } = JSON.parse(line);
        let result;
        if (fail) child.stdout.write(`${JSON.stringify({ id, error: 'test provider failure' })}\n`);
        else if (op === 'add') {
          const now = '2026-01-01T00:00:00.000Z';
          result = { id: noteId ?? `fake-${nextId++}`, ...args, created_at: now, updated_at: now };
          notes.unshift(result);
        } else if (op === 'get') result = notes.find((note) => note.id === args.id) ?? null;
        else if (op === 'list') result = notes.filter((note) => args.scopes === null || args.scopes.includes(note.scope)).slice(0, args.limit);
        else if (op === 'list_durable') result = notes.filter((note) => (args.scopes === null || args.scopes.includes(note.scope)) && /^(RULE:|PREFERENCE:)/.test(note.text));
        else if (op === 'search') result = notes.filter((note) => (args.scopes === null || args.scopes.includes(note.scope)) && args.query.toLowerCase().split(/\s+/).every((word) => note.text.toLowerCase().includes(word))).slice(0, args.limit);
        else if (op === 'remove') { const index = notes.findIndex((note) => note.id === args.id); result = index >= 0; if (result) notes.splice(index, 1); }
        child.stdout.write(`${JSON.stringify({ id, result })}\n`);
      }
    });
    return child;
  };
}

test('memory provider implements add, scopes, durable list, search, remove, and prompt building', async () => {
  const ws = providerWorkspace();
  const store = withMemoryStore({}, ws.config, { spawn: fakeSpawn() });
  const ordinary = await store.addMemory({ scope: 'persona:dev', text: 'Keep deploy notes', author: 'ana' });
  const durable = await store.addMemory({ scope: 'global', text: 'RULE: verify the rollout', author: 'ops' });
  assert.equal(ordinary.id, 'fake-1');
  assert.equal(typeof ordinary.id, 'string');
  assert.deepEqual((await store.listMemory({ scopes: ['persona:dev'] })).map((note) => note.text), ['Keep deploy notes']);
  assert.deepEqual((await store.listDurableMemory({ scopes: ['global'] })).map((note) => note.id), [durable.id]);
  assert.deepEqual((await store.searchMemory('deploy notes', { scopes: ['persona:dev'] })).map((note) => note.id), [ordinary.id]);
  assert.match(await memorySection(store, ['global', 'persona:dev']), /RULE: verify the rollout/);
  assert.deepEqual(await store.getMemory(ordinary.id), ordinary);
  assert.equal(await store.removeMemory(ordinary.id), true);
  assert.equal(await store.getMemory(ordinary.id), null);
  store.closeMemoryProvider();
});

test('provider failure omits memory from prompt and leaves writes as visible errors', async () => {
  const ws = providerWorkspace({ source: 'memory-provider-fail.js' });
  const store = withMemoryStore({}, ws.config, { spawn: fakeSpawn({ fail: true }) });
  const errors = [];
  assert.equal(await memorySection(store, ['global'], 8192, { onError: (error) => errors.push(error.message) }), '');
  assert.match(errors[0], /test provider failure/);
  await assert.rejects(store.addMemory({ scope: 'global', text: 'visible failure' }), /test provider failure/);
});

test('one-shot memory CLI commands exit promptly and close their provider child', async (t) => {
  if (spawnSync(process.execPath, ['-e', ''], { encoding: 'utf8' }).error?.code === 'EPERM') {
    return t.skip('this environment forbids test subprocesses');
  }
  const ws = providerWorkspace();
  const bin = fileURLToPath(new URL('../bin/crewboss.js', import.meta.url));
  const modDir = path.join(ws.root, '.crewboss/mods/alpha');

  for (const args of [['memory', 'list'], ['memory', 'add', 'test note']]) {
    const env = cleanTestEnv();
    delete env.NODE_TEST_CONTEXT;
    const child = spawn(process.execPath, [bin, '--config', ws.configPath, ...args], {
      cwd: ws.root,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    let result;
    try { result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`${args.join(' ')} did not exit within 10 seconds`));
      }, 9_000);
      child.once('error', (error) => { clearTimeout(timer); reject(error); });
      child.once('close', (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    }); } catch (error) {
      if (error.code === 'EPERM') return t.skip('this environment forbids test subprocesses');
      throw error;
    }

    assert.equal(result.code, 0, `${args.join(' ')} failed: ${stderr}`);
    assert.equal(result.signal, null);
    assert.match(stdout, args[1] === 'list' ? /No notes\./ : /fake-1/);
    const providerPid = Number(fs.readFileSync(path.join(modDir, 'provider.pid'), 'utf8'));
    assert.ok(Number.isInteger(providerPid) && providerPid > 0);
    let providerAlive = true;
    const cleanupDeadline = Date.now() + 1_000;
    while (providerAlive && Date.now() < cleanupDeadline) {
      try { process.kill(providerPid, 0); } catch (error) {
        if (error.code === 'ESRCH') providerAlive = false;
        else throw error;
      }
      if (providerAlive) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(providerAlive, false, 'provider child is no longer alive');
  }
});

test('CLI removes a UUID note from a memory provider mod', async () => {
  const ws = providerWorkspace();
  const id = '00000000-0000-4000-8000-000000000001';
  const spawn = fakeSpawn({ noteId: id });
  const run = async (...args) => {
    const stdout = sink();
    const stderr = sink();
    const code = await main(['--config', ws.configPath, 'memory', ...args], {
      cwd: ws.root, env: cleanTestEnv(), stdout, stderr, memorySpawn: spawn,
    });
    return { code, out: stdout.text(), err: stderr.text() };
  };

  const added = await run('add', 'provider UUID note');
  assert.equal(added.code, 0, added.err);
  assert.equal(added.out.trim(), id);
  const removed = await run('rm', id);
  assert.equal(removed.code, 0, removed.err);
  assert.equal(removed.out, `removed #${id}\n`);
});

test('manifest validates provider shape and permits only one activated memory provider', () => {
  const ws = providerWorkspace({ providers: ['alpha', 'beta'] });
  const cfg = JSON.parse(fs.readFileSync(ws.configPath, 'utf8'));
  cfg.mods.beta.memory = true;
  fs.writeFileSync(ws.configPath, JSON.stringify(cfg));
  assert.throws(() => loadConfig(ws.configPath), /only one memory provider/);

  const manifestPath = path.join(ws.root, '.crewboss/mods/alpha/crewboss-mod.json');
  const original = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  for (const memory of [null, {}, { command: [], description: 'bad' }, { command: ['node', './missing.js'], description: 'bad' },
    { command: ['node', './memory.js'], description: 'ok', extra: true }]) {
    fs.writeFileSync(manifestPath, JSON.stringify({ ...original, memory }));
    assert.throws(() => loadConfig(ws.configPath), /memory/);
  }
  fs.writeFileSync(manifestPath, JSON.stringify({ ...original, memory: undefined }));
  cfg.mods.beta.memory = false;
  cfg.mods.alpha.memory = true;
  fs.writeFileSync(ws.configPath, JSON.stringify(cfg));
  assert.throws(() => loadConfig(ws.configPath), /manifest has no memory provider/);
});
