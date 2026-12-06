/** Tracker project and task operations. */
import { isDue } from '../due.js';
import { TASK_STATUSES } from '../store.js';
import { filterDoneSince, parseDoneSince } from '../task-time.js';
import { tidyTasks } from '../tasks.js';
import {
  bool, due, notFound, num, ParamsError, priority, schema, str, taskFields, taskId, text,
} from './schema.js';

function formatTask(task) {
  return `${task.id}  ${(task.status || '-').padEnd(11)} ${(task.priority || '-').padEnd(6)} `
    + `${task.assignee || '-'}  due: ${task.due || '-'}  [${task.project}] ${task.title}`;
}

function formatDetails(task) {
  const lines = [
    `${task.id}  ${task.title}`,
    `project: ${task.project}  status: ${task.status || '-'}  priority: ${task.priority || '-'}  assignee: ${task.assignee || '-'}  due: ${task.due || '-'}`,
  ];
  if (task.created_at || task.updated_at) lines.push(`created: ${task.created_at ?? '-'}  updated: ${task.updated_at ?? '-'}  done: ${task.done_at ?? '-'}`);
  if (task.notes) lines.push('', task.notes);
  const comments = task.comments ?? [];
  if (comments.length) {
    lines.push('', 'Comments:');
    for (const c of comments) lines.push(`- ${c.created_at ?? ''} ${c.author || 'anonymous'}: ${c.body}`);
  }
  return `${lines.join('\n')}\n`;
}

async function projectNamesMap(ctx, req) {
  if (req && !req.projectNames) {
    req.projectNames = Promise.resolve().then(async () => {
      const projects = await ctx.listProjects();
      return new Map(projects.map((p) => [String(p.id), String(p.name)]));
    }).catch(() => new Map());
  }
  if (req) return req.projectNames;
  try {
    const projects = await ctx.listProjects();
    return new Map(projects.map((p) => [String(p.id), String(p.name)]));
  } catch { return new Map(); }
}

async function withProjectName(task, ctx, req) {
  if (!task) return task;
  const names = await projectNamesMap(ctx, req);
  return { ...task, project_name: names.get(String(task.project ?? '')) ?? String(task.project ?? '') };
}

