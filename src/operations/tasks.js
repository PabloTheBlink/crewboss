/** Unified task operations (one-off and recurring tasks in the store, shared across CLI, MCP, and HTTP). */
import path from 'node:path';

import { TIER_SIZES } from '../config.js';
import { isDue } from '../due.js';
import { nextRunAt } from '../launchd.js';
import { isLockHeld } from '../lock.js';
import { deliverPauseNotice } from '../pause-notice.js';
import {
  computeNextCheckAt, DEFAULT_ROUND_TIMEOUT_MINUTES, MAX_EVERY_MINUTES, MAX_ROUND_TIMEOUT_MINUTES,
  resolveMember, resolveTask, resolveTeam, sayToTask, taskView, validateMessage, validateMessageAfter,
  validateMessageAuthor, validateRecurringTask, validateRecurringTaskUpdate, validateRunsFeedOptions,
  validateTaskPersona, validateTaskPromptFile, validateWakeReason,
} from '../recurring.js';
import { isRecurringTask, TASK_STATUSES } from '../store.js';
import { flushOutbox, listSyncProjects, syncExtensionNames } from '../sync/index.js';
import { filterDoneSince, parseDoneSince } from '../task-time.js';
import { tidyTasks } from '../tasks.js';
import {
  badRequest, bool, conflict, detached, due, limit, notFound, nullableStr, num, ParamsError,
  priority, prop, schema, str, taskId, text,
} from './schema.js';

const ALL_STATUSES = [...TASK_STATUSES, 'all'];
const EDITABLE_STATUSES = ['open', 'in_progress', 'paused', 'done'];
const RECURRING_ONLY_ADD_FIELDS = [
  'goal', 'collect', 'collect_timeout_minutes', 'prompt_file', 'persona', 'size',
  'timeout_minutes', 'deep_size', 'deep_allow_paid', 'deep_max_per_hour',
];
const RECURRING_ONLY_UPDATE_FIELDS = [
  'goal', 'schedule', 'every_minutes', 'adaptive', 'collect', 'collect_timeout_minutes',
  'prompt_file', 'persona', 'size', 'timeout_minutes', 'deep_size', 'deep_allow_paid',
  'deep_max_per_hour',
];
const ONE_OFF_ONLY_FIELDS = ['notes', 'priority', 'due'];

const isRecurringAdd = (a) => Boolean(
  a.recurring || a.every_minutes !== undefined || a.schedule !== undefined || a.adaptive,
);

function needMember(db, ref) {
  try { return resolveMember(db, ref); }
  catch (err) { throw notFound(err.message); }
}

function needTeam(db, ref) {
  try { return resolveTeam(db, ref); }
  catch (err) { throw notFound(err.message); }
}

function needTask(db, idOrName) {
  try { return resolveTask(db, idOrName); }
  catch (err) { throw notFound(err.message); }
}

function needRecurringTask(db, idOrName) {
  const task = needTask(db, idOrName);
  if (!isRecurringTask(task)) throw badRequest(`task ${task.id} is not a recurring task`);
  return task;
}

function checkTaskPersona(config, task) {
  try { validateTaskPersona(config, task); }
  catch (err) { throw badRequest(err.message); }
}

function checkTaskPromptFile(config, promptFile) {
  try { validateTaskPromptFile(config, promptFile); }
  catch (err) { throw badRequest(err.message); }
}

function checkStoreOwned(task) {
  if (task.source !== 'store') {
    throw conflict(`task ${task.id} is managed by ${task.source}; edit crewboss.json or use pause/resume`);
  }
}

function activeSyncNames(ctx) {
  if (ctx.syncExtensions) {
    return ctx.syncExtensions instanceof Map ? [...ctx.syncExtensions.keys()] : Object.keys(ctx.syncExtensions);
  }
  return syncExtensionNames(ctx.config);
}

async function flushBestEffort(ctx) {
  if (!activeSyncNames(ctx).length) return;
  await flushOutbox(ctx.config, ctx.store, {
    now: ctx.clock ?? (() => ctx.now ?? new Date()),
    stderr: ctx.stderr ?? process.stderr,
    extensions: ctx.syncExtensions ?? null,
    spawn: ctx.syncSpawn,
    kill: ctx.syncKill,
  });
}

