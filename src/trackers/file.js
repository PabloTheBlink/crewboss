/**
 * Built-in tracker that keeps tasks and reports as local files.
 * Tasks: <dir>/tasks.json, updated through task commands or directly in the file.
 * Reports: <dir>/<source>/<YYYYmmdd-HHMM>[-n].md and .json.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { NAME_RE } from '../config.js';
import { TrackerError } from '../errors.js';
import { isDue } from '../due.js';
import { isoNow, stamp, uniquePath } from '../rundir.js';
import { filterDoneSince } from '../task-time.js';

export const PRIORITIES = ['high', 'medium'];
const OPEN = 'open';

export class FileTracker {
  constructor(dir, { now = () => new Date() } = {}) {
    this.dir = dir;
    this.tasksPath = path.join(dir, 'tasks.json');
    this.now = now;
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
    const now = isoNow(this.now());
    tasks.push({ id, project, title, notes, priority, assignee, due, status: OPEN, created_at: now, updated_at: now, done_at: null, comments: [] });
    this.writeTasks(tasks);
    return id;
  }

  writeTasks(tasks) {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const tmp = `${this.tasksPath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(tasks, null, 2) + '\n', 'utf8');
      fs.renameSync(tmp, this.tasksPath);
    } catch (err) {
      throw new TrackerError(`cannot write ${this.tasksPath}: ${err.message}`);
    }
  }

  async listTasks({ project = null, status = null, assignee = null, ids = null, doneSince = null } = {}) {
    let tasks = this.readTasks().filter((task) => (project === null || task.project === project)
      && (assignee === null || task.assignee === assignee)
      && (ids === null || ids.includes(task.id))
      && (status === 'all' || (status === null ? doneSince !== null || task.status !== 'done' : task.status === status)));
    if (doneSince !== null) tasks = filterDoneSince(tasks, doneSince);
    return tasks;
  }

  async listProjects() {
    return [...new Set(this.readTasks().map((task) => String(task.project ?? '')).filter(Boolean))]
      .map((project) => ({ id: project, name: project }));
  }

  async getTask(id) {
    return this.readTasks().find((task) => task.id === id) ?? null;
  }

  async updateTask(id, changes) {
    if (changes.due !== undefined && !isDue(changes.due)) throw new TrackerError('invalid due date; expected YYYY-MM-DD or null');
    const tasks = this.readTasks();
    const task = tasks.find((row) => row.id === id);
    if (!task) throw new TrackerError(`task not found: ${id}`);
    const fields = ['title', 'notes', 'status', 'priority', 'assignee', 'due'];
    if (changes.status !== undefined && !['open', 'in_progress', 'done'].includes(changes.status)) throw new TrackerError('invalid task status');
    if (changes.priority !== undefined && !['high', 'medium', 'low'].includes(changes.priority)) throw new TrackerError('invalid task priority');
    if (fields.some((field) => changes[field] !== undefined)) {
      const now = isoNow(this.now());
      if (changes.status === 'done' && task.status !== 'done') task.done_at = now;
      if (changes.status !== undefined && changes.status !== 'done') task.done_at = null;
      for (const field of fields) if (changes[field] !== undefined) task[field] = changes[field];
      task.updated_at = now;
      this.writeTasks(tasks);
    }
    return task;
  }

  async commentTask(id, author, body) {
    const tasks = this.readTasks();
    const task = tasks.find((row) => row.id === id);
    if (!task) throw new TrackerError(`task not found: ${id}`);
    const created_at = isoNow(this.now());
    const comment = { id: (task.comments?.length ?? 0) + 1, task_id: id, author, body, created_at };
    task.comments ??= [];
    task.comments.push(comment);
    task.updated_at = created_at;
    this.writeTasks(tasks);
    return comment;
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