export const TASK_OPERATIONS = [
  {
    name: 'projects.list',
    mcp: 'projects_list',
    description: 'List tracker projects and their display names.',
    needsStore: 'local-tracker',
    inputSchema: schema({}),
    http: { method: 'GET', path: '/api/projects' },
    cli: {
      words: 'task projects',
      positionals: [],
      format: (projects) => (projects.length ? `${projects.map(({ id, name }) => `${id}  ${name}`).join('\n')}\n` : 'No projects.\n'),
    },
    handler: (ctx) => ctx.listProjects(),
  },
  {
    name: 'task.list',
    mcp: 'task_list',
    description: 'List tracker tasks.',
    needsStore: 'local-tracker',
    inputSchema: schema({
      project: str('Project ID.'),
      status: str('Status filter.', { enum: [...TASK_STATUSES, 'all'] }),
      assignee: str('Assignee.'),
      due_before: due,
      done_since: str('YYYY-MM-DD or ISO datetime; includes open tasks and recently done tasks.'),
    }),
    validate(a) {
      if (a.done_since !== undefined) parseDoneSince(a.done_since);
    },
    http: {
      method: 'GET',
      path: '/api/tasks',
      format: async (rows, ctx, req) => {
        const names = await projectNamesMap(ctx, req);
        return rows.map((task) => ({ ...task, project_name: names.get(String(task.project ?? '')) ?? String(task.project ?? '') }));
      },
    },
    cli: {
      words: 'task list',
      positionals: [],
      format: (tasks) => (tasks.length ? `${tasks.map(formatTask).join('\n')}\n` : 'No tasks.\n'),
    },
    async handler(ctx, a) {
      let rows = await ctx.taskTracker().listTasks({
        project: a.project ?? null,
        status: a.done_since && a.status === undefined ? 'all' : a.status ?? null,
        assignee: a.assignee ?? null,
        doneSince: a.done_since ?? null,
      });
      if (a.done_since) rows = filterDoneSince(rows, a.done_since);
      if (a.due_before) rows = rows.filter((row) => row.due && row.due <= a.due_before);
      return rows;
    },
  },
  {
    name: 'task.show',
    mcp: 'task_show',
    description: 'Show a tracker task.',
    needsStore: 'local-tracker',
    inputSchema: schema({ id: taskId }, ['id']),
    http: {
      method: 'GET',
      path: '/api/tasks/:id',
      format: (task, ctx, req) => withProjectName(task, ctx, req),
    },
    cli: {
      words: 'task show',
      positionals: ['id'],
      format: formatDetails,
    },
    async handler(ctx, a) {
      const row = await ctx.taskTracker().getTask(a.id);
      if (!row) throw notFound(`task not found: ${a.id}`);
      return row;
    },
  },
  {
    name: 'task.add',
    mcp: 'task_add',
    description: 'Create a tracker task.',
    needsStore: 'local-tracker',
    inputSchema: schema({
      project: text,
      title: text,
      notes: str('Task notes.'),
      priority,
      assignee: str('Assignee.'),
      due,
    }, ['project', 'title']),
    http: {
      method: 'POST',
      path: '/api/tasks',
      status: 201,
      input: (_, __, body) => {
        const out = { ...body };
        if (out.due === null) delete out.due;
        return out;
      },
    },
    cli: {
      words: 'task add',
      positionals: ['project', 'title'],
      format: ({ id }) => `${id}\n`,
    },
    async handler(ctx, a) {
      const trim = ctx.trimTaskFields !== false;
      return {
        id: await ctx.taskTracker().createTask(
          trim ? a.project.trim() : a.project,
          trim ? a.title.trim() : a.title,
          a.notes ?? '', a.priority ?? 'medium', a.assignee ?? '', a.due,
        ),
      };
    },
  },
  {
    name: 'task.update',
    mcp: 'task_update',
    description: 'Update tracker task fields.',
    needsStore: 'local-tracker',
    inputSchema: schema({ id: taskId, ...taskFields }, ['id']),
    http: {
      method: 'PATCH',
      path: '/api/tasks/:id',
      input: ([id], _, body) => {
        const out = { ...body, id };
        if ('due' in body) {
          if (!isDue(body.due)) throw new ParamsError('due must be a date in YYYY-MM-DD format or null');
          if (body.due === null) out.due = 'none';
        }
        return out;
      },
      format: (task, ctx, req) => withProjectName(task, ctx, req),
    },
    cli: {
      words: 'task update',
      positionals: ['id'],
      format: (task) => `updated ${task.id}: ${task.status}\n`,
    },
    handler(ctx, a) {
      const changes = Object.fromEntries(
        Object.entries(a).filter(([k]) => k !== 'id').map(([k, v]) => [k, k === 'due' && v === 'none' ? null : v]),
      );
      return ctx.taskTracker().updateTask(a.id, changes);
    },
  },
  {
    name: 'task.done',
    mcp: 'task_done',
    description: 'Mark a tracker task done.',
    needsStore: 'local-tracker',
    inputSchema: schema({ id: taskId }, ['id']),
    http: {
      method: 'POST',
      path: '/api/tasks/:id/done',
      input: ([id]) => ({ id }),
      format: (task, ctx, req) => withProjectName(task, ctx, req),
    },
    cli: {
      words: 'task done',
      positionals: ['id'],
      format: (task) => `updated ${task.id}: ${task.status}\n`,
    },
    handler: (ctx, a) => ctx.taskTracker().updateTask(a.id, { status: 'done' }),
  },
  {
    name: 'task.comment',
    mcp: 'task_comment',
    description: 'Comment on a tracker task.',
    needsStore: 'local-tracker',
    inputSchema: schema({ id: taskId, text, author: str('Comment author.') }, ['id', 'text']),
    http: {
      method: 'POST',
      path: '/api/tasks/:id/comments',
      status: 201,
      input: ([id], _, body) => {
        const out = { id, author: body.author ?? 'web' };
        if (body.text !== undefined) out.text = body.text;
        else if (body.body !== undefined) out.text = body.body;
        for (const key of Object.keys(body)) {
          if (key !== 'body' && key !== 'text' && key !== 'author') out[key] = body[key];
        }
        return out;
      },
    },
    cli: {
      words: 'task comment',
      positionals: ['id', 'text'],
      format: (_, input) => `commented on ${input.id}\n`,
    },
    handler: (ctx, a) => ctx.taskTracker().commentTask(a.id, a.author ?? ctx.env?.USER ?? '', a.text),
  },
  {
    name: 'task.tidy',
    mcp: 'task_tidy',
    description: 'Return stale in-progress tasks to open.',
    needsStore: 'local-tracker',
    inputSchema: schema({
      stale_days: num('Days without activity, from 1 to 365.', { minimum: 1, maximum: 365 }),
      dry_run: bool('Describe changes without writing.'),
    }),
    http: { method: 'POST', path: '/api/tasks/tidy' },
    cli: {
      words: 'task tidy',
      positionals: [],
      format: (result, input) => {
        const dry = Boolean(input.dry_run);
        const lines = [
          ...result.changed.map((task) => `${dry ? 'would move' : 'moved'} ${task.id} to open: ${task.comment}`),
          ...result.skipped.map((task) => `skipped ${task.id}: ${task.reason}`),
        ];
        return `${(lines.length ? lines : ['No stale tasks.']).join('\n')}\n`;
      },
    },
    handler: (ctx, a) => tidyTasks(ctx.taskTracker(), a.stale_days ?? ctx.config.tasks?.stale_after_days, {
      dryRun: a.dry_run ?? false,
      now: ctx.clock ?? (() => new Date()),
    }),
  },
];
