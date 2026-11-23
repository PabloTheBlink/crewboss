/**
 * Default tracker: tasks in the local SQLite store. Reports need nothing extra here,
 * because every routine report is already kept in the local history.
 */
import { TrackerError } from '../errors.js';

export const PRIORITIES = ['high', 'medium'];

export class LocalTracker {
  constructor(store) {
    this.store = store;
  }

  async openTasks(project) {
    return this.store.openTasks(project);
  }

  async createTask(project, title, notes, priority, assignee) {
    if (!PRIORITIES.includes(priority)) {
      throw new TrackerError(`invalid priority '${priority}', expected one of ${PRIORITIES.join(', ')}`);
    }
    return this.store.createTask({ project, title, notes, priority, assignee });
  }

  async publishReport() {
    // Kept by the local history (Store.recordReport), which runs for every tracker.
  }
}
