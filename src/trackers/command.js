/**
 * Tracker plugin run as an executable, one process per operation:
 * stdin {"op", "options", "args"} -> stdout {"result": ...} or {"error": "..."}.
 */
import { TrackerError } from '../errors.js';
import { runPlugin } from '../plugin.js';

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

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
    if ('error' in response) throw new TrackerError(`tracker ${op} failed: ${response.error}`);
    if (!('result' in response)) throw new TrackerError(`tracker ${op} failed: response has no result`);
    return response.result;
  }

  async openTasks(project) {
    const result = await this.call('open_tasks', { project });
    if (!Array.isArray(result) || !result.every((t) => isObject(t) && t.id != null && typeof t.title === 'string')) {
      throw new TrackerError('tracker open_tasks failed: result must be a list of {id, title, assignee}');
    }
    return result.map((t) => ({ id: String(t.id), title: t.title, assignee: String(t.assignee ?? '') }));
  }

  async createTask(project, title, notes, priority, assignee) {
    const id = await this.call('create_task', { project, title, notes, priority, assignee });
    if ((typeof id !== 'string' && typeof id !== 'number') || String(id) === '') {
      throw new TrackerError('tracker create_task failed: result must be the task id');
    }
    return String(id);
  }

  async publishReport(project, source, title, status, summary, body, findings) {
    await this.call('publish_report', { project, source, title, status, summary, body, findings });
  }
}
