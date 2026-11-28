/** `crewboss task list|show|add|update|done|comment` on the configured tracker. */
import { TrackerError } from './errors.js';
import { openStore, TASK_PRIORITIES, TASK_STATUSES } from './store.js';
import { makeTracker } from './trackers/index.js';

export const TASK_ACTIONS = ['list', 'show', 'add', 'update', 'done', 'comment'];
export const LIST_STATUSES = [...TASK_STATUSES, 'all'];
export { TASK_PRIORITIES, TASK_STATUSES };

/** A tracker supports the task CLI if it implements these methods (local and command do). */
function supportsTaskCli(tracker) {
  return ['listTasks', 'getTask', 'updateTask', 'commentTask'].every((m) => typeof tracker[m] === 'function');
}

function formatTask(task) {
  return `${task.id}  ${(task.status || '-').padEnd(11)} ${(task.priority || '-').padEnd(6)} `
    + `${task.assignee || '-'}  due: ${task.due || '-'}  [${task.project}] ${task.title}`;
}

function formatDetails(task) {
  const lines = [
    `${task.id}  ${task.title}`,
    `project: ${task.project}  status: ${task.status || '-'}  priority: ${task.priority || '-'}  assignee: ${task.assignee || '-'}  due: ${task.due || '-'}`,
  ];
  if (task.created_at || task.updated_at) lines.push(`created: ${task.created_at ?? '-'}  updated: ${task.updated_at ?? '-'}`);
  if (task.notes) lines.push('', task.notes);
  const comments = task.comments ?? [];
  if (comments.length) {
    lines.push('', 'Comments:');
    for (const c of comments) lines.push(`- ${c.created_at ?? ''} ${c.author || 'anonymous'}: ${c.body}`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Run one task action. `args` holds the parsed CLI values. Resolves with the exit code.
 * Throws TrackerError (exit 1) or UnsupportedError (exit 2, handled by the caller).
 */
export async function runTaskCommand(config, action, args, {
  tracker = null,
  store = undefined,
  stdout = process.stdout,
  env = process.env,
} = {}) {
  const ownStore = !tracker && store === undefined && config.tracker.type === 'local';
  const localStore = ownStore ? openStore(config.root) : store;
  try {
    const active = tracker ?? makeTracker(config.tracker, config.root, { store: localStore });
    if (!supportsTaskCli(active)) {
      throw new TrackerError(`the ${config.tracker.type} tracker does not support the task commands; use the local tracker or a command plugin`);
    }
    const print = (value, text) => stdout.write(args.json ? `${JSON.stringify(value, null, 2)}\n` : text);

    if (action === 'list') {
      let tasks = await active.listTasks({
        project: args.project ?? null, status: args.status ?? null, assignee: args.assignee ?? null,
      });
      if (args.dueBefore !== undefined) tasks = tasks.filter((task) => task.due && task.due <= args.dueBefore);
      print(tasks, tasks.length ? `${tasks.map(formatTask).join('\n')}\n` : 'No tasks.\n');
      return 0;
    }
    if (action === 'show') {
      const task = await active.getTask(args.id);
      if (!task) throw new TrackerError(`task not found: ${args.id}`);
      print(task, formatDetails(task));
      return 0;
    }
    if (action === 'add') {
      const id = await active.createTask(args.project, args.title, args.notes ?? '', args.priority ?? 'medium', args.assignee ?? '', args.due);
      print({ id }, `${id}\n`);
      return 0;
    }
    if (action === 'update' || action === 'done') {
      const changes = action === 'done'
        ? { status: 'done' }
        : Object.fromEntries(['title', 'notes', 'status', 'priority', 'assignee', 'due']
          .filter((k) => args[k] !== undefined).map((k) => [k, args[k]]));
      const task = await active.updateTask(args.id, changes);
      print(task, `updated ${task.id}: ${task.status}\n`);
      return 0;
    }
    if (action === 'comment') {
      const author = args.author ?? env.USER ?? '';
      const comment = await active.commentTask(args.id, author, args.text);
      print(comment, `commented on ${args.id}\n`);
      return 0;
    }
    throw new Error(`unknown task action: ${action}`);
  } finally {
    if (ownStore) localStore.close();
  }
}
