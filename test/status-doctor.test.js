import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';

import { main } from '../src/cli.js';
import { loadConfig } from '../src/config.js';
import { runDoctor, SERVE_HEALTHY_MAX_AGE_MS, STALE_PAUSE_THRESHOLD_MS } from '../src/doctor.js';
import { renderPlist } from '../src/launchd.js';
import { startServer } from '../src/server.js';
import { MIGRATIONS, openStore, Store, storePath } from '../src/store.js';
import { BIN_PATH, renderUnits } from '../src/units.js';
import { fakeHttpServer, makeWorkspace, seedOwner, sink, tmpDir } from './helpers.js';

function createMod(root, name, manifest) {
  const dir = path.join(root, '.crewboss', 'mods', name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'crewboss-mod.json'), JSON.stringify(manifest), 'utf8');
  return dir;
}

function fakeSupervisedSpawn() {
  const children = [];
  const spawn = () => {
    const child = new EventEmitter();
    child.pid = 5000 + children.length;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.kill = () => { queueMicrotask(() => child.emit('exit', 0, 'SIGTERM')); };
    children.push(child);
    return child;
  };
  spawn.children = children;
  return spawn;
}

test('serve persists status snapshot on passes and supervisor changes, and CLI reads the full health summary', async (t) => {
  const ws = makeWorkspace({
    server: { host: '127.0.0.1', port: 0, public_url: null },
    mods: { helper: { services: ['worker'], channels: ['chat'] } },
    sync: [{ type: 'file', dir: 'reports' }],
  });
  createMod(ws.root, 'helper', {
    name: 'helper',
    services: [{ name: 'worker', command: ['node', 'worker.mjs'] }],
    channels: [{ name: 'chat', command: ['node', 'chat.mjs'] }],
  });

  let now = Date.parse('2026-12-13T10:00:00.000Z');
  const clock = () => now;
  const serviceTimers = {
    timers: [],
    setTimeout(fn, ms) { const entry = { fn, ms, cleared: false }; this.timers.push(entry); return entry; },
    clearTimeout(entry) { if (entry) entry.cleared = true; },
    setInterval() { return { unref() {} }; },
    clearInterval() {},
  };
  const spawn = fakeSupervisedSpawn();
  const store = openStore(ws.root);

  // Seed store state: running round, team in error backoff, pending delivery with error, sync outbox backlog.
  const team = store.createTeam({ name: 'Platform' }, new Date(now).toISOString());
  const failedRun = store.startRun({ kind: 'team', teamId: team.id, name: 'Platform', startedAt: new Date(now - 60_000).toISOString() });
  store.finishRun(failedRun, { status: 'error', exitCode: 1, summary: 'boom', endedAt: new Date(now - 30_000).toISOString() });
  const activeRun = store.startRun({ kind: 'agent', name: 'dev', pid: process.pid, startedAt: new Date(now - 5_000).toISOString() });
  store.initChannel('helper-chat');
  const msg = store.deliver('team', team.id, { direction: 'out', kind: 'message', text: 'Pending outbound' });
  store.recordMessageDelivery(msg.id, 'helper-chat', { error: 'channel offline', now: new Date(now - 10_000).toISOString() });
  store.enqueueSync('file', 'upsert_task', { taskId: null, payload: { test: true } }, new Date(now).toISOString());

  const { token } = seedOwner(store);
  const cfg = loadConfig(ws.configPath);
  const srv = await startServer(cfg, {
    createServer: fakeHttpServer,
    store,
    stderr: sink(),
    clock,
    schedulerOptions: {
      clock,
      timers: serviceTimers,
      pass: async () => { now += 250; return 0; },
    },
    serviceOptions: { spawn, timers: serviceTimers, clock },
    channelOptions: { timers: serviceTimers, clock },
    streamOptions: { timers: serviceTimers },
  });
  t.after(async () => {
    await srv.close();
    store.close();
  });

  // Let initial scheduler pass complete.
  await new Promise((r) => setTimeout(r, 20));

  // Simulate worker crash and restart to verify restarts & last_exit in snapshot.
  now += 5_000;
  spawn.children[0].emit('exit', 2, null);
  const restartEntry = serviceTimers.timers.find((entry) => !entry.cleared && entry.ms === 10_000);
  assert.ok(restartEntry);
  now += 10_000;
  restartEntry.fn();

  // Check HTTP /api/status (live serve state).
  const httpRes = await srv.server.dispatch('GET', '/api/status', { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(httpRes.status, 200);
  const live = httpRes.json;
  assert.ok(live.serve.uptime_ms >= 15_000);
  assert.equal(live.serve.last_pass_duration_ms, 250);
  assert.ok(live.serve.last_pass_at);
  const worker = live.services.find((s) => s.name === 'helper-worker');
  assert.equal(worker.kind, 'service');
  assert.equal(worker.state, 'running');
  assert.equal(worker.restarts, 1);
  assert.equal(worker.last_exit.code, 2);
  const chatDelivery = live.deliveries.find((d) => d.channel === 'helper-chat');
  assert.equal(chatDelivery.pending, 1);
  assert.equal(chatDelivery.last_error, 'channel offline');
  assert.deepEqual(live.running_rounds.map((r) => r.id), [activeRun]);
  assert.equal(live.error_backoff.length, 1);
  assert.equal(live.error_backoff[0].kind, 'team');
  assert.equal(live.error_backoff[0].name, 'Platform');
  assert.equal(live.sync_outbox.pending, 1);

  // Now read via CLI (outside serve) and verify it gets the persisted snapshot from store meta.
  const stdout = sink();
  const stderr = sink();
  const code = await main(['--config', ws.configPath, 'status', '--json'], {
    env: {}, store, now: () => now, stdout, stderr,
  });
  assert.equal(code, 0, stderr.text());
  const cliStatus = JSON.parse(stdout.text());
  assert.equal(cliStatus.serve.last_pass_duration_ms, 250);
  assert.equal(cliStatus.services.find((s) => s.name === 'helper-worker').restarts, 1);
  assert.equal(cliStatus.deliveries.find((d) => d.channel === 'helper-chat').last_error, 'channel offline');
  assert.equal(cliStatus.running_rounds[0].id, activeRun);
  assert.equal(cliStatus.error_backoff[0].name, 'Platform');
  assert.equal(cliStatus.sync_outbox.pending, 1);

  // Text mode includes key health lines.
  const textOut = sink();
  assert.equal(await main(['--config', ws.configPath, 'status'], { env: {}, store, now: () => now, stdout: textOut, stderr: sink() }), 0);
  assert.match(textOut.text(), /serve: uptime/);
  assert.match(textOut.text(), /helper-worker \[service\/running, restarts=1\]/);
  assert.match(textOut.text(), /sync outbox backlog: 1/);
});

test('doctor passes all 10 checks when workspace is healthy (Linux systemd and macOS launchd)', async () => {
  const pinned = 'a'.repeat(40);
  const ws = makeWorkspace({ mods: { alpha: { source: 'github:o/r', commit: pinned } } });
  createMod(ws.root, 'alpha', { name: 'alpha', description: 'Alpha mod' });
  const cfg = loadConfig(ws.configPath);
  fs.mkdirSync(cfg.logsDir, { recursive: true });
  const db = openStore(ws.root);
  const now = Date.parse('2026-12-13T10:00:00.000Z');
  db.setMeta('serve_status', JSON.stringify({
    pid: 123,
    started_at: new Date(now - 60_000).toISOString(),
    updated_at: new Date(now - 5_000).toISOString(),
    last_pass_at: new Date(now - 5_000).toISOString(),
    last_pass_duration_ms: 10,
    services: [],
  }));
  db.close();

  const unitDir = tmpDir();
  const { unit, service } = renderUnits(cfg, { binPath: BIN_PATH });
  fs.writeFileSync(path.join(unitDir, `${unit}.service`), service, 'utf8');

  const agentsDir = tmpDir();
  fs.writeFileSync(path.join(agentsDir, `${unit}.plist`), renderPlist(cfg, { binPath: BIN_PATH }), 'utf8');

  const fakeGit = async () => pinned;
  const fakeWhich = (tool) => `/usr/bin/${tool}`;

  for (const [platform, extra] of [['linux', { unitDir }], ['darwin', { agentsDir }]]) {
    const stdout = sink();
    const stderr = sink();
    const code = await main(['--config', ws.configPath, 'doctor', '--json'], {
      env: {}, stdout, stderr, git: fakeGit, which: fakeWhich, platform, binPath: BIN_PATH, now: () => now, ...extra,
    });
    assert.equal(code, 0, `${platform}: ${stdout.text()} ${stderr.text()}`);
    const report = JSON.parse(stdout.text());
    assert.equal(report.ok, true);
    assert.deepEqual(
      report.checks.map((c) => c.check),
      ['config', 'runners', 'mods', 'skills', 'service', 'serve', 'store_integrity', 'schema_version', 'stale_pauses', 'logs_dir'],
    );
    for (const check of report.checks) {
      assert.equal(check.ok, true, `${platform} ${check.check}: ${check.detail}`);
      assert.equal(check.fix, null);
      assert.ok(typeof check.detail === 'string' && check.detail.length > 0);
    }
  }
});

test('doctor reports stale team and recurring task pauses with their timestamps', async () => {
  const ws = makeWorkspace();
  const store = openStore(ws.root);
  try {
    const now = Date.parse('2026-12-13T10:00:00.000Z');
    const pausedAt = new Date(now - STALE_PAUSE_THRESHOLD_MS - 1).toISOString();
    const team = store.createTeam({ name: 'Platform' });
    store.setTeamPaused(team.id, true, pausedAt);
    const task = store.createTask({ title: 'Daily review', member_id: team.lead.id, recurrence: 'adaptive' });
    store.setTaskStatus(task.id, 'paused', { now: pausedAt });
    store.updateTask(task.id, { title: 'Daily review' }, { now: new Date(now - 1000).toISOString() });
    assert.equal(store.getTask(task.id).paused_at, pausedAt);
    const report = await runDoctor({ config: loadConfig(ws.configPath), store, clock: () => now, which: () => '/bin/claude' });
    const check = report.checks.find((item) => item.check === 'stale_pauses');
    assert.equal(check.ok, false);
    assert.match(check.detail, new RegExp(`team Platform since ${pausedAt}`));
    assert.match(check.detail, new RegExp(`task Daily review since ${pausedAt}`));
  } finally { store.close(); }
});

test('doctor accepts pauses at or below the three hour threshold', async () => {
  const ws = makeWorkspace();
  const store = openStore(ws.root);
  try {
    const now = Date.parse('2026-12-13T10:00:00.000Z');
    const at = new Date(now - STALE_PAUSE_THRESHOLD_MS).toISOString();
    const recent = new Date(now - STALE_PAUSE_THRESHOLD_MS + 1).toISOString();
    const team = store.createTeam({ name: 'Platform' });
    store.setTeamPaused(team.id, true, at);
    const task = store.createTask({ title: 'Daily review', member_id: team.lead.id, recurrence: 'adaptive' });
    store.setTaskStatus(task.id, 'paused', { now: recent });
    const report = await runDoctor({ config: loadConfig(ws.configPath), store, clock: () => now, which: () => '/bin/claude' });
    const check = report.checks.find((item) => item.check === 'stale_pauses');
    assert.equal(check.ok, true);
    assert.match(check.detail, new RegExp(`team Platform since ${at}`));
    assert.match(check.detail, new RegExp(`task Daily review since ${recent}`));
  } finally { store.close(); }
});

test('doctor reports failures with fix hints and non-zero exit code for every check', async () => {
  const pinned = 'a'.repeat(40);
  const wrongCommit = 'b'.repeat(40);
  const now = Date.parse('2026-12-13T12:00:00.000Z');

  const runDoctorCli = async (configPath, deps = {}) => {
    const stdout = sink();
    const stderr = sink();
    const code = await main(['--config', configPath, 'doctor', '--json'], {
      env: {}, stdout, stderr, now: () => now, ...deps,
    });
    return { code, report: JSON.parse(stdout.text()), err: stderr.text() };
  };
  const find = (report, name) => report.checks.find((c) => c.check === name);

  // 1. Invalid config
  const badWs = makeWorkspace();
  fs.writeFileSync(badWs.configPath, '{"bogus": true}\n', 'utf8');
  const badCfg = await runDoctorCli(badWs.configPath);
  assert.equal(badCfg.code, 1);
  assert.equal(badCfg.report.ok, false);
  assert.equal(find(badCfg.report, 'config').ok, false);
  assert.equal(find(badCfg.report, 'stale_pauses').detail, 'skipped: config is invalid');
  assert.match(find(badCfg.report, 'config').detail, /unknown config keys: bogus/);
  assert.ok(find(badCfg.report, 'config').fix);

  // 2-5 + 8. runners missing, mod commit mismatch, service mismatch, stale serve snapshot, missing logs_dir
  const ws = makeWorkspace({ mods: { alpha: { source: 'github:o/r', commit: pinned } } });
  createMod(ws.root, 'alpha', { name: 'alpha' });
  const cfg = loadConfig(ws.configPath);
  const db = openStore(ws.root);
  db.setMeta('serve_status', JSON.stringify({
    started_at: new Date(now - 600_000).toISOString(),
    updated_at: new Date(now - SERVE_HEALTHY_MAX_AGE_MS - 5_000).toISOString(),
    services: [],
  }));
  db.close();

  const unitDir = tmpDir();
  fs.writeFileSync(path.join(unitDir, 'crewboss-serve.service'), '[Service]\nExecStart=/usr/bin/node /old/crewboss.js --config /other/crewboss.json serve\n', 'utf8');

  const multi = await runDoctorCli(ws.configPath, {
    which: () => null,
    git: async () => wrongCommit,
    platform: 'linux',
    unitDir,
    binPath: BIN_PATH,
    checkWritable: () => false,
  });
  assert.equal(multi.code, 1);
  assert.equal(find(multi.report, 'config').ok, true);
  assert.equal(find(multi.report, 'runners').ok, false);
  assert.match(find(multi.report, 'runners').detail, /claude/);
  assert.equal(find(multi.report, 'mods').ok, false);
  assert.match(find(multi.report, 'mods').detail, /expected a{12}/);
  assert.equal(find(multi.report, 'service').ok, false);
  assert.match(find(multi.report, 'service').detail, /binary path/);
  assert.equal(find(multi.report, 'serve').ok, false);
  assert.match(find(multi.report, 'serve').detail, /stale/);
  assert.equal(find(multi.report, 'store_integrity').ok, true);
  assert.equal(find(multi.report, 'schema_version').ok, true);
  assert.equal(find(multi.report, 'logs_dir').ok, false);

  // 6. store_integrity fail (corrupt database file)
  const corruptWs = makeWorkspace();
  fs.mkdirSync(path.dirname(storePath(corruptWs.root)), { recursive: true });
  fs.writeFileSync(storePath(corruptWs.root), 'not a sqlite database at all', 'utf8');
  const corrupt = await runDoctorCli(corruptWs.configPath, {
    which: () => '/bin/claude',
    platform: 'linux',
    unitDir: tmpDir(),
  });
  assert.equal(corrupt.code, 1);
  assert.equal(find(corrupt.report, 'store_integrity').ok, false);
  assert.ok(find(corrupt.report, 'store_integrity').fix);

  // 7. schema_version fail (outdated DB, and doctor stays read-only without auto-migrating!)
  const oldWs = makeWorkspace();
  const oldStore = new Store(storePath(oldWs.root), { migrations: MIGRATIONS.slice(0, 31) });
  oldStore.close();
  const outdated = await runDoctorCli(oldWs.configPath, {
    which: () => '/bin/claude',
    platform: 'linux',
    unitDir: tmpDir(),
  });
  assert.equal(outdated.code, 1);
  assert.equal(find(outdated.report, 'schema_version').ok, false);
  assert.match(find(outdated.report, 'schema_version').detail, new RegExp(`v31, expected v${MIGRATIONS.at(-1).version}`));
  // Verify doctor did NOT mutate/migrate the database.
  const stillOld = new Store(storePath(oldWs.root), { migrations: MIGRATIONS.slice(0, 31), reap: false });
  assert.equal(stillOld.version, 31);
  stillOld.close();

  // 8b. logs_dir exists but is not writable (via checkWritable)
  const roWs = makeWorkspace();
  const roCfg = loadConfig(roWs.configPath);
  fs.mkdirSync(roCfg.logsDir, { recursive: true });
  const ro = await runDoctorCli(roWs.configPath, {
    which: () => '/bin/claude',
    platform: 'linux',
    unitDir: tmpDir(),
    checkWritable: () => false,
  });
  assert.equal(ro.code, 1);
  assert.equal(find(ro.report, 'logs_dir').ok, false);
  assert.match(find(ro.report, 'logs_dir').detail, /not writable/);
});

test('doctor runner check awaits async binary resolution without blocking the event loop', async () => {
  const ws = makeWorkspace();
  const cfg = loadConfig(ws.configPath);
  fs.mkdirSync(cfg.logsDir, { recursive: true });

  let timerRanDuringDoctor = false;
  const asyncWhich = async (tool) => {
    await new Promise((resolve) => setTimeout(resolve, 25));
    return `/usr/bin/${tool}`;
  };

  const doctorPromise = runDoctor({
    configPath: ws.configPath,
    which: asyncWhich,
    platform: 'linux',
    unitDir: tmpDir(),
  });
  await new Promise((resolve) => setTimeout(() => {
    timerRanDuringDoctor = true;
    resolve();
  }, 5));
  const report = await doctorPromise;

  assert.equal(timerRanDuringDoctor, true, 'event loop remained responsive during doctor checks');
  assert.equal(report.checks.find((c) => c.check === 'runners').ok, true);
});
