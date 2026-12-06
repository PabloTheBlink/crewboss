/** Shared task maintenance helpers (CLI, MCP, and HTTP go through src/operations/tasks.js). */
import { TASK_PRIORITIES, TASK_STATUSES } from './store.js';

export { TASK_PRIORITIES, TASK_STATUSES };

/** Return stale in-progress tasks to open and describe every change or skipped row. */
export async function tidyTasks(tracker, days, { dryRun = false, now = () => new Date() } = {}) {
  if (days === undefined) throw new Error('task tidy needs --stale-days or tasks.stale_after_days in config');
  const cutoff = now().getTime() - days * 86400000;
  const tasks = await tracker.listTasks({ status: 'in_progress' });
  const changed = [];
  const skipped = [];
  for (const task of tasks) {
    if (task.status !== 'in_progress') continue;
    if (!task.updated_at || Number.isNaN(Date.parse(task.updated_at))) {
      skipped.push({ id: task.id, reason: 'missing updated_at' });
      continue;
    }
    if (Date.parse(task.updated_at) >= cutoff) continue;
    const comment = `Moved back to open by crewboss task tidy: no activity for ${days} days (last update ${task.updated_at.slice(0, 10)}).`;
    if (!dryRun) {
      await tracker.updateTask(task.id, { status: 'open' });
      await tracker.commentTask(task.id, 'crewboss', comment);
    }
    changed.push({ id: task.id, updated_at: task.updated_at, comment });
  }
  return { dry_run: !!dryRun, stale_days: days, changed, skipped };
}
