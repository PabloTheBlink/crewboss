/** Read-only shell watch operations for teams. */
import { resolveTeam } from '../recurring.js';
import { runWatch, validateWatch } from '../watches.js';
import { bool, notFound, num, schema, str, text } from './schema.js';

const watchId = str('Watch ID.');
const everyMinutes = num('Minutes between checks, 5 to 1440.', { minimum: 5, maximum: 1440 });
const metricFlag = bool('Mark this watch as the team\'s headline metric (at most one per team).');

function formatWatch(w) {
  return `${w.id} ${w.status ?? ''} ${w.name ?? ''}${w.metric ? ' [metric]' : ''}`.trim() + '\n';
}

function needTeam(db, ref) {
  try { return resolveTeam(db, ref); }
  catch (err) { throw notFound(err.message); }
}

function needWatch(db, id) {
  const watch = db.getWatch(id);
  if (!watch) throw notFound(`watch not found: ${id}`);
  return watch;
}

export const WATCH_OPERATIONS = [
  {
    name: 'watch.add',
    mcp: 'watch_add',
    group: 'watch',
    description: 'Add a read-only shell signal for a team.',
    inputSchema: schema({
      team: str('Team ID or name.'),
      name: text,
      command: text,
      every_minutes: everyMinutes,
      metric: metricFlag,
    }, ['team', 'name', 'command']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    validate: (a) => { validateWatch(a); },
    http: { method: 'POST', path: '/api/watches', status: 201 },
    cli: {
      words: 'watch add',
      positionals: ['command'],
      flagNames: { every_minutes: 'every' },
      format: formatWatch,
    },
    handler: (ctx, a) => ctx.store.createWatch(
      { team_id: needTeam(ctx.store, a.team).id, ...validateWatch(a) }, ctx.nowIso,
    ),
  },
  {
    name: 'watch.list',
    mcp: 'watch_list',
    group: 'watch',
    view: 'list',
    description: 'List watches.',
    inputSchema: schema({ team: str('Team ID or name.') }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    http: { method: 'GET', path: '/api/watches' },
    cli: {
      words: 'watch list',
      positionals: [],
      format: (rows) => `${rows.map((w) => `${w.id} ${w.status} ${w.name} (${w.every_minutes} min)`).join('\n')}\n`,
    },
    handler: (ctx, a) => ctx.store.listWatches({ teamId: a.team ? needTeam(ctx.store, a.team).id : null }),
  },
  {
    name: 'watch.show',
    mcp: 'watch_show',
    group: 'watch',
    view: 'detail',
    description: 'Show a watch.',
    inputSchema: schema({ id: watchId }, ['id']),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    http: { method: 'GET', path: '/api/watches/:id', input: ([id]) => ({ id }) },
    cli: { words: 'watch show', positionals: ['id'], format: formatWatch },
    handler: (ctx, a) => needWatch(ctx.store, a.id),
  },
  {
    name: 'watch.update',
    mcp: 'watch_update',
    group: 'watch',
    description: 'Change a watch.',
    inputSchema: schema({
      id: watchId,
      name: text,
      command: text,
      every_minutes: everyMinutes,
      status: str('Watch status.', { enum: ['active', 'paused'] }),
      metric: metricFlag,
    }, ['id']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    validate(a) {
      const { id: _id, ...changes } = a;
      validateWatch(changes, { partial: true });
    },
    http: { method: 'PATCH', path: '/api/watches/:id', input: ([id], _, body) => ({ ...body, id }) },
    cli: {
      words: 'watch update',
      positionals: ['id'],
      flagNames: { every_minutes: 'every' },
      format: formatWatch,
    },
    handler(ctx, a) {
      const { id, ...changes } = a;
      needWatch(ctx.store, id);
      return ctx.store.updateWatch(id, validateWatch(changes, { partial: true }), ctx.nowIso);
    },
  },
  {
    name: 'watch.pause',
    mcp: 'watch_pause',
    group: 'watch',
    description: 'Pause a watch.',
    inputSchema: schema({ id: watchId }, ['id']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    http: { method: 'POST', path: '/api/watches/:id/pause', input: ([id]) => ({ id }) },
    cli: { words: 'watch pause', positionals: ['id'], format: formatWatch },
    handler(ctx, a) {
      needWatch(ctx.store, a.id);
      return ctx.store.updateWatch(a.id, { status: 'paused' }, ctx.nowIso);
    },
  },
  {
    name: 'watch.resume',
    mcp: 'watch_resume',
    group: 'watch',
    description: 'Resume a watch.',
    inputSchema: schema({ id: watchId }, ['id']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    http: { method: 'POST', path: '/api/watches/:id/resume', input: ([id]) => ({ id }) },
    cli: { words: 'watch resume', positionals: ['id'], format: formatWatch },
    handler(ctx, a) {
      needWatch(ctx.store, a.id);
      return ctx.store.updateWatch(a.id, { status: 'active' }, ctx.nowIso);
    },
  },
  {
    name: 'watch.remove',
    mcp: 'watch_remove',
    group: 'watch',
    description: 'Remove a watch.',
    inputSchema: schema({ id: watchId }, ['id']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    http: { method: 'DELETE', path: '/api/watches/:id', input: ([id]) => ({ id }) },
    cli: { words: 'watch rm', positionals: ['id'], format: formatWatch },
    handler(ctx, a) {
      if (!ctx.store.removeWatch(a.id)) throw notFound(`watch not found: ${a.id}`);
      return { id: a.id, removed: true };
    },
  },
  {
    name: 'watch.run',
    mcp: 'watch_run',
    group: 'watch',
    description: 'Run a watch now without waking its team.',
    inputSchema: schema({ id: watchId }, ['id']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    http: { method: 'POST', path: '/api/watches/:id/run', input: ([id]) => ({ id }) },
    cli: {
      words: 'watch run',
      positionals: ['id'],
      format: (result) => result.output,
    },
    async handler(ctx, a) {
      const watch = needWatch(ctx.store, a.id);
      const result = await runWatch(ctx.config, ctx.store, watch, {
        now: ctx.now ?? new Date(), wake: false, stderr: ctx.stderr, env: ctx.env,
      });
      if (result.error) throw new Error(result.error);
      return result;
    },
  },
];
