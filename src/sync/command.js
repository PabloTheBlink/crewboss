/**
 * External `command` sync plugin run as an executable, one process per operation:
 * stdin {"op", "options", "args"} -> stdout {"result": ...} or {"error": "..."}.
 * {"error": "unsupported"} marks an optional operation as not implemented.
 */
import { isDue } from '../due.js';
import { SyncError, UnsupportedError } from '../errors.js';
import { runPlugin } from '../plugin.js';

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isRef = (v) => (typeof v === 'string' || typeof v === 'number') && String(v).trim() !== '';

function normalizePulledTask(task) {
  if (!isObject(task) || !isRef(task.ref) || typeof task.title !== 'string' || !task.title.trim()) {
    throw new SyncError('sync changes failed: each task must have ref and nonempty title');
  }
  if (task.due !== undefined && !isDue(task.due)) {
    throw new SyncError('sync changes failed: task has invalid due date; expected YYYY-MM-DD or null');
  }
  return {
    ref: String(task.ref),
    title: task.title,
    notes: task.notes === undefined || task.notes === null ? '' : String(task.notes),
    status: task.status === undefined || task.status === null ? 'open' : String(task.status),
    priority: task.priority === undefined || task.priority === null ? 'medium' : String(task.priority),
    project: task.project === undefined || task.project === null ? '' : String(task.project),
    ...(task.assignee !== undefined ? { assignee: task.assignee === null ? null : String(task.assignee) } : {}),
    ...(task.due !== undefined ? { due: task.due } : {}),
    ...(task.updated_at !== undefined && task.updated_at !== null ? { updated_at: String(task.updated_at) } : {}),
  };
}

export class CommandSync {
  constructor({ name = 'command', command, options = {}, timeout_seconds: timeoutSeconds = 60 }, root, { spawn, kill } = {}) {
    this.name = name;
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
      throw new SyncError(`sync ${op} failed: ${err.message}`);
    }
    if (!isObject(response)) throw new SyncError(`sync ${op} failed: response must be a JSON object`);
    if (response.error === 'unsupported') throw new UnsupportedError(`sync plugin '${this.name}' does not support ${op}`);
    if ('error' in response) throw new SyncError(`sync ${op} failed: ${response.error}`);
    if (!('result' in response)) throw new SyncError(`sync ${op} failed: response has no result`);
    return response.result;
  }

  async upsertTask({ task, ref = null }) {
    const args = ref !== null && ref !== undefined ? { task, ref } : { task };
    const result = await this.call('upsert_task', args);
    if (!isObject(result) || !isRef(result.ref)) {
      throw new SyncError('sync upsert_task failed: result must be {ref}');
    }
    return { ref: String(result.ref) };
  }

  async commentTask({ ref, author, body }) {
    return this.call('comment_task', { ref, author, body });
  }

  async publishReport({ project, source, title, status, summary, body, findings }) {
    return this.call('publish_report', { project, source, title, status, summary, body, findings });
  }

  async changes({ since = null } = {}) {
    const result = await this.call('changes', { since });
    if (!isObject(result) || !Array.isArray(result.tasks)) {
      throw new SyncError('sync changes failed: result must be {tasks: [...], cursor}');
    }
    const cursor = result.cursor === undefined ? null : result.cursor;
    if (cursor !== null && typeof cursor !== 'string') {
      throw new SyncError('sync changes failed: cursor must be a string or null');
    }
    return {
      tasks: result.tasks.map(normalizePulledTask),
      cursor,
    };
  }

  async listProjects() {
    const result = await this.call('list_projects', {});
    if (!Array.isArray(result) || !result.every((p) => isObject(p) && isRef(p.id) && typeof p.name === 'string')) {
      throw new SyncError('sync list_projects failed: result must be a list of {id, name}');
    }
    return result.map(({ id, name }) => ({ id: String(id), name }));
  }
}
