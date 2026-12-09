import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parseReport } from '../src/report-parser.js';
import {
  agentMarkdown, formatOpenTasks, planTasks, publishTaskReport, reportBody,
} from '../src/reports.js';
import { openStore } from '../src/store.js';
import { answerWith, tmpDir } from './helpers.js';

function makeReportStore() {
  const store = openStore(tmpDir());
  const ops = store.createMember({ name: 'Ops' });
  const target = { name: 'audit', project: 'project-20', assignee: ops.name, memberId: ops.id };
  return { store, ops, target };
}

const TITLE = 'audit 2026-11-23 10:00';
const finding = (title, severity = 'high') => ({ title, severity, evidence: '500', proposal: 'Fix' });

test('parses a valid JSON report and uses the last block', () => {
  const answer = `${answerWith({ status: 'ok', summary: 'old', findings: [] })}\n`
    + answerWith({ status: 'issues', summary: 'Two errors', findings: [finding('Bad URL')], notify: { send: true, message: 'Today' } });
  const report = parseReport(answer);
  assert.equal(report.summary, 'Two errors');
  assert.equal(report.findings[0].title, 'Bad URL');
  assert.equal(report.notify.send, true);
});

test('parses a valid root JSON report without a fenced block', () => {
  const report = parseReport(JSON.stringify({ status: 'issues', summary: 'One error', findings: [finding('Bad URL')] }));
  assert.equal(report.summary, 'One error');
  assert.equal(report.findings[0].title, 'Bad URL');
});

test('keeps prose only member answers as an issues summary', () => {
  const prose = `  ${'A'.repeat(650)}  `;
  const parsed = parseReport(prose, { kind: 'member' });
  assert.equal(parsed.status, 'issues');
  assert.equal(parsed.summary.length, 600);
  assert.deepEqual(parsed.findings, []);
  assert.deepEqual(parsed.actions, []);
  assert.equal(parsed.warning, 'no JSON report; prose answer kept as summary');
});

test('an empty answer still rejects a missing JSON report', () => {
  assert.throws(() => parseReport('Short report only'), /missing/);
  assert.throws(() => parseReport('  ', { kind: 'member' }), /missing/);
});

test('keeps done reports with questions open for tasks and members', () => {
  for (const kind of ['task', 'member']) {
    const parsed = parseReport(answerWith({ status: 'done', summary: 'Work complete?', question: 'May I close this?' }), { kind });
    assert.equal(parsed.status, 'active');
    assert.equal(parsed.question, 'May I close this?');
    assert.match(parsed.warning, /keeping work open/);
  }
});

test('treats a blank team report question as absent instead of failing the round', () => {
  const parsed = parseReport(answerWith({ status: 'active', summary: 'No updates', question: '' }), { kind: 'team' });
  assert.equal(parsed.status, 'active');
  assert.equal(parsed.question, undefined);
  assert.equal(parsed.summary, 'No updates');
});

test('rejects a malformed JSON report', () => {
  assert.throws(() => parseReport('```json\n{oops}\n```'), /malformed/);
  assert.throws(() => parseReport('{"status":"issues","summary":}'), /malformed/);
});

test('rejects error or skipped statuses from the agent', () => {
  for (const status of ['error', 'skipped']) {
    assert.throws(() => parseReport(answerWith({ status, summary: 's', findings: [] })), /status ok\|issues\|active\|done/);
  }
});

test('drops invalid task findings with a warning and keeps valid findings', () => {
  const bad = (report) => () => parseReport(answerWith({ status: 'ok', summary: 's', findings: [], ...report }));
  assert.throws(bad({ summary: ' ' }), /summary/);
  assert.throws(bad({ findings: {} }), /findings array/);
  const parsed = bad({ findings: [finding('valid'), { ...finding('x'), severity: 'urgent' }, { ...finding('x'), evidence: '' }] })();
  assert.deepEqual(parsed.findings, [finding('valid')]);
  assert.match(parsed.warning, /dropped 2 invalid findings/);
  assert.throws(bad({ notify: { send: 'yes', message: 'x' } }), /notify/);
});

