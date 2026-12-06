/** Pure helpers for findings deduplication, store reporting, and Markdown body formatting. */
import { JSON_BLOCK_RE } from './report-parser.js';

const TASK_SEVERITIES = new Set(['critical', 'high', 'medium']);
const DETAILS_BYTES = 50_000;

/** The agent answer without its fenced JSON block. */
export function agentMarkdown(answer) {
  return answer.replace(JSON_BLOCK_RE, '').trim();
}

export function formatOpenTasks(tasks) {
  if (!tasks.length) return '';
  const lines = ['\n\n# Already known open tasks (do not report again unless something got worse; reference the task id instead)'];
  for (const task of tasks) lines.push(`${task.id}: ${task.title}`);
  return `${lines.join('\n')}\n`;
}

function taskNotes(finding) {
  return `Evidence: ${finding.evidence}\n\nProposal: ${finding.proposal}`;
}

const taskKey = (project, title, assignee) => JSON.stringify([project ?? null, title, assignee]);

/** A finding's own project when valid (nonempty, no edge whitespace); otherwise the task's. */
export function findingProject(finding, defaultProject) {
  const own = finding.project;
  return typeof own === 'string' && own !== '' && own === own.trim() ? own : defaultProject;
}

/**
 * Decide which critical/high/medium findings need a new one-off task. Dedup is by
 * (project, title, assignee) against open tasks and within the report. Findings
 * matching an open task get its id.
 */
export function planTasks(findings, openTasks, assignee, project) {
  const byProject = openTasks instanceof Map ? openTasks : new Map([[project, openTasks]]);
  const existing = new Map();
  for (const [proj, tasks] of byProject) {
    for (const task of tasks) existing.set(taskKey(proj, task.title, task.assignee), task.id);
  }
  const pending = new Map();
  const planned = findings.map((finding) => ({ ...finding }));
  for (const finding of planned) {
    if (!TASK_SEVERITIES.has(finding.severity)) continue;
    const proj = findingProject(finding, project);
    const key = taskKey(proj, finding.title, assignee);
    if (existing.has(key)) {
      if (existing.get(key)) finding.task = existing.get(key);
    } else if (!pending.has(key)) {
      pending.set(key, {
        title: finding.title,
        notes: taskNotes(finding),
        priority: finding.severity === 'critical' ? 'high' : finding.severity,
        assignee,
        ...(proj !== project && { project: proj }),
      });
    }
  }
  return { findings: planned, pending: [...pending.values()] };
}

/**
 * Create pending one-off tasks in the store, link them to their findings, and record the report
 * (enqueuing outbox entries for any configured sync extensions in the same transactions).
 * With dryRun, only reads open tasks from the store.
 */
export function publishTaskReport(store, target, report, {
  dryRun = false, title, body, status, runId = null, syncExtensions = [], now = undefined,
}) {
  const { name, project, assignee, memberId = null } = target;
  const openByProject = new Map();
  for (const finding of report.findings) {
    if (!TASK_SEVERITIES.has(finding.severity)) continue;
    const proj = findingProject(finding, project);
    if (!openByProject.has(proj)) openByProject.set(proj, store.openTasks(proj));
  }
  const { findings, pending } = planTasks(report.findings, openByProject, assignee, project);
  const projectOf = (task) => task.project ?? project;
  const lines = [
    `report ${name}: ${title} [${status}]\nSummary: ${report.summary}\n\n${body}`,
    ...pending.map((task) => `task project ${projectOf(task)}: ${task.title} (assignee ${task.assignee})\n${task.notes}`),
  ];
  if (dryRun) return { lines, findings };
  const resolvedMemberId = memberId ?? (assignee ? store.getMember(assignee)?.id ?? null : null);
  for (const task of pending) {
    const created = store.createTask({
      project: projectOf(task),
      title: task.title,
      notes: task.notes,
      priority: task.priority,
      member_id: resolvedMemberId,
    }, { ...(now ? { now } : {}), syncExtensions });
    for (const finding of findings) {
      if (TASK_SEVERITIES.has(finding.severity) && finding.title === task.title && !finding.task
          && findingProject(finding, project) === projectOf(task)) finding.task = created.id;
    }
  }
  const normalizedFindings = findings.map((f) => (f.severity === 'critical' ? { ...f, severity: 'high' } : f));
  const reportId = store.recordReport({
    runId,
    project,
    source: name,
    title,
    status,
    summary: report.summary,
    body,
    findings: normalizedFindings,
  }, { syncExtensions, ...(now ? { now } : {}) });
  return { lines, findings, reportId };
}

export function reportReference(value) {
  const ref = value && typeof value === 'object' ? value.url ?? value.ref ?? value.id : value;
  return (typeof ref === 'string' || typeof ref === 'number') && String(ref).trim() ? String(ref) : null;
}

/** Build an alert line when notify.send is true or critical/high findings are present. */
export function taskAlert(report, reference) {
  const urgent = (report.findings ?? []).filter((finding) => finding.severity === 'high' || finding.severity === 'critical');
  if (!report.notify?.send && !urgent.length) return null;
  const text = report.notify?.send ? report.notify.message
    : `${report.summary} — ${urgent.length} high findings: ${urgent[0].title}…`.slice(0, 1000);
  const ref = reportReference(reference);
  return ref ? `${text}\nReport: ${ref}` : text;
}

function truncateBytes(text, maxBytes) {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= maxBytes) return text;
  return buffer.subarray(0, maxBytes).toString('utf8').replace(/\uFFFD+$/, '');
}

/** Report body: agent markdown, a notify line, and collected data folded in <details>. */
export function reportBody(markdown, collected, notify) {
  let body = markdown.trim();
  if (notify) body += `${body ? '\n\n' : ''}Notify: send=${notify.send} — ${notify.message}`;
  if (collected) {
    body += `\n\n<details><summary>Collected data</summary>\n\n\`\`\`text\n${truncateBytes(collected, DETAILS_BYTES)}\n\`\`\`\n</details>`;
  }
  return body;
}
