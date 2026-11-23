import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { loadConfig } from '../src/config.js';
import { listRoutines, runRoutine } from '../src/routines.js';
import { FileTracker } from '../src/trackers/file.js';
import { ROUTINE, answerWith, fakeLaunch, fakeTracker, makeRoutineWorkspace, onlyRunDir, sink } from './helpers.js';

const OK = answerWith({ status: 'ok', summary: 'All good', findings: [] });
const sizedRoutine = (size = 'medium') => {
  const routine = { ...ROUTINE, name: 'audit-size', size };
  delete routine.tool;
  delete routine.model;
  return routine;
};

function setup(routine = ROUTINE, config = {}) {
  const ws = makeRoutineWorkspace([routine], config);
  const cfg = loadConfig(ws.configPath);
  return { ...ws, config: cfg, routine: cfg.routines[0], tracker: fakeTracker(), stdout: sink(), stderr: sink() };
}

function run(ctx, opts = {}) {
  return runRoutine(ctx.config, ctx.routine, {
    tracker: ctx.tracker,
    which: () => '/bin/claude',
    collect: async () => '',
    stdout: ctx.stdout,
    stderr: ctx.stderr,
    ...opts,
  });
}

const runDirOf = (ctx) => onlyRunDir(path.join(ctx.config.logsDir, 'routines', ctx.routine.name));

