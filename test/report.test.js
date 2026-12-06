import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parseReport } from '../src/report-parser.js';
import {
  agentMarkdown, formatOpenTasks, planTasks, publishTaskReport, reportBody,
} from '../src/reports.js';
import { RECURRING_TASK, answerWith, fakeTracker } from './helpers.js';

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

test('rejects a missing JSON report', () => {
  assert.throws(() => parseReport('Short report only'), /missing/);
});

test('rejects a malformed JSON report', () => {
  assert.throws(() => parseReport('```json\n{oops}\n```'), /malformed/);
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

test('dry run prints the report and planned tasks and only reads tasks', async () => {
  const tracker = fakeTracker([{ id: 'existing', title: 'Broken URL', assignee: '12', project: 'project-99' }]);
  const report = { status: 'issues', summary: 'One issue', findings: [finding('Broken URL')] };
  const { lines } = await publishTaskReport(tracker, RECURRING_TASK, report, { dryRun: true, title: TITLE, body: 'Body', status: 'issues' });
  assert.match(lines[0], /^report audit: audit 2026-11-23 10:00 \[issues\]/);
  assert.equal(lines.length, 2, 'a task in another project does not deduplicate');
  assert.match(lines[1], /task project project-20: Broken URL \(assignee 12\)/);
  assert.deepEqual(tracker.calls, [['openTasks', { project: 'project-20' }]]);
});

test('creates tasks before publishing and links the task id to every matching finding', async () => {
  const tracker = fakeTracker();
  const report = { status: 'issues', summary: 'One issue', findings: [finding('Broken URL'), finding('Broken URL')] };
  await publishTaskReport(tracker, RECURRING_TASK, report, { title: TITLE, body: 'Body', status: 'issues' });
  assert.deepEqual(tracker.calls.map(([op]) => op), ['openTasks', 'createTask', 'publishReport']);
  assert.deepEqual(tracker.calls[1][1], {
    project: 'project-20', title: 'Broken URL', notes: 'Evidence: 500\n\nProposal: Fix', priority: 'high', assignee: '12',
  });
  const [published] = tracker.reports();
  assert.deepEqual(published.findings.map((f) => f.task), ['task-1', 'task-1']);
  assert.equal(published.project, 'project-20');
  assert.equal(published.source, 'audit');
});

test('links an existing open task in the same project instead of creating one', async () => {
  const tracker = fakeTracker([{ id: 'existing', title: 'Broken URL', assignee: '12', project: 'project-20' }]);
  const report = { status: 'issues', summary: 'One issue', findings: [finding('Broken URL', 'medium')] };
  await publishTaskReport(tracker, RECURRING_TASK, report, { title: TITLE, body: 'Body', status: 'issues' });
  assert.deepEqual(tracker.calls.map(([op]) => op), ['openTasks', 'publishReport']);
  assert.equal(tracker.reports()[0].findings[0].task, 'existing');
});

test('low findings never create tasks nor read open tasks', async () => {
  const tracker = fakeTracker();
  await publishTaskReport(tracker, RECURRING_TASK, { status: 'ok', summary: 'Fine', findings: [finding('Nit', 'low')] },
    { title: TITLE, body: '', status: 'ok' });
  assert.deepEqual(tracker.calls.map(([op]) => op), ['publishReport']);
});

const created = (tracker) => tracker.calls.filter(([op]) => op === 'createTask').map(([, a]) => a);
const opened = (tracker) => tracker.calls.filter(([op]) => op === 'openTasks').map(([, a]) => a.project);

test('a finding without project goes to the routine project', async () => {
  const tracker = fakeTracker();
  await publishTaskReport(tracker, RECURRING_TASK, { status: 'issues', summary: 's', findings: [finding('A')] },
    { title: TITLE, body: '', status: 'issues' });
  assert.deepEqual(created(tracker).map((a) => a.project), ['project-20']);
});

test('a finding with project goes to that project and is deduplicated there', async () => {
  const tracker = fakeTracker([{ id: 'known', title: 'B', assignee: '12', project: 'web' }]);
  const findings = [{ ...finding('A'), project: 'web' }, { ...finding('B'), project: 'web' }];
  await publishTaskReport(tracker, RECURRING_TASK, { status: 'issues', summary: 's', findings }, { title: TITLE, body: '', status: 'issues' });
  assert.deepEqual(created(tracker).map((a) => [a.project, a.title]), [['web', 'A']]);
  assert.deepEqual(opened(tracker), ['web']);
  const published = tracker.reports()[0];
  assert.equal(published.project, 'project-20', 'the report stays with the routine');
  assert.deepEqual(published.findings.map((f) => f.task), ['task-2', 'known']);
});

test('findings of two projects create each task in its own project, reading each project once', async () => {
  const tracker = fakeTracker();
  const findings = [
    { ...finding('A'), project: 'web' }, { ...finding('B'), project: 'api' }, { ...finding('C'), project: 'web' }, finding('D'),
  ];
  await publishTaskReport(tracker, RECURRING_TASK, { status: 'issues', summary: 's', findings }, { title: TITLE, body: '', status: 'issues' });
  assert.deepEqual(opened(tracker), ['web', 'api', 'project-20']);
  assert.deepEqual(created(tracker).map((a) => [a.project, a.title]),
    [['web', 'A'], ['api', 'B'], ['web', 'C'], ['project-20', 'D']]);
});

test('an invalid finding project falls back to the routine project', async () => {
  for (const bad of ['', ' web', 'web ', 42, null, {}]) {
    const tracker = fakeTracker();
    await publishTaskReport(tracker, RECURRING_TASK, { status: 'issues', summary: 's', findings: [{ ...finding('A'), project: bad }] },
      { title: TITLE, body: '', status: 'issues' });
    assert.deepEqual(created(tracker).map((a) => a.project), ['project-20'], JSON.stringify(bad));
  }
});

test('publishes each supported report status',async () => {
  for (const status of ['ok', 'issues', 'error', 'skipped']) {
    const tracker = fakeTracker();
    await publishTaskReport(tracker, RECURRING_TASK, { status, summary: 'Result', findings: [] }, { title: TITLE, body: 'Body', status });
    assert.equal(tracker.reports()[0].status, status);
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
