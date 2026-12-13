import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { loadConfig } from '../src/config.js';
import { startServer } from '../src/server.js';
import { fakeHttpServer, makeWorkspace, runCli, seedOwner, sink } from './helpers.js';

function persona(name, extra = '', body = 'Does things.') {
  return `---\nname: ${name}\nsize: small\n${extra}---\n${body}\n`;
}

/** Workspace with dev (from helpers), plus a read-only persona, a broken one and a mod persona. */
function fixture({ broken = true, mod = true } = {}) {
  const ws = makeWorkspace(mod ? { mods: { alpha: {} } } : {});
  const agents = path.join(ws.root, 'agents');
  fs.writeFileSync(path.join(agents, 'auditor.md'),
    persona('auditor', 'mode: read\ndir: src\n', `\n\n${'Long description '.repeat(20)}\nsecond line`));
  if (broken) fs.writeFileSync(path.join(agents, 'broken.md'), persona('broken', 'mode: sideways\n'));
  if (mod) {
    const modDir = path.join(ws.root, '.crewboss/mods/alpha');
    fs.mkdirSync(path.join(modDir, 'agents'), { recursive: true });
    fs.writeFileSync(path.join(modDir, 'crewboss-mod.json'), JSON.stringify({ name: 'alpha', personas: 'agents' }));
    fs.writeFileSync(path.join(modDir, 'agents/helper.md'), persona('helper', 'dir: work\n', 'Mod helper.'));
  }
  return ws;
}

async function run(args, ws) {
  const stdout = sink();
  const stderr = sink();
  const code = await runCli(['--config', ws.configPath, ...args], { stdout, stderr });
  return { code, out: stdout.text(), err: stderr.text() };
}

test('personas list prints one aligned line per persona, sorted, mod ones qualified', async () => {
  const { code, out } = await run(['personas', 'list'], fixture());
  assert.equal(code, 0);
  const lines = out.trim().split('\n');
  assert.deepEqual(lines.map((l) => l.split(/\s+/)[0]), ['alpha/helper', 'auditor', 'broken', 'dev']);
  assert.match(lines[0], /^alpha\/helper {2}write {2}small +work {2}mod=alpha$/);
  assert.match(lines[1], /^auditor +read {3}small +src$/);
  assert.match(lines[2], /^broken +- +- +- +error: persona 'broken' front matter invalid mode/);
});

test('personas list --json gives name, mod, mode, size, dir and description', async () => {
  const { code, out } = await run(['personas', 'list', '--json'], fixture({ broken: false }));
  assert.equal(code, 0);
  const list = JSON.parse(out);
  assert.deepEqual(list.map((p) => p.name), ['alpha/helper', 'auditor', 'dev']);
  assert.deepEqual(list[0], { name: 'alpha/helper', mod: 'alpha', mode: 'write', size: 'small', dir: 'work', description: 'Mod helper.' });
  assert.equal(list[1].mod, null);
  assert.equal(list[1].mode, 'read');
  assert.ok(list[1].description.length <= 120 && list[1].description.startsWith('Long description'));
  assert.equal(list[2].description, 'Executing dev soul.');
  assert.ok(list.every((p) => !('error' in p)));
});

test('a broken persona does not stop the listing and carries its error', async () => {
  const list = JSON.parse((await run(['personas', 'list', '--json'], fixture())).out);
  const broken = list.find((p) => p.name === 'broken');
  assert.match(broken.error, /invalid mode/);
  assert.equal(broken.description, '');
  assert.equal(list.length, 4);
});

test('personas list with no personas says so and exits 0', async () => {
  const ws = fixture({ broken: false, mod: false });
  fs.rmSync(path.join(ws.root, 'agents/dev.md'));
  fs.rmSync(path.join(ws.root, 'agents/auditor.md'));
  const text = await run(['personas', 'list'], ws);
  assert.equal(text.code, 0);
  assert.match(text.out, /No personas/);
  const json = await run(['personas', 'list', '--json'], ws);
  assert.equal(json.code, 0);
  assert.deepEqual(JSON.parse(json.out), []);
});

test('personas needs the list action and takes no arguments', async () => {
  const ws = fixture();
  assert.equal((await run(['personas'], ws)).code, 2);
  assert.equal((await run(['personas', 'list', 'extra'], ws)).code, 2);
});

test('GET /api/personas returns the same array as --json', async (t) => {
  const ws = fixture();
  const { token } = seedOwner(ws.root);
  const srv = await startServer({ ...loadConfig(ws.configPath), server: { host: '127.0.0.1', port: 0, public_url: null } }, { createServer: fakeHttpServer, schedulerOptions: { pass: async () => 0 }, stderr: sink() });
  t.after(() => srv.close());
  const res = await srv.server.dispatch('GET', '/api/personas', { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(res.status, 200);
  const expected = JSON.parse((await run(['personas', 'list', '--json'], ws)).out);
  assert.deepEqual(res.json, expected);
});
