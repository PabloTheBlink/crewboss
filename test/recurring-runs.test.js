import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { loadConfig } from '../src/config.js';
import { syncConfigTasks } from '../src/recurring.js';
import { runRecurringTask } from '../src/round.js';
import { openStore } from '../src/store.js';
import { FileSync } from '../src/sync/file.js';
import {
  RECURRING_TASK, answerWith, fakeLaunch, fakeSyncExtension, makeTaskWorkspace, onlyRunDir, sink,
} from './helpers.js';

const OK = answerWith({ status: 'ok', summary: 'All good', findings: [] });
const sizedTask = (size = 'medium') => {
  const task = { ...RECURRING_TASK, name: 'audit-size', size };
  delete task.tool;
  delete task.model;
  return task;
};

function setup(taskCfg = RECURRING_TASK, config = {}) {
  const ws = makeTaskWorkspace([taskCfg], config);
  const cfg = loadConfig(ws.configPath);
  const store = openStore(ws.root);
  syncConfigTasks(store, cfg);
  const task = store.getTask(taskCfg.name);
  return { ...ws, config: cfg, store, task, sync: fakeSyncExtension(), stdout: sink(), stderr: sink() };
}

function run(ctx, opts = {}) {
  return runRecurringTask(ctx.config, ctx.task, {
    store: ctx.store,
    syncExtensions: { fake: ctx.sync },
    which: () => '/bin/claude',
    collect: async () => '',
    stdout: ctx.stdout,
    stderr: ctx.stderr,
    ...opts,
  });
}

const runDirOf = (ctx) => onlyRunDir(path.join(ctx.config.logsDir, 'tasks', ctx.task.id));

function teamMessages(ctx, team) {
  return ctx.store.listMessages('team', team.id, { conversationOnly: true });
}

// 1. notify.send alerts the configured team once with the routine author and tracker reference
test('notify.send alerts the team thread with author and tracker reference when owned by team lead, and wakes team for non-lead', async () => {
  // Lead-owned config task -> posts alert directly to team conversation with author & Report URL.
  const leadCtx = setup({ ...RECURRING_TASK, member: 'Nova', team: 'Nova' });
  const team = leadCtx.store.getTeam('Nova');
  leadCtx.sync.publishReport = async () => ({ url: 'https://tracker.example/report/42' });
  const answer = answerWith({
    status: 'issues', summary: 'All good',
    findings: [{ title: 'Broken build', severity: 'high', evidence: 'e', proposal: 'p' }],
    notify: { send: true, message: 'Please review this' },
  });
  assert.equal(await run(leadCtx, { launch: fakeLaunch({ answer }) }), 0);
  const messages = teamMessages(leadCtx, team);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].text, 'Please review this\nReport: https://tracker.example/report/42');
  assert.equal(messages[0].author, 'Nova');
  leadCtx.store.close();

  // Non-lead team member config task -> routes alert to lead inbox and wakes the team.
  const memberCtx = setup({ ...RECURRING_TASK, member: 'Ops', team: 'Nova' });
  const team2 = memberCtx.store.getTeam('Nova');
  memberCtx.sync.publishReport = async () => ({ url: 'https://tracker.example/report/42' });
  assert.equal(await run(memberCtx, { launch: fakeLaunch({ answer }) }), 0);
  const leadInbox = memberCtx.store.unreadMessages('member', team2.lead.id, { kind: 'update' });
  assert.equal(leadInbox.length, 1);
  assert.match(leadInbox[0].text, /Please review this\nReport: https:\/\/tracker\.example\/report\/42/);
  assert.deepEqual(memberCtx.store.pendingWakeReasons('team', team2.id), ['update from audit']);
  memberCtx.store.close();
});

// 2. a high finding alerts the team with a clipped summary when notify.send is false
test('a high finding alerts the team with a clipped summary when notify.send is false', async () => {
  const ctx = setup({ ...RECURRING_TASK, member: 'Nova', team: 'Nova' });
  const team = ctx.store.getTeam('Nova');
  const answer = answerWith({
    status: 'issues', summary: 'Attention',
    findings: [{ title: 'Broken build', severity: 'high', evidence: 'e', proposal: 'p' }],
    notify: { send: false, message: 'Ignore me' },
  });
  assert.equal(await run(ctx, { launch: fakeLaunch({ answer }) }), 0);
  assert.equal(teamMessages(ctx, team)[0].text, 'Attention — 1 high findings: Broken build…');
  ctx.store.close();
});

