import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { loadConfig } from '../src/config.js';
import { startMcpServer } from '../src/mcp.js';
import { buildTeamPrompt } from '../src/prompts.js';
import { makeRoutes } from '../src/server.js';
import { MIGRATIONS, migrate, openStore } from '../src/store.js';
import { schedulerPass } from '../src/scheduler.js';
import { collectWatch, runWatch } from '../src/watches.js';
import { makeWorkspace, runCli, sink, tmpDir } from './helpers.js';

const at = '2026-12-03T10:00:00.000Z';
const later = (minutes) => new Date(Date.parse(at) + minutes * 60_000);

function fixture() {
  const ws = makeWorkspace();
  const config = loadConfig(ws.configPath);
  const db = openStore(ws.root);
  const team = db.createTeam({ name: 'Nova', brief_at: null }, at);
  const file = path.join(ws.root, 'signal.txt');
  fs.writeFileSync(file, 'sales: 1\n');
  const watch = db.createWatch({ team_id: team.id, name: 'Sales', command: 'cat signal.txt', every_minutes: 5 }, at);
  return { ...ws, config, db, team, file, watch };
}

test('migration 17 upgrades an existing store and cascades dot watches', () => {
  const db = new DatabaseSync(path.join(tmpDir(), 'watch.db'));
  db.exec('PRAGMA foreign_keys = ON');
  assert.equal(migrate(db, MIGRATIONS.slice(0, 16)), 16);
  assert.equal(migrate(db, MIGRATIONS.slice(0, 17)), 17);
  db.prepare("INSERT INTO dots (id, name, created_at, updated_at) VALUES ('11111111', 'Nova', ?, ?)").run(at, at);
  db.prepare("INSERT INTO watches (id, dot_id, name, command, created_at, updated_at) VALUES ('22222222', '11111111', 'Sales', 'true', ?, ?)").run(at, at);
  assert.equal(db.prepare("SELECT every_minutes FROM watches WHERE id = '22222222'").get().every_minutes, 15);
  db.prepare("DELETE FROM dots WHERE id = '11111111'").run();
  assert.equal(db.prepare('SELECT count(*) AS n FROM watches').get().n, 0);
  db.close();
});

test('scheduler pass baselines, detects changes with a diff, ignores unchanged and paused watches, and schedules by interval', async () => {
  const f = fixture();
  const spawned = [];
  const spawn = (_, args) => { spawned.push(args); return { pid: 12345, on() {}, unref() {} }; };
  const run = (now) => schedulerPass(f.config, { store: f.db, clock: () => now.getTime(), spawn, stderr: sink() });
  await run(later(0));
  assert.equal(f.db.getWatch(f.watch.id).last_output, 'sales: 1\n');
  assert.equal(f.db.getWatch(f.watch.id).next_run_at, later(5).toISOString());
  assert.deepEqual(f.db.pendingWakeReasons('team', f.team.id), []);
  fs.writeFileSync(f.file, 'sales: 2\n');
  await run(later(4));
  assert.equal(f.db.getWatch(f.watch.id).last_output, 'sales: 1\n');
  await run(later(5));
  assert.match(f.db.pendingWakeReasons('team', f.team.id)[0], /watch Sales changed:\n- sales: 1\n\+ sales: 2/);
  assert.equal(spawned.length, 1);
  await run(later(10));
  assert.equal(f.db.pendingWakeReasons('team', f.team.id).length, 1);
  f.db.updateWatch(f.watch.id, { status: 'paused' }, later(11).toISOString());
  fs.writeFileSync(f.file, 'sales: 3\n');
  await run(later(20));
  assert.equal(f.db.getWatch(f.watch.id).last_output, 'sales: 2\n');
  f.db.close();
});

test('three consecutive errors wake once, a success resets the streak, and run-now never wakes', async () => {
  const f = fixture();
  f.db.updateWatch(f.watch.id, { command: 'exit 7' }, at);
  for (let i = 0; i < 4; i++) await runWatch(f.config, f.db, f.db.getWatch(f.watch.id), { now: later(i * 5), stderr: sink() });
  assert.equal(f.db.getWatch(f.watch.id).error_count, 4);
  assert.equal(f.db.pendingWakeReasons('team', f.team.id).length, 1);
  assert.match(f.db.pendingWakeReasons('team', f.team.id)[0], /watch Sales failing: exit 7/);
  f.db.updateWatch(f.watch.id, { command: 'cat signal.txt' }, later(20).toISOString());
  await runWatch(f.config, f.db, f.db.getWatch(f.watch.id), { now: later(20), wake: false, stderr: sink() });
  assert.equal(f.db.getWatch(f.watch.id).error_count, 0);
  fs.writeFileSync(f.file, 'sales: 8\n');
  await runWatch(f.config, f.db, f.db.getWatch(f.watch.id), { now: later(25), wake: false, stderr: sink() });
  assert.equal(f.db.pendingWakeReasons('team', f.team.id).length, 1);
  f.db.close();
});