function cadenceLabel(task) {
  if (task.schedule) return task.schedule;
  if (task.every_minutes) return `every ${task.every_minutes}m`;
  return 'adaptive';
}

function formatOneOffLine(task) {
  return `${task.id}  ${(task.status || '-').padEnd(11)} ${(task.priority || '-').padEnd(6)} `
    + `${task.member_name || '-'}  due: ${task.due || '-'}  [${task.project || '-'}] ${task.title}`;
}

function formatRecurringLine(task) {
  const state = task.awaiting_reply ? 'waiting for reply' : task.status;
  return `${task.id}  ${state.padEnd(11)} ${cadenceLabel(task).padEnd(18)} `
    + `${task.member_name ?? task.member_id ?? '-'}  ${task.source !== 'store' ? `[${task.source}] ` : ''}${task.title}`;
}

function formatRecurringShort(task) {
  return `${task.id} ${task.status} ${task.title}\n`;
}

function formatOneOffDetails(task) {
  const lines = [
    `${task.id}  ${task.title}`,
    `project: ${task.project || '-'}  status: ${task.status || '-'}  priority: ${task.priority || '-'}  member: ${task.member_name || '-'}  due: ${task.due || '-'}`,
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

function formatRecurringDetails(task) {
  const local = (value) => (value ? new Date(value).toLocaleString() : 'never');
  const lines = [
    `${task.title} (${task.id})`,
    `Status: ${task.awaiting_reply ? 'waiting for reply' : task.status}`,
    `Source: ${task.source}`,
    `Member: ${task.member_name ?? task.member_id ?? 'none'}`,
    ...(task.team_name || task.team_id ? [`Team: ${task.team_name ?? task.team_id}`] : []),
    `Cadence: ${cadenceLabel(task)}`,
    `Size: ${task.tool && task.model ? `${task.tool}:${task.model}` : (task.size ?? 'automatic')}`,
    `Persona: ${task.persona ?? 'none'}`,
    `Project: ${task.project ?? 'none'}`,
    ...(task.prompt_file ? [`Prompt: ${task.prompt_file}`] : []),
    ...(task.collect ? [`Collect: ${task.collect}`] : []),
    `Round timeout: ${task.timeout_minutes ?? DEFAULT_ROUND_TIMEOUT_MINUTES} min${task.timeout_minutes ? '' : ' (default)'}`,
    `Deep rounds: ${task.deep_size ? `${task.deep_size}${task.deep_allow_paid ? ', paid models allowed' : ', no paid models'}, at most ${task.deep_max_per_hour ?? 4} per hour` : 'off'}`,
    ...(task.wake_reasons?.length ? ['Pending wake reasons:', ...task.wake_reasons.map((r) => `  - ${r}`)] : []),
    `Next check: ${local(task.next_check_at)}`,
    `Last run: ${local(task.last_run_at)}`,
    ...(task.goal ? [`Goal: ${task.goal}`] : []),
    'Last runs:',
  ];
  if (!task.runs.length) lines.push('  none');
  for (const run of task.runs) {
    const plan = run.model || run.tier ? ` (${run.deep ? 'deep' : 'sweep'}, ${run.tier ?? '?'}, ${run.model ?? 'no model'})` : '';
    lines.push(`  ${local(run.started_at)} [${run.status}]${plan} ${run.summary || '(no summary)'}`);
    lines.push(`    Actions: ${run.actions.length ? run.actions.join('; ') : 'none'}`);
  }
  lines.push('Recent messages:');
  if (!task.messages.length) lines.push('  none');
  for (const message of task.messages) {
    lines.push(`  ${local(message.at)} ${message.direction} ${message.kind} [${message.origin}]${message.author ? ` [${message.author}]` : ''}: ${message.text}`);
  }
  return `${lines.join('\n')}\n`;
}

async function projectNamesMap(ctx, req) {
  const load = () => listSyncProjects(ctx.config, ctx.store, {
    extensions: ctx.syncExtensions ?? null, spawn: ctx.syncSpawn, kill: ctx.syncKill,
  }).then((projects) => new Map(projects.map((p) => [String(p.id), String(p.name)]))).catch(() => new Map());
  if (req && !req.projectNames) req.projectNames = load();
  return req ? req.projectNames : load();
}

async function withProjectName(task, ctx, req) {
  if (!task || !task.project) return task;
  const names = await projectNamesMap(ctx, req);
  return { ...task, project_name: names.get(String(task.project ?? '')) ?? String(task.project ?? '') };
}

export const TASK_OPERATIONS = [
  {
    name: 'projects.list',
    mcp: 'projects_list',
    group: 'task',
    view: 'list',
    description: 'List projects from the store and any configured sync extensions.',
    inputSchema: schema({}),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    http: { method: 'GET', path: '/api/projects' },
    cli: {
      words: 'task projects',
      positionals: [],
      format: (projects) => (projects.length ? `${projects.map(({ id, name }) => `${id}  ${name}`).join('\n')}\n` : 'No projects.\n'),
    },
    handler: (ctx) => listSyncProjects(ctx.config, ctx.store, {
      extensions: ctx.syncExtensions ?? null, spawn: ctx.syncSpawn, kill: ctx.syncKill,
    }),
  },
  {
    name: 'task.list',
    mcp: 'task_list',
    group: 'task',
    view: 'list',
    description: 'List one-off tasks, or recurring tasks when recurring is true.',
    inputSchema: schema({
      recurring: bool('List recurring tasks instead of one-off tasks.'),
      project: str('Project ID.'),
      status: str('Status filter.', { enum: ALL_STATUSES }),
      member: str('Filter by member ID or name.'),
      due_before: due,
      done_since: str('YYYY-MM-DD or ISO datetime; includes open tasks and recently done tasks.'),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    validate(a) {
      if (a.recurring) {
        if (a.due_before !== undefined || a.done_since !== undefined) {
          throw new ParamsError('due_before and done_since only apply to one-off tasks');
        }
      } else if (a.done_since !== undefined) {
        parseDoneSince(a.done_since);
      }
    },
    http: {
      method: 'GET',
      path: '/api/tasks',
      format: async (rows, ctx, req) => {
        const names = await projectNamesMap(ctx, req);
        return rows.map((task) => (task.project !== undefined && task.project !== null && task.project !== ''
          ? { ...task, project_name: names.get(String(task.project)) ?? String(task.project) }
          : task));
      },
    },
    cli: {
      words: 'task list',
      positionals: [],
      format: (tasks, input) => {
        if (!tasks.length) return input.recurring ? 'No recurring tasks.\n' : 'No tasks.\n';
        return `${tasks.map(input.recurring ? formatRecurringLine : formatOneOffLine).join('\n')}\n`;
      },
    },
    handler(ctx, a) {
      const memberId = a.member !== undefined ? needMember(ctx.store, a.member).id : null;
      if (a.recurring) {
        const rows = ctx.store.listTasks({
          recurring: true,
          status: a.status ?? 'all',
          memberId,
          project: a.project ?? null,
          includeRetired: a.status === 'retired' || a.status === 'all',
        });
        return rows.map((t) => {
          let nextRun = t.next_check_at ?? null;
          if (t.status === 'open' && t.schedule && !nextRun) {
            try { nextRun = nextRunAt(t.schedule, ctx.now ?? new Date())?.toISOString() ?? null; } catch { /* ignore */ }
          }
          return {
            ...t,
            running: isLockHeld(path.join(ctx.config.logsDir, 'tasks', `${t.id}.lock`)),
            next_run: nextRun,
          };
        });
      }
      let rows = ctx.store.listTasks({
        recurring: false,
        project: a.project ?? null,
        status: a.done_since && a.status === undefined ? 'all' : a.status ?? null,
        memberId,
        includeRetired: a.status === 'retired' || a.status === 'all',
        doneSince: a.done_since ?? null,
      });
      if (a.done_since) rows = filterDoneSince(rows, a.done_since);
      if (a.due_before) rows = rows.filter((row) => row.due && row.due <= a.due_before);
      return rows;
    },
  },
  {
    name: 'task.runs',
    mcp: 'task_runs',
    group: 'task',
    view: 'list',
    description: 'List task, team, and member rounds, oldest first; optionally filter by task ID, team, or member.',
    inputSchema: schema({
      id: taskId,
      after: num('Return rounds after this ID.', { minimum: 0 }),
      team: str('Filter by team ID or name.'),
      member: str('Filter by member ID or name.'),
      limit,
      changed_since: str('ISO datetime with timezone; include rounds started or finished since then.'),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    validate(a) {
      validateRunsFeedOptions({ after: a.after ?? null, limit: a.limit ?? null, changedSince: a.changed_since ?? null });
    },
    http: { method: 'GET', path: '/api/tasks/runs' },
    cli: {
      words: 'task runs',
      positionals: [],
      optionalPositionals: ['id'],
      format: (runs) => `${runs.map((run) => `#${run.id} ${run.team?.name ?? '—'} · ${run.task?.title ?? run.name} [${run.status}] ${run.started_at}→${run.ended_at ?? '—'} ${(run.summary ?? '').replace(/\s+/g, ' ').slice(0, 100)}`).join('\n')}\n`,
    },
    handler(ctx, a) {
      const taskIdFilter = a.id !== undefined ? needTask(ctx.store, a.id).id : null;
      const teamId = a.team !== undefined ? needTeam(ctx.store, a.team).id : null;
      const memberId = a.member !== undefined ? needMember(ctx.store, a.member).id : null;
      return ctx.store.listRunsFeed({
        ...validateRunsFeedOptions({ after: a.after ?? null, limit: a.limit ?? null, changedSince: a.changed_since ?? null }),
        taskId: taskIdFilter,
        teamId,
        memberId,
      });
    },
  },
  {
    name: 'task.tidy',
    mcp: 'task_tidy',
    group: 'task',
    description: 'Return stale in-progress one-off tasks to open.',
    inputSchema: schema({
      stale_days: num('Days without activity, from 1 to 365.', { minimum: 1, maximum: 365 }),
      dry_run: bool('Describe changes without writing.'),
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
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
    async handler(ctx, a) {
      const result = tidyTasks(ctx.store, a.stale_days ?? ctx.config.tidy?.stale_after_days, {
        dryRun: a.dry_run ?? false,
        now: ctx.clock ?? (() => new Date()),
        syncExtensions: activeSyncNames(ctx),
      });
      if (!a.dry_run && result.changed.length) await flushBestEffort(ctx);
      return result;
    },
  },
  {
    name: 'task.show',
    mcp: 'task_show',
    group: 'task',
    view: 'detail',
    description: 'Show a task (with comments and refs for one-off tasks, or recent runs and messages for recurring tasks).',
    inputSchema: schema({ id: taskId }, ['id']),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    http: {
      method: 'GET',
      path: '/api/tasks/:id',
      format: (task, ctx, req) => withProjectName(task, ctx, req),
    },
    cli: {
      words: 'task show',
      positionals: ['id'],
      format: (task) => (isRecurringTask(task) ? formatRecurringDetails(task) : formatOneOffDetails(task)),
    },
    handler(ctx, a) {
      const view = taskView(ctx.store, a.id, { logsDir: ctx.config.logsDir });
      if (!view) throw notFound(`task not found: ${a.id}`);
      return view;
    },
  },
  {
    name: 'task.add',
    scheduleAfterWrite: true,
    mcp: 'task_add',
    group: 'task',
    description: 'Create a one-off task, or a recurring task when --every, --schedule, or --adaptive is set.',
    inputSchema: schema({
      title: text,
      project: str('Project ID (required for one-off tasks; optional for recurring tasks).'),
      member: str('Assigned member ID or name (required for recurring tasks; optional for one-off tasks).'),
      notes: str('One-off task notes.'),
      priority,
      due,
      recurring: bool('Create a recurring task (adaptive if neither schedule nor every_minutes is set).'),
      every_minutes: num('Repeat every N minutes (1 to 10080).', { minimum: 1, maximum: MAX_EVERY_MINUTES }),
      schedule: str('OnCalendar schedule expression (e.g. "Mon *-*-* 09:00:00", "hourly", "daily").'),
      adaptive: bool('Adaptive recurring task (agent chooses next_check_in_minutes).'),
      goal: text,
      collect: str('Shell command to collect data before running the agent.'),
      collect_timeout_minutes: num('Collect command timeout in minutes.', { minimum: 1, maximum: MAX_ROUND_TIMEOUT_MINUTES }),
      prompt_file: str('Path to prompt Markdown file relative to workspace root.'),
      persona: text,
      size: str('Model tier override.', { enum: TIER_SIZES }),
      timeout_minutes: prop(['integer', 'null'], 'Round time limit in minutes.', { minimum: 1, maximum: MAX_ROUND_TIMEOUT_MINUTES }),
      deep_size: str('Tier for deep rounds.', { enum: TIER_SIZES }),
      deep_allow_paid: bool('Let deep rounds use paid candidates (default false).'),
      deep_max_per_hour: num('Deep rounds allowed per hour, 0 to 100 (default 4).', { minimum: 0, maximum: 100 }),
    }, ['title']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    validate(a) {
      if (isRecurringAdd(a)) {
        for (const key of ONE_OFF_ONLY_FIELDS) {
          if (a[key] !== undefined) throw new ParamsError(`${key} only applies to one-off tasks`);
        }
        validateRecurringTask(a);
      } else {
        for (const key of RECURRING_ONLY_ADD_FIELDS) {
          if (a[key] !== undefined) throw new ParamsError(`${key} requires --every, --schedule, or --adaptive`);
        }
        if (!a.project || !a.project.trim()) throw new ParamsError('missing argument: project');
      }
    },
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
      positionals: ['title'],
      flagNames: { every_minutes: 'every', prompt_file: 'prompt' },
      boolPairs: { deep_allow_paid: ['deep-allow-paid', 'no-deep-allow-paid'] },
      format: (result) => (isRecurringTask(result) ? formatRecurringShort(result) : `${result.id}\n`),
    },
    async handler(ctx, a) {
      if (isRecurringAdd(a)) {
        const spec = validateRecurringTask(a);
        checkTaskPersona(ctx.config, spec);
        checkTaskPromptFile(ctx.config, spec.prompt_file);
        const member = needMember(ctx.store, spec.member);
        const now = ctx.now ?? new Date();
        const nextCheckAt = spec.schedule ? computeNextCheckAt(spec, now) : ctx.nowIso;
        return ctx.store.createTask({
          ...spec,
          member_id: member.id,
          next_check_at: nextCheckAt,
          source: 'store',
        }, { now: ctx.nowIso });
      }
      const trim = ctx.trimTaskFields !== false;
      const member = a.member !== undefined ? needMember(ctx.store, a.member) : null;
      const created = ctx.store.createTask({
        project: trim ? a.project.trim() : a.project,
        title: trim ? a.title.trim() : a.title,
        notes: a.notes ?? '',
        priority: a.priority ?? 'medium',
        member_id: member?.id ?? null,
        due: a.due ?? null,
      }, { now: ctx.nowIso, syncExtensions: activeSyncNames(ctx) });
      await flushBestEffort(ctx);
      return created;
    },
  },
  {
    name: 'task.update',
    scheduleAfterWrite: true,
    mcp: 'task_update',
    group: 'task',
    description: 'Update one-off or store-owned recurring task fields.',
    inputSchema: schema({
      id: taskId,
      title: text,
      notes: str('One-off task notes.'),
      status: str('Task status.', { enum: EDITABLE_STATUSES }),
      priority,
      member: nullableStr('Assigned member ID or name, or null to unassign a one-off task.'),
      due: str('Due date as YYYY-MM-DD, or none to clear it.'),
      goal: text,
      schedule: nullableStr('OnCalendar schedule, or null to clear.'),
      every_minutes: prop(['integer', 'null'], 'Repeat interval in minutes, or null to clear.', { minimum: 1, maximum: MAX_EVERY_MINUTES }),
      adaptive: bool('Switch recurring task to adaptive scheduling.'),
      collect: nullableStr('Collect shell command, or null to clear.'),
      collect_timeout_minutes: prop(['integer', 'null'], 'Collect timeout in minutes, or null to clear.', { minimum: 1, maximum: MAX_ROUND_TIMEOUT_MINUTES }),
      prompt_file: nullableStr('Prompt file path, or null to clear.'),
      persona: nullableStr('Persona name, or null to clear.'),
      size: nullableStr('Tier, or null to inherit.', { enum: [...TIER_SIZES, null] }),
      project: nullableStr('Project ID, or null to clear on recurring tasks.'),
      timeout_minutes: prop(['integer', 'null'], 'Round time limit in minutes, or null to clear.', { minimum: 1, maximum: MAX_ROUND_TIMEOUT_MINUTES }),
      deep_size: nullableStr('Tier for deep rounds, or null to never escalate.', { enum: [...TIER_SIZES, null] }),
      deep_allow_paid: bool('Let deep rounds use paid candidates.'),
      deep_max_per_hour: num('Deep rounds allowed per hour, 0 to 100.', { minimum: 0, maximum: 100 }),
    }, ['id']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    validate(a) {
      const setSchedule = a.schedule !== undefined && a.schedule !== null;
      const setEvery = a.every_minutes !== undefined && a.every_minutes !== null;
      const setAdaptive = a.adaptive === true;
      if ([setSchedule, setEvery, setAdaptive].filter(Boolean).length > 1) {
        throw new ParamsError('choose only one of schedule, every_minutes, or adaptive');
      }
      if (setSchedule) {
        validateRecurringTaskUpdate({ schedule: a.schedule });
      }
    },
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
      flagNames: { every_minutes: 'every', prompt_file: 'prompt' },
      clearFlags: {
        'no-member': 'member',
        'no-persona': 'persona',
        'no-size': 'size',
        'no-project': 'project',
        'no-collect': 'collect',
        'no-collect-timeout-minutes': 'collect_timeout_minutes',
        'no-prompt': 'prompt_file',
        'no-timeout-minutes': 'timeout_minutes',
        'no-deep-size': 'deep_size',
      },
      boolPairs: { deep_allow_paid: ['deep-allow-paid', 'no-deep-allow-paid'] },
      format: (task) => (isRecurringTask(task) ? formatRecurringShort(task) : `updated ${task.id}: ${task.status}\n`),
    },
    async handler(ctx, a) {
      const existing = needTask(ctx.store, a.id);
      checkStoreOwned(existing);
      const { id: _id, ...rawChanges } = a;
      if (isRecurringTask(existing)) {
        for (const key of ONE_OFF_ONLY_FIELDS) {
          if (rawChanges[key] !== undefined) throw badRequest(`${key} only applies to one-off tasks`);
        }
        if (rawChanges.member === null) throw badRequest('recurring task requires a member');
        const changes = validateRecurringTaskUpdate(rawChanges);
        if (changes.member !== undefined) {
          changes.member_id = needMember(ctx.store, changes.member).id;
          delete changes.member;
        }
        if (changes.persona !== undefined) {
          checkTaskPersona(ctx.config, { ...existing, ...changes });
        }
        if (changes.prompt_file !== undefined) {
          checkTaskPromptFile(ctx.config, changes.prompt_file);
        }
        if (changes.schedule !== undefined || changes.every_minutes !== undefined || changes.recurrence !== undefined) {
          const merged = { ...existing, ...changes };
          changes.next_check_at = merged.schedule ? computeNextCheckAt(merged, ctx.now ?? new Date()) : ctx.nowIso;
        }
        const updated = ctx.store.updateTask(existing.id, changes, { now: ctx.nowIso });
        if (existing.status !== 'paused' && updated.status === 'paused') {
          deliverPauseNotice(ctx.store, ctx.config, 'task', updated, { actor: ctx.actor, at: ctx.nowIso });
        }
        return updated;
      }
      for (const key of RECURRING_ONLY_UPDATE_FIELDS) {
        if (rawChanges[key] !== undefined) throw badRequest(`${key} only applies to recurring tasks`);
      }
      if (rawChanges.project === null) throw badRequest('project must not be empty');
      const changes = {};
      for (const [key, value] of Object.entries(rawChanges)) {
        if (value === undefined) continue;
        if (key === 'member') {
          changes.member_id = value === null ? null : needMember(ctx.store, value).id;
        } else if (key === 'due') {
          changes.due = value === 'none' ? null : value;
        } else {
          changes[key] = value;
        }
      }
      const updated = ctx.store.updateTask(existing.id, changes, { now: ctx.nowIso, syncExtensions: activeSyncNames(ctx) });
      if (existing.status !== 'paused' && updated.status === 'paused') {
        deliverPauseNotice(ctx.store, ctx.config, 'task', updated, { actor: ctx.actor, at: ctx.nowIso });
      }
      await flushBestEffort(ctx);
      return updated;
    },
  },
  {
    name: 'task.done',
    mcp: 'task_done',
    group: 'task',
    description: 'Mark a store-owned task done.',
    inputSchema: schema({ id: taskId }, ['id']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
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
    async handler(ctx, a) {
      const existing = needTask(ctx.store, a.id);
      checkStoreOwned(existing);
      const syncExts = isRecurringTask(existing) ? [] : activeSyncNames(ctx);
      const updated = ctx.store.setTaskStatus(existing.id, 'done', { now: ctx.nowIso, syncExtensions: syncExts });
      if (syncExts.length) await flushBestEffort(ctx);
      return updated;
    },
  },
  {
    name: 'task.comment',
    mcp: 'task_comment',
    group: 'task',
    description: 'Comment on a task.',
    inputSchema: schema({ id: taskId, text, author: str('Comment author.') }, ['id', 'text']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    http: {
      method: 'POST',
      path: '/api/tasks/:id/comments',
      status: 201,
      input: ([id], _, body, ctx) => {
        const out = { id };
        if (body.author !== undefined) out.author = body.author;
        else if (ctx?.actor?.authenticated) out.author = ctx.actor.name;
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
    async handler(ctx, a) {
      const existing = needTask(ctx.store, a.id);
      const syncExts = isRecurringTask(existing) ? [] : activeSyncNames(ctx);
      const author = a.author ?? (ctx.actor?.authenticated ? ctx.actor.name : (ctx.env?.USER ?? ''));
      const comment = ctx.store.addComment(existing.id, { author, body: a.text }, {
        now: ctx.nowIso,
        syncExtensions: syncExts,
      });
      if (syncExts.length) await flushBestEffort(ctx);
      return comment;
    },
  },
  {
    name: 'task.pause',
    mcp: 'task_pause',
    group: 'task',
    description: 'Pause a task (works on store, config, and mod tasks).',
    inputSchema: schema({ id: taskId, reason: str('Reason for pausing the task.') }, ['id']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    http: { method: 'POST', path: '/api/tasks/:id/pause', input: ([id], _, body) => ({ id, ...(body?.reason !== undefined ? { reason: body.reason } : {}) }) },
    cli: { words: 'task pause', positionals: ['id'], format: formatRecurringShort },
    async handler(ctx, a) {
      const task = needTask(ctx.store, a.id);
      if (task.status === 'retired') throw conflict(`task ${task.id} is retired`);
      if (task.status === 'paused') return task;
      const syncExts = isRecurringTask(task) ? [] : activeSyncNames(ctx);
      const updated = ctx.store.setTaskStatus(task.id, 'paused', { now: ctx.nowIso, syncExtensions: syncExts });
      deliverPauseNotice(ctx.store, ctx.config, 'task', updated, { reason: a.reason, actor: ctx.actor, at: ctx.nowIso });
      if (syncExts.length) await flushBestEffort(ctx);
      return updated;
    },
  },
  {
    name: 'task.resume',
    mcp: 'task_resume',
    group: 'task',
    description: 'Resume a paused task (works on store, config, and mod tasks).',
    inputSchema: schema({ id: taskId }, ['id']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    http: { method: 'POST', path: '/api/tasks/:id/resume', input: ([id]) => ({ id }) },
    cli: { words: 'task resume', positionals: ['id'], format: formatRecurringShort },
    async handler(ctx, a) {
      const task = needTask(ctx.store, a.id);
      if (task.status === 'retired') throw conflict(`task ${task.id} is retired`);
      const syncExts = isRecurringTask(task) ? [] : activeSyncNames(ctx);
      const updated = ctx.store.setTaskStatus(task.id, 'open', { now: ctx.nowIso, syncExtensions: syncExts });
      if (syncExts.length) await flushBestEffort(ctx);
      return updated;
    },
  },
  {
    name: 'task.wake',
    scheduleAfterWrite: true,
    mcp: 'task_wake',
    group: 'task',
    description: 'Wake an open recurring task now, optionally leaving a reason for its next round.',
    inputSchema: schema({ id: taskId, reason: str('Why it is being woken.') }, ['id']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    validate(a) {
      validateWakeReason(a.reason);
    },
    http: { method: 'POST', path: '/api/tasks/:id/wake', input: ([id], _, body) => ({ ...body, id }) },
    cli: { words: 'task wake', positionals: ['id'], format: formatRecurringShort },
    handler(ctx, a) {
      const task = needRecurringTask(ctx.store, a.id);
      try { return ctx.store.wakeTask(task.id, validateWakeReason(a.reason), ctx.nowIso); }
      catch (err) { throw conflict(err.message); }
    },
  },
  {
    name: 'task.remove',
    mcp: 'task_remove',
    group: 'task',
    description: 'Remove a store-owned task.',
    inputSchema: schema({ id: taskId }, ['id']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    http: { method: 'DELETE', path: '/api/tasks/:id', input: ([id]) => ({ id }) },
    cli: { words: 'task rm', positionals: ['id'], format: (removed) => `${removed.id} removed\n` },
    handler(ctx, a) {
      const task = needTask(ctx.store, a.id);
      checkStoreOwned(task);
      if (!ctx.store.removeTask(task.id)) throw notFound(`task not found: ${a.id}`);
      return { id: task.id, removed: true };
    },
  },
  {
    name: 'task.messages',
    mcp: 'task_messages',
    group: 'task',
    view: 'list',
    description: 'List a recurring task conversation.',
    inputSchema: schema({
      id: taskId,
      after: num('Return messages after this ID.', { minimum: 1 }),
      limit,
    }, ['id']),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    validate(a) {
      if (a.after !== undefined) validateMessageAfter(a.after);
    },
    http: { method: 'GET', path: '/api/tasks/:id/messages', pathParams: ['id'] },
    cli: {
      words: 'task messages',
      positionals: ['id'],
      format: (messages) => `${messages.map((m) => `#${m.id} ${m.at} ${m.direction} ${m.kind} [${m.origin}]${m.author ? ` [${m.author}]` : ''}: ${m.text}`).join('\n')}\n`,
    },
    handler(ctx, a) {
      const task = needRecurringTask(ctx.store, a.id);
      return ctx.store.listMessages('task', task.id, {
        limit: a.limit ?? 50,
        after: validateMessageAfter(a.after),
        conversationOnly: true,
      });
    },
  },
  {
    name: 'task.say',
    scheduleAfterWrite: true,
    mcp: 'task_say',
    group: 'task',
    description: 'Send a message to a recurring task.',
    inputSchema: schema({
      id: taskId,
      text,
      author: str('Message author, at most 80 characters.'),
    }, ['id', 'text']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    validate(a) {
      validateMessage(a.text);
      validateMessageAuthor(a.author);
    },
    http: {
      method: 'POST',
      path: '/api/tasks/:id/messages',
      status: 201,
      input: ([id], _, body) => ({ ...body, id }),
    },
    cli: {
      words: 'task say',
      positionals: ['id', 'text'],
      format: (message, input) => `Message #${message.id} sent to task ${input.id}\n`,
    },
    handler(ctx, a) {
      const task = needRecurringTask(ctx.store, a.id);
      const author = a.author ?? (ctx.actor?.authenticated ? ctx.actor.name : undefined);
      return sayToTask(ctx.config, ctx.store, task.id, a.text, { now: ctx.nowIso, author, env: ctx.env });
    },
  },
  {
    name: 'task.run',
    scheduleAfterWrite: true,
    mcp: 'task_run',
    group: 'task',
    description: 'Start a detached recurring task run.',
    inputSchema: schema({ id: taskId, dry_run: bool('Show candidate and prompt only.') }, ['id']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    http: {
      method: 'POST',
      path: '/api/tasks/:id/run',
      status: 202,
      input: ([id], _, body) => ({ ...body, id }),
    },
    cli: { words: 'task run', surfaceOnly: true },
    handler(ctx, a) {
      const task = needRecurringTask(ctx.store, a.id);
      if (isLockHeld(path.join(ctx.config.logsDir, 'tasks', `${task.id}.lock`))) {
        throw conflict(`task ${task.id} is already running`);
      }
      const pid = ctx.spawnTask
        ? ctx.spawnTask(ctx.config, task.id, a.dry_run === true)
        : detached(ctx.spawn, ['task', 'run', task.id, ...(a.dry_run ? ['--dry-run'] : [])], ctx.config, ctx.env);
      return { started: true, task: task.id, pid };
    },
  },
];