// 3. critical findings alert the team and create high-priority tasks
test('critical findings alert the team and create high-priority tasks', async () => {
  const ctx = setup({ ...RECURRING_TASK, member: 'Nova', team: 'Nova' });
  const team = ctx.store.getTeam('Nova');
  const answer = answerWith({
    status: 'issues', summary: 'Urgent',
    findings: [{ title: 'Outage', severity: 'critical', evidence: 'e', proposal: 'p' }],
  });
  await run(ctx, { launch: fakeLaunch({ answer }) });
  assert.equal(teamMessages(ctx, team)[0].text, 'Urgent — 1 high findings: Outage…');
  assert.equal(ctx.sync.upserts()[0].task.priority, 'high');
  assert.equal(ctx.store.listTasks({ recurring: false })[0].priority, 'high');
  ctx.store.close();
});

// 4. low findings or a routine without team send no messages
test('low findings send no messages and a standalone task does not alert unrelated teams', async () => {
  const low = setup({ ...RECURRING_TASK, member: 'Nova', team: 'Nova' });
  const team = low.store.getTeam('Nova');
  const answer = answerWith({
    status: 'issues', summary: 'Minor',
    findings: [{ title: 'Cosmetic', severity: 'low', evidence: 'e', proposal: 'p' }],
  });
  await run(low, { launch: fakeLaunch({ answer }) });
  assert.deepEqual(teamMessages(low, team), []);
  low.store.close();

  const noTeam = setup();
  const idleTeam = noTeam.store.createTeam({ name: 'Nova' });
  await run(noTeam, {
    launch: fakeLaunch({ answer: answerWith({ status: 'ok', summary: 'Alert', findings: [], notify: { send: true, message: 'Hi' } }) }),
  });
  assert.deepEqual(teamMessages(noTeam, idleTeam), []);
  assert.equal(noTeam.store.listMessages('task', noTeam.task.id, { conversationOnly: true })[0].text, 'Hi');
  noTeam.store.close();
});

// 5 (was 7). a dry run never sends a team alert
test('a dry run never sends a team or task alert', async () => {
  const ctx = setup({ ...RECURRING_TASK, member: 'Nova', team: 'Nova' });
  const team = ctx.store.getTeam('Nova');
  const answer = answerWith({ status: 'ok', summary: 'All good', findings: [], notify: { send: true, message: 'Hi' } });
  await run(ctx, { dryRun: true, launch: fakeLaunch({ answer }) });
  assert.deepEqual(teamMessages(ctx, team), []);
  ctx.store.close();
});

