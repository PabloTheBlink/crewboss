/**
 * Tracker plugin run as an executable, one process per operation:
 * stdin {"op", "options", "args"} -> stdout {"result": ...} or {"error": "..."}.
 * {"error": "unsupported"} means the plugin does not implement that operation.
 */
import { TrackerError, UnsupportedError } from '../errors.js';
import { isDue } from '../due.js';
import { runPlugin } from '../plugin.js';

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isTask = (t) => isObject(t) && t.id != null && typeof t.title === 'string';

/** A task as returned by list_tasks or update_task, with string fields filled in. */
function normalizeTask(task) {
  if (task.due !== undefined && !isDue(task.due)) throw new TrackerError('tracker task has invalid due date; expected YYYY-MM-DD or null');
  const normalized = {
    ...task,
    id: String(task.id),
    project: String(task.project ?? ''),
    title: task.title,
    notes: String(task.notes ?? ''),
    status: String(task.status ?? ''),
    priority: String(task.priority ?? ''),
    assignee: String(task.assignee ?? ''),
    due: task.due ?? null,
  };
  if (task.comments !== undefined && !Array.isArray(task.comments)) delete normalized.comments;
  return normalized;
}

export class CommandTracker {
  constructor({ command, options = {}, timeout_seconds: timeoutSeconds = 60 }, root, { spawn, kill } = {}) {
    this.command = command;
    this.options = options;
    this.timeoutSeconds = timeoutSeconds;
    this.root = root;
    this.processDeps = { spawn, kill };
  }

  async call(op, args) {
    let response;
    try {
      response = await runPlugin(this.command, { op, options: this.options, args }, {
        cwd: this.root, timeoutSeconds: this.timeoutSeconds, ...this.processDeps,
      });
    } catch (err) {
      throw new TrackerError(`tracker ${op} failed: ${err.message}`);
    }
    if (!isObject(response)) throw new TrackerError(`tracker ${op} failed: response must be a JSON object`);
    if (response.error === 'unsupported') throw new UnsupportedError(`the tracker plugin does not support ${op}`);
    if ('error' in response) throw new TrackerError(`tracker ${op} failed: ${response.error}`);
    if (!('result' in response)) throw new TrackerError(`tracker ${op} failed: response has no result`);
    return response.result;
  }

  async openTasks(project) {
    const result = await this.call('open_tasks', { project });
    if (!Array.isArray(result) || !result.every(isTask)) {
      throw new TrackerError('tracker open_tasks failed: result must be a list of {id, title, assignee}');
    }
    return result.map((t) => ({ id: String(t.id), title: t.title, assignee: String(t.assignee ?? '') }));
  }

  async createTask(project, title, notes, priority, assignee, due = undefined) {
    if (due !== undefined && !isDue(due)) throw new TrackerError('invalid due date; expected YYYY-MM-DD or null');
    const id = await this.call('create_task', { project, title, notes, priority, assignee, ...(due === undefined ? {} : { due }) });
    if ((typeof id !== 'string' && typeof id !== 'number') || String(id) === '') {
      throw new TrackerError('tracker create_task failed: result must be the task id');
    }
    return String(id);
  }

  async publishReport(project, source, title, status, summary, body, findings) {
    return this.call('publish_report', { project, source, title, status, summary, body, findings });
  }

  // Task CLI (optional operations).

  /** filters: {project?, status?, assignee?, ids?}; status null/absent = every task not done. */
  async listTasks(filters = {}) {
    const args = Object.fromEntries(Object.entries(filters).filter(([k, v]) => k !== 'doneSince' && v !== null && v !== undefined));
    const result = await this.call('list_tasks', args);
    if (!Array.isArray(result) || !result.every(isTask)) {
      throw new TrackerError('tracker list_tasks failed: result must be a list of tasks with id and title');
    }
    return result.map(normalizeTask);
  }

  async listProjects() {
    try {
      const result = await this.call('list_projects', {});
      if (!Array.isArray(result) || !result.every((project) => isObject(project)
        && (typeof project.id === 'string' || typeof project.id === 'number')
        && typeof project.name === 'string')) {
        throw new TrackerError('tracker list_projects failed: result must be a list of {id, name}');
      }
      return result.map(({ id, name }) => ({ id: String(id), name }));
    } catch {
      // Older plugins do not implement list_projects. Derive names from tasks when possible.
      try {
        const tasks = await this.listTasks({ status: 'all' });
        return [...new Set(tasks.map((task) => task.project).filter(Boolean))]
          .map((project) => ({ id: project, name: project }));
      } catch {
        return [];
      }
    }
  }

  async getTask(id) {
    const [task] = await this.listTasks({ ids: [id], status: 'all' });
    return task ?? null;
  }

  async updateTask(id, changes) {
    if (changes.due !== undefined && !isDue(changes.due)) throw new TrackerError('invalid due date; expected YYYY-MM-DD or null');
    const result = await this.call('update_task', { id, changes });
    if (!isTask(result)) throw new TrackerError('tracker update_task failed: result must be the updated task');
    return normalizeTask(result);
  }

  async commentTask(id, author, body) {
    const result = await this.call('comment_task', { id, author, body });
    return isObject(result) ? result : { task_id: id, author, body };
  }
}
