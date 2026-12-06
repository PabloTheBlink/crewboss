import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { runAgent } from '../src/agent.js';
import { main } from '../src/cli.js';
import { loadConfig } from '../src/config.js';
import { runRoutine } from '../src/routines.js';
import { openStore } from '../src/store.js';
import { ROUTINE, answerWith, fakeLaunch, fakeTracker, makeRoutineWorkspace, makeWorkspace, sink } from './helpers.js';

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
    assert.equal(unusable.log_dir, null);
  });
});

test('a routine run and its report with findings are kept in the history', async () => {
  const { root, configPath } = makeRoutineWorkspace();
  const config = loadConfig(configPath);
  const tracker = fakeTracker();
  await runRoutine(config, config.routines[0], {
    tracker, which: () => '/bin/claude', launch: fakeLaunch({ answer: ISSUES }), stdout: sink(), stderr: sink(),
  });
  withStore(root, (store) => {
    const [run] = store.listRuns({ kind: 'routine', name: 'audit' });
    assert.equal(run.status, 'issues');
    assert.equal(run.tool, 'claude');
    assert.equal(run.exit_code, 0);
    const [summary] = store.listReports({ source: 'audit' });
    const report = store.getReport(summary.id);
    assert.equal(report.run_id, run.id);
    assert.equal(report.project, 'project-20');
    assert.equal(report.status, 'issues');
    assert.deepEqual(report.findings.map((f) => [f.title, f.task_id]), [['Broken', 'task-1']]);
  });
});

test('routine run logs dropped invalid findings and publishes valid findings', async () => {
  const { root, configPath } = makeRoutineWorkspace();
  const config = loadConfig(configPath);
  const answer = answerWith({ status: 'issues', summary: 'One issue', findings: [FINDING,
    { title: 'Bad', severity: 'urgent', evidence: 'e', proposal: 'p' }] });
  const code = await runRoutine(config, config.routines[0], {
    tracker: fakeTracker(), which: () => '/bin/claude', launch: fakeLaunch({ answer }), stdout: sink(), stderr: sink(),
  });
  assert.equal(code, 0);
  withStore(root, (store) => {
    const [run] = store.listRuns({ kind: 'routine' });
    assert.match(fs.readFileSync(path.join(run.log_dir, 'agent.log'), 'utf8'), /dropped 1 invalid findings/);
    assert.deepEqual(store.getReport(store.listReports()[0].id).findings.map((item) => item.title), ['Broken']);
  });
});

test('the report stays in the local history when the tracker fails', async () => {
  const { root, configPath } = makeRoutineWorkspace();
  const config = loadConfig(configPath);
  const tracker = fakeTracker();
  tracker.publishReport = async () => { throw new Error('tracker down'); };
  const code = await runRoutine(config, config.routines[0], {
    tracker, which: () => '/bin/claude', launch: fakeLaunch({ answer: ISSUES }), stdout: sink(), stderr: sink(),
  });
  assert.equal(code, 1);
  withStore(root, (store) => {
    const [report] = store.listReports({ source: 'audit' });
    assert.equal(report.status, 'issues');
    assert.equal(store.listRuns({ kind: 'routine' })[0].status, 'issues');
  });
});

test('a skipped routine (lock held) is recorded with its report', async () => {
  const { root, configPath } = makeRoutineWorkspace();
  const config = loadConfig(configPath);
  const lockFile = path.join(config.logsDir, 'routines', 'audit.lock');
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  fs.writeFileSync(lockFile, '999999\n');
  await runRoutine(config, config.routines[0], {
    tracker: fakeTracker(), lock: { isAlive: () => true }, launch: fakeLaunch(), stdout: sink(), stderr: sink(),
  });
  withStore(root, (store) => {
    const [run] = store.listRuns({ kind: 'routine' });
    assert.equal(run.status, 'skipped');
    assert.equal(run.log_dir, null);
    assert.equal(store.listReports()[0].status, 'skipped');
  });
});

test('a routine dry run is recorded but its report is not', async () => {
  const { root, configPath } = makeRoutineWorkspace();
  const config = loadConfig(configPath);
  await runRoutine(config, config.routines[0], {
    dryRun: true, tracker: fakeTracker(), which: () => '/bin/claude', launch: fakeLaunch({ answer: ISSUES }), stdout: sink(), stderr: sink(),
  });
  withStore(root, (store) => {
    const [run] = store.listRuns({ kind: 'routine' });
    assert.equal(run.dry_run, 1);
    assert.equal(run.status, 'issues');
    assert.equal(store.listReports().length, 0);
  });
});

test('with the default local tracker, tasks live in SQLite and each run stores one report', async () => {
  const { root, configPath } = makeRoutineWorkspace();
  const config = loadConfig(configPath);
  assert.deepEqual(config.tracker, { type: 'local' });
  const options = { which: () => '/bin/claude', launch: fakeLaunch({ answer: ISSUES }), stdout: sink(), stderr: sink() };
  assert.equal(await runRoutine(config, config.routines[0], options), 0);
  assert.equal(await runRoutine(config, config.routines[0], options), 0);
  withStore(root, (store) => {
    const open = store.openTasks('project-20');
    assert.deepEqual(open.map((t) => [t.title, t.assignee]), [['Broken', '12']]);
    const reports = store.listReports({ source: 'audit' });
    assert.equal(reports.length, 2);
    for (const { id } of reports) assert.equal(store.getReport(id).findings[0].task_id, open[0].id);
  });
  assert.ok(!fs.existsSync(path.join(root, 'reports')));
});

test('the CLI runs a routine with the local tracker by default', async () => {
  const { root } = makeRoutineWorkspace([ROUTINE]);
  const launch = fakeLaunch({ answer: ISSUES });
  const code = await main(['routines', 'run', 'audit'], { cwd: root, env: {}, launch, which: () => '/bin/claude', stdout: sink(), stderr: sink() });
  assert.equal(code, 0);
  withStore(root, (store) => {
    assert.equal(store.openTasks('project-20').length, 1);
    assert.equal(store.listRuns({ kind: 'routine' }).length, 1);
  });
});