// 6 (was 8). a routine with size runs the agent read-only and publishes one ok report
test('a recurring task with size runs the agent read-only and publishes one ok report', async () => {
  const ctx = setup(sizedTask());
  const launch = fakeLaunch({ answer: OK });
  assert.equal(await run(ctx, { launch }), 0);
  const [call] = launch.calls;
  assert.equal(call.opts.mode, 'read');
  assert.equal(call.candidate.model, 'sonnet');
  assert.equal(call.workDir, ctx.root);
  assert.equal(call.opts.timeoutSeconds, 15 * 60);
  const reports = ctx.sync.reports();
  assert.equal(reports.length, 1);
  assert.equal(reports[0].status, 'ok');
  assert.equal(reports[0].summary, 'All good');
  assert.match(reports[0].title, /^audit-size \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  ctx.store.close();
});

// 7 (was 9). a routine with size is skipped with one report when no candidate is usable
test('a recurring task with size is skipped with one report when no candidate is usable', async () => {
  const ctx = setup(sizedTask('large'));
  const launch = fakeLaunch({ answer: OK });
  assert.equal(await run(ctx, { launch }), 0);
  assert.equal(launch.calls.length, 0);
  const reports = ctx.sync.reports();
  assert.equal(reports.length, 1);
  assert.equal(reports[0].status, 'skipped');
  assert.match(reports[0].summary, /No usable candidate: claude:opus: paid model not allowed/);
  ctx.store.close();
});

// 8 (was 10). collect timeout defaults to ten minutes and uses the configured value
test('collect timeout defaults to ten minutes and uses the configured value', async () => {
  for (const [extra, expected] of [[{}, 600], [{ collect_timeout_minutes: 12 }, 720]]) {
    const ctx = setup({ ...RECURRING_TASK, collect: 'echo data', ...extra });
    const seen = [];
    const collect = async (command, timeout, opts) => {
      seen.push([command, timeout, opts.cwd]);
      return 'data';
    };
    await run(ctx, { collect, launch: fakeLaunch({ answer: OK }) });
    assert.deepEqual(seen, [['echo data', expected, ctx.root]]);
    assert.equal(fs.readFileSync(path.join(runDirOf(ctx), 'collect.txt'), 'utf8'), 'data');
    ctx.store.close();
  }
});

// 9 (was 11). the prompt has preamble, routine prompt, open tasks, collected data and the read instruction
test('the prompt has preamble, task prompt, open tasks, collected data and the read instruction', async () => {
  const ctx = setup({ ...RECURRING_TASK, collect: 'x' }, { preamble: 'Workspace rules.' });
  const existing = ctx.store.createTask({ title: 'Known issue', project: 'project-20' });
  const launch = fakeLaunch({ answer: OK });
  await run(ctx, { launch, collect: async () => 'collected rows' });
  const { prompt } = launch.calls[0];
  const parts = ['Workspace rules.', 'Audit', `${existing.id}: Known issue`, '# Collected data\n\ncollected rows', 'Do not edit files'];
  const positions = parts.map((p) => prompt.indexOf(p));
  assert.ok(positions.every((i) => i >= 0), prompt);
  assert.deepEqual(positions, [...positions].sort((a, b) => a - b));
  assert.equal(fs.readFileSync(path.join(runDirOf(ctx), 'prompt.txt'), 'utf8'), prompt);
  ctx.store.close();
});

// 10 (was 12). write mode adds write_instructions and launches in write mode with allowed_tools
test('write mode adds write_instructions and launches in write mode with allowed_tools and disallowed_tools', async () => {
  const ctx = setup(
    { ...RECURRING_TASK, mode: 'write', allowed_tools: ['Edit'], disallowed_tools: ['Write'] },
    { write_instructions: 'Fix what you are sure of.' },
  );
  const launch = fakeLaunch({ answer: OK });
  await run(ctx, { launch });
  const [call] = launch.calls;
  assert.equal(call.opts.mode, 'write');
  assert.deepEqual(call.opts.allowedTools, ['Edit']);
  assert.deepEqual(call.opts.disallowedTools, ['Write']);
  assert.match(call.prompt, /Fix what you are sure of\.\n\nReturn the Markdown report/);
  assert.ok(!call.prompt.includes('Do not edit files'));
  ctx.store.close();
});

// 11 (was 13). large collected data goes as an attachment path instead of inline
test('large collected data goes as an attachment path instead of inline', async () => {
  const ctx = setup({ ...RECURRING_TASK, collect: 'x' });
  const launch = fakeLaunch({ answer: OK });
  await run(ctx, { launch, collect: async () => 'x'.repeat(70_000) });
  const [call] = launch.calls;
  const collectPath = path.join(call.runDir, 'collect.txt');
  assert.equal(call.opts.attachment, collectPath);
  assert.ok(call.prompt.includes(`Read the attached context file: ${collectPath}`));
  assert.ok(!call.prompt.includes('x'.repeat(1000)));
  ctx.store.close();
});

// 12 (was 14). issues create deduplicated tasks and one report linking them
test('issues create deduplicated tasks and one report linking them', async () => {
  const ctx = setup();
  const existing = ctx.store.createTask({ title: 'Known', project: 'project-20', member_id: ctx.task.member_id });
  const findings = [
    { title: 'Known', severity: 'high', evidence: 'e', proposal: 'p' },
    { title: 'New one', severity: 'medium', evidence: 'e', proposal: 'p' },
    { title: 'New one', severity: 'medium', evidence: 'e', proposal: 'p' },
    { title: 'Nit', severity: 'low', evidence: 'e', proposal: 'p' },
  ];
  await run(ctx, { launch: fakeLaunch({ answer: answerWith({ status: 'issues', summary: 'Found', findings }, 'Markdown body') }) });
  const oneOffs = ctx.store.listTasks({ recurring: false });
  const created = oneOffs.find((t) => t.title === 'New one');
  assert.equal(oneOffs.length, 2);
  assert.ok(created);
  const reports = ctx.sync.reports();
  assert.equal(reports.length, 1);
  assert.deepEqual(reports[0].findings.map((f) => f.task), [existing.id, created.id, created.id, undefined]);
  assert.match(reports[0].body, /^Markdown body/);
  assert.ok(!reports[0].body.includes('```json'));
  ctx.store.close();
});

function failingLaunch({ duration = 3 } = {}) {
  const calls = [];
  const launch = async (candidate, prompt, runDir) => {
    calls.push(candidate);
    fs.writeFileSync(path.join(runDir, 'agent.log'), 'Failed early\n');
    fs.writeFileSync(path.join(runDir, 'answer.md'), answerWith({ status: 'ok', summary: 'Should not be parsed', findings: [] }));
    return { returncode: 1, duration };
  };
  launch.calls = calls;
  return launch;
}

// 13 (was 15). when every candidate fails at startup the error report says so and the answer is not parsed
test('when every candidate fails at startup the error report says so and the answer is not parsed', async () => {
  const ctx = setup(sizedTask());
  const launch = failingLaunch();
  assert.equal(await run(ctx, { launch }), 1);
  assert.deepEqual(launch.calls.map((c) => c.model), ['sonnet', 'opus']);
  const reports = ctx.sync.reports();
  assert.equal(reports.length, 1);
  assert.equal(reports[0].status, 'error');
  assert.match(reports[0].summary, /^all candidates failed at startup/);
  assert.ok(!reports[0].summary.includes('Should not be parsed'));
  assert.deepEqual(reports[0].findings, []);
  ctx.store.close();
});

// 14 (was 16). an explicit tool that fails at startup reports an error
test('an explicit tool that fails at startup reports an error', async () => {
  const ctx = setup();
  assert.equal(await run(ctx, { launch: failingLaunch() }), 1);
  const [report] = ctx.sync.reports();
  assert.equal(report.status, 'error');
  assert.match(report.summary, /all candidates failed at startup: claude:sonnet/);
  assert.ok(!report.summary.includes('Should not be parsed'));
  ctx.store.close();
});

// 15 (was 17). an agent that exits non-zero after the startup window yields an error report
test('an agent that exits non-zero after the startup window yields an error report', async () => {
  const ctx = setup();
  assert.equal(await run(ctx, { launch: failingLaunch({ duration: 120 }) }), 1);
  const [report] = ctx.sync.reports();
  assert.equal(report.status, 'error');
  assert.match(report.summary, /^agent exited 1/);
  assert.ok(!report.summary.includes('Should not be parsed'));
  ctx.store.close();
});

// 16 (was 18). an invalid answer yields an error report with the tails of agent.log, answer.md and collect.txt
test('an invalid answer yields an error report with the tails of agent.log, answer.md and collect.txt', async () => {
  const ctx = setup({ ...RECURRING_TASK, collect: 'x' });
  assert.equal(await run(ctx, { launch: fakeLaunch({ answer: 'no json here' }), collect: async () => 'collected' }), 1);
  const [report] = ctx.sync.reports();
  assert.equal(report.status, 'error');
  assert.match(report.summary, /missing fenced JSON report/);
  assert.match(report.body, /^Error: missing fenced JSON report/);
  for (const name of ['agent.log', 'answer.md', 'collect.txt']) assert.match(report.body, new RegExp(`--- ${name} tail ---`));
  const status = JSON.parse(fs.readFileSync(path.join(runDirOf(ctx), 'status.json'), 'utf8'));
  assert.equal(status.status, 'error');
  ctx.store.close();
});

// 17 (was 19). an agent timeout yields one error report and is not retried
test('an agent timeout yields one error report and is not retried', async () => {
  const ctx = setup(sizedTask());
  let calls = 0;
  const launch = async () => { calls += 1; throw new Error('process timed out after 900s'); };
  const times = [0, 900_000];
  const runnerClock = () => times.shift() ?? 900_000;
  assert.equal(await run(ctx, { launch, runnerClock }), 1);
  assert.equal(calls, 1);
  const reports = ctx.sync.reports();
  assert.equal(reports.length, 1);
  assert.match(reports[0].summary, /timed out/);
  ctx.store.close();
});

// 18 (was 20). a missing binary reports a clear error with PATH
test('a missing binary reports a clear error with PATH', async () => {
  const ctx = setup();
  const saved = process.env.PATH;
  process.env.PATH = '/custom/bin';
  try {
    assert.equal(await run(ctx, { which: () => null, launch: fakeLaunch({ answer: OK }) }), 1);
  } finally {
    process.env.PATH = saved;
  }
  const [report] = ctx.sync.reports();
  assert.equal(report.status, 'error');
  assert.match(report.summary, /claude/);
  assert.match(report.summary, /\/custom\/bin/);
  ctx.store.close();
});

// 19 (was 21). a held lock skips without running anything
test('a held lock skips the recurring task without running anything or touching the lock', async () => {
  const ctx = setup();
  const lockFile = path.join(ctx.config.logsDir, 'tasks', `${ctx.task.id}.lock`);
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  fs.writeFileSync(lockFile, '999999\n');
  const launch = fakeLaunch({ answer: OK });
  assert.equal(await run(ctx, { launch, lock: { isAlive: () => true } }), 0);
  assert.equal(launch.calls.length, 0);
  assert.equal(ctx.sync.reports().length, 0);
  assert.equal(fs.readFileSync(lockFile, 'utf8'), '999999\n');
  ctx.store.close();
});

// 20 (was 22). a stale lock is cleaned and the routine runs
test('a stale lock is cleaned and the recurring task runs', async () => {
  const ctx = setup();
  const lockFile = path.join(ctx.config.logsDir, 'tasks', `${ctx.task.id}.lock`);
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  fs.writeFileSync(lockFile, '999999\n');
  const launch = fakeLaunch({ answer: OK });
  assert.equal(await run(ctx, { launch, lock: { isAlive: () => false } }), 0);
  assert.equal(launch.calls.length, 1);
  assert.equal(ctx.sync.reports()[0].status, 'ok');
  ctx.store.close();
});

// 21 (was 23). the lock is released after the run, also on error
test('the lock is released after the run, also on error', async () => {
  const ctx = setup();
  const lockFile = path.join(ctx.config.logsDir, 'tasks', `${ctx.task.id}.lock`);
  await run(ctx, { launch: fakeLaunch({ answer: OK }) });
  assert.ok(!fs.existsSync(lockFile));
  await run(ctx, { launch: fakeLaunch({ returncode: 3 }) });
  assert.ok(!fs.existsSync(lockFile));
  ctx.store.close();
});

// 22 (was 24). every outcome publishes exactly one report
test('every outcome publishes exactly one report when a project is configured', async () => {
  const outcomes = [
    [RECURRING_TASK, { launch: fakeLaunch({ answer: OK }) }],
    [RECURRING_TASK, { launch: fakeLaunch({ answer: answerWith({ status: 'issues', summary: 's', findings: [{ title: 't', severity: 'high', evidence: 'e', proposal: 'p' }] }) }) }],
    [RECURRING_TASK, { launch: fakeLaunch({ returncode: 2 }) }],
    [RECURRING_TASK, { launch: fakeLaunch({ answer: 'garbage' }) }],
    [sizedTask('large'), { launch: fakeLaunch() }],
  ];
  for (const [taskCfg, opts] of outcomes) {
    const ctx = setup(taskCfg);
    await run(ctx, opts);
    assert.equal(ctx.sync.reports().length, 1);
    ctx.store.close();
  }
});

// 23 (was 25). dry run never writes to sync or store
test('dry run never launches the agent and writes nothing to sync or store', async () => {
  const ctx = setup();
  const launch = fakeLaunch({ answer: OK });
  const code = await run(ctx, { dryRun: true, launch });
  assert.equal(code, 0);
  assert.equal(launch.calls.length, 0);
  assert.deepEqual(ctx.sync.calls, []);
  assert.equal(ctx.store.listRuns({ kind: 'task', taskId: ctx.task.id }).length, 0);
  const dry = JSON.parse(ctx.stdout.text());
  assert.equal(dry.candidate.model, 'sonnet');
  assert.match(dry.prompt, /Audit/);
  ctx.store.close();
});

// 24 (was 26). a failing sync extension warns and queues retry without failing the round
test('a failing sync extension warns and queues retry without failing the round', async () => {
  const ctx = setup();
  ctx.sync.publishReport = async () => { throw new Error('sync down'); };
  assert.equal(await run(ctx, { launch: fakeLaunch({ answer: OK }) }), 0);
  assert.match(ctx.stderr.text(), /sync fake publish_report: sync down/);
  assert.equal(ctx.store.listReports().length, 1);
  assert.equal(ctx.store.listPendingOutbox().length, 1);
  ctx.store.close();
});

// 25 (was 27). runs write status.json and logs under <logs_dir>/tasks/<id>
test('runs write status.json and logs under <logs_dir>/tasks/<id>', async () => {
  const ctx = setup();
  await run(ctx, { launch: fakeLaunch({ answer: OK }) });
  const runDir = runDirOf(ctx);
  assert.match(path.basename(runDir), /^\d{8}-\d{4}$/);
  const status = JSON.parse(fs.readFileSync(path.join(runDir, 'status.json'), 'utf8'));
  assert.equal(status.status, 'ok');
  assert.equal(status.summary, 'All good');
  assert.ok(fs.existsSync(path.join(runDir, 'agent.log')));
  assert.ok(fs.existsSync(path.join(runDir, 'answer.md')));
  ctx.store.close();
});

// 26 (was 28). works end to end with the file sync extension
test('works end to end with the file sync extension', async () => {
  const ctx = setup();
  const fileSync = new FileSync(path.join(ctx.root, 'reports'));
  const findings = [{ title: 'Broken', severity: 'high', evidence: 'e', proposal: 'p' }];
  const launch = fakeLaunch({ answer: answerWith({ status: 'issues', summary: 'One', findings }) });
  await run(ctx, { syncExtensions: { file: fileSync }, launch });
  await run(ctx, { syncExtensions: { file: fileSync }, launch });
  const open = ctx.store.openTasks('project-20');
  assert.equal(open.length, 1, 'the second run reuses the open task');
  const mirrored = JSON.parse(fs.readFileSync(path.join(ctx.root, 'reports', 'tasks.json'), 'utf8'));
  assert.equal(mirrored.length, 1);
  const reports = fs.readdirSync(path.join(ctx.root, 'reports', 'audit')).filter((f) => f.endsWith('.json'));
  assert.equal(reports.length, 2);
  ctx.store.close();
});

// 27 (was 29). a fixed tool over quota is skipped with one report and no launch
test('a fixed tool over quota is skipped with one report and no launch', async () => {
  const ctx = setup();
  const launch = fakeLaunch({ answer: OK });
  const seen = [];
  const quota = async (candidate) => { seen.push(candidate); return 'weekly 95%'; };
  assert.equal(await run(ctx, { launch, quota }), 0);
  assert.equal(launch.calls.length, 0);
  assert.deepEqual(seen, [{ tool: 'claude', model: 'sonnet', paid: false }]);
  const [report] = ctx.sync.reports();
  assert.equal(report.status, 'skipped');
  assert.match(report.summary, /quota limit exceeded: weekly 95%/);
  ctx.store.close();
});

// 28 (was 30). a failing quota plugin skips a fixed tool
test('a failing quota plugin skips a fixed tool', async () => {
  const ctx = setup();
  const quota = async () => { throw new Error("plugin 'q' exited 1; stderr: boom"); };
  assert.equal(await run(ctx, { launch: fakeLaunch({ answer: OK }), quota }), 0);
  assert.match(ctx.sync.reports()[0].summary, /quota check failed: plugin 'q' exited 1/);
  ctx.store.close();
});

// 29 (was 31). a tier routine skips candidates over quota and runs the next one
test('a tier recurring task skips candidates over quota and runs the next one', async () => {
  const ctx = setup(sizedTask());
  const launch = fakeLaunch({ answer: OK });
  const quota = async (candidate) => (candidate.model === 'sonnet' ? '5h 99%' : null);
  assert.equal(await run(ctx, { launch, quota }), 0);
  assert.deepEqual(launch.calls.map((c) => c.candidate.model), ['opus']);
  ctx.store.close();
});

// 30 (was 32). a tier routine with every candidate over quota is skipped with the reasons
test('a tier recurring task with every candidate over quota is skipped with the reasons', async () => {
  const ctx = setup(sizedTask());
  assert.equal(await run(ctx, { launch: fakeLaunch(), quota: async () => 'weekly 95%' }), 0);
  const [report] = ctx.sync.reports();
  assert.equal(report.status, 'skipped');
  assert.match(report.summary, /claude:sonnet: quota limit exceeded: weekly 95%; claude:opus@high: quota limit exceeded/);
  ctx.store.close();
});

// 31 (was 33). a routine falls back to the next candidate when the first fails at startup
test('a recurring task falls back to the next candidate when the first fails at startup', async () => {
  const ctx = setup(sizedTask());
  const tried = [];
  const launch = async (candidate, prompt, runDir) => {
    tried.push(candidate.model);
    if (candidate.model === 'sonnet') {
      fs.writeFileSync(path.join(runDir, 'agent.log'), 'Error 429\n');
      return { returncode: 1, duration: 2 };
    }
    fs.appendFileSync(path.join(runDir, 'agent.log'), 'working\n');
    fs.writeFileSync(path.join(runDir, 'answer.md'), OK);
    return { returncode: 0, duration: 30 };
  };
  assert.equal(await run(ctx, { launch }), 0);
  assert.deepEqual(tried, ['sonnet', 'opus']);
  assert.equal(ctx.sync.reports()[0].status, 'ok');
  assert.match(ctx.stderr.text(), /Failed at startup: claude:sonnet \(log contains '429'\) -> trying claude:opus@high/);
  ctx.store.close();
});

// 32 (was 34). a routine retries an empty first answer and publishes the next candidate report
test('a recurring task retries an empty first answer and publishes the next candidate report', async () => {
  const ctx = setup(sizedTask());
  const tried = [];
  const launch = async (candidate, prompt, runDir) => {
    tried.push(candidate.model);
    fs.writeFileSync(path.join(runDir, 'answer.md'), candidate.model === 'sonnet' ? ' \n ' : OK);
    return { returncode: 0, duration: 90 };
  };
  assert.equal(await run(ctx, { launch }), 0);
  assert.deepEqual(tried, ['sonnet', 'opus']);
  assert.equal(ctx.sync.reports()[0].status, 'ok');
  assert.match(ctx.stderr.text(), /Failed at startup: claude:sonnet \(empty answer\) -> trying claude:opus@high/);
  ctx.store.close();
});

// 33 (was 35). dry run of a write routine prepares the prompt in read mode
test('dry run of a write recurring task prepares the prompt in read mode without write_instructions', async () => {
  const ctx = setup({ ...RECURRING_TASK, mode: 'write' }, { write_instructions: 'Fix things.' });
  const launch = fakeLaunch({ answer: OK });
  assert.equal(await run(ctx, { launch, dryRun: true }), 0);
  assert.equal(launch.calls.length, 0);
  const dry = JSON.parse(ctx.stdout.text());
  assert.match(dry.prompt, /Do not edit files or run writing commands/);
  assert.ok(!dry.prompt.includes('Fix things.'));
  assert.equal(ctx.sync.reports().length, 0);
  ctx.store.close();
});