test('parses critical findings for team alerts', () => {
  const report = parseReport(answerWith({ status: 'issues', summary: 'Urgent', findings: [finding('Outage', 'critical')] }));
  assert.equal(report.findings[0].severity, 'critical');
});

test('agentMarkdown drops the JSON block', () => {
  assert.equal(agentMarkdown(answerWith({ status: 'ok' }, 'Summary text')), 'Summary text');
});

test('prompt section lists open tasks', () => {
  const text = formatOpenTasks([{ id: '12', title: 'Known issue', assignee: 'a' }, { id: '14', title: 'Other', assignee: 'b' }]);
  assert.match(text, /Already known open tasks \(do not report again unless something got worse; reference the task id instead\)/);
  assert.match(text, /12: Known issue/);
  assert.match(text, /14: Other/);
  assert.equal(formatOpenTasks([]), '');
});

test('dedups high/medium findings by title and assignee against open tasks and within the report', () => {
  const open = [{ id: 'existing', title: 'Broken URL', assignee: '12' }, { id: 'other', title: 'Old issue', assignee: '99' }];
  const findings = [finding('Broken URL'), finding('Old issue', 'medium'), finding('Old issue', 'medium'), finding('Minor', 'low')];
  const { findings: planned, pending } = planTasks(findings, open, '12');
  assert.deepEqual(pending, [{ title: 'Old issue', notes: 'Evidence: 500\n\nProposal: Fix', priority: 'medium', assignee: '12' }]);
  assert.equal(planned[0].task, 'existing');
  assert.equal(planned[1].task, undefined);
  assert.equal(findings[0].task, undefined, 'input findings are not mutated');
});

test('dry run prints the report and planned tasks without writing to the store', () => {
  const { store, ops, target } = makeReportStore();
  store.createTask({ project: 'project-99', title: 'Broken URL', member_id: ops.id });
  const report = { status: 'issues', summary: 'One issue', findings: [finding('Broken URL')] };
  const { lines } = publishTaskReport(store, target, report, { dryRun: true, title: TITLE, body: 'Body', status: 'issues' });
  assert.match(lines[0], /^report audit: audit 2026-11-23 10:00 \[issues\]/);
  assert.equal(lines.length, 2, 'a task in another project does not deduplicate');
  assert.match(lines[1], /task project project-20: Broken URL \(assignee Ops\)/);
  assert.equal(store.openTasks('project-20').length, 0);
  assert.equal(store.listReports().length, 0);
  store.close();
});

test('creates tasks before publishing and links the task id to every matching finding', () => {
  const { store, ops, target } = makeReportStore();
  const report = { status: 'issues', summary: 'One issue', findings: [finding('Broken URL'), finding('Broken URL')] };
  const { reportId } = publishTaskReport(store, target, report, { title: TITLE, body: 'Body', status: 'issues' });
  const tasks = store.listTasks({ project: 'project-20' });
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].title, 'Broken URL');
  assert.equal(tasks[0].notes, 'Evidence: 500\n\nProposal: Fix');
  assert.equal(tasks[0].priority, 'high');
  assert.equal(tasks[0].member_id, ops.id);
  const stored = store.getReport(reportId);
  assert.deepEqual(stored.findings.map((f) => f.task_id), [tasks[0].id, tasks[0].id]);
  assert.equal(stored.project, 'project-20');
  assert.equal(stored.source, 'audit');
  store.close();
});

test('links an existing open task in the same project instead of creating one', () => {
  const { store, ops, target } = makeReportStore();
  const existing = store.createTask({ project: 'project-20', title: 'Broken URL', member_id: ops.id });
  const report = { status: 'issues', summary: 'One issue', findings: [finding('Broken URL', 'medium')] };
  const { reportId } = publishTaskReport(store, target, report, { title: TITLE, body: 'Body', status: 'issues' });
  assert.equal(store.listTasks({ project: 'project-20' }).length, 1);
  assert.equal(store.getReport(reportId).findings[0].task_id, existing.id);
  store.close();
});