test('a manual third failure does not consume the scheduled failure alert', async () => {
  const f = fixture();
  f.db.updateWatch(f.watch.id, { command: 'exit 9' }, at);
  for (let i = 0; i < 3; i++) await runWatch(f.config, f.db, f.db.getWatch(f.watch.id), { now: later(i * 5), wake: false, stderr: sink() });
  assert.deepEqual(f.db.pendingWakeReasons('team', f.team.id), []);
  await runWatch(f.config, f.db, f.db.getWatch(f.watch.id), { now: later(15), stderr: sink() });
  assert.equal(f.db.pendingWakeReasons('team', f.team.id).length, 1);
  f.db.close();
});

test('watch collector closes stdin, caps output, and kills the process group on timeout', async () => {
  const f = fixture();
  const output = await collectWatch('head -c 30000 /dev/zero | tr "\\000" x', { cwd: f.root });
  assert.equal(output.length, 20_000);
  const child = new EventEmitter();
  child.pid = 4242; child.stdout = new PassThrough(); child.stderr = new PassThrough();
  let spawnOptions; let killed;
  await assert.rejects(collectWatch('sleep 9', {
    cwd: f.root, timeoutSeconds: 0.01,
    spawnProcess: (_, __, options) => { spawnOptions = options; return child; },
    kill: (pid, signal) => { killed = [pid, signal]; child.emit('close', null); },
  }), /timed out/);
  assert.deepEqual(spawnOptions.stdio, ['ignore', 'pipe', 'pipe']);
  assert.equal(spawnOptions.detached, true);
  assert.deepEqual(killed, [-4242, 'SIGKILL']);
  f.db.close();
});

test('watch CLI add/list/rm uses a real store and team prompt includes watches and anticipation', async () => {
  const ws = makeWorkspace();
  const db = openStore(ws.root);
  const team = db.createTeam({ name: 'Nova' }, at);
  db.close();
  const call = async (args) => { const stdout = sink(); const stderr = sink(); const code = await runCli(args, { cwd: ws.root, stdout, stderr }); assert.equal(code, 0, stderr.text()); return stdout.text(); };
  const added = JSON.parse(await call(['watch', 'add', '--team', 'Nova', '--name', 'Sales', '--every', '5', 'cat signal.txt', '--json']));
  assert.equal(added.every_minutes, 5);
  assert.equal(JSON.parse(await call(['watch', 'list', '--team', team.id, '--json']))[0].id, added.id);
  const reopened = openStore(ws.root);
  const prompt = buildTeamPrompt(loadConfig(ws.configPath), { ...reopened.getTeam(team.id), watches: reopened.listWatches({ teamId: team.id }) });
  assert.match(prompt, /# Watches[\s\S]*Sales/);
  assert.match(prompt, /within about 48 hours/);
  reopened.close();
  await call(['watch', 'rm', added.id]);
  assert.deepEqual(JSON.parse(await call(['watch', 'list', '--json'])), []);
});

test('MCP watch tools and API watch routes manage watches', async () => {
  const f = fixture();
  const stdin = new PassThrough(); const stdout = sink();
  const done = startMcpServer(f.config, { stdin, stdout, stderr: sink(), store: f.db });
  const call = (name, args, id) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
  for (const msg of [
    call('watch_add', { team: f.team.id, name: 'Errors', command: 'true' }, 1),
    call('watch_list', { team: f.team.id }, 2),
    call('watch_pause', { id: f.watch.id }, 3),
    call('watch_remove', { id: f.watch.id }, 4),
  ]) stdin.write(`${JSON.stringify(msg)}\n`);
  stdin.end(); await done;
  const responses = stdout.text().trim().split('\n').map(JSON.parse);
  assert.equal(responses[0].result.structuredContent.name, 'Errors');
  assert.equal(responses[1].result.structuredContent.items.length, 2);
  assert.equal(responses[2].result.structuredContent.status, 'paused');
  assert.equal(responses[3].result.structuredContent.removed, true);
  const routes = makeRoutes({ config: f.config, store: f.db, tracker: () => ({}) });
  const api = (method, url, body = {}, query = new URLSearchParams()) => {
    const route = routes.find(([m, pattern]) => m === method && pattern.test(url));
    assert.ok(route);
    return route[2](route[1].exec(url).slice(1), query, body, {});
  };
  const [status, added] = api('POST', '/api/watches', { team: f.team.id, name: 'Traffic', command: 'true' });
  assert.equal(status, 201);
  assert.equal(api('GET', `/api/watches/${added.id}`).name, 'Traffic');
  assert.equal(api('PATCH', `/api/watches/${added.id}`, { status: 'paused' }).status, 'paused');
  assert.equal(api('GET', '/api/watches', {}, new URLSearchParams(`team=${f.team.id}`)).length, 2);
  assert.equal(api('DELETE', `/api/watches/${added.id}`).removed, true);
  f.db.close();
});