test('a routine with size runs the agent read-only and publishes one ok report', async () => {
  const ctx = setup(sizedRoutine());
  const launch = fakeLaunch({ answer: OK });
  assert.equal(await run(ctx, { launch }), 0);
  const [call] = launch.calls;
  assert.equal(call.opts.mode, 'read');
  assert.equal(call.candidate.model, 'sonnet');
  assert.equal(call.workDir, ctx.root);
  assert.equal(call.opts.timeoutSeconds, 15 * 60);
  const reports = ctx.tracker.reports();
  assert.equal(reports.length, 1);
  assert.equal(reports[0].status, 'ok');
  assert.equal(reports[0].summary, 'All good');
  assert.match(reports[0].title, /^audit-size \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
});

test('a routine with size is skipped with one report when no candidate is usable', async () => {
  const ctx = setup(sizedRoutine('large'));
  const launch = fakeLaunch({ answer: OK });
  assert.equal(await run(ctx, { launch }), 0);
  assert.equal(launch.calls.length, 0);
  const reports = ctx.tracker.reports();
  assert.equal(reports.length, 1);
  assert.equal(reports[0].status, 'skipped');
  assert.match(reports[0].summary, /no candidate is usable: paid model not allowed/);
});

test('collect timeout defaults to ten minutes and uses the configured value', async () => {
  for (const [extra, expected] of [[{}, 600], [{ collect_timeout_minutes: 12 }, 720]]) {
    const ctx = setup({ ...ROUTINE, collect: 'echo data', ...extra });
    const seen = [];
    const collect = async (command, timeout, opts) => {
      seen.push([command, timeout, opts.cwd]);
      return 'data';
    };
    await run(ctx, { collect, launch: fakeLaunch({ answer: OK }) });
    assert.deepEqual(seen, [['echo data', expected, ctx.root]]);
    assert.equal(fs.readFileSync(path.join(runDirOf(ctx), 'collect.txt'), 'utf8'), 'data');
  }
});

test('the prompt has preamble, routine prompt, open tasks, collected data and the read instruction', async () => {
  const ctx = setup({ ...ROUTINE, collect: 'x' }, { preamble: 'Workspace rules.' });
  ctx.tracker.tasks.push({ id: 'T-1', title: 'Known issue', assignee: '12', project: 'project-20' });
  const launch = fakeLaunch({ answer: OK });
  await run(ctx, { launch, collect: async () => 'collected rows' });
  const { prompt } = launch.calls[0];
  const parts = ['Workspace rules.', 'Audit', 'T-1: Known issue', '# Collected data\n\ncollected rows', 'Do not edit files'];
  const positions = parts.map((p) => prompt.indexOf(p));
  assert.ok(positions.every((i) => i >= 0), prompt);
  assert.deepEqual(positions, [...positions].sort((a, b) => a - b));
  assert.equal(fs.readFileSync(path.join(runDirOf(ctx), 'prompt.txt'), 'utf8'), prompt);
});

test('write mode adds write_instructions and launches in write mode with allowed_tools', async () => {
  const ctx = setup({ ...ROUTINE, mode: 'write', allowed_tools: ['Edit'] }, { write_instructions: 'Fix what you are sure of.' });
  const launch = fakeLaunch({ answer: OK });
  await run(ctx, { launch });
  const [call] = launch.calls;
  assert.equal(call.opts.mode, 'write');
  assert.deepEqual(call.opts.allowedTools, ['Edit']);
  assert.match(call.prompt, /Fix what you are sure of\.\n\nReturn the Markdown report/);
  assert.ok(!call.prompt.includes('Do not edit files'));
});

test('large collected data goes as an attachment path instead of inline', async () => {
  const ctx = setup({ ...ROUTINE, collect: 'x' });
  const launch = fakeLaunch({ answer: OK });
  await run(ctx, { launch, collect: async () => 'x'.repeat(70_000) });
  const [call] = launch.calls;
  const collectPath = path.join(call.runDir, 'collect.txt');
  assert.equal(call.opts.attachment, collectPath);
  assert.ok(call.prompt.includes(`Read the attached context file: ${collectPath}`));
  assert.ok(!call.prompt.includes('x'.repeat(1000)));
});

test('issues create deduplicated tasks and one report linking them', async () => {
  const ctx = setup();
  ctx.tracker.tasks.push({ id: 'existing', title: 'Known', assignee: '12', project: 'project-20' });
  const findings = [
    { title: 'Known', severity: 'high', evidence: 'e', proposal: 'p' },
    { title: 'New one', severity: 'medium', evidence: 'e', proposal: 'p' },
    { title: 'New one', severity: 'medium', evidence: 'e', proposal: 'p' },
    { title: 'Nit', severity: 'low', evidence: 'e', proposal: 'p' },
  ];
  await run(ctx, { launch: fakeLaunch({ answer: answerWith({ status: 'issues', summary: 'Found', findings }, 'Markdown body') }) });
  const created = ctx.tracker.calls.filter(([op]) => op === 'createTask');
  assert.equal(created.length, 1);
  assert.equal(created[0][1].title, 'New one');
  const reports = ctx.tracker.reports();
  assert.equal(reports.length, 1);
  assert.deepEqual(reports[0].findings.map((f) => f.task), ['existing', 'task-2', 'task-2', undefined]);
  assert.match(reports[0].body, /^Markdown body/);
  assert.ok(!reports[0].body.includes('```json'));
});

test('an agent that exits non-zero yields one error report and its answer is not parsed', async () => {
  const ctx = setup(sizedRoutine());
  const launch = async (candidate, prompt, runDir) => {
    fs.writeFileSync(path.join(runDir, 'agent.log'), 'Failed early\n');
    fs.writeFileSync(path.join(runDir, 'answer.md'), answerWith({ status: 'ok', summary: 'Should not be parsed', findings: [] }));
    return { returncode: 1, duration: 3 };
  };
  assert.equal(await run(ctx, { launch }), 1);
  const reports = ctx.tracker.reports();
  assert.equal(reports.length, 1);
  assert.equal(reports[0].status, 'error');
  assert.match(reports[0].summary, /^agent exited 1; log: Failed early/);
  assert.ok(!reports[0].summary.includes('Should not be parsed'));
  assert.deepEqual(reports[0].findings, []);
});

test('an invalid answer yields an error report with the tails of agent.log, answer.md and collect.txt', async () => {
  const ctx = setup({ ...ROUTINE, collect: 'x' });
  assert.equal(await run(ctx, { launch: fakeLaunch({ answer: 'no json here' }), collect: async () => 'collected' }), 1);
  const [report] = ctx.tracker.reports();
  assert.equal(report.status, 'error');
  assert.match(report.summary, /missing fenced JSON report; raw tail: no json here/);
  assert.match(report.body, /^Error: missing fenced JSON report/);
  for (const name of ['agent.log', 'answer.md', 'collect.txt']) assert.match(report.body, new RegExp(`--- ${name} tail ---`));
  const status = JSON.parse(fs.readFileSync(path.join(runDirOf(ctx), 'status.json'), 'utf8'));
  assert.equal(status.status, 'error');
});

test('an agent timeout yields one error report', async () => {
  const ctx = setup();
  const launch = async () => { throw new Error('process timed out after 900s'); };
  assert.equal(await run(ctx, { launch }), 1);
  const reports = ctx.tracker.reports();
  assert.equal(reports.length, 1);
  assert.match(reports[0].summary, /timed out/);
});

test('a missing binary reports a clear error with PATH', async () => {
  const ctx = setup();
  const saved = process.env.PATH;
  process.env.PATH = '/custom/bin';
  try {
    assert.equal(await run(ctx, { which: () => null, launch: fakeLaunch({ answer: OK }) }), 1);
  } finally {
    process.env.PATH = saved;
  }
  const [report] = ctx.tracker.reports();
  assert.equal(report.status, 'error');
  assert.match(report.summary, /claude/);
  assert.match(report.summary, /\/custom\/bin/);
});

test('a held lock publishes one skipped report without running anything', async () => {
  const ctx = setup();
  const lockFile = path.join(ctx.config.logsDir, 'routines', 'audit.lock');
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  fs.writeFileSync(lockFile, '999999\n');
  const launch = fakeLaunch({ answer: OK });
  assert.equal(await run(ctx, { launch, lock: { isAlive: () => true } }), 0);
  assert.equal(launch.calls.length, 0);
  const reports = ctx.tracker.reports();
  assert.equal(reports.length, 1);
  assert.equal(reports[0].status, 'skipped');
  assert.match(reports[0].summary, /lock is held/);
  assert.match(ctx.stdout.text(), /audit: skipped: already running/);
  assert.equal(fs.readFileSync(lockFile, 'utf8'), '999999\n');
});

test('a stale lock is cleaned and the routine runs', async () => {
  const ctx = setup();
  const lockFile = path.join(ctx.config.logsDir, 'routines', 'audit.lock');
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  fs.writeFileSync(lockFile, '999999\n');
  const launch = fakeLaunch({ answer: OK });
  assert.equal(await run(ctx, { launch, lock: { isAlive: () => false } }), 0);
  assert.equal(launch.calls.length, 1);
  assert.equal(ctx.tracker.reports()[0].status, 'ok');
});

test('the lock is released after the run, also on error', async () => {
  const ctx = setup();
  const lockFile = path.join(ctx.config.logsDir, 'routines', 'audit.lock');
  await run(ctx, { launch: fakeLaunch({ answer: OK }) });
  assert.ok(!fs.existsSync(lockFile));
  await run(ctx, { launch: fakeLaunch({ returncode: 3 }) });
  assert.ok(!fs.existsSync(lockFile));
});

test('every outcome publishes exactly one report', async () => {
  const outcomes = [
    [ROUTINE, { launch: fakeLaunch({ answer: OK }) }],
    [ROUTINE, { launch: fakeLaunch({ answer: answerWith({ status: 'issues', summary: 's', findings: [{ title: 't', severity: 'high', evidence: 'e', proposal: 'p' }] }) }) }],
    [ROUTINE, { launch: fakeLaunch({ returncode: 2 }) }],
    [ROUTINE, { launch: fakeLaunch({ answer: 'garbage' }) }],
    [sizedRoutine('large'), { launch: fakeLaunch() }],
  ];
  for (const [routine, opts] of outcomes) {
    const ctx = setup(routine);
    await run(ctx, opts);
    assert.equal(ctx.tracker.reports().length, 1);
  }
});

test('dry run launches but writes nothing to the tracker and prints the report', async () => {
  const ctx = setup();
  const findings = [{ title: 'Broken', severity: 'high', evidence: 'e', proposal: 'p' }];
  const code = await run(ctx, { dryRun: true, launch: fakeLaunch({ answer: answerWith({ status: 'issues', summary: 'One', findings }) }) });
  assert.equal(code, 0);
  assert.deepEqual(ctx.tracker.calls.map(([op]) => op), ['openTasks', 'openTasks']);
  assert.match(ctx.stdout.text(), /DRY RUN report audit: .* \[issues\]/);
  assert.match(ctx.stdout.text(), /DRY RUN task project project-20: Broken \(assignee 12\)/);
});

test('a tracker failure while publishing exits 1', async () => {
  const ctx = setup();
  ctx.tracker.publishReport = async () => { throw new Error('tracker down'); };
  assert.equal(await run(ctx, { launch: fakeLaunch({ answer: OK }) }), 1);
  assert.match(ctx.stderr.text(), /audit: reporting error: tracker down/);
});

test('runs write status.json and logs under <logs_dir>/routines/<name>', async () => {
  const ctx = setup();
  await run(ctx, { launch: fakeLaunch({ answer: OK }) });
  const runDir = runDirOf(ctx);
  assert.match(path.basename(runDir), /^\d{8}-\d{4}$/);
  const status = JSON.parse(fs.readFileSync(path.join(runDir, 'status.json'), 'utf8'));
  assert.equal(status.status, 'ok');
  assert.equal(status.summary, 'All good');
  assert.match(status.time, /T/);
  assert.ok(fs.existsSync(path.join(runDir, 'agent.log')));
  assert.ok(fs.existsSync(path.join(runDir, 'answer.md')));
});

test('works end to end with the file tracker', async () => {
  const ctx = setup();
  const tracker = new FileTracker(path.join(ctx.root, 'reports'));
  const findings = [{ title: 'Broken', severity: 'high', evidence: 'e', proposal: 'p' }];
  const launch = fakeLaunch({ answer: answerWith({ status: 'issues', summary: 'One', findings }) });
  await run(ctx, { tracker, launch });
  await run(ctx, { tracker, launch });
  const open = await tracker.openTasks('project-20');
  assert.equal(open.length, 1, 'the second run reuses the open task');
  const reports = fs.readdirSync(path.join(ctx.root, 'reports', 'audit')).filter((f) => f.endsWith('.json'));
  assert.equal(reports.length, 2);
});

test('list shows each routine with its last status', async () => {
  const sized = sizedRoutine();
  const ws = makeRoutineWorkspace([ROUTINE, { ...sized, enabled: false }]);
  const config = loadConfig(ws.configPath);
  await runRoutine(config, config.routines[0], {
    tracker: fakeTracker(), which: () => '/bin/claude', launch: fakeLaunch({ answer: OK }), stdout: sink(), stderr: sink(),
  });
  const out = sink();
  listRoutines(config, { stdout: out });
  const [first, second] = out.text().trim().split('\n');
  assert.match(first, /^audit\s+on\s+tool=claude model=sonnet {2}hourly {2}\S+T\S+ {2}ok$/);
  assert.match(second, /^audit-size\s+off size=medium {2}hourly {2}- {2}-$/);
});