test('low findings never create tasks', () => {
  const { store, target } = makeReportStore();
  publishTaskReport(store, target, { status: 'ok', summary: 'Fine', findings: [finding('Nit', 'low')] },
    { title: TITLE, body: '', status: 'ok' });
  assert.equal(store.listTasks({ status: 'all' }).length, 0);
  assert.equal(store.listReports().length, 1);
  store.close();
});

test('a finding without project goes to the routine project', () => {
  const { store, target } = makeReportStore();
  publishTaskReport(store, target, { status: 'issues', summary: 's', findings: [finding('A')] },
    { title: TITLE, body: '', status: 'issues' });
  assert.deepEqual(store.listTasks().map((t) => t.project), ['project-20']);
  store.close();
});

test('a finding with project goes to that project and is deduplicated there', () => {
  const { store, ops, target } = makeReportStore();
  const known = store.createTask({ project: 'web', title: 'B', member_id: ops.id });
  const findings = [{ ...finding('A'), project: 'web' }, { ...finding('B'), project: 'web' }];
  const { reportId } = publishTaskReport(store, target, { status: 'issues', summary: 's', findings }, { title: TITLE, body: '', status: 'issues' });
  const webTasks = store.listTasks({ project: 'web' });
  assert.deepEqual(webTasks.map((t) => t.title), ['B', 'A']);
  const createdA = webTasks.find((t) => t.title === 'A');
  const stored = store.getReport(reportId);
  assert.equal(stored.project, 'project-20', 'the report stays with the task');
  assert.deepEqual(stored.findings.map((f) => f.task_id), [createdA.id, known.id]);
  store.close();
});

test('findings of two projects create each task in its own project', () => {
  const { store, target } = makeReportStore();
  const findings = [
    { ...finding('A'), project: 'web' }, { ...finding('B'), project: 'api' }, { ...finding('C'), project: 'web' }, finding('D'),
  ];
  publishTaskReport(store, target, { status: 'issues', summary: 's', findings }, { title: TITLE, body: '', status: 'issues' });
  assert.deepEqual(store.listTasks().map((t) => [t.project, t.title]),
    [['web', 'A'], ['api', 'B'], ['web', 'C'], ['project-20', 'D']]);
  store.close();
});

test('an invalid finding project falls back to the routine project', () => {
  for (const bad of ['', ' web', 'web ', 42, null, {}]) {
    const { store, target } = makeReportStore();
    publishTaskReport(store, target, { status: 'issues', summary: 's', findings: [{ ...finding('A'), project: bad }] },
      { title: TITLE, body: '', status: 'issues' });
    assert.deepEqual(store.listTasks().map((t) => t.project), ['project-20'], JSON.stringify(bad));
    store.close();
  }
});

test('publishes each supported report status', () => {
  for (const status of ['ok', 'issues', 'error', 'skipped']) {
    const { store, target } = makeReportStore();
    const { reportId } = publishTaskReport(store, target, { status, summary: 'Result', findings: [] }, { title: TITLE, body: 'Body', status });
    assert.equal(store.getReport(reportId).status, status);
    store.close();
  }
});

test('report body folds collected data and records notify', () => {
  const body = reportBody('Summary', 'collected', { send: true, message: 'Today' });
  assert.match(body, /Notify: send=true — Today/);
  assert.match(body, /<details><summary>Collected data<\/summary>/);
  assert.match(body, /collected/);
});

test('report body caps collected data at about 50 KB without splitting characters', () => {
  const body = reportBody('', 'é'.repeat(40_000), null);
  const excerpt = body.split('```text\n')[1].split('\n```')[0];
  assert.ok(Buffer.byteLength(excerpt) <= 50_000);
  assert.ok(!excerpt.includes('�'));
});
