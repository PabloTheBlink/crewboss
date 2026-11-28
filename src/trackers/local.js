/**
 * Default tracker: tasks in the local SQLite store. Reports need nothing extra here,
 * because every routine report is already kept in the local history.
 */
import { TrackerError } from '../errors.js';
import { TASK_PRIORITIES } from '../store.js';

export class LocalTracker {
  constructor(store) {
    this.store = store;
  }

  async openTasks(project) {
    return this.store.openTasks(project);
  }

  async createTask(project, title, notes, priority, assignee, due = null) {
    if (!TASK_PRIORITIES.includes(priority)) {
      throw new TrackerError(`invalid priority '${priority}', expected one of ${TASK_PRIORITIES.join(', ')}`);
    }
    return this.store.createTask({ project, title, notes, priority, assignee, due });
  }

  async publishReport() {
    // Kept by the local history (Store.recordReport), which runs for every tracker.
  }

  // Task CLI.

  async listTasks(filters = {}) {
    return this.store.listTasks(filters);
  }

  async listProjects() {
    const tasks = this.store.listTasks({ status: 'all' });
    return [...new Set(tasks.map((task) => String(task.project ?? '')).filter(Boolean))]
      .map((project) => ({ id: project, name: project }));
  }

  /** The task with its comments, or null. */
  async getTask(id) {
    const task = this.store.getTask(id);
    return task ? { ...task, comments: this.store.comments(id) } : null;
  }

  async updateTask(id, changes) {
    const task = this.store.updateTask(id, changes);
    if (!task) throw new TrackerError(`task not found: ${id}`);
    return task;
  }

  async commentTask(id, author, body) {
    const comment = this.store.addComment(id, { author, body });
    if (!comment) throw new TrackerError(`task not found: ${id}`);
    return comment;
  }
}
