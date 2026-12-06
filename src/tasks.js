/** Shared task maintenance helpers (CLI, MCP, and HTTP go through src/operations/tasks.js). */
import { isoNow } from './rundir.js';
import { TASK_PRIORITIES, TASK_STATUSES } from './store.js';

export { TASK_PRIORITIES, TASK_STATUSES };

/** Return stale in-progress one-off tasks in the store to open and describe every change or skipped row. */
export function tidyTasks(store, days, { dryRun = false, now = () => new Date(), syncExtensions = [] } = {}) {
  if (days === undefined) throw new Error('task tidy needs --stale-days or tidy.stale_after_days in config');
  const nowDate = now();
  const nowIso = isoNow(nowDate);
  const cutoff = nowDate.getTime() - days * 86400000;
  const tasks = store.listTasks({ recurring: false, status: 'in_progress' });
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
      store.updateTask(task.id, { status: 'open' }, { now: nowIso, syncExtensions });
      store.addComment(task.id, { author: 'crewboss', body: comment }, { now: nowIso, syncExtensions });
    }
    changed.push({ id: task.id, updated_at: task.updated_at, comment });
  }
  return { dry_run: !!dryRun, stale_days: days, changed, skipped };
}
