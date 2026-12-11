import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { runAgent } from '../src/agent.js';
import { main } from '../src/cli.js';
import { loadConfig } from '../src/config.js';
import { syncConfigTasks } from '../src/recurring.js';
import { runRecurringTask } from '../src/round.js';
import { openStore } from '../src/store.js';
import { RECURRING_TASK, answerWith, fakeLaunch, fakeSyncExtension, makeTaskWorkspace, makeWorkspace, sink } from './helpers.js';

const FINDING = { title: 'Broken', severity: 'high', evidence: 'e', proposal: 'p' };
const ISSUES = answerWith({ status: 'issues', summary: 'One issue', findings: [FINDING] });

function withStore(root, fn) {
  const store = openStore(root);
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

function syncedTask(config) {
  return withStore(config.root, (store) => {
    syncConfigTasks(store, config);
    return store.getTask('audit');
  });
}

test('an agent run is recorded with candidate, exit code, duration and log dir', async () => {
  const { root, configPath } = makeWorkspace();
  const config = loadConfig(configPath);
  await runAgent(config, 'dev', 'Task', { launch: fakeLaunch(), stdout: sink(), stderr: sink() });
  withStore(root, (store) => {
    const [run] = store.listRuns({ kind: 'agent' });
    assert.equal(run.name, 'dev');
    assert.equal(run.status, 'ok');
    assert.equal(run.tool, 'claude');
    assert.equal(run.model, 'sonnet');
    assert.equal(run.exit_code, 0);
    assert.equal(run.dry_run, 0);
    assert.ok(run.duration_ms >= 0);
    assert.ok(run.log_dir.startsWith(path.join(config.logsDir, 'agents', 'dev')));
    assert.ok(path.isAbsolute(run.work_dir));
  });
});

test('agent dry runs, failures and unusable tiers are recorded too', async () => {
  const { root, configPath } = makeWorkspace();
  const config = loadConfig(configPath);
  const io = { stdout: sink(), stderr: sink() };
  await runAgent(config, 'dev', 'Task', { dryRun: true, ...io });
  await runAgent(config, 'dev', 'Task', { launch: fakeLaunch({ returncode: 4, duration: 120 }), ...io });
  await runAgent(config, 'dev', 'Task', { size: 'large', ...io });
  withStore(root, (store) => {
    const [unusable, failed, dry] = store.listRuns({ kind: 'agent' });
    assert.equal(dry.dry_run, 1);
    assert.equal(dry.status, 'ok');
    assert.equal(failed.status, 'error');
    assert.equal(failed.exit_code, 4);
    assert.equal(failed.summary, 'agent exited 4');
    assert.equal(unusable.status, 'skipped');
    assert.match(unusable.summary, /claude:opus: paid model not allowed/);
    assert.equal(typeof unusable.log_dir, 'string');
    assert.ok(unusable.log_dir.length > 0);
    assert.match(fs.readFileSync(path.join(unusable.log_dir, 'agent.log'), 'utf8'), /Skipped candidate: tool=claude model=opus.*paid model not allowed/);
  });
});

test('a recurring task run and its report with findings are kept in the history', async () => {
  const { root, configPath } = makeTaskWorkspace();
  const config = loadConfig(configPath);
  const task = syncedTask(config);
  await runRecurringTask(config, task, {
    which: () => '/bin/claude', launch: fakeLaunch({ answer: ISSUES }), stdout: sink(), stderr: sink(),
  });
  withStore(root, (store) => {
    const [run] = store.listRuns({ kind: 'task', taskId: task.id });
    assert.equal(run.status, 'issues');
    assert.equal(run.tool, 'claude');
    assert.equal(run.exit_code, 0);
    const [open] = store.openTasks('project-20');
    assert.equal(open.title, 'Broken');
    const [summary] = store.listReports({ source: 'audit' });
    const report = store.getReport(summary.id);
    assert.equal(report.run_id, run.id);
    assert.equal(report.project, 'project-20');
    assert.equal(report.status, 'issues');
    assert.deepEqual(report.findings.map((f) => [f.title, f.task_id]), [['Broken', open.id]]);
  });
});

test('recurring task run logs dropped invalid findings and publishes valid findings', async () => {
  const { root, configPath } = makeTaskWorkspace();
  const config = loadConfig(configPath);
  const task = syncedTask(config);
  const answer = answerWith({ status: 'issues', summary: 'One issue', findings: [FINDING,
    { title: 'Bad', severity: 'urgent', evidence: 'e', proposal: 'p' }] });
  const code = await runRecurringTask(config, task, {
    which: () => '/bin/claude', launch: fakeLaunch({ answer }), stdout: sink(), stderr: sink(),
  });
  assert.equal(code, 0);
  withStore(root, (store) => {
    const [run] = store.listRuns({ kind: 'task' });
    assert.match(fs.readFileSync(path.join(run.log_dir, 'agent.log'), 'utf8'), /dropped 1 invalid findings/);
    assert.deepEqual(store.getReport(store.listReports()[0].id).findings.map((item) => item.title), ['Broken']);
  });
});

test('the report stays in the local history and run still succeeds when a sync extension fails', async () => {
  const { root, configPath } = makeTaskWorkspace();
  const config = loadConfig(configPath);
  const task = syncedTask(config);
  const ext = fakeSyncExtension({ fail: (op) => { if (op === 'publish_report') throw new Error('sync down'); } });
  const stderr = sink();
  const code = await runRecurringTask(config, task, {
    syncExtensions: { remote: ext }, which: () => '/bin/claude', launch: fakeLaunch({ answer: ISSUES }), stdout: sink(), stderr,
  });
  assert.equal(code, 0);
  assert.match(stderr.text(), /sync remote publish_report: sync down/);
  withStore(root, (store) => {
    const [report] = store.listReports({ source: 'audit' });
    assert.equal(report.status, 'issues');
    assert.equal(store.listRuns({ kind: 'task' })[0].status, 'issues');
    assert.equal(store.listPendingOutbox({ extension: 'remote' }).filter((e) => e.op === 'publish_report').length, 1);
  });
});

test('a held task lock skips cleanly without creating a duplicate run', async () => {
  const { root, configPath } = makeTaskWorkspace();
  const config = loadConfig(configPath);
  const task = syncedTask(config);
  const lockFile = path.join(config.logsDir, 'tasks', `${task.id}.lock`);
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  fs.writeFileSync(lockFile, '999999\n');
  const code = await runRecurringTask(config, task, {
    lock: { isAlive: () => true }, launch: fakeLaunch(), stdout: sink(), stderr: sink(),
  });
  assert.equal(code, 0);
  withStore(root, (store) => {
    assert.equal(store.listRuns({ kind: 'task' }).length, 0);
  });
});

test('a recurring task dry run prints prompt and records neither a run nor a report', async () => {
  const { root, configPath } = makeTaskWorkspace();
  const config = loadConfig(configPath);
  const task = syncedTask(config);
  const stdout = sink();
  await runRecurringTask(config, task, {
    dryRun: true, which: () => '/bin/claude', launch: fakeLaunch({ answer: ISSUES }), stdout, stderr: sink(),
  });
  assert.match(JSON.parse(stdout.text()).prompt, /Audit/);
  withStore(root, (store) => {
    assert.equal(store.listRuns({ kind: 'task' }).length, 0);
    assert.equal(store.listReports().length, 0);
  });
});

test('by default without sync extensions, tasks live in SQLite and each run stores one report', async () => {
  const { root, configPath } = makeTaskWorkspace();
  const config = loadConfig(configPath);
  const task = syncedTask(config);
  assert.deepEqual(config.sync, []);
  const options = { which: () => '/bin/claude', launch: fakeLaunch({ answer: ISSUES }), stdout: sink(), stderr: sink() };
  assert.equal(await runRecurringTask(config, task, options), 0);
  assert.equal(await runRecurringTask(config, task, options), 0);
  withStore(root, (store) => {
    const open = store.openTasks('project-20');
    assert.deepEqual(open.map((t) => [t.title, t.assignee]), [['Broken', 'Ops']]);
    const reports = store.listReports({ source: 'audit' });
    assert.equal(reports.length, 2);
    for (const { id } of reports) assert.equal(store.getReport(id).findings[0].task_id, open[0].id);
  });
  assert.ok(!fs.existsSync(path.join(root, 'reports')));
});

test('the CLI runs a synced recurring task against the store by default', async () => {
  const { root } = makeTaskWorkspace([RECURRING_TASK]);
  const launch = fakeLaunch({ answer: ISSUES });
  const code = await main(['task', 'run', 'audit'], { cwd: root, env: {}, launch, which: () => '/bin/claude', stdout: sink(), stderr: sink() });
  assert.equal(code, 0);
  withStore(root, (store) => {
    assert.equal(store.openTasks('project-20').length, 1);
    assert.equal(store.listRuns({ kind: 'task' }).length, 1);
  });
});
