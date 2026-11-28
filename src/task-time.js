/** Parse a task cutoff. A date starts at midnight in the local time zone. */
import { isDueDate } from './due.js';

export function parseDoneSince(value) {
  if (typeof value !== 'string') throw new Error('done_since must be YYYY-MM-DD or an ISO datetime');
  let instant;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    if (!isDueDate(value)) throw new Error('done_since must be YYYY-MM-DD or an ISO datetime');
    const [year, month, day] = value.split('-').map(Number);
    instant = new Date(0);
    instant.setFullYear(year, month - 1, day);
    instant.setHours(0, 0, 0, 0);
    if (instant.getFullYear() !== year || instant.getMonth() + 1 !== month || instant.getDate() !== day) {
      throw new Error('done_since must be YYYY-MM-DD or an ISO datetime');
    }
  } else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?$/.test(value)) {
    if (!isDueDate(value.slice(0, 10))) throw new Error('done_since must be YYYY-MM-DD or an ISO datetime');
    instant = new Date(value);
  } else {
    throw new Error('done_since must be YYYY-MM-DD or an ISO datetime');
  }
  if (Number.isNaN(instant.getTime())) throw new Error('done_since must be YYYY-MM-DD or an ISO datetime');
  return instant;
}

export function filterDoneSince(tasks, since) {
  const cutoff = parseDoneSince(since).getTime();
  return tasks.filter((task) => task.status === 'open' || task.status === 'in_progress'
    || (task.status === 'done' && task.done_at && Date.parse(task.done_at) >= cutoff));
}
