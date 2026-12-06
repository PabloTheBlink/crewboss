/**
 * Built-in `file` sync extension: mirrors one-off tasks and reports to local files.
 * Tasks: <dir>/tasks.json (same layout the file tracker wrote).
 * Reports: <dir>/<source>/<YYYYmmdd-HHMM>[-n].md and .json.
 */
import fs from 'node:fs';
import path from 'node:path';

import { SyncError, UnsupportedError } from '../errors.js';
import { isoNow, stamp, uniquePath } from '../rundir.js';

const SAFE_SOURCE_RE = /^[a-z0-9][a-z0-9_:-]*$/i;

export class FileSync {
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
      throw new SyncError(`cannot read ${this.tasksPath}: ${err.message}`);
    }
    if (!Array.isArray(tasks)) throw new SyncError(`${this.tasksPath} must contain a JSON list`);
    return tasks;
  }

  writeTasks(tasks) {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const tmp = `${this.tasksPath}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(tasks, null, 2)}\n`, 'utf8');
      fs.renameSync(tmp, this.tasksPath);
    } catch (err) {
      throw new SyncError(`cannot write ${this.tasksPath}: ${err.message}`);
    }
  }

  async upsertTask({ task, ref = null }) {
    const tasks = this.readTasks();
    const id = String(ref ?? task.id);
    const now = isoNow(this.now());
    const existing = tasks.find((row) => String(row.id) === id);
    if (existing) {
      existing.project = task.project ?? '';
      existing.title = task.title;
      existing.notes = task.notes ?? '';
      existing.priority = task.priority ?? 'medium';
      existing.assignee = task.assignee ?? '';
      existing.due = task.due ?? null;
      existing.status = task.status ?? 'open';
      existing.updated_at = task.updated_at ?? now;
      existing.done_at = task.done_at ?? null;
    } else {
      tasks.push({
        id,
        project: task.project ?? '',
        title: task.title,
        notes: task.notes ?? '',
        priority: task.priority ?? 'medium',
        assignee: task.assignee ?? '',
        due: task.due ?? null,
        status: task.status ?? 'open',
        created_at: task.created_at ?? now,
        updated_at: task.updated_at ?? now,
        done_at: task.done_at ?? null,
        comments: [],
      });
    }
    this.writeTasks(tasks);
    return { ref: id };
  }

  async commentTask({ ref, author = '', body, created_at = undefined }) {
    const tasks = this.readTasks();
    const task = tasks.find((row) => String(row.id) === String(ref));
    if (!task) throw new SyncError(`task not found in ${this.tasksPath}: ${ref}`);
    const at = created_at ?? isoNow(this.now());
    task.comments ??= [];
    const comment = { id: task.comments.length + 1, task_id: String(ref), author, body, created_at: at };
    task.comments.push(comment);
    task.updated_at = at;
    this.writeTasks(tasks);
    return comment;
  }

  async publishReport({ project, source, title, status, summary, body, findings = [] }) {
    if (typeof source !== 'string' || !SAFE_SOURCE_RE.test(source)) {
      throw new SyncError(`invalid report source: ${JSON.stringify(source)}`);
    }
    const report = { project, source, title, status, summary, body, findings, created: isoNow(this.now()) };
    try {
      const base = path.join(this.dir, source);
      fs.mkdirSync(base, { recursive: true });
      const mdPath = uniquePath(base, stamp(this.now()), '.md');
      fs.writeFileSync(mdPath, renderMarkdown(report), 'utf8');
      fs.writeFileSync(mdPath.replace(/\.md$/, '.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
      return { ref: mdPath };
    } catch (err) {
      throw new SyncError(`cannot write report for ${source}: ${err.message}`);
    }
  }

  async changes() {
    throw new UnsupportedError('file sync does not support changes');
  }

  async listProjects() {
    throw new UnsupportedError('file sync does not support list_projects');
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

export function makeFileSync(options, root, deps = {}) {
  return new FileSync(path.resolve(root, options.dir ?? 'reports'), deps);
}
