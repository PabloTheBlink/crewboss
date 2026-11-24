/**
 * Built-in tracker that keeps tasks and reports as local files.
 * Tasks: <dir>/tasks.json (open while status is "open"; edit the file to close one).
 * Reports: <dir>/<source>/<YYYYmmdd-HHMM>[-n].md and .json.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { NAME_RE } from '../config.js';
import { TrackerError } from '../errors.js';
import { isDue } from '../due.js';
import { isoNow, stamp, uniquePath } from '../rundir.js';

export const PRIORITIES = ['high', 'medium'];
const OPEN = 'open';

export class FileTracker {
  constructor(dir) {
    this.dir = dir;
    this.tasksPath = path.join(dir, 'tasks.json');
  }

  readTasks() {
    if (!fs.existsSync(this.tasksPath)) return [];
    let tasks;
    try {
      tasks = JSON.parse(fs.readFileSync(this.tasksPath, 'utf8'));
    } catch (err) {
      throw new TrackerError(`cannot read ${this.tasksPath}: ${err.message}`);
    }
    if (!Array.isArray(tasks)) throw new TrackerError(`${this.tasksPath} must contain a JSON list`);
    return tasks;
  }

  async openTasks(project) {
    return this.readTasks()
      .filter((task) => task.project === project && task.status === OPEN)
      .map((task) => ({ id: String(task.id ?? ''), title: String(task.title ?? ''), assignee: String(task.assignee ?? '') }));
  }

  async createTask(project, title, notes, priority, assignee, due = null) {
    if (!PRIORITIES.includes(priority)) {
      throw new TrackerError(`invalid priority '${priority}', expected one of ${PRIORITIES.join(', ')}`);
    }
    if (!isDue(due)) throw new TrackerError('invalid due date; expected YYYY-MM-DD or null');
    const tasks = this.readTasks();
    const ids = new Set(tasks.map((task) => task.id));
    let id;
    do {
      id = randomUUID().replaceAll('-', '').slice(0, 8);
    } while (ids.has(id));
    tasks.push({ id, project, title, notes, priority, assignee, due, status: OPEN, created: isoNow() });
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const tmp = `${this.tasksPath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(tasks, null, 2) + '\n', 'utf8');
      fs.renameSync(tmp, this.tasksPath);
    } catch (err) {
      throw new TrackerError(`cannot write ${this.tasksPath}: ${err.message}`);
    }
    return id;
  }

  async publishReport(project, source, title, status, summary, body, findings) {
    if (typeof source !== 'string' || !NAME_RE.test(source)) {
      throw new TrackerError(`invalid report source: ${JSON.stringify(source)}`);
    }
    const report = { project, source, title, status, summary, body, findings, created: isoNow() };
    try {
      const base = path.join(this.dir, source);
      fs.mkdirSync(base, { recursive: true });
      const mdPath = uniquePath(base, stamp(), '.md');
      fs.writeFileSync(mdPath, renderMarkdown(report), 'utf8');
      fs.writeFileSync(mdPath.replace(/\.md$/, '.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
    } catch (err) {
      throw new TrackerError(`cannot write report for ${source}: ${err.message}`);
    }
  }
}

export function renderMarkdown(report) {
  const lines = [
    `# ${report.title}`, '',
    `- Project: ${report.project}`,
    `- Status: ${report.status}`,
    `- Summary: ${report.summary}`, '',
  ];
  if (report.body.trim()) lines.push(report.body.trim(), '');
  lines.push('## Findings', '');
  if (!report.findings.length) lines.push('No findings.');
  for (const finding of report.findings) {
    const task = finding.task ? ` (task ${finding.task})` : '';
    lines.push(`- **${finding.severity ?? '?'}** ${finding.title ?? ''}${task}`);
    if (finding.evidence) lines.push(`  - Evidence: ${finding.evidence}`);
    if (finding.proposal) lines.push(`  - Proposal: ${finding.proposal}`);
  }
  return `${lines.join('\n')}\n`;
}

export function makeFileTracker(options, root) {
  return new FileTracker(path.resolve(root, options.dir ?? 'reports'));
}
